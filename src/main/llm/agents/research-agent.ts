/**
 * Research Agent — parallel sub-agent for deep research tasks.
 *
 * Integration: registered as a tool (`deep_research`) in the main tool loop.
 * When the main LLM needs comprehensive research on a topic, it calls this tool.
 * Internally, the agent:
 *   1. Uses a cheaper model (Haiku) to decompose the topic into search angles
 *   2. Fires all searches in parallel via the existing search backend
 *   3. Optionally reads top pages via browser_batch for deeper content
 *   4. Synthesizes findings into a structured evidence bundle
 *   5. Returns the bundle as a single tool result to the main loop
 *
 * This replaces 8-10 sequential LLM round-trips with 2-3 cheap LLM calls +
 * parallel I/O, cutting deep research from ~50s to ~15s.
 *
 * IPC: Emits RESEARCH_PROGRESS events for real-time UI updates.
 */

import { AnthropicClient, type LLMClient } from '../client';
import { GeminiClient } from '../gemini-client';
import { store } from '../../store';
import { DEFAULT_PROVIDER, resolveModelId, getModelTier, type LLMProvider, type ModelTier } from '../../../shared/models';
import { search, type ConsensusResult } from '../../search/backends';
import { executeTool as executeBrowserTool } from '../../browser/tools';
import { Message } from '../../../shared/types';
import type { SourceReference, ToolTrailEntry } from '../../../shared/types';
import { IPC_EVENTS } from '../../../shared/ipc-channels';
import { randomUUID } from 'crypto';
import { createLogger } from '../../logger';

const log = createLogger('research-agent');

// ============================================================================
// TYPES
// ============================================================================

interface ResearchAngle {
  id: string;
  question: string;
  searchQuery: string;
  priority: 'high' | 'medium' | 'low';
}

interface GatheredEvidence {
  angleId: string;
  question: string;
  searchResults: Array<{ title: string; url: string; snippet: string; date?: string }>;
  pageContent?: string;
  source: string;
}

interface ResearchProgress {
  phase: 'planning' | 'searching' | 'reading' | 'synthesizing' | 'done';
  message: string;
  anglesTotal?: number;
  anglesComplete?: number;
  elapsedMs?: number;
}

export interface DeepResearchInput {
  topic: string;
  depth?: 'quick' | 'standard' | 'deep';
  maxAngles?: number;
  readPages?: boolean;
}

// ============================================================================
// CONSTANTS
// ============================================================================

function getResearchDateContext(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day} (current year: ${year})`;
}

/**
 * Build the planning system prompt with the current date baked in.
 * Exported for testability.
 */
export function buildPlanningSystemPrompt(): string {
  const dateCtx = getResearchDateContext();
  return `You are a research planning assistant. Given a topic, break it into specific search angles that can be independently researched.

TODAY'S DATE: ${dateCtx}
CURRENT YEAR: ${new Date().getFullYear()}
IMPORTANT: Always include the current year in searchQuery for any time-sensitive angle. Never use years from before ${new Date().getFullYear()}.

RULES:
1. Generate 3-8 distinct angles depending on topic complexity
2. Each angle should be independently searchable with a concise 2-6 word query
3. Cover different facets: facts, comparisons, recent developments, expert opinions, technical details
4. Prioritize by importance to answering the main question
5. For any angle about pricing, versions, news, or current state — append the current year to searchQuery
6. Return ONLY valid JSON, no markdown fences or preamble

GOOD search queries (targeted, benchmark-specific):
- "SWE-bench leaderboard ${new Date().getFullYear()}" (not "best coding LLM ${new Date().getFullYear()}")
- "chatbot arena rankings February ${new Date().getFullYear()}" (not "best chat LLM")
- "LLM coding benchmark results HumanEval SWE-bench ${new Date().getFullYear()}" (not "LLM performance")

BAD search queries (too generic, will return thin results):
- "best LLM ${new Date().getFullYear()}" — too broad, returns listicles
- "LLM search performance" — no established benchmark for this
- "top AI models" — returns marketing pages

