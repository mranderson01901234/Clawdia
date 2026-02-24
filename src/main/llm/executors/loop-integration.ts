/**
 * Extracted executor integration logic from ToolLoop.
 *
 * Two entry points:
 *   tryRegisteredExecutor()   – matches against LlmExecutorRegistry specs
 *   trySimpleBrowserExecutor() – deterministic navigate+read fast path
 *
 * Both receive an ExecutorContext that bundles all ToolLoop dependencies
 * they need, keeping the ToolLoop class methods as thin wrappers.
 */
import { randomUUID } from 'crypto';
import type { LLMClient } from '../client';
import type { ModelLimits } from '../../../shared/models';
import type { classifyEnriched } from '../intent-router';
import {
  llmExecutorRegistry,
  resolveExecutorTemplate,
} from '../executor-registry';
import { getActiveTabUrl } from '../../browser/manager';
import { createLogger } from '../../logger';

const log = createLogger('executor-integration');

// ─── Constants (moved from tool-loop.ts) ─────────────────────────────────────

const SIMPLE_BROWSER_EXECUTOR_MIN_SCORE = 0.75;
const SIMPLE_BROWSER_READ_INTENT_RE = /\b(navigate|go to|open|visit|check|read|summarize|extract|inbox|email|unread|messages?)\b/i;
const SIMPLE_BROWSER_INTERACTIVE_RE = /\b(click|type|fill|submit|post|tweet|reply|send|scroll|drag|drop)\b/i;
const SIMPLE_MAIL_INTENT_RE = /\b(gmail|google mail|yahoo mail|yahoo|outlook|hotmail|live mail|inbox|email)\b/i;

// ─── ExecutorContext ─────────────────────────────────────────────────────────

/** Minimal contract from ToolLoop that the executor functions depend on. */
export interface ExecutorContext {
  client: LLMClient;
  limits: ModelLimits;

  /** Mutable reference — functions may set `executorId` on it. */
  runTraceMeta: { executorId?: string } | null;

  /** Accumulated token counters — functions increment these. */
  tokenCounters: {
    freshInput: number;
    cachedInput: number;
    output: number;
  };

  // ---- delegated ToolLoop methods ----
  setCurrentPhase(phase: 'api-calling' | 'tools-running' | 'synthesizing'): void;
  emitThinking(thought: string): void;
  runToolTask(task: { toolCall: { id: string; name: string; input: Record<string, unknown> }; skip?: string }): Promise<{ id: string; content: string }>;
  stopHeartbeat(): void;
  emitToolActivitySummary(responseText: string): void;
  emitToolLoopComplete(totalTools: number, totalDuration: number, failures: number): void;
}

// ─── Enriched type alias ─────────────────────────────────────────────────────

type Enriched = ReturnType<typeof classifyEnriched>;

// ─── tryRegisteredExecutor ───────────────────────────────────────────────────

/**
 * Attempt to match the user message against a registered executor spec
 * and run its steps deterministically, bypassing the LLM loop.
 *
 * Returns the final response text on success, or `null` to fall through
 * to the next executor / LLM loop.
 */
