# Search Quality Overhaul — Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Eliminate hallucinated search results, add source transparency, improve routing to deep_research, and upgrade table rendering to enterprise-grade.

**Architecture:** Full pipeline changes across 4 layers: system prompt anti-hallucination (P0), research agent model split + prompt hardening (P0), task archetype routing (P1), and renderer source/table rendering (P2). Source metadata flows via IPC events, not parsed from LLM text.

**Tech Stack:** TypeScript, Electron IPC, Vitest, CSS

---

### Task 1: Main LLM Anti-Hallucination Rules in System Prompt

**Files:**
- Modify: `src/main/llm/system-prompt.ts:53-67` (inside `CORE_TOOL_RULES` constant)

**Step 1: Write the failing test**

Create `src/main/llm/system-prompt.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { getStaticPrompt } from './system-prompt';

describe('system prompt anti-hallucination rules', () => {
  it('includes anti-hallucination rules in standard tier', () => {
    const prompt = getStaticPrompt('standard');
    expect(prompt).toContain('Never fabricate benchmark scores');
    expect(prompt).toContain('insufficient for a comparison');
    expect(prompt).toContain('every row must trace back');
  });

  it('includes anti-hallucination rules in full tier', () => {
    const prompt = getStaticPrompt('full');
    expect(prompt).toContain('Never fabricate benchmark scores');
  });

  it('does NOT include anti-hallucination rules in minimal tier', () => {
    const prompt = getStaticPrompt('minimal');
    expect(prompt).not.toContain('Never fabricate benchmark scores');
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx vitest run src/main/llm/system-prompt.test.ts`
Expected: FAIL — "Never fabricate benchmark scores" not found in prompt

**Step 3: Add anti-hallucination rules to CORE_TOOL_RULES**

In `src/main/llm/system-prompt.ts`, find the `SEARCH RULES:` section inside `CORE_TOOL_RULES` (around line 60-68). Add these bullets immediately after the existing search rules, at the same indentation level:

```ts
// Find the line that ends the existing SEARCH RULES block (around line 68):
// "- Before finalizing any freshness-sensitive answer, verify that key claims are supported by at least 2 recent sources or explicitly state uncertainty/gaps."
// Add directly after it:

`- Never fabricate benchmark scores, model names, rankings, or statistics not present in search results.
- If search snippets are insufficient for a comparison or ranking, say so explicitly. Do not fill gaps with plausible-sounding data.
- When presenting comparative data (tables, rankings), every row must trace back to a specific search result. If you cannot source a claim, omit it.
- Distinguish between data found in search results vs. your own inference. Label inferences clearly.`
```

**Step 4: Run test to verify it passes**

Run: `npx vitest run src/main/llm/system-prompt.test.ts`
Expected: PASS

**Step 5: Add search-vs-deep-research guidance**

Still in `CORE_TOOL_RULES`, find the `BROWSER TOOL SELECTION:` section (around line 78). Add a new section immediately before it:

```
SEARCH vs. DEEP RESEARCH:
- Simple factual lookups ("what is X", "when did Y happen") → browser_search
- Comparison queries ("best X for Y", "compare A vs B", "top N for Z", "pros and cons of X") → deep_research
- Ranking/benchmark queries → deep_research
- Recommendation requests ("recommend me a...", "which should I use") → deep_research
- If a search returns thin snippets for a complex question, escalate to deep_research
```

**Step 6: Add test for deep research guidance**

Append to the test file:

```ts
it('includes search-vs-deep-research guidance', () => {
  const prompt = getStaticPrompt('standard');
  expect(prompt).toContain('SEARCH vs. DEEP RESEARCH');
  expect(prompt).toContain('deep_research');
  expect(prompt).toContain('Comparison queries');
});
```

**Step 7: Run all tests**

Run: `npx vitest run src/main/llm/system-prompt.test.ts`
Expected: PASS (all tests)

**Step 8: Type check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 9: Commit**

```bash
git add src/main/llm/system-prompt.ts src/main/llm/system-prompt.test.ts
git commit -m "feat: add anti-hallucination rules and deep_research guidance to system prompt"
```

---

### Task 2: Research Agent — Split Planner/Synthesizer Models

**Files:**
- Modify: `src/main/llm/agents/research-agent.ts:191-214` (executeDeepResearch function)
- Test: `src/main/llm/research-agent-date.test.ts` (extend existing)

**Step 1: Write the failing test**

Append to `src/main/llm/research-agent-date.test.ts`:

