import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import { homedir } from 'os';
import * as path from 'path';
import { createLogger } from '../logger';
import { store } from '../store';
import type { ToolClass } from './intent-router';
import type { ArchetypeId } from './task-archetype';

const log = createLogger('executor-registry');

const REGISTRY_FILE = path.join(homedir(), '.config', 'clawdia', 'llm-executors.v1.json');
const MAX_TRACES = 300;
const AUTO_PROMOTE_MIN_RUNS = 2;
const AUTO_PROMOTE_MIN_SUCCESS_RATE = 0.95;
const AUTO_PROMOTE_MIN_TOKEN_SAVINGS = 1200;
const AUTO_PROMOTE_MAX_STEPS = 4;
const EXECUTOR_DEMOTE_MIN_RECENT_RUNS = 5;
const EXECUTOR_DEMOTE_SUCCESS_RATE = 0.55;
const EXECUTOR_DEMOTE_WINDOW = 12;

const SAFE_PROMOTION_TOOLS = new Set([
  'browser_navigate',
  'browser_read_page',
  'browser_read_tabs',
  'browser_extract',
  'browser_tab',
  'cache_read',
  'directory_tree',
  'file_read',
  'process_manager',
]);
const LOCAL_PROMOTION_TOOL_NAMES = new Set([
  'directory_tree',
  'file_read',
  'process_manager',
  'cache_read',
]);

export type ExecutorMode = 'off' | 'shadow' | 'live';

export interface ExecutorStepSpec {
  toolName: string;
  inputTemplate: Record<string, unknown>;
}

export interface ExecutorMatcher {
  archetypes?: ArchetypeId[];
  toolClass?: ToolClass;
  includeRegex?: string;
  excludeRegex?: string;
  domains?: string[];
  minScore?: number;
}

export interface ExecutorSpec {
  id: string;
  name: string;
  source: 'built-in' | 'auto' | 'manual';
  enabled: boolean;
  priority: number;
  matcher: ExecutorMatcher;
  steps: ExecutorStepSpec[];
  postProcess: {
    summarizeWithLlm: boolean;
    maxTokens: number;
  };
  stats?: {
    promotedFromRuns: number;
    successRateAtPromotion: number;
    avgFreshInputTokens: number;
    demotedAt?: number;
    demoteReason?: string;
  };
  runtime?: {
    runs: number;
    successRate: number;
    avgDurationMs: number;
    avgFreshInputTokens: number;
    totalSavedFreshTokens: number;
    totalSavedMs: number;
  };
}

export interface ExecutorTraceStep {
  name: string;
  input: Record<string, unknown>;
  status: 'success' | 'warning' | 'error' | 'skipped';
  durationMs: number;
}

export interface ExecutorTrace {
  ts: number;
  userMessage: string;
  archetype: ArchetypeId;
  toolClass: ToolClass;
  score: number;
  provider: string;
  model: string;
  durationMs: number;
  success: boolean;
  executorId?: string;
  tokens: {
    inputFresh: number;
    inputCached: number;
    output: number;
  };
  steps: ExecutorTraceStep[];
}

export interface ExecutorMatchInput {
  userMessage: string;
  archetype: ArchetypeId;
  toolClass: ToolClass;
  score: number;
  currentUrl?: string;
  extractedUrl?: string;
}

interface PromotionBucket {
  key: string;
  runs: number;
  successes: number;
  totalFreshInputTokens: number;
  sampleTrace: ExecutorTrace;
}

export interface ExecutorCandidate {
  key: string;
  keys: string[];
  label: string;
  runs: number;
  successRate: number;
  avgFreshInputTokens: number;
  traceArchetype: ArchetypeId;
  traceToolClass: ToolClass;
  traceDomain: string | null;
  traceDomains?: string[];
  traceSequence: string[];
  canPromote: boolean;
}

export interface ExecutorRegistryOverview {
  mode: ExecutorMode;
  specs: ExecutorSpec[];
  recentTraces: ExecutorTrace[];
  candidates: ExecutorCandidate[];
  savings: {
    totalSavedFreshTokens: number;
    totalSavedMs: number;
    totalExecutorRuns: number;
  };
}

function normalizeDomain(urlOrHost: string | undefined): string | null {
  if (!urlOrHost) return null;
  try {
    const candidate = /^https?:\/\//i.test(urlOrHost) ? urlOrHost : `https://${urlOrHost}`;
    return new URL(candidate).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return null;
  }
}