export async function tryRegisteredExecutor(
  ctx: ExecutorContext,
  userMessage: string,
  enriched: Enriched,
  totalStart: number,
): Promise<string | null> {
  await llmExecutorRegistry.ensureLoaded();
  const currentUrl = getActiveTabUrl() || undefined;
  const matchInput = {
    userMessage,
    archetype: enriched.strategy.archetype,
    toolClass: enriched.toolClass,
    score: enriched.strategy.score,
    currentUrl,
    extractedUrl: enriched.strategy.extractedParams.url,
  };

  const spec = llmExecutorRegistry.match(matchInput);
  if (!spec) return null;

  const mode = llmExecutorRegistry.getMode();
  if (mode === 'shadow') {
    log.info(`[ExecutorRegistry] Shadow match ${spec.id} — not executing`);
    return null;
  }
  if (mode !== 'live') return null;

  if (ctx.runTraceMeta) ctx.runTraceMeta.executorId = spec.id;
  log.info(`[ExecutorRegistry] Executing ${spec.id} (${spec.steps.length} steps)`);

  const vars = llmExecutorRegistry.buildTemplateVars(matchInput);
  const requiresTargetUrl = spec.steps.some((step) =>
    JSON.stringify(step.inputTemplate).includes('{{target_url}}')
  );
  if (requiresTargetUrl && !vars.target_url) {
    log.warn(`[ExecutorRegistry] ${spec.id} requires target_url but none was inferred`);
    return null;
  }
  const requiresTargetPath = spec.steps.some((step) =>
    JSON.stringify(step.inputTemplate).includes('{{target_path}}')
  );
  if (requiresTargetPath && !vars.target_path) {
    log.warn(`[ExecutorRegistry] ${spec.id} requires target_path but none was inferred`);
    return null;
  }

  const outputs: string[] = [];
  let executedTools = 0;

  for (const step of spec.steps) {
    const resolvedInput = resolveExecutorTemplate(step.inputTemplate, vars);
    ctx.setCurrentPhase('tools-running');
    ctx.emitThinking(`Running ${step.toolName}...`);
    const result = await ctx.runToolTask({
      toolCall: {
        id: randomUUID(),
        name: step.toolName,
        input: resolvedInput,
      },
    });
    executedTools += 1;
    outputs.push(`${step.toolName}:\n${result.content}`);
    if (/^Error:/i.test(result.content) || /No active page/i.test(result.content)) {
      log.warn(`[ExecutorRegistry] ${spec.id} step failed (${step.toolName}); falling back to LLM loop`);
      return null;
    }
  }

  let finalText = outputs.join('\n\n').slice(0, 1800);
  if (spec.postProcess.summarizeWithLlm) {
    ctx.setCurrentPhase('synthesizing');
    ctx.emitThinking('Summarizing...');
    try {
      const completed = await ctx.client.complete(
        [{
          role: 'user',
          content:
            `User request:\n${userMessage}\n\n` +
            `Executor results:\n${outputs.join('\n\n')}\n\n` +
            'Write the final response to the user. Be concise, specific, and action-oriented.',
        }],
        {
          model: ctx.client.getModel(),
          maxTokens: Math.min(spec.postProcess.maxTokens || 900, ctx.limits.forceFinalMaxTokens),
        }
      );
      finalText = (completed.text || '').trim() || finalText;
      ctx.tokenCounters.freshInput += completed.usage?.inputTokens || 0;
      ctx.tokenCounters.cachedInput += (completed.usage?.cacheReadInputTokens || 0) + (completed.usage?.cacheCreationInputTokens || 0);
      ctx.tokenCounters.output += completed.usage?.outputTokens || 0;
    } catch (err: any) {
      log.warn(`[ExecutorRegistry] ${spec.id} synthesis failed: ${err?.message || err}`);
    }
  }

  ctx.stopHeartbeat();
  ctx.emitThinking('');
  ctx.emitToolActivitySummary(finalText);
  const totalMs = performance.now() - totalStart;
  ctx.emitToolLoopComplete(executedTools, totalMs, 0);
  return finalText;
}

// ─── trySimpleBrowserExecutor ────────────────────────────────────────────────

/**
 * Deterministic navigate+read path for simple browser tasks
 * (high-confidence page-read or mail-inbox archetype).
 *
 * Returns the final response text on success, or `null` to fall through.
 */