```ts
describe('research agent model split', () => {
  it('exports buildPlanningSystemPrompt and buildSynthesisSystemPrompt', () => {
    // These already exist and pass — baseline check
    const planPrompt = buildPlanningSystemPrompt();
    const synthPrompt = buildSynthesisSystemPrompt();
    expect(planPrompt).toBeTruthy();
    expect(synthPrompt).toBeTruthy();
  });

  it('synthesis prompt includes anti-hallucination guardrails', () => {
    const prompt = buildSynthesisSystemPrompt();
    expect(prompt).toContain('NEVER invent model names');
    expect(prompt).toContain('insufficient data found');
    expect(prompt).toContain('[Inference]');
    expect(prompt).toContain('[Source:');
  });

  it('planning prompt includes few-shot examples', () => {
    const prompt = buildPlanningSystemPrompt();
    expect(prompt).toContain('SWE-bench leaderboard');
    expect(prompt).toContain('chatbot arena rankings');
    expect(prompt).toContain('BAD search queries');
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx vitest run src/main/llm/research-agent-date.test.ts`
Expected: FAIL — "NEVER invent model names" not found; "SWE-bench leaderboard" not found

**Step 3: Add anti-hallucination guardrails to synthesis prompt**

In `src/main/llm/agents/research-agent.ts`, find `buildSynthesisSystemPrompt()` (line 106). Add to the RULES list (after rule 10):

```ts
// Add after "10. If a claim is time-sensitive..." line:
`11. NEVER invent model names, benchmark scores, or statistics not present in the evidence.
12. If evidence is missing for a category, explicitly state "insufficient data found" rather than filling gaps.
13. Distinguish between data found in sources vs. your own inference. Label inferences with [Inference].
14. Every factual claim MUST include [Source: exact-url]. If you cannot cite a source for a claim, do not include the claim.
15. If a search angle returned insufficient results, say so rather than generating a generic overview.`
```

**Step 4: Add few-shot examples to planning prompt**

In `buildPlanningSystemPrompt()` (line 82), add after rule 6 ("Return ONLY valid JSON"):

```ts
// Add before the OUTPUT FORMAT line:
`
GOOD search queries (targeted, benchmark-specific):
- "SWE-bench leaderboard ${new Date().getFullYear()}" (not "best coding LLM ${new Date().getFullYear()}")
- "chatbot arena rankings February ${new Date().getFullYear()}" (not "best chat LLM")
- "LLM coding benchmark results HumanEval SWE-bench ${new Date().getFullYear()}" (not "LLM performance")

BAD search queries (too generic, will return thin results):
- "best LLM ${new Date().getFullYear()}" — too broad, returns listicles
- "LLM search performance" — no established benchmark for this
- "top AI models" — returns marketing pages

If a search angle is unlikely to have strong benchmark data (e.g., "search performance" has no established benchmark), note this in the question field so the synthesizer knows to flag gaps.`
```

**Step 5: Run test to verify it passes**

Run: `npx vitest run src/main/llm/research-agent-date.test.ts`
Expected: PASS (all tests)

**Step 6: Split model IDs — planner vs synthesizer**

In `executeDeepResearch()` (line 191), replace the single `subAgentModelId` and `subClient` with two:

```ts
// BEFORE (lines 205-214):
// const subAgentModelId = resolveModelId('haiku', provider);
// const subClient: LLMClient = provider === 'gemini'
//   ? new GeminiClient(apiKey, subAgentModelId)
//   : new AnthropicClient(apiKey, subAgentModelId);

// AFTER:
import { getModelConfig, type ModelTier } from '../../../shared/models';

const plannerModelId = resolveModelId('haiku', provider);
const plannerClient: LLMClient = provider === 'gemini'
  ? new GeminiClient(apiKey, plannerModelId)
  : new AnthropicClient(apiKey, plannerModelId);

// Synthesizer: use the user's selected tier if Sonnet or above; fall back to Sonnet if on Haiku
const userModel = (store.get('selectedModel') as string) || '';
const userTier: ModelTier = getModelConfig(userModel)?.tier || 'sonnet';
const synthTier: ModelTier = userTier === 'haiku' ? 'sonnet' : userTier;
const synthesizerModelId = resolveModelId(synthTier, provider);
const synthesizerClient: LLMClient = provider === 'gemini'
  ? new GeminiClient(apiKey, synthesizerModelId)
  : new AnthropicClient(apiKey, synthesizerModelId);
```

Then update the two call sites:
- Line 224: `planResearchAngles(subClient, ...)` → `planResearchAngles(plannerClient, ...)`
- Line 272: `synthesizeEvidence(subClient, ...)` → `synthesizeEvidence(synthesizerClient, ...)`

Update the stats line (line 286) to show both models:
```ts
const stats = `\n\n---\n_Research stats: ${angles.length} angles, ${evidence.filter(e => e.searchResults.length > 0).length} with results, ${evidence.filter(e => e.pageContent).length} pages read, ${(totalMs / 1000).toFixed(1)}s total, planner: ${plannerModelId}, synthesizer: ${synthesizerModelId}_`;
```