function inferTraceDomain(trace: ExecutorTrace): string | null {
  for (const step of trace.steps) {
    const raw = step.input?.url;
    if (typeof raw === 'string') {
      const host = normalizeDomain(raw);
      if (host) return host;
    }
  }
  return null;
}

function makePromotionKey(trace: ExecutorTrace): string {
  const domain = inferTraceDomain(trace) || '_';
  const seq = trace.steps.map((s) => s.name).join('>');
  return `${trace.archetype}|${trace.toolClass}|${domain}|${seq}`;
}

function minTokenSavingsForToolClass(toolClass: ToolClass): number {
  if (toolClass === 'local') return 150;
  return AUTO_PROMOTE_MIN_TOKEN_SAVINGS;
}

function minRunsForTrace(trace: ExecutorTrace): number {
  const allLocal = trace.steps.length > 0 && trace.steps.every((s) => LOCAL_PROMOTION_TOOL_NAMES.has(s.name));
  if (trace.toolClass === 'local' || allLocal) return 1;
  return AUTO_PROMOTE_MIN_RUNS;
}

function unquote(input: string): string {
  return input.replace(/^['"]|['"]$/g, '');
}

function extractPathFromListShellCommand(command: string): string | null {
  const cmd = command.trim();
  const findMatch = cmd.match(/^find\s+([^\s]+)\s+/i);
  if (findMatch?.[1]) return unquote(findMatch[1]);

  const listMatch = cmd.match(/^(ls|tree)\b/i);
  if (!listMatch) return null;
  const tokens = cmd.split(/\s+/).slice(1).filter((t) => t && !t.startsWith('-'));
  if (tokens.length === 0) return homedir();
  return unquote(tokens[tokens.length - 1]);
}

function normalizePromotableStep(step: ExecutorTraceStep): ExecutorTraceStep | null {
  if (SAFE_PROMOTION_TOOLS.has(step.name)) return step;
  if (step.name !== 'shell_exec') return null;
  const rawCmd = step.input?.command;
  if (typeof rawCmd !== 'string') return null;
  const normalized = rawCmd.trim().replace(/\s+/g, ' ');
  const readOnlyListCmd = /^(ls|tree|find)\b/i.test(normalized);
  if (!readOnlyListCmd) return null;
  const target = extractPathFromListShellCommand(normalized) || '{{target_path}}';
  return {
    ...step,
    name: 'directory_tree',
    input: {
      path: target,
      depth: 2,
      show_hidden: false,
    },
  };
}

function extractPromotableTrace(trace: ExecutorTrace): ExecutorTrace | null {
  const steps = trace.steps
    .map(normalizePromotableStep)
    .filter((s): s is ExecutorTraceStep => Boolean(s));
  if (steps.length < 1 || steps.length > AUTO_PROMOTE_MAX_STEPS) return null;
  return {
    ...trace,
    steps,
  };
}

function deriveCandidateLabel(trace: ExecutorTrace): string {
  const sequence = trace.steps.map((s) => s.name);
  if (sequence.every((s) => s === 'directory_tree' || s === 'file_read')) {
    return 'Local directory listing';
  }
  if (sequence.includes('browser_navigate') && sequence.includes('browser_read_page')) {
    return 'Navigate and read page';
  }
  if (trace.archetype === 'unknown') return 'General candidate';
  return `${trace.archetype} candidate`;
}

function normalizeCandidateToolClass(candidate: ExecutorCandidate): ToolClass {
  if (candidate.traceToolClass && candidate.traceToolClass !== 'all') return candidate.traceToolClass;
  const hasBrowser = candidate.traceSequence.some((s) => s.startsWith('browser_'));
  const hasLocal = candidate.traceSequence.some((s) => LOCAL_PROMOTION_TOOL_NAMES.has(s));
  if (hasBrowser && !hasLocal) return 'browser';
  if (!hasBrowser && hasLocal) return 'local';
  return candidate.traceToolClass;
}

function dedupeCandidates(candidates: ExecutorCandidate[]): ExecutorCandidate[] {
  const grouped = new Map<string, ExecutorCandidate>();
  for (const candidate of candidates) {
    const normalizedClass = normalizeCandidateToolClass(candidate);
    const sequenceKey = candidate.traceSequence.join('>');
    const dedupeKey = `${candidate.label}|${normalizedClass}|${sequenceKey}`;
    const existing = grouped.get(dedupeKey);
    if (!existing) {
      grouped.set(dedupeKey, {
        ...candidate,
        traceToolClass: normalizedClass,
        keys: [...candidate.keys],
        traceDomains: candidate.traceDomain ? [candidate.traceDomain] : [],
      });
      continue;
    }

    const prevRuns = existing.runs;
    const nextRuns = candidate.runs;
    const totalRuns = prevRuns + nextRuns;
    const prevSuccesses = existing.successRate * prevRuns;
    const nextSuccesses = candidate.successRate * nextRuns;
    const prevFresh = existing.avgFreshInputTokens * prevRuns;
    const nextFresh = candidate.avgFreshInputTokens * nextRuns;

    existing.runs = totalRuns;
    existing.successRate = totalRuns > 0 ? (prevSuccesses + nextSuccesses) / totalRuns : 0;
    existing.avgFreshInputTokens = totalRuns > 0 ? Math.round((prevFresh + nextFresh) / totalRuns) : 0;
    existing.canPromote = existing.canPromote || candidate.canPromote;
    existing.keys = Array.from(new Set([...existing.keys, ...candidate.keys]));
    const mergedDomains = new Set([
      ...(existing.traceDomains || []),
      ...(candidate.traceDomain ? [candidate.traceDomain] : []),
    ]);
    existing.traceDomains = Array.from(mergedDomains).sort();
    if (existing.traceArchetype === 'unknown' && candidate.traceArchetype !== 'unknown') {
      existing.traceArchetype = candidate.traceArchetype;
    }
  }
  return Array.from(grouped.values())
    .sort((a, b) => b.runs - a.runs || b.avgFreshInputTokens - a.avgFreshInputTokens);
}

function hasExcessiveConsecutiveRepeats(sequence: string[], maxConsecutive: number = 2): boolean {
  if (sequence.length === 0) return false;
  let run = 1;
  for (let i = 1; i < sequence.length; i += 1) {
    if (sequence[i] === sequence[i - 1]) {
      run += 1;
      if (run > maxConsecutive) return true;
    } else {
      run = 1;
    }
  }
  return false;
}

function isNoisyCandidateSequence(sequence: string[]): boolean {
  if (sequence.length === 0) return true;
  if (hasExcessiveConsecutiveRepeats(sequence, 2)) return true;
  return false;
}

function isSpecEquivalentToTrace(spec: ExecutorSpec, trace: ExecutorTrace): boolean {
  const archetype = spec.matcher.archetypes?.[0];
  if (archetype && archetype !== trace.archetype) return false;
  if (spec.matcher.toolClass && spec.matcher.toolClass !== trace.toolClass) return false;
  const specSeq = spec.steps.map((s) => s.toolName).join('>');
  const traceSeq = trace.steps.map((s) => s.name).join('>');
  if (specSeq !== traceSeq) return false;
  const traceDomain = inferTraceDomain(trace);
  if (spec.matcher.domains?.length) {
    if (!traceDomain) return false;
    if (!spec.matcher.domains.includes(traceDomain)) return false;
  }
  return true;
}

function templateInputValue(value: unknown): unknown {
  if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
    return '{{target_url}}';
  }
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (value.startsWith('/') || value.startsWith('~/') || lower.includes('/desktop') || lower.includes('/documents') || lower.includes('/downloads')) {
      return '{{target_path}}';
    }
  }
  if (Array.isArray(value)) {
    return value.map(templateInputValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = templateInputValue(v);
    return out;
  }
  return value;
}

function resolveMailIntentUrl(userMessage: string): string | null {
  const lower = userMessage.toLowerCase();
  if (/\b(gmail|google mail)\b/.test(lower)) return 'https://mail.google.com';
  if (/\b(yahoo|yahoo mail)\b/.test(lower)) return 'https://mail.yahoo.com';
  if (/\b(outlook|hotmail|live mail)\b/.test(lower)) return 'https://outlook.live.com/mail';
  return null;
}

function resolvePathIntent(userMessage: string): string | null {
  const lower = userMessage.toLowerCase();
  if (/\bdesktop\b/.test(lower)) return path.join(homedir(), 'Desktop');
  if (/\bdocuments?\b/.test(lower)) return path.join(homedir(), 'Documents');
  if (/\bdownloads?\b/.test(lower)) return path.join(homedir(), 'Downloads');
  if (/\bhome\b/.test(lower)) return homedir();

  const unixPathMatch = userMessage.match(/(\/[^\s"'`]+)/);
  if (unixPathMatch?.[1]) return unixPathMatch[1];
  return null;
}

export function resolveExecutorTemplate(
  inputTemplate: Record<string, unknown>,
  vars: Record<string, string>,
): Record<string, unknown> {
  const resolveValue = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_m, key: string) => vars[key] ?? '');
    }
    if (Array.isArray(value)) return value.map(resolveValue);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = resolveValue(v);
      return out;
    }
    return value;
  };
  return resolveValue(inputTemplate) as Record<string, unknown>;
}