If a search angle is unlikely to have strong benchmark data, note this in the question field so the synthesizer knows to flag gaps.

OUTPUT FORMAT:
{"angles":[{"id":"a1","question":"...","searchQuery":"...","priority":"high|medium|low"}]}`;
}

/**
 * Build the synthesis system prompt with the current date baked in.
 * Exported for testability.
 */
export function buildSynthesisSystemPrompt(): string {
  const dateCtx = getResearchDateContext();
  return `You are a research synthesis assistant. Given gathered evidence from multiple search angles, produce a comprehensive, well-organized summary with source citations.

TODAY'S DATE: ${dateCtx}
CURRENT YEAR: ${new Date().getFullYear()}

RULES:
1. Synthesize across all angles into a coherent narrative
2. Cite sources as [Source: domain.com] inline
3. Highlight areas of agreement and disagreement across sources
4. Note any gaps in the evidence
5. Be factual and specific — include numbers, dates, names where available
6. Keep it under 2000 words unless the evidence warrants more
7. Structure with clear sections but avoid excessive formatting
8. Prioritize the most recent evidence first. If evidence is stale, explicitly say it is stale.
9. Never present old projections (e.g., "2025 forecast") as current facts when today's date is later.
10. If a claim is time-sensitive, include the exact source date next to the claim when available.
11. NEVER invent model names, benchmark scores, or statistics not present in the evidence.
12. If evidence is missing for a category, explicitly state "insufficient data found" rather than filling gaps.
13. Distinguish between data found in sources vs. your own inference. Label inferences with [Inference].
14. Every factual claim MUST include [Source: exact-url]. If you cannot cite a source for a claim, do not include the claim.
15. If a search angle returned insufficient results, say so rather than generating a generic overview.`;
}

// ============================================================================
// TOOL DEFINITION (for registration in tool-loop)
// ============================================================================

export const DEEP_RESEARCH_TOOL_DEFINITION = {
  name: 'deep_research',
  description:
    'Conduct deep, parallel research on a topic. Decomposes the topic into multiple search angles, ' +
    'searches them all simultaneously, optionally reads full pages for key results, and synthesizes ' +
    'findings into a comprehensive evidence bundle. Use this for questions requiring broad, thorough ' +
    'research across multiple sources — NOT for simple factual lookups (use browser_search for those). ' +
    'Returns a structured research summary with citations.',
  input_schema: {
    type: 'object' as const,
    properties: {
      topic: {
        type: 'string',
        description: 'The research topic or question to investigate thoroughly.',
      },
      depth: {
        type: 'string',
        enum: ['quick', 'standard', 'deep'],
        description:
          'Research depth: "quick" = 3-4 angles, search only. "standard" (default) = 5-6 angles, reads top pages. "deep" = 7-8 angles, reads multiple pages per angle.',
      },
      maxAngles: {
        type: 'number',
        description: 'Override: maximum number of research angles (default depends on depth).',
      },
      readPages: {
        type: 'boolean',
        description: 'Whether to read full page content for top results (default: true for standard/deep).',
      },
    },
    required: ['topic'],
  },
};

// ============================================================================
// PROGRESS EMITTER
// ============================================================================

/** Safely emits research progress to the renderer via IPC */
function emitProgress(
  emitter: { send: (channel: string, data: any) => void; isDestroyed: () => boolean } | null,
  progress: ResearchProgress,
): void {
  if (!emitter || emitter.isDestroyed()) return;
  try {
    emitter.send(IPC_EVENTS.RESEARCH_PROGRESS, progress);
  } catch {
    // Window may have been destroyed between check and send
  }
}

// ============================================================================
// CORE RESEARCH FLOW
// ============================================================================

/**
 * Execute deep research. Called as a tool from the tool loop.
 *
 * @param input - The research parameters (topic, depth, etc.)
 * @param emitter - Optional ToolLoopEmitter for progress events. Pass null for headless execution.
 */
export async function executeDeepResearch(
  input: DeepResearchInput,
  emitter?: { send: (channel: string, data: any) => void; isDestroyed: () => boolean } | null,
): Promise<string> {
  const startTime = performance.now();
  const { topic, depth = 'standard', readPages } = input;

  const shouldReadPages = readPages ?? (depth !== 'quick');
  const defaultMaxAngles = depth === 'quick' ? 4 : depth === 'deep' ? 8 : 6;
  const maxAngles = input.maxAngles ?? defaultMaxAngles;

  log.info(`[DeepResearch] Starting: "${topic}" depth=${depth} maxAngles=${maxAngles} readPages=${shouldReadPages}`);

  // Get API key and create a cheap sub-agent client for the active provider.
  const provider = ((store.get('selectedProvider') as LLMProvider | undefined) || DEFAULT_PROVIDER);
  const apiKey = provider === 'gemini'
    ? ((store.get('geminiApiKey') as string | undefined) || '').trim()
    : ((store.get('anthropicApiKey') as string | undefined) || '').trim();
  if (!apiKey) return `Error: No ${provider} API key configured. Please set your API key in settings.`;

  // Planner: always Haiku (cheap, fast, good for query decomposition)
  const plannerModelId = resolveModelId('haiku', provider);
  const plannerClient: LLMClient = provider === 'gemini'
    ? new GeminiClient(apiKey, plannerModelId)
    : new AnthropicClient(apiKey, plannerModelId);

  // Synthesizer: use the user's selected tier if Sonnet or above; fall back to Sonnet if on Haiku
  const userModel = (store.get('selectedModel') as string) || '';
  const userTier: ModelTier = getModelTier(userModel);
  const synthTier: ModelTier = userTier === 'haiku' ? 'sonnet' : userTier;
  const synthesizerModelId = resolveModelId(synthTier, provider);
  const synthesizerClient: LLMClient = provider === 'gemini'
    ? new GeminiClient(apiKey, synthesizerModelId)
    : new AnthropicClient(apiKey, synthesizerModelId);

  try {
    // ---- PHASE 1: PLAN ----
    emitProgress(emitter ?? null, {
      phase: 'planning',
      message: `Planning research angles for: ${topic.slice(0, 80)}...`,
      elapsedMs: performance.now() - startTime,
    });

    const angles = await planResearchAngles(plannerClient, topic, maxAngles);
    log.info(`[DeepResearch] Planned ${angles.length} angles in ${(performance.now() - startTime).toFixed(0)}ms`);

    // ---- PHASE 2: SEARCH (parallel) ----
    emitProgress(emitter ?? null, {
      phase: 'searching',
      message: `Searching ${angles.length} angles in parallel...`,
      anglesTotal: angles.length,
      anglesComplete: 0,
      elapsedMs: performance.now() - startTime,
    });

    let completedSearches = 0;
    const searchPromises = angles.map(async (angle) => {
      const result = await searchAngle(angle);
      completedSearches++;
      emitProgress(emitter ?? null, {
        phase: 'searching',
        message: `Searched ${completedSearches}/${angles.length}: ${angle.question.slice(0, 60)}`,
        anglesTotal: angles.length,
        anglesComplete: completedSearches,
        elapsedMs: performance.now() - startTime,
      });
      return result;
    });

    const evidence = await Promise.all(searchPromises);
    log.info(`[DeepResearch] All searches complete in ${(performance.now() - startTime).toFixed(0)}ms`);

    // ---- PHASE 2.5: GAP DETECTION (comparison/ranking queries only) ----
    let gapFollowUps: GatheredEvidence[] = [];
    if (depth !== 'quick' && COMPARISON_TOPIC_RE.test(topic)) {
      emitProgress(emitter ?? null, {
        phase: 'searching',
        message: 'Checking for gaps in coverage...',
        anglesTotal: angles.length,
        anglesComplete: angles.length,
        elapsedMs: performance.now() - startTime,
      });

      gapFollowUps = await detectGapsAndFollowUp(synthesizerClient, topic, evidence, 3);
      if (gapFollowUps.length > 0) {
        evidence.push(...gapFollowUps);
        emitProgress(emitter ?? null, {
          phase: 'searching',
          message: `Found ${gapFollowUps.length} gap(s), executed follow-up searches`,
          anglesTotal: angles.length + gapFollowUps.length,
          anglesComplete: angles.length + gapFollowUps.length,
          elapsedMs: performance.now() - startTime,
        });
        log.info(`[DeepResearch] Gap detection added ${gapFollowUps.length} follow-up evidence bundles`);
      }
    }

    // ---- PHASE 3: READ PAGES (optional, parallel) ----
    if (shouldReadPages) {
      emitProgress(emitter ?? null, {
        phase: 'reading',
        message: 'Reading top results for deeper content...',
        elapsedMs: performance.now() - startTime,
      });

      await enrichWithPageContent(evidence, depth);
      log.info(`[DeepResearch] Page reads complete in ${(performance.now() - startTime).toFixed(0)}ms`);
    }

    // ---- PHASE 4: SYNTHESIZE ----
    emitProgress(emitter ?? null, {
      phase: 'synthesizing',
      message: 'Synthesizing research findings...',
      elapsedMs: performance.now() - startTime,
    });

    const synthesis = await synthesizeEvidence(synthesizerClient, topic, evidence);
    const totalMs = performance.now() - startTime;

    log.info(`[DeepResearch] Complete in ${totalMs.toFixed(0)}ms (${angles.length} angles, ${evidence.length} evidence bundles)`);

    emitProgress(emitter ?? null, {
      phase: 'done',
      message: `Research complete: ${angles.length} angles, ${totalMs.toFixed(0)}ms`,
      anglesTotal: angles.length,
      anglesComplete: angles.length,
      elapsedMs: totalMs,
    });

    // Build source metadata from actual tool data
    const sources: SourceReference[] = [];
    const seenUrls = new Set<string>();
    for (const ev of evidence) {
      for (const r of ev.searchResults) {
        if (!r.url || seenUrls.has(r.url)) continue;
        seenUrls.add(r.url);
        let domain = '';
        try { domain = new URL(r.url).hostname.replace('www.', ''); } catch {}
        sources.push({
          url: r.url,
          title: r.title,
          domain,
          date: r.date,
          angleId: ev.angleId,
          snippetPreview: r.snippet?.slice(0, 100),
        });
      }
    }

    // Build tool trail from research phases
    const maxPagesPerAngle = 2; // matches enrichWithPageContent limit
    const toolTrail: ToolTrailEntry[] = [
      { toolName: 'deep_research', label: `Planned ${angles.length} research angles`, durationMs: undefined },
      ...angles.map(a => ({
        toolName: 'browser_search',
        label: `Searched: ${a.searchQuery}`,
        durationMs: undefined,
      })),
      ...gapFollowUps.map(g => ({
        toolName: 'browser_search',
        label: `Gap follow-up: ${g.question.slice(0, 60)}`,
        durationMs: undefined,
      })),
      ...evidence
        .filter(e => e.pageContent)
        .flatMap(e => e.searchResults
          .filter(r => r.url)
          .slice(0, maxPagesPerAngle)
          .map(r => ({
            toolName: 'browser_batch',
            label: `Read: ${r.title}`,
            url: r.url,
            durationMs: undefined,
          }))
        ),
      { toolName: 'deep_research', label: 'Synthesized findings', durationMs: undefined },
    ];

    // Emit structured source data via IPC (separate from tool result string)
    if (emitter && !emitter.isDestroyed()) {
      try {
        emitter.send(IPC_EVENTS.RESEARCH_SOURCES, { sources, toolTrail });
      } catch {}
    }

    // Return formatted result for the main LLM to use
    const gapStat = gapFollowUps.length > 0 ? `, ${gapFollowUps.length} gap follow-ups` : '';
    const stats = `\n\n---\n_Research stats: ${angles.length} angles${gapStat}, ${evidence.filter(e => e.searchResults.length > 0).length} with results, ${evidence.filter(e => e.pageContent).length} pages read, ${(totalMs / 1000).toFixed(1)}s total, planner: ${plannerModelId}, synthesizer: ${synthesizerModelId}_`;
    return synthesis + stats;
  } catch (err: any) {
    const totalMs = performance.now() - startTime;
    log.error(`[DeepResearch] Failed after ${totalMs.toFixed(0)}ms: ${err?.message}`);
    emitProgress(emitter ?? null, {
      phase: 'done',
      message: `Research failed: ${err?.message}`,
      elapsedMs: totalMs,
    });
    return `Research agent error: ${err?.message || 'Unknown error'}. The main agent should fall back to manual browser_search calls.`;
  }
}

// ============================================================================
// PHASE 1: PLANNING
// ============================================================================

async function planResearchAngles(
  client: LLMClient,
  topic: string,
  maxAngles: number,
): Promise<ResearchAngle[]> {
  const messages: Message[] = [
    {
      id: randomUUID(),
      role: 'user',
      content: `Research topic: "${topic}"