**Step 7: Type check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 8: Commit**

```bash
git add src/main/llm/agents/research-agent.ts src/main/llm/research-agent-date.test.ts
git commit -m "feat: split research agent into Haiku planner + tier-aware synthesizer, add anti-hallucination guardrails"
```

---

### Task 3: Deep Research Archetype in Task Archetype Classifier

**Files:**
- Modify: `src/main/llm/task-archetype.ts` (ArchetypeId, scorer, determineTier, buildSystemHint, buildSteps, ARCHETYPE_SCORERS)
- Test: `src/main/llm/task-archetype.test.ts`

**Step 1: Write the failing tests**

Append to `src/main/llm/task-archetype.test.ts`:

```ts
describe('deep-research archetype routing', () => {
  it('routes "best X for Y" comparison queries to deep-research', () => {
    const strategy = classifyArchetype('what is the best LLM for coding', []);
    expect(strategy.archetype).toBe('deep-research');
    expect(strategy.score).toBeGreaterThanOrEqual(0.8);
  });

  it('routes "compare" queries without URLs to deep-research', () => {
    const strategy = classifyArchetype('compare Claude vs GPT for writing code', []);
    expect(strategy.archetype).toBe('deep-research');
  });

  it('routes "recommend" queries to deep-research', () => {
    const strategy = classifyArchetype('recommend me an LLM for data analysis', []);
    expect(strategy.archetype).toBe('deep-research');
  });

  it('routes "top N" queries to deep-research', () => {
    const strategy = classifyArchetype('what are the top 5 AI models for chatting', []);
    expect(strategy.archetype).toBe('deep-research');
  });

  it('does NOT route URL + compare to deep-research (goes to multi-page)', () => {
    const strategy = classifyArchetype(
      'compare these two pages https://example.com https://other.com',
      [],
    );
    expect(strategy.archetype).toBe('multi-page');
  });

  it('sets execution tier to api-only for deep-research', () => {
    const strategy = classifyArchetype('best database for web apps', []);
    expect(strategy.archetype).toBe('deep-research');
    expect(strategy.tier).toBe('api-only');
  });

  it('generates deep_research strategy hint', () => {
    const strategy = classifyArchetype('which is the best framework for mobile development', []);
    expect(strategy.systemHint).toContain('deep_research');
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx vitest run src/main/llm/task-archetype.test.ts`
Expected: FAIL — archetype is `web-search`, not `deep-research`

**Step 3: Add 'deep-research' to ArchetypeId union type**

In `src/main/llm/task-archetype.ts` line 21-31, add `'deep-research'`:

```ts
export type ArchetypeId =
  | 'web-search'
  | 'page-read'
  | 'media-extract'
  | 'file-op'
  | 'news-lookup'
  | 'shopping'
  | 'multi-page'
  | 'doc-create'
  | 'site-interact'
  | 'deep-research'
  | 'unknown';
```

**Step 4: Add scoreDeepResearch() scorer function**

Add after `scoreSiteInteract()` (after line 462):

```ts
function scoreDeepResearch(s: SignalSet): ArchetypeScore {
  let score = 0;
  const params: Record<string, string> = {};

  const msg = [...s.words].join(' ');

  // High signals: explicit comparison/ranking language
  const highSignals = /\b(best|top\s+\d+|compare|vs|versus|benchmark|which\s+is\s+better|pros\s+and\s+cons)\b/i;
  // Medium signals: recommendation/overview language
  const mediumSignals = /\b(recommend|recommendation|review|overview)\b/i;

  if (highSignals.test(msg) && s.hasQuestion) {
    score = 0.85;
  } else if (highSignals.test(msg)) {
    score = 0.75;
  } else if (mediumSignals.test(msg) && s.hasQuestion) {
    score = 0.65;
  } else if (mediumSignals.test(msg)) {
    score = 0.55;
  }

  // Negative signal: explicit URLs present — this is a URL-specific comparison,
  // not an open-ended research question. Route to multi-page instead.
  if (s.hasExplicitUrl) {
    score -= 0.3;
  }

  // Downweight if file path present
  if (s.hasFilePath) score *= 0.3;

  // Floor at 0
  if (score < 0) score = 0;

  return { archetype: 'deep-research', score, params };
}
```

**Step 5: Register scorer in ARCHETYPE_SCORERS array**

Add `scoreDeepResearch` to the array (line 468-478):