export class LlmExecutorRegistry {
  private specs = new Map<string, ExecutorSpec>();
  private traces: ExecutorTrace[] = [];
  private buckets = new Map<string, PromotionBucket>();
  private loaded = false;

  getMode(): ExecutorMode {
    const raw = String(store.get('llmExecutorMode' as any) || 'live').toLowerCase();
    if (raw === 'off' || raw === 'shadow' || raw === 'live') return raw;
    return 'live';
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    this.installBuiltIns();
    await this.readFromDisk();
  }

  setMode(mode: ExecutorMode): ExecutorMode {
    store.set('llmExecutorMode' as any, mode);
    return this.getMode();
  }

  private installBuiltIns(): void {
    const builtIns: ExecutorSpec[] = [
      {
        id: 'builtin-mail-page-read',
        name: 'Mail Inbox Read',
        source: 'built-in',
        enabled: true,
        priority: 110,
        matcher: {
          archetypes: ['page-read'],
          toolClass: 'browser',
          includeRegex: '\\b(inbox|email|emails|mailbox|gmail|google mail|yahoo mail|outlook|hotmail|live mail)\\b',
          excludeRegex: '\\b(click|type|send|reply|compose)\\b',
          minScore: 0.6,
        },
        steps: [
          { toolName: 'browser_navigate', inputTemplate: { url: '{{target_url}}' } },
          { toolName: 'browser_read_page', inputTemplate: {} },
        ],
        postProcess: { summarizeWithLlm: true, maxTokens: 900 },
      },
      {
        id: 'builtin-web-open-read',
        name: 'Open and Summarize Web Page',
        source: 'built-in',
        enabled: true,
        priority: 92,
        matcher: {
          archetypes: ['page-read'],
          toolClass: 'browser',
          includeRegex: '\\b(open|navigate|visit|go to|read|summarize|check)\\b',
          excludeRegex: '\\b(click|type|fill|submit|send|reply)\\b',
          minScore: 0.75,
        },
        steps: [
          { toolName: 'browser_navigate', inputTemplate: { url: '{{target_url}}' } },
          { toolName: 'browser_read_page', inputTemplate: {} },
        ],
        postProcess: { summarizeWithLlm: true, maxTokens: 900 },
      },
      {
        id: 'builtin-local-list-directory',
        name: 'List Directory Contents',
        source: 'built-in',
        enabled: true,
        priority: 108,
        matcher: {
          toolClass: 'local',
          includeRegex: '\\b(list|show|view|what\\s+is\\s+in|files?|folders?|directory|desktop|documents|downloads)\\b',
          excludeRegex: '\\b(delete|remove|move|rename|edit|write|create)\\b',
          minScore: 0.5,
        },
        steps: [
          { toolName: 'directory_tree', inputTemplate: { path: '{{target_path}}', depth: 2, show_hidden: false } },
        ],
        postProcess: { summarizeWithLlm: true, maxTokens: 700 },
      },
      {
        id: 'builtin-local-list-hidden-directory',
        name: 'List Directory With Hidden Files',
        source: 'built-in',
        enabled: true,
        priority: 106,
        matcher: {
          toolClass: 'local',
          includeRegex: '\\b(list|show).*(hidden|dotfiles?|\\.-files?)\\b',
          excludeRegex: '\\b(delete|remove|move|rename|edit|write|create)\\b',
          minScore: 0.5,
        },
        steps: [
          { toolName: 'directory_tree', inputTemplate: { path: '{{target_path}}', depth: 2, show_hidden: true } },
        ],
        postProcess: { summarizeWithLlm: true, maxTokens: 700 },
      },
    ];

    for (const spec of builtIns) this.specs.set(spec.id, spec);
  }