Current date: ${getResearchDateContext()}

Generate ${maxAngles} search angles. For time-sensitive angles, include the current year in searchQuery.
Return ONLY JSON.`,
      createdAt: new Date().toISOString(),
    },
  ];

  try {
    const response = await client.chat(messages, [], buildPlanningSystemPrompt());
    const text = response.content
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text)
      .join('');

    // Parse JSON — handle markdown fences
    const jsonStr = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
    const parsed = JSON.parse(jsonStr);

    if (!parsed.angles || !Array.isArray(parsed.angles)) {
      throw new Error('Invalid planning response: missing angles array');
    }

    return parsed.angles.slice(0, maxAngles).map((a: any, i: number) => ({
      id: a.id || `a${i + 1}`,
      question: String(a.question || ''),
      searchQuery: String(a.searchQuery || a.question || ''),
      priority: a.priority || 'medium',
    }));
  } catch (err: any) {
    log.warn(`[DeepResearch] Planning failed, using fallback decomposition: ${err?.message}`);
    return [
      { id: 'a1', question: topic, searchQuery: topic, priority: 'high' },
      { id: 'a2', question: `${topic} latest developments`, searchQuery: `${topic} latest ${new Date().getFullYear()}`, priority: 'medium' },
      { id: 'a3', question: `${topic} comparisons and alternatives`, searchQuery: `${topic} vs alternatives comparison`, priority: 'medium' },
    ];
  }
}

// ============================================================================
// PHASE 2: PARALLEL SEARCH
// ============================================================================

async function searchAngle(angle: ResearchAngle): Promise<GatheredEvidence> {
  try {
    const result: ConsensusResult = await search(angle.searchQuery);
    return {
      angleId: angle.id,
      question: angle.question,
      searchResults: result.results.map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.snippet,
        date: r.date,
      })),
      source: result.source,
    };
  } catch (err: any) {
    log.warn(`[DeepResearch] Search failed for angle ${angle.id}: ${err?.message}`);
    return {
      angleId: angle.id,
      question: angle.question,
      searchResults: [],
      source: 'error',
    };
  }
}

// ============================================================================
// PHASE 2.5: GAP DETECTION
// ============================================================================

/** Regex to detect comparison/ranking topics that benefit from gap detection. */
const COMPARISON_TOPIC_RE = /\b(best|compare|comparis|vs\.?|versus|ranking|ranked|top\s+\d|which\s+.*(should|better|recommend)|leaderboard|benchmark)\b/i;

/**
 * Build a compact summary of entities/products found across all evidence.
 * Returns a deduplicated bullet list of titles and snippet-extracted names.
 */
function summarizeFoundEntities(evidence: GatheredEvidence[]): string {
  const entities = new Set<string>();
  for (const ev of evidence) {
    for (const r of ev.searchResults) {
      if (r.title) entities.add(r.title);
      // Extract capitalized proper nouns from snippets (model names, product names)
      const matches = (r.snippet || '').match(/[A-Z][a-zA-Z0-9]*(?:\s+\d+(?:\.\d+)?)?/g);
      if (matches) {
        for (const m of matches) {
          if (m.length > 2) entities.add(m);
        }
      }
    }
  }
  // Cap at ~80 entities to keep prompt compact
  return Array.from(entities).slice(0, 80).map(e => `- ${e}`).join('\n');
}

/**
 * Build the gap detection system prompt.
 * Exported for testability.
 */
export function buildGapDetectionPrompt(): string {
  return `You are a research quality auditor. Given search results for a research topic, identify GAPS — important entities, products, models, or data points that should appear but are missing.