```ts
const ARCHETYPE_SCORERS: Array<(s: SignalSet) => ArchetypeScore> = [
  scoreMediaExtract,
  scoreWebSearch,
  scorePageRead,
  scoreFileOp,
  scoreNewsLookup,
  scoreShopping,
  scoreMultiPage,
  scoreDocCreate,
  scoreSiteInteract,
  scoreDeepResearch,
];
```

**Step 6: Add deep-research case to determineTier()**

In `determineTier()` (line 536), add after the `web-search` tier check (line 546-548):

```ts
// Add after: if (archetype === 'web-search' || archetype === 'news-lookup' || archetype === 'shopping') { return 'api-only'; }

if (archetype === 'deep-research') {
  return 'api-only';
}
```

**Step 7: Add deep-research case to buildSystemHint()**

In `buildSystemHint()` (line 480), add before the `default:` case:

```ts
case 'deep-research':
  return 'Task: comprehensive comparison/ranking research. Use deep_research tool for multi-source synthesis with citations. Do NOT use browser_search for this — it produces thin results for complex comparisons.';
```

**Step 8: Add deep-research case to buildSteps()**

In `buildSteps()` (line 505), add before the `default:` case:

```ts
case 'deep-research':
  return [{ tool: 'deep_research', hint: 'multi-source comparison' }];
```

**Step 9: Run tests**

Run: `npx vitest run src/main/llm/task-archetype.test.ts`
Expected: PASS (all tests including new deep-research tests)

**Step 10: Type check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 11: Commit**

```bash
git add src/main/llm/task-archetype.ts src/main/llm/task-archetype.test.ts
git commit -m "feat: add deep-research archetype for comparison/ranking queries with URL downweight"
```

---

### Task 4: Research Agent — Increase Page Read Limits + Smart Truncation

**Files:**
- Modify: `src/main/llm/agents/research-agent.ts:386-428` (enrichWithPageContent)

**Step 1: Update page read constants**

In `enrichWithPageContent()` (line 386), update the limits:

```ts
// BEFORE (lines 391-392):
// const maxPagesPerAngle = depth === 'deep' ? 2 : 1;
// const maxTotalPages = depth === 'deep' ? 12 : 6;

// AFTER:
const maxPagesPerAngle = depth === 'deep' ? 2 : 2;  // was 1 for standard
const maxTotalPages = depth === 'deep' ? 12 : 10;    // was 6 for standard
```

**Step 2: Add smart truncation function**

Add above `enrichWithPageContent()`:

```ts
/** Smart truncation: keep first N chars and last M chars to capture both intro and conclusions. */
function smartTruncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.7);  // 3500 of 5000
  const tailChars = maxChars - headChars;          // 1500 of 5000
  return text.slice(0, headChars) + '\n\n[... truncated ...]\n\n' + text.slice(-tailChars);
}
```

**Step 3: Update page content assignment to use smart truncation**

In `enrichWithPageContent()`, find line 419 where page text is sliced:

```ts
// BEFORE (line 419):
// const pageText = resultSections[i].trim().slice(0, 3000);

// AFTER:
const PAGE_CHAR_LIMIT = 5000;
const pageText = smartTruncate(resultSections[i].trim(), PAGE_CHAR_LIMIT);
```

**Step 4: Type check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 5: Commit**

```bash
git add src/main/llm/agents/research-agent.ts
git commit -m "feat: increase page read limits and add smart truncation (head+tail) for research agent"
```

---

### Task 5: Structured Source Metadata via IPC Events

**Files:**
- Modify: `src/shared/types.ts` (add SourceReference, ToolTrailEntry)
- Modify: `src/shared/ipc-channels.ts` (add RESEARCH_SOURCES, SEARCH_SOURCES)
- Modify: `src/main/preload.ts` (add onResearchSources, onSearchSources)
- Modify: `src/main/llm/agents/research-agent.ts` (emit RESEARCH_SOURCES)
- Modify: `src/main/llm/tool-loop.ts` (accumulate + emit SEARCH_SOURCES)

**Step 1: Add types to shared/types.ts**

At the end of `src/shared/types.ts`, add:

```ts
// ---------------------------------------------------------------------------
// Source metadata for search transparency
// ---------------------------------------------------------------------------

export interface SourceReference {
  url: string;
  title: string;
  domain: string;
  date?: string;
  angleId?: string;
  snippetPreview?: string;
}

export interface ToolTrailEntry {
  toolName: string;
  label: string;        // human-readable: "Searched: best LLM coding 2026"
  url?: string;         // page URL if applicable
  durationMs?: number;
}

export interface ResearchSourcesEvent {
  sources: SourceReference[];
  toolTrail: ToolTrailEntry[];
}

export interface SearchSourcesEvent {
  sources: SourceReference[];
}
```

**Step 2: Add IPC events to ipc-channels.ts**