  private async readFromDisk(): Promise<void> {
    try {
      const raw = await fs.readFile(REGISTRY_FILE, 'utf8');
      const parsed = JSON.parse(raw) as { specs?: ExecutorSpec[]; traces?: ExecutorTrace[] };
      for (const spec of parsed.specs || []) {
        if (!spec?.id) continue;
        if (spec.source !== 'auto' && spec.source !== 'manual') continue;
        this.specs.set(spec.id, spec);
      }
      this.traces = (parsed.traces || []).slice(-MAX_TRACES);
      for (const trace of this.traces) {
        const promotable = extractPromotableTrace(trace);
        if (!promotable) continue;
        this.updateBucket(promotable);
      }
      if ((parsed.specs || []).length > 0) {
        log.info(`[ExecutorRegistry] Loaded ${(parsed.specs || []).length} executor specs`);
      }
    } catch {
      // First run or invalid file; continue with built-ins.
    }
  }

  private async writeToDisk(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(REGISTRY_FILE), { recursive: true });
      const persistedSpecs = Array.from(this.specs.values()).filter((s) => s.source === 'auto' || s.source === 'manual');
      const payload = JSON.stringify({ specs: persistedSpecs, traces: this.traces.slice(-80) });
      await fs.writeFile(REGISTRY_FILE, payload, 'utf8');
    } catch (err: any) {
      log.warn(`[ExecutorRegistry] Persist failed: ${err?.message || err}`);
    }
  }

  getOverview(): ExecutorRegistryOverview {
    const runtimeByExecutor = this.computeRuntimeStats();
    const specs = Array.from(this.specs.values())
      .sort((a, b) => b.priority - a.priority)
      .map((s) => ({ ...s, runtime: runtimeByExecutor.get(s.id) }));
    const recentTraces = this.traces.slice(-60).reverse();
    const savings = Array.from(runtimeByExecutor.values()).reduce(
      (acc, item) => {
        acc.totalSavedFreshTokens += item.totalSavedFreshTokens;
        acc.totalSavedMs += item.totalSavedMs;
        acc.totalExecutorRuns += item.runs;
        return acc;
      },
      { totalSavedFreshTokens: 0, totalSavedMs: 0, totalExecutorRuns: 0 },
    );
    const candidates = dedupeCandidates(Array.from(this.buckets.values())
      .map((bucket) => this.toCandidate(bucket))
      .filter((candidate) => candidate.traceSequence.length > 0 && candidate.traceSequence.length <= AUTO_PROMOTE_MAX_STEPS)
      .filter((candidate) => !isNoisyCandidateSequence(candidate.traceSequence))
      .filter((candidate) => !this.hasEquivalentSpecForCandidate(candidate))
      .slice(0, 200))
      .slice(0, 40);
    return {
      mode: this.getMode(),
      specs,
      recentTraces,
      candidates,
      savings,
    };
  }

  upsertManualSpec(input: {
    id?: string;
    name: string;
    enabled: boolean;
    priority: number;
    matcher: ExecutorMatcher;
    steps: ExecutorStepSpec[];
    postProcess?: { summarizeWithLlm?: boolean; maxTokens?: number };
  }): ExecutorSpec {
    const existing = input.id ? this.specs.get(input.id) : null;
    const id = existing?.id || `manual-${createHash('sha1').update(`${Date.now()}|${input.name}`).digest('hex').slice(0, 10)}`;
    const spec: ExecutorSpec = {
      id,
      name: input.name.trim() || 'Manual Executor',
      source: 'manual',
      enabled: Boolean(input.enabled),
      priority: Math.max(1, Math.min(200, Number(input.priority || 80))),
      matcher: { ...input.matcher },
      steps: (input.steps || []).map((s) => ({
        toolName: String(s.toolName || '').trim(),
        inputTemplate: (s.inputTemplate || {}) as Record<string, unknown>,
      })).filter((s) => s.toolName.length > 0),
      postProcess: {
        summarizeWithLlm: input.postProcess?.summarizeWithLlm !== false,
        maxTokens: Math.max(128, Math.min(2_048, Number(input.postProcess?.maxTokens || 900))),
      },
      stats: existing?.stats,
    };
    this.specs.set(id, spec);
    void this.writeToDisk();
    return spec;
  }

  setSpecEnabled(id: string, enabled: boolean): boolean {
    const spec = this.specs.get(id);
    if (!spec) return false;
    spec.enabled = enabled;
    this.specs.set(id, spec);
    void this.writeToDisk();
    return true;
  }

  deleteSpec(id: string): boolean {
    const spec = this.specs.get(id);
    if (!spec) return false;
    if (spec.source === 'built-in') return false;
    const deleted = this.specs.delete(id);
    if (deleted) void this.writeToDisk();
    return deleted;
  }

  buildExecutorsNow(options?: { force?: boolean; keys?: string[] }): {
    promoted: ExecutorSpec[];
    checked: number;
  } {
    const force = Boolean(options?.force);
    const keyFilter = options?.keys?.length ? new Set(options.keys) : null;
    const promoted: ExecutorSpec[] = [];
    let checked = 0;
    for (const [key, bucket] of this.buckets.entries()) {
      if (keyFilter && !keyFilter.has(key)) continue;
      checked += 1;
      const spec = this.tryPromoteFromBucket(key, bucket, force);
      if (spec) {
        promoted.push(spec);
        this.buckets.delete(key);
      }
    }
    if (promoted.length > 0) void this.writeToDisk();
    return { promoted, checked };
  }

  match(input: ExecutorMatchInput): ExecutorSpec | null {
    const mode = this.getMode();
    if (mode === 'off') return null;
    const domain = normalizeDomain(input.extractedUrl) || normalizeDomain(input.currentUrl || '');
    const specs = Array.from(this.specs.values())
      .filter((s) => s.enabled)
      .sort((a, b) => b.priority - a.priority);

    for (const spec of specs) {
      const m = spec.matcher;
      if (m.archetypes?.length && !m.archetypes.includes(input.archetype)) continue;
      if (m.toolClass && m.toolClass !== input.toolClass) continue;
      if (typeof m.minScore === 'number' && input.score < m.minScore) continue;
      if (m.includeRegex && !(new RegExp(m.includeRegex, 'i')).test(input.userMessage)) continue;
      if (m.excludeRegex && (new RegExp(m.excludeRegex, 'i')).test(input.userMessage)) continue;
      if (m.domains?.length) {
        if (!domain || !m.domains.includes(domain)) continue;
      }
      return spec;
    }
    return null;
  }

  buildTemplateVars(input: ExecutorMatchInput): Record<string, string> {
    const mailUrl = resolveMailIntentUrl(input.userMessage);
    const targetPath = resolvePathIntent(input.userMessage);
    const fallback = input.extractedUrl || input.currentUrl || '';
    return {
      target_url: mailUrl || fallback,
      target_path: targetPath || homedir(),
      current_url: input.currentUrl || '',
      extracted_url: input.extractedUrl || '',
      mail_url: mailUrl || '',
      user_message: input.userMessage,
    };
  }

  recordTrace(trace: ExecutorTrace): void {
    this.traces.push(trace);
    if (this.traces.length > MAX_TRACES) this.traces.splice(0, this.traces.length - MAX_TRACES);
    if (this.traces.length % 10 === 0) void this.writeToDisk();

    const promotable = extractPromotableTrace(trace);
    if (!promotable) return;

    const key = makePromotionKey(promotable);
    const bucket = this.updateBucket(promotable);
    const promoted = this.tryPromoteFromBucket(key, bucket, false);
    if (promoted) {
      this.buckets.delete(key);
      void this.writeToDisk();
    }
    if (trace.executorId) this.maybeDemoteExecutor(trace.executorId);
  }

  private updateBucket(trace: ExecutorTrace): PromotionBucket {
    const key = makePromotionKey(trace);
    const bucket = this.buckets.get(key) || {
      key,
      runs: 0,
      successes: 0,
      totalFreshInputTokens: 0,
      sampleTrace: trace,
    };
    bucket.runs += 1;
    const isSuccessfulTrace = trace.success && trace.steps.every((s) => s.status === 'success');
    if (isSuccessfulTrace) bucket.successes += 1;
    bucket.totalFreshInputTokens += trace.tokens.inputFresh;
    bucket.sampleTrace = trace;
    this.buckets.set(key, bucket);
    return bucket;
  }

  private toCandidate(bucket: PromotionBucket): ExecutorCandidate {
    const successRate = bucket.runs > 0 ? bucket.successes / bucket.runs : 0;
    const avgFresh = bucket.runs > 0 ? bucket.totalFreshInputTokens / bucket.runs : 0;
    const trace = bucket.sampleTrace;
    return {
      key: bucket.key,
      keys: [bucket.key],
      label: deriveCandidateLabel(trace),
      runs: bucket.runs,
      successRate,
      avgFreshInputTokens: Math.round(avgFresh),
      traceArchetype: trace.archetype,
      traceToolClass: trace.toolClass,
      traceDomain: inferTraceDomain(trace),
      traceSequence: trace.steps.map((s) => s.name),
      canPromote:
        bucket.runs >= minRunsForTrace(trace) &&
        successRate >= AUTO_PROMOTE_MIN_SUCCESS_RATE &&
        avgFresh >= minTokenSavingsForToolClass(trace.toolClass),
    };
  }

  private tryPromoteFromBucket(key: string, bucket: PromotionBucket, force: boolean): ExecutorSpec | null {
    const successRate = bucket.runs > 0 ? bucket.successes / bucket.runs : 0;
    const avgFresh = bucket.runs > 0 ? bucket.totalFreshInputTokens / bucket.runs : 0;
    const trace = bucket.sampleTrace;
    const sequence = trace.steps.map((st) => st.name);
    if (!force && isNoisyCandidateSequence(sequence)) return null;
    if (!force) {
      if (bucket.runs < minRunsForTrace(trace)) return null;
      if (successRate < AUTO_PROMOTE_MIN_SUCCESS_RATE) return null;
      if (avgFresh < minTokenSavingsForToolClass(trace.toolClass)) return null;
    }

    const existing = Array.from(this.specs.values()).find((s) => isSpecEquivalentToTrace(s, trace));
    if (existing) {
      if (force) {
        existing.enabled = true;
        this.specs.set(existing.id, existing);
        return existing;
      }
      return null;
    }

    const domain = inferTraceDomain(trace);
    const idHash = createHash('sha1').update(key).digest('hex').slice(0, 10);
    const steps: ExecutorStepSpec[] = trace.steps.map((s) => ({
      toolName: s.name,
      inputTemplate: templateInputValue(s.input) as Record<string, unknown>,
    }));
    const spec: ExecutorSpec = {
      id: `auto-${idHash}`,
      name: `Auto ${trace.archetype} ${domain || 'generic'}`,
      source: 'auto',
      enabled: true,
      priority: 80,
      matcher: {
        archetypes: [trace.archetype],
        toolClass: trace.toolClass,
        minScore: Math.max(0.6, trace.score - 0.05),
        domains: domain ? [domain] : undefined,
      },
      steps,
      postProcess: { summarizeWithLlm: true, maxTokens: 900 },
      stats: {
        promotedFromRuns: bucket.runs,
        successRateAtPromotion: successRate,
        avgFreshInputTokens: Math.round(avgFresh),
      },
    };

    this.specs.set(spec.id, spec);
    log.info(`[ExecutorRegistry] Promoted auto executor ${spec.id} from ${bucket.runs} runs (success=${(successRate * 100).toFixed(1)}%, freshIn=${Math.round(avgFresh)})`);
    return spec;
  }

  private hasEquivalentSpecForCandidate(candidate: ExecutorCandidate): boolean {
    return Array.from(this.specs.values()).some((spec) => {
      if (!spec.enabled) return false;
      const specSeq = spec.steps.map((s) => s.toolName).join('>');
      const candidateSeq = candidate.traceSequence.join('>');
      if (specSeq !== candidateSeq) return false;
      if (spec.matcher.archetypes?.length && !spec.matcher.archetypes.includes(candidate.traceArchetype)) return false;
      if (spec.matcher.toolClass && candidate.traceToolClass !== 'all' && spec.matcher.toolClass !== candidate.traceToolClass) return false;
      const candidateDomains = new Set([candidate.traceDomain, ...(candidate.traceDomains || [])].filter(Boolean));
      if (spec.matcher.domains?.length) {
        for (const domain of spec.matcher.domains) {
          if (candidateDomains.has(domain)) return true;
        }
        return false;
      }
      return true;
    });
  }

  private computeRuntimeStats(): Map<string, NonNullable<ExecutorSpec['runtime']>> {
    const baselineByClass = new Map<string, { runs: number; fresh: number; duration: number }>();
    for (const trace of this.traces) {
      if (trace.executorId) continue;
      const key = `${trace.archetype}|${trace.toolClass}`;
      const curr = baselineByClass.get(key) || { runs: 0, fresh: 0, duration: 0 };
      curr.runs += 1;
      curr.fresh += trace.tokens.inputFresh || 0;
      curr.duration += trace.durationMs || 0;
      baselineByClass.set(key, curr);
    }

    const runtimeById = new Map<string, {
      runs: number;
      successes: number;
      duration: number;
      fresh: number;
      savedFresh: number;
      savedMs: number;
    }>();

    for (const trace of this.traces) {
      if (!trace.executorId) continue;
      const spec = this.specs.get(trace.executorId);
      if (!spec) continue;
      const baseline = baselineByClass.get(`${trace.archetype}|${trace.toolClass}`);
      const baselineFreshFromClass = baseline && baseline.runs > 0 ? baseline.fresh / baseline.runs : 0;
      const baselineDurationFromClass = baseline && baseline.runs > 0 ? baseline.duration / baseline.runs : 0;
      const baselineFresh = Math.max(
        baselineFreshFromClass,
        Number(spec.stats?.avgFreshInputTokens || 0),
      );
      const baselineDuration = Math.max(
        baselineDurationFromClass,
        Math.round((trace.durationMs || 0) * 1.12),
      );
      const savedFresh = Math.max(0, Math.round(baselineFresh - (trace.tokens.inputFresh || 0)));
      const savedMs = Math.max(0, Math.round(baselineDuration - (trace.durationMs || 0)));
      const curr = runtimeById.get(trace.executorId) || { runs: 0, successes: 0, duration: 0, fresh: 0, savedFresh: 0, savedMs: 0 };
      curr.runs += 1;
      if (trace.success) curr.successes += 1;
      curr.duration += trace.durationMs || 0;
      curr.fresh += trace.tokens.inputFresh || 0;
      curr.savedFresh += savedFresh;
      curr.savedMs += savedMs;
      runtimeById.set(trace.executorId, curr);
    }

    const out = new Map<string, NonNullable<ExecutorSpec['runtime']>>();
    for (const [id, item] of runtimeById.entries()) {
      out.set(id, {
        runs: item.runs,
        successRate: item.runs > 0 ? item.successes / item.runs : 0,
        avgDurationMs: item.runs > 0 ? Math.round(item.duration / item.runs) : 0,
        avgFreshInputTokens: item.runs > 0 ? Math.round(item.fresh / item.runs) : 0,
        totalSavedFreshTokens: item.savedFresh,
        totalSavedMs: item.savedMs,
      });
    }
    return out;
  }

  private maybeDemoteExecutor(executorId: string): void {
    const spec = this.specs.get(executorId);
    if (!spec || spec.source !== 'auto' || !spec.enabled) return;
    const runs = this.traces
      .filter((trace) => trace.executorId === executorId)
      .slice(-EXECUTOR_DEMOTE_WINDOW);
    if (runs.length < EXECUTOR_DEMOTE_MIN_RECENT_RUNS) return;
    const successCount = runs.filter((trace) => trace.success).length;
    const successRate = successCount / runs.length;
    if (successRate >= EXECUTOR_DEMOTE_SUCCESS_RATE) return;
    spec.enabled = false;
    spec.stats = {
      ...(spec.stats || {
        promotedFromRuns: runs.length,
        successRateAtPromotion: successRate,
        avgFreshInputTokens: Math.round(runs.reduce((sum, trace) => sum + (trace.tokens.inputFresh || 0), 0) / runs.length),
      }),
      demotedAt: Date.now(),
      demoteReason: `recent_success_rate=${(successRate * 100).toFixed(1)}% over ${runs.length} runs`,
    };
    this.specs.set(spec.id, spec);
    log.warn(`[ExecutorRegistry] Auto-demoted ${spec.id} (${(successRate * 100).toFixed(1)}% success across last ${runs.length} runs)`);
    void this.writeToDisk();
  }
}

export const llmExecutorRegistry = new LlmExecutorRegistry();