RULES:
1. Look at the search results holistically — what major players/entities are NOT represented?
2. Generate 1-3 targeted follow-up search queries to fill specific gaps
3. Each query should target ONE specific entity or data point, not broad categories
4. Only suggest follow-ups for entities that are clearly important to the topic
5. If the results already have good coverage, return an empty followUps array
6. Prioritize: major products/models > pricing data > benchmark scores > opinions

OUTPUT FORMAT (return ONLY valid JSON, no markdown fences):
{"followUps":[{"query":"specific entity benchmark 2026","reason":"Entity X mentioned in results but not directly searched"}]}`;
}

/**
 * Phase 2.5: Detect gaps in gathered evidence and execute follow-up searches.
 *
 * Uses the synthesizer-tier model (NOT Haiku) to analyze gathered snippets
 * and identify important entities/products that were missed by Haiku's planning.
 */
async function detectGapsAndFollowUp(
  client: LLMClient,
  topic: string,
  evidence: GatheredEvidence[],
  maxFollowUps: number,
): Promise<GatheredEvidence[]> {
  const foundEntities = summarizeFoundEntities(evidence);

  const messages: Message[] = [
    {
      id: randomUUID(),
      role: 'user',
      content: `Research topic: "${topic}"\nCurrent date: ${getResearchDateContext()}\n\nEntities/products found so far:\n${foundEntities}\n\nWhat major entities are MISSING? Generate 1-${maxFollowUps} follow-up search queries to fill gaps.\nReturn ONLY JSON: {"followUps":[{"query":"...","reason":"..."}]}`,
      createdAt: new Date().toISOString(),
    },
  ];

  try {
    const response = await client.chat(messages, [], buildGapDetectionPrompt(), undefined, { maxTokens: 1024 });
    const text = response.content
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text)
      .join('');

    const jsonStr = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
    const parsed = JSON.parse(jsonStr);

    if (!parsed.followUps || !Array.isArray(parsed.followUps) || parsed.followUps.length === 0) {
      log.info('[DeepResearch] Gap detection: no gaps found, coverage looks good');
      return [];
    }

    const followUps = parsed.followUps.slice(0, maxFollowUps);
    log.info(`[DeepResearch] Gap detection found ${followUps.length} gap(s): ${followUps.map((f: any) => f.query).join(', ')}`);

    // Execute follow-up searches in parallel
    const followUpPromises = followUps.map(async (fu: any, i: number) => {
      const angle: ResearchAngle = {
        id: `gap${i + 1}`,
        question: fu.reason || fu.query,
        searchQuery: String(fu.query),
        priority: 'high',
      };
      return searchAngle(angle);
    });

    return Promise.all(followUpPromises);
  } catch (err: any) {
    log.warn(`[DeepResearch] Gap detection failed (non-fatal): ${err?.message}`);
    return [];
  }
}

// ============================================================================
// PHASE 3: PAGE READING (via browser_batch)
// ============================================================================

/** Smart truncation: keep first N chars and last M chars to capture both intro and conclusions. */
function smartTruncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.7);  // 3500 of 5000
  const tailChars = maxChars - headChars;          // 1500 of 5000
  return text.slice(0, headChars) + '\n\n[... truncated ...]\n\n' + text.slice(-tailChars);
}

async function enrichWithPageContent(
  evidence: GatheredEvidence[],
  depth: string,
): Promise<void> {
  const urlsToRead: Array<{ url: string; angleId: string }> = [];
  const maxPagesPerAngle = depth === 'deep' ? 2 : 2;
  const maxTotalPages = depth === 'deep' ? 12 : 10;

  for (const ev of evidence) {
    const validResults = ev.searchResults.filter((r) => r.url && r.url.startsWith('http'));
    for (const result of validResults.slice(0, maxPagesPerAngle)) {
      if (urlsToRead.length >= maxTotalPages) break;
      urlsToRead.push({ url: result.url, angleId: ev.angleId });
    }
  }

  if (urlsToRead.length === 0) return;

  try {
    const operations = urlsToRead.map((u) => ({
      action: 'read' as const,
      url: u.url,
    }));

    const batchResult = await executeBrowserTool('browser_batch', { operations });

    // browser_batch returns a formatted string — split by operation markers
    const resultSections = batchResult.split(/---\s*Operation\s+\d+/i).filter(Boolean);

    for (let i = 0; i < Math.min(resultSections.length, urlsToRead.length); i++) {
      const { angleId } = urlsToRead[i];
      const ev = evidence.find((e) => e.angleId === angleId);
      if (ev) {
        const PAGE_CHAR_LIMIT = 5000;
        const pageText = smartTruncate(resultSections[i].trim(), PAGE_CHAR_LIMIT);
        ev.pageContent = ev.pageContent
          ? ev.pageContent + '\n\n' + pageText
          : pageText;
      }
    }
  } catch (err: any) {
    log.warn(`[DeepResearch] browser_batch failed: ${err?.message}. Continuing with search snippets only.`);
  }
}

// ============================================================================
// PHASE 4: SYNTHESIS
// ============================================================================

async function synthesizeEvidence(
  client: LLMClient,
  topic: string,
  evidence: GatheredEvidence[],
): Promise<string> {
  const MAX_CONTEXT_CHARS = 25_000;
  let contextChars = 0;
  const evidenceParts: string[] = [];

  for (const ev of evidence) {
    if (ev.searchResults.length === 0 && !ev.pageContent) continue;

    let part = `## Angle: ${ev.question}\n`;

    if (ev.searchResults.length > 0) {
      part += 'Search results:\n';
      for (const r of ev.searchResults) {
        const dateSuffix = r.date ? ` (date: ${r.date})` : '';
        part += `- [${r.title}](${r.url})${dateSuffix}: ${r.snippet}\n`;
      }
    }

    if (ev.pageContent) {
      part += `\nPage content:\n${ev.pageContent}\n`;
    }

    if (contextChars + part.length > MAX_CONTEXT_CHARS) {
      const remaining = MAX_CONTEXT_CHARS - contextChars;
      if (remaining > 200) {
        evidenceParts.push(part.slice(0, remaining) + '\n[... truncated ...]');
      }
      break;
    }

    evidenceParts.push(part);
    contextChars += part.length;
  }

  const evidenceContext = evidenceParts.join('\n\n');

  const messages: Message[] = [
    {
      id: randomUUID(),
      role: 'user',
      content: `Original research question: "${topic}"
Current date context: ${getResearchDateContext()}

Gathered evidence:

${evidenceContext}

Synthesize this into a comprehensive research summary. Prioritize up-to-date facts and clearly label stale information.`,
      createdAt: new Date().toISOString(),
    },
  ];

  try {
    const response = await client.chat(messages, [], buildSynthesisSystemPrompt());
    const text = response.content
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text)
      .join('');

    return text || 'Synthesis produced no output. Raw evidence was gathered but could not be combined.';
  } catch (err: any) {
    log.warn(`[DeepResearch] Synthesis failed: ${err?.message}. Returning raw evidence.`);
    return `# Research Evidence (synthesis failed)\n\n${evidenceContext}`;
  }
}