In `src/shared/ipc-channels.ts`, add after `RESEARCH_PROGRESS` (line 204):

```ts
RESEARCH_SOURCES: 'research:sources',
SEARCH_SOURCES: 'search:sources',
```

**Step 3: Add preload listeners**

In `src/main/preload.ts`, find the `onResearchProgress` listener (line 253). Add after it:

```ts
onResearchSources: (callback: (payload: ResearchSourcesEvent) => void) => {
  const handler = (_event: Electron.IpcRendererEvent, payload: ResearchSourcesEvent) => callback(payload);
  ipcRenderer.on(IPC_EVENTS.RESEARCH_SOURCES, handler);
  return () => ipcRenderer.removeListener(IPC_EVENTS.RESEARCH_SOURCES, handler);
},

onSearchSources: (callback: (payload: SearchSourcesEvent) => void) => {
  const handler = (_event: Electron.IpcRendererEvent, payload: SearchSourcesEvent) => callback(payload);
  ipcRenderer.on(IPC_EVENTS.SEARCH_SOURCES, handler);
  return () => ipcRenderer.removeListener(IPC_EVENTS.SEARCH_SOURCES, handler);
},
```

Add to the imports at the top of preload.ts:
```ts
import { ResearchSourcesEvent, SearchSourcesEvent } from '../shared/types';
```

**Step 4: Emit RESEARCH_SOURCES from research agent**

In `src/main/llm/agents/research-agent.ts`, in `executeDeepResearch()`, after the synthesis call (around line 272) and before the stats line:

```ts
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
const toolTrail: ToolTrailEntry[] = [
  { toolName: 'deep_research', label: `Planned ${angles.length} research angles`, durationMs: undefined },
  ...angles.map(a => ({
    toolName: 'browser_search',
    label: `Searched: ${a.searchQuery}`,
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
emitProgress(emitter ?? null, { phase: 'done', message: 'done' } as any);
if (emitter && !emitter.isDestroyed()) {
  try {
    emitter.send(IPC_EVENTS.RESEARCH_SOURCES, { sources, toolTrail });
  } catch {}
}
```

Add the import at the top:
```ts
import type { SourceReference, ToolTrailEntry } from '../../../shared/types';
```

**Step 5: Accumulate search sources in tool-loop.ts**

In `src/main/llm/tool-loop.ts`, add a source accumulator to the ToolLoop class (near line 404):

```ts
private searchSources: SourceReference[] = [];
```

Add the import:
```ts
import type { SourceReference, SearchSourcesEvent } from '../../shared/types';
```

Then, in the tool result processing section (around line 1605-1631), after a `browser_search` tool completes successfully, extract URLs from the result text:

```ts
// After the result is obtained for browser_search, extract source URLs
if (toolCall.name === 'browser_search' && resultContent) {
  const urlPattern = /^\s*(?:https?:\/\/\S+)\s*$/gm;
  const titleUrlPattern = /^\d+\.\s+(.+?)\n\s+(https?:\/\/\S+)/gm;
  let match;
  while ((match = titleUrlPattern.exec(resultContent)) !== null) {
    const title = match[1].trim();
    const url = match[2].trim();
    let domain = '';
    try { domain = new URL(url).hostname.replace('www.', ''); } catch {}
    this.searchSources.push({ url, title, domain });
  }
}
```

Then, at the end of the `run()` method (when emitting `TOOL_LOOP_COMPLETE`), also emit search sources if any were collected:

```ts
// After emitting TOOL_LOOP_COMPLETE:
if (this.searchSources.length > 0 && !this.emitter.isDestroyed()) {
  try {
    this.emitter.send(IPC_EVENTS.SEARCH_SOURCES, { sources: this.searchSources } as SearchSourcesEvent);
  } catch {}
}
```

**Step 6: Type check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 7: Commit**

```bash
git add src/shared/types.ts src/shared/ipc-channels.ts src/main/preload.ts src/main/llm/agents/research-agent.ts src/main/llm/tool-loop.ts
git commit -m "feat: emit structured source metadata via IPC events (RESEARCH_SOURCES + SEARCH_SOURCES)"
```

---

### Task 6: Persistent Research Trail in Renderer

**Files:**
- Modify: `src/renderer/modules/enhanced-activity-feed.ts` (preserve trail on complete)
- Modify: `src/renderer/modules/chat.ts` (render sources section)
- Modify: `src/renderer/styles.css` (trail + sources styles)

**Step 1: Define semantic filter for meaningful tool calls**

In `src/renderer/modules/enhanced-activity-feed.ts`, add near the top (after imports):