export async function trySimpleBrowserExecutor(
  ctx: ExecutorContext,
  userMessage: string,
  enriched: Enriched,
  totalStart: number,
): Promise<string | null> {
  if (!shouldUseSimpleBrowserExecutor(enriched, userMessage)) return null;
  if (ctx.runTraceMeta) ctx.runTraceMeta.executorId = 'deterministic-simple-browser';

  const currentUrl = getActiveTabUrl() || undefined;
  const targetUrl = inferSimpleExecutorUrl(
    userMessage,
    enriched.strategy.extractedParams.url,
    currentUrl,
  );
  if (!targetUrl && !currentUrl) return null;

  log.info(`[DeterministicExecutor] simple-browser (archetype=${enriched.strategy.archetype}, score=${enriched.strategy.score.toFixed(2)}) target=${targetUrl || currentUrl || '-'}`);
  const stepOutputs: string[] = [];
  let executedTools = 0;

  if (targetUrl) {
    ctx.setCurrentPhase('tools-running');
    ctx.emitThinking('Opening page...');
    const navResult = await ctx.runToolTask({
      toolCall: {
        id: randomUUID(),
        name: 'browser_navigate',
        input: { url: targetUrl },
      },
    });
    executedTools += 1;
    stepOutputs.push(`browser_navigate:\n${navResult.content}`);
    if (/^Error:/i.test(navResult.content) || /No active page/i.test(navResult.content)) {
      log.warn('[DeterministicExecutor] navigate failed; falling back to LLM loop');
      return null;
    }
  }

  ctx.setCurrentPhase('tools-running');
  ctx.emitThinking('Reading page...');
  const readResult = await ctx.runToolTask({
    toolCall: {
      id: randomUUID(),
      name: 'browser_read_page',
      input: {},
    },
  });
  executedTools += 1;
  stepOutputs.push(`browser_read_page:\n${readResult.content}`);
  if (/^Error:/i.test(readResult.content) || /No active page/i.test(readResult.content)) {
    log.warn('[DeterministicExecutor] read failed; falling back to LLM loop');
    return null;
  }

  ctx.setCurrentPhase('synthesizing');
  ctx.emitThinking('Summarizing...');
  const synthesisPrompt =
    `User request:\n${userMessage}\n\n` +
    `Deterministic browser executor results:\n${stepOutputs.join('\n\n')}\n\n` +
    'Write the final response to the user. Be concise and specific. If inbox/email status is visible, report it clearly.';

  let finalText = '';
  try {
    const completed = await ctx.client.complete(
      [{ role: 'user', content: synthesisPrompt }],
      {
        model: ctx.client.getModel(),
        maxTokens: Math.min(1024, ctx.limits.forceFinalMaxTokens),
      }
    );
    finalText = (completed.text || '').trim();
    ctx.tokenCounters.freshInput += completed.usage?.inputTokens || 0;
    ctx.tokenCounters.cachedInput += (completed.usage?.cacheReadInputTokens || 0) + (completed.usage?.cacheCreationInputTokens || 0);
    ctx.tokenCounters.output += completed.usage?.outputTokens || 0;
  } catch (err: any) {
    log.warn(`[DeterministicExecutor] synthesis failed: ${err?.message || err}`);
  }

  if (!finalText) {
    finalText = `Completed browser check.\n\n${readResult.content.slice(0, 1800)}`;
  }

  ctx.stopHeartbeat();
  ctx.emitThinking('');
  ctx.emitToolActivitySummary(finalText);
  const totalMs = performance.now() - totalStart;
  ctx.emitToolLoopComplete(executedTools, totalMs, 0);
  return finalText;
}

// ─── Helper functions (moved from tool-loop.ts) ─────────────────────────────

export function shouldUseSimpleBrowserExecutor(
  enriched: Enriched,
  userMessage: string,
): boolean {
  if (enriched.intent !== 'tools') return false;
  if (enriched.toolClass === 'local') return false;
  const isDirectMailIntent = SIMPLE_MAIL_INTENT_RE.test(userMessage);
  if (enriched.strategy.archetype !== 'page-read' && !isDirectMailIntent) return false;
  if (enriched.strategy.score < SIMPLE_BROWSER_EXECUTOR_MIN_SCORE && !isDirectMailIntent) return false;
  if (!SIMPLE_BROWSER_READ_INTENT_RE.test(userMessage)) return false;
  if (SIMPLE_BROWSER_INTERACTIVE_RE.test(userMessage)) return false;
  return true;
}

export function inferSimpleExecutorUrl(
  userMessage: string,
  extractedUrl?: string,
  currentUrl?: string,
): string | null {
  const lower = userMessage.toLowerCase();
  // Mail intents must win over a generic extracted host like google.com.
  if (/\b(yahoo|yahoo mail)\b/.test(lower)) return 'https://mail.yahoo.com';
  if (/\b(gmail|google mail)\b/.test(lower)) return 'https://mail.google.com';
  if (/\b(outlook|hotmail|live mail)\b/.test(lower)) return 'https://outlook.live.com/mail';

  if (extractedUrl && /^https?:\/\//i.test(extractedUrl)) return extractedUrl;

  const domainMatch = userMessage.match(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/i);
  if (domainMatch) return `https://${domainMatch[0]}`;
  if (currentUrl) return currentUrl;
  return null;
}