```ts
/** Tool names that represent meaningful research steps (shown in trail) */
const TRAIL_WORTHY_TOOLS = new Set([
  'browser_search', 'browser_search_rich', 'browser_news', 'browser_shopping',
  'browser_navigate', 'browser_batch', 'browser_extract',
  'deep_research', 'create_document',
  'shell_exec', // only when it's wget/curl/yt-dlp
]);

/** Tool names to always exclude from trail (internal plumbing) */
const TRAIL_EXCLUDED_TOOLS = new Set([
  'browser_read_tabs', 'cache_read', 'browser_observe', 'browser_screenshot',
  'browser_read_page', 'sequential_thinking', 'vault_search', 'vault_ingest',
  'directory_tree', 'browser_press_key',
]);

function isTrailWorthy(toolName: string): boolean {
  if (TRAIL_EXCLUDED_TOOLS.has(toolName)) return false;
  return TRAIL_WORTHY_TOOLS.has(toolName);
}
```

**Step 2: Modify complete() to preserve trail instead of just finalizing**

In `EnhancedActivityFeed.complete()` (line 707), after the existing logic, add trail generation:

```ts
// At the end of complete(), after cancelEl is hidden (line 734):

// Build a static research trail from the recorded steps
const trailSteps = Array.from(this.steps.values())
  .filter(step => isTrailWorthy(step.toolName) && step.status === 'success')
  .map(step => {
    const args = step.args || {};
    let label = step.toolName;
    if (step.toolName === 'browser_search' || step.toolName === 'browser_search_rich') {
      label = `Searched: "${args.query || ''}"`;
    } else if (step.toolName === 'browser_navigate') {
      label = `Read: ${args.url || ''}`;
    } else if (step.toolName === 'browser_batch') {
      const ops = Array.isArray(args.operations) ? args.operations.length : '?';
      label = `Batch: ${ops} pages`;
    } else if (step.toolName === 'deep_research') {
      label = `Deep research: "${args.topic || ''}"`;
    } else if (step.toolName === 'browser_news') {
      label = `News: "${args.query || ''}"`;
    } else if (step.toolName === 'create_document') {
      label = `Created: ${args.filename || 'document'}`;
    }
    return { label, duration: step.duration };
  });

if (trailSteps.length > 0) {
  // Store trail data as a data attribute on the container for chat.ts to pick up
  this.container.setAttribute('data-trail', JSON.stringify(trailSteps));
  this.container.setAttribute('data-trail-count', String(trailSteps.length));
}
```

Also add `args` and `duration` to the step tracking. In the `addStep()` method, store the args:

```ts
// In the steps Map value (around line 395-415), ensure args are stored:
// Modify the step entry to include args:
this.steps.set(toolId, {
  el: stepRow,
  toolName,
  status: 'running',
  args,           // ADD THIS
  duration: 0,    // ADD THIS
});
```

And in `updateStep()`, store the duration:

```ts
// Around line 445, after updating duration display:
const step = this.steps.get(toolId);
if (step) step.duration = duration;
```

**Step 3: Render sources section in chat.ts**

In `src/renderer/modules/chat.ts`, add a function to render the sources section, and wire up the IPC listeners. Add near the message rendering functions:

```ts
import type { SourceReference, ResearchSourcesEvent, SearchSourcesEvent } from '../../shared/types';

let pendingSources: SourceReference[] = [];

function renderSourcesSection(container: HTMLElement, sources: SourceReference[]): void {
  if (sources.length === 0) return;

  // Deduplicate by URL
  const seen = new Set<string>();
  const deduped = sources.filter(s => {
    if (seen.has(s.url)) return false;
    seen.add(s.url);
    return true;
  });

  const details = document.createElement('details');
  details.className = 'sources-section';

  const summary = document.createElement('summary');
  summary.className = 'sources-header';
  summary.textContent = `${deduped.length} sources consulted`;
  details.appendChild(summary);

  const list = document.createElement('div');
  list.className = 'sources-list';

  for (const source of deduped) {
    const item = document.createElement('a');
    item.className = 'source-item';
    item.href = source.url;
    item.target = '_blank';
    item.rel = 'noreferrer';

    const favicon = document.createElement('img');
    favicon.className = 'source-favicon';
    favicon.src = `https://www.google.com/s2/favicons?domain=${source.domain}&sz=16`;
    favicon.alt = '';
    favicon.width = 16;
    favicon.height = 16;

    const text = document.createElement('span');
    text.className = 'source-text';
    text.textContent = source.title || source.domain;

    const domain = document.createElement('span');
    domain.className = 'source-domain';
    domain.textContent = source.domain;

    item.appendChild(favicon);
    item.appendChild(text);
    item.appendChild(domain);
    if (source.date) {
      const date = document.createElement('span');
      date.className = 'source-date';
      date.textContent = source.date;
      item.appendChild(date);
    }

    list.appendChild(item);
  }

  details.appendChild(list);
  container.appendChild(details);
}

// Wire up IPC listeners for source metadata
function initSourceListeners(): void {
  if (window.api.onResearchSources) {
    window.api.onResearchSources((payload: ResearchSourcesEvent) => {
      pendingSources = payload.sources;
    });
  }
  if (window.api.onSearchSources) {
    window.api.onSearchSources((payload: SearchSourcesEvent) => {
      pendingSources = payload.sources;
    });
  }
}
```

Call `initSourceListeners()` from the chat module's init function.

Then, in the assistant message rendering code (around line 404-410), after the message is appended, add the sources section:

```ts
// After: elements.outputEl.appendChild(wrapper);
if (pendingSources.length > 0) {
  renderSourcesSection(wrapper, pendingSources);
  pendingSources = [];
}
```

**Step 4: Add CSS styles**

In `src/renderer/styles.css`, add:

```css
/* ===== Sources Section ===== */
.sources-section {
  margin-top: 12px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
  overflow: hidden;
}

.sources-header {
  padding: 8px 12px;
  font-size: 12px;
  color: var(--text-secondary, #8b8b8b);
  cursor: pointer;
  user-select: none;
  background: rgba(255, 255, 255, 0.02);
}

.sources-header:hover {
  background: rgba(255, 255, 255, 0.04);
}

.sources-list {
  padding: 4px 8px 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.source-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  text-decoration: none;
  color: var(--text-primary, #e0e0e0);
  font-size: 12px;
  transition: background 0.15s;
}

.source-item:hover {
  background: rgba(255, 255, 255, 0.06);
}

.source-favicon {
  flex-shrink: 0;
  border-radius: 2px;
}

.source-text {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.source-domain {
  color: var(--text-secondary, #8b8b8b);
  font-size: 11px;
  flex-shrink: 0;
}

.source-date {
  color: var(--text-secondary, #8b8b8b);
  font-size: 10px;
  flex-shrink: 0;
}
```

**Step 5: Type check + visual verify**

Run: `npx tsc -p tsconfig.main.json --noEmit && npx vite build --logLevel error`
Expected: No errors

**Step 6: Commit**

```bash
git add src/renderer/modules/enhanced-activity-feed.ts src/renderer/modules/chat.ts src/renderer/styles.css
git commit -m "feat: persistent research trail and collapsible sources section in chat UI"
```

---

### Task 7: Enterprise Table Styling

**Files:**
- Modify: `src/renderer/modules/markdown.ts` (add table parsing)
- Modify: `src/renderer/styles.css` (table styles)

**Step 1: Add table support to markdown renderer**

In `src/renderer/modules/markdown.ts`, the current renderer converts markdown tables to plain text. Add table detection and HTML table generation.

After the basic markdown transforms (line 113), add table parsing:

```ts
// After: .replace(/\n/g, '<br>');

// Parse markdown tables: | col1 | col2 | → <table>
html = parseMarkdownTables(html);
```

Add the `parseMarkdownTables` function:

```ts
function parseMarkdownTables(html: string): string {
  // Match table blocks: lines starting with | that include at least one |---|
  const tableRegex = /(?:^|\n)((?:\|[^\n]+\|\s*\n)+)/g;

  return html.replace(tableRegex, (match, tableBlock: string) => {
    const lines = tableBlock.trim().split(/\n|<br>/);
    if (lines.length < 2) return match;

    // Check for separator row (|---|---|)
    const sepIndex = lines.findIndex((line: string) => /^\|[\s\-:|]+\|$/.test(line.trim()));
    if (sepIndex < 0) return match;

    const headerLines = lines.slice(0, sepIndex);
    const bodyLines = lines.slice(sepIndex + 1);

    const parseCells = (line: string): string[] =>
      line.split('|').slice(1, -1).map((c: string) => c.trim());

    let table = '<div class="table-container"><table class="enterprise-table">';

    // Header
    if (headerLines.length > 0) {
      table += '<thead>';
      for (const headerLine of headerLines) {
        const cells = parseCells(headerLine);
        table += '<tr>' + cells.map((c: string) => `<th>${c}</th>`).join('') + '</tr>';
      }
      table += '</thead>';
    }

    // Body
    if (bodyLines.length > 0) {
      table += '<tbody>';
      for (const bodyLine of bodyLines) {
        if (!bodyLine.trim() || !bodyLine.includes('|')) continue;
        const cells = parseCells(bodyLine);
        table += '<tr>' + cells.map((c: string) => `<td>${c}</td>`).join('') + '</tr>';
      }
      table += '</tbody>';
    }

    table += '</table></div>';
    return '\n' + table + '\n';
  });
}
```

**Step 2: Update DOMPurify allowed tags**

In `sanitizeHtml()` (line 138-143), add table tags:

```ts
ALLOWED_TAGS: ['strong', 'em', 'code', 'p', 'br', 'h1', 'h2', 'h3', 'li', 'a', 'span', 'div',
  'table', 'thead', 'tbody', 'tr', 'th', 'td'],
```

**Step 3: Add enterprise table CSS**

In `src/renderer/styles.css`, add:

```css
/* ===== Enterprise Tables ===== */
.table-container {
  overflow-x: auto;
  margin: 12px 0;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.enterprise-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  line-height: 1.5;
}

.enterprise-table thead {
  position: sticky;
  top: 0;
  z-index: 1;
}

.enterprise-table th {
  background: rgba(255, 255, 255, 0.06);
  padding: 10px 14px;
  text-align: left;
  font-weight: 600;
  color: var(--text-primary, #e0e0e0);
  border-bottom: 2px solid rgba(255, 255, 255, 0.1);
  white-space: nowrap;
}

.enterprise-table td {
  padding: 8px 14px;
  color: var(--text-primary, #e0e0e0);
  border-bottom: 1px solid rgba(255, 255, 255, 0.04);
}

.enterprise-table tbody tr:nth-child(even) {
  background: rgba(255, 255, 255, 0.015);
}

.enterprise-table tbody tr:hover {
  background: rgba(255, 255, 255, 0.05);
}

/* First column emphasis */
.enterprise-table td:first-child {
  font-weight: 500;
}
```

**Step 4: Type check + build**

Run: `npx tsc -p tsconfig.main.json --noEmit && npx vite build --logLevel error`
Expected: No errors

**Step 5: Commit**

```bash
git add src/renderer/modules/markdown.ts src/renderer/styles.css
git commit -m "feat: enterprise table styling with markdown table parsing, sticky headers, and alternating rows"
```

---

### Task 8: Source Citation Rendering (Supplemental)

**Files:**
- Modify: `src/renderer/modules/markdown.ts` (detect [Source: url] patterns)

**Step 1: Add [Source: url] pattern detection**

In `src/renderer/modules/markdown.ts`, in the `renderMarkdown()` function, add after the link restoration step (line 126):

```ts
// Convert [Source: url] citations to clickable source links
html = html.replace(
  /\[Source:\s*(https?:\/\/[^\]\s]+)\]/gi,
  (_match: string, url: string) => {
    let domain = '';
    try { domain = new URL(url).hostname.replace('www.', ''); } catch { domain = url; }
    return `<a href="${escapeHtml(url)}" class="source-citation" target="_blank" rel="noreferrer" title="${escapeHtml(url)}">[${escapeHtml(domain)}]</a>`;
  }
);
```

**Step 2: Add CSS for source citations**

In `src/renderer/styles.css`:

```css
/* ===== Inline Source Citations ===== */
.source-citation {
  font-size: 11px;
  color: var(--accent, #2dd4bf);
  opacity: 0.7;
  text-decoration: none;
  transition: opacity 0.15s;
}

.source-citation:hover {
  opacity: 1;
  text-decoration: underline;
}
```

**Step 3: Add 'source-citation' class to DOMPurify allowed attrs if needed**

The class attribute is already allowed in sanitizeHtml. No change needed.

**Step 4: Build check**

Run: `npx vite build --logLevel error`
Expected: No errors

**Step 5: Commit**

```bash
git add src/renderer/modules/markdown.ts src/renderer/styles.css
git commit -m "feat: render [Source: url] citations as clickable inline links"
```

---

### Task 9: Final Integration Test + Type Check

**Step 1: Run all tests**

Run: `npx vitest run`
Expected: All tests pass

**Step 2: Full type check (both processes)**

Run: `npx tsc -p tsconfig.main.json --noEmit && npx vite build --logLevel error`
Expected: No errors

**Step 3: Manual smoke test**

1. Start the app: `npm run dev`
2. Type: "what is the best LLM for coding in 2026"
3. Verify:
   - Query routes to `deep_research` (check console for archetype log)
   - Response includes `[Source: url]` citations (rendered as clickable links)
   - Sources section appears below response (collapsible, with favicons)
   - Tables render with enterprise styling (alternating rows, sticky headers)
   - No fabricated model names or statistics
   - Activity trail preserved (if deep_research ran)
4. Type: "what's the weather in NYC" (simple factual lookup)
5. Verify: Routes to `browser_search`, not `deep_research`

**Step 4: Commit any fixes**

```bash
git add -A
git commit -m "fix: integration fixes from smoke testing"
```
