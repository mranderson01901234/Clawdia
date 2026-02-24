// ============================================================================
// LLM MODEL DEFINITIONS
// ============================================================================

export type ModelTier = 'opus' | 'sonnet' | 'haiku';
export type LLMProvider = 'anthropic' | 'gemini';

export interface ModelConfig {
  provider: LLMProvider;
  id: string;
  name: string;
  tier: ModelTier;
  inputCostPerMTok: number;
  outputCostPerMTok: number;
  cacheReadCostPerMTok: number;
  maxOutputTokens: number;
  contextWindow: number;
  supportsAdaptiveThinking: boolean;
  supportsCompaction: boolean;
  supportsFastMode: boolean;
  prefillSupported: boolean;
}

/** Backwards-compatible alias used by UI components */
export interface ClaudeModelOption {
  id: string;
  label: string;
  expensive?: boolean;
}

export interface ProviderModelOption extends ClaudeModelOption {
  provider: LLMProvider;
}

// ============================================================================
// MODEL REGISTRY — current supported models
// ============================================================================

export const MODEL_CONFIGS: readonly ModelConfig[] = [
  // Anthropic
  {
    provider: 'anthropic',
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    tier: 'opus',
    inputCostPerMTok: 5,
    outputCostPerMTok: 25,
    cacheReadCostPerMTok: 0.5,
    maxOutputTokens: 128_000,
    contextWindow: 200_000,
    supportsAdaptiveThinking: true,
    supportsCompaction: true,
    supportsFastMode: true,
    prefillSupported: false,
  },
  {
    provider: 'anthropic',
    id: 'claude-opus-4-5-20250929',
    name: 'Claude Opus 4.5',
    tier: 'opus',
    inputCostPerMTok: 5,
    outputCostPerMTok: 25,
    cacheReadCostPerMTok: 0.5,
    maxOutputTokens: 64_000,
    contextWindow: 200_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: false,
    prefillSupported: true,
  },
  {
    provider: 'anthropic',
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    tier: 'sonnet',
    inputCostPerMTok: 3,
    outputCostPerMTok: 15,
    cacheReadCostPerMTok: 0.3,
    maxOutputTokens: 64_000,
    contextWindow: 200_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: false,
    prefillSupported: true,
  },
  {
    provider: 'anthropic',
    id: 'claude-sonnet-4-5-20250929',
    name: 'Claude Sonnet 4.5',
    tier: 'sonnet',
    inputCostPerMTok: 3,
    outputCostPerMTok: 15,
    cacheReadCostPerMTok: 0.3,
    maxOutputTokens: 64_000,
    contextWindow: 200_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: false,
    prefillSupported: true,
  },
  {
    provider: 'anthropic',
    id: 'claude-opus-4-20250514',
    name: 'Claude Opus 4',
    tier: 'opus',
    inputCostPerMTok: 5,
    outputCostPerMTok: 25,
    cacheReadCostPerMTok: 0.5,
    maxOutputTokens: 32_000,
    contextWindow: 200_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: false,
    prefillSupported: true,
  },
  {
    provider: 'anthropic',
    id: 'claude-sonnet-4-20250514',
    name: 'Claude Sonnet 4',
    tier: 'sonnet',
    inputCostPerMTok: 3,
    outputCostPerMTok: 15,
    cacheReadCostPerMTok: 0.3,
    maxOutputTokens: 64_000,
    contextWindow: 200_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: false,
    prefillSupported: true,
  },
  {
    provider: 'anthropic',
    id: 'claude-haiku-4-5-20251001',
    name: 'Claude Haiku 4.5',
    tier: 'haiku',
    inputCostPerMTok: 1,
    outputCostPerMTok: 5,
    cacheReadCostPerMTok: 0.1,
    maxOutputTokens: 64_000,
    contextWindow: 200_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: false,
    prefillSupported: true,
  },
  {
    provider: 'anthropic',
    id: 'claude-3-5-haiku-20241022',
    name: 'Claude Haiku 3.5',
    tier: 'haiku',
    inputCostPerMTok: 0.8,
    outputCostPerMTok: 4,
    cacheReadCostPerMTok: 0.08,
    maxOutputTokens: 8_192,
    contextWindow: 200_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: false,
    prefillSupported: true,
  },
  {
    provider: 'anthropic',
    id: 'claude-3-haiku-20240307',
    name: 'Claude Haiku 3',
    tier: 'haiku',
    inputCostPerMTok: 0.25,
    outputCostPerMTok: 1.25,
    cacheReadCostPerMTok: 0.03,
    maxOutputTokens: 4_096,
    contextWindow: 200_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: false,
    prefillSupported: true,
  },

  // Gemini
  {
    provider: 'gemini',
    id: 'gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
    tier: 'opus',
    inputCostPerMTok: 2.5,
    outputCostPerMTok: 10,
    cacheReadCostPerMTok: 0,
    maxOutputTokens: 65_536,
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: false,
    prefillSupported: false,
  },
  {
    provider: 'gemini',
    id: 'gemini-2.5-flash',
    name: 'Gemini 2.5 Flash',
    tier: 'sonnet',
    inputCostPerMTok: 0.3,
    outputCostPerMTok: 2.5,
    cacheReadCostPerMTok: 0,
    maxOutputTokens: 65_536,
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: true,
    prefillSupported: false,
  },
  {
    provider: 'gemini',
    id: 'gemini-2.5-flash-lite',
    name: 'Gemini 2.5 Flash Lite',
    tier: 'haiku',
    inputCostPerMTok: 0.1,
    outputCostPerMTok: 0.4,
    cacheReadCostPerMTok: 0,
    maxOutputTokens: 65_536,
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: false,
    supportsCompaction: false,
    supportsFastMode: true,
    prefillSupported: false,
  },
];

/** Backwards-compatible CLAUDE_MODELS array for UI dropdowns and IPC validation */
export const CLAUDE_MODELS: readonly ClaudeModelOption[] = MODEL_CONFIGS
  .filter((m) => m.provider === 'anthropic')
  .map((m) => ({
    id: m.id,
    label: m.name,
    expensive: m.tier === 'opus' ? true : undefined,
  }));

export const PROVIDER_MODEL_OPTIONS: readonly ProviderModelOption[] = MODEL_CONFIGS.map((m) => ({
  provider: m.provider,
  id: m.id,
  label: m.name,
  expensive: m.tier === 'opus' ? true : undefined,
}));

export const SUPPORTED_PROVIDERS: readonly LLMProvider[] = ['anthropic', 'gemini'];
export const DEFAULT_PROVIDER: LLMProvider = 'anthropic';
export const DEFAULT_MODEL = 'claude-sonnet-4-5-20250929';

export function getModelLabel(modelId: string): string {
  return MODEL_CONFIGS.find((m) => m.id === modelId)?.name || modelId;
}

export function getModelConfig(modelId: string): ModelConfig | undefined {
  return MODEL_CONFIGS.find((m) => m.id === modelId);
}

export function getModelTier(modelId: string): ModelTier {
  return MODEL_CONFIGS.find((m) => m.id === modelId)?.tier ?? 'sonnet';
}

export function getModelProvider(modelId: string): LLMProvider {
  const exact = MODEL_CONFIGS.find((m) => m.id === modelId)?.provider;
  if (exact) return exact;
  // Forward-compatible inference for model IDs not yet in registry.
  if (/^gemini-/i.test(modelId)) return 'gemini';
  if (/^claude-/i.test(modelId)) return 'anthropic';
  return DEFAULT_PROVIDER;
}

export function getModelsForProvider(provider: LLMProvider): readonly ModelConfig[] {
  return MODEL_CONFIGS.filter((m) => m.provider === provider);
}

export function isValidModelId(modelId: string): boolean {
  return MODEL_CONFIGS.some((m) => m.id === modelId);
}

/**
 * Resolve a model identifier to a full API model ID.
 * Accepts either a full model ID (returned as-is) or a short tier name
 * like "haiku", "sonnet", "opus" (resolved to the first matching model).
 * Returns DEFAULT_MODEL if the input doesn't match anything.
 */
export function resolveModelId(input: string, provider: LLMProvider = DEFAULT_PROVIDER): string {
  // Already a full model ID?
  if (MODEL_CONFIGS.some((m) => m.id === input)) return input;
  // Forward-compatible: accept provider-prefixed full IDs not yet in MODEL_CONFIGS.
  if (/^gemini-/i.test(input) || /^claude-/i.test(input)) return input;

  // Try as a tier name (e.g. "haiku" -> first model with tier "haiku")
  const tier = input.toLowerCase() as ModelTier;
  const byTier = MODEL_CONFIGS.find((m) => m.provider === provider && m.tier === tier);
  if (byTier) return byTier.id;

  const providerDefault = MODEL_CONFIGS.find((m) => m.provider === provider);
  if (providerDefault) return providerDefault.id;

  return DEFAULT_MODEL;
}

// ============================================================================
// MODEL-AWARE RUNTIME LIMITS
// ============================================================================
//
// Centralises every constant that should vary by model tier / maxOutputTokens.
// Consumed by tool-loop, client, stream, and renderer modules so behaviour
// scales correctly from Haiku 3 (4 K output) to Opus 4.6 (128 K output).
// ============================================================================

export interface ModelLimits {
  /** Hard ceiling for max_tokens sent to the API (respects model output cap). */
  maxOutputTokens: number;
  /** How many tokens of conversation history to keep before trimming. */
  historyTokenBudget: number;
  /** Milliseconds before we consider the stream stalled and abort. */
  ttfbTimeoutMs: number;
  /** Interval between heartbeat thinking-indicator updates (renderer). */
  heartbeatIntervalMs: number;
  /** Estimated token count at which emergency compression fires. */
  emergencyCompressionThreshold: number;
  /** Warning threshold (log only, no action yet). */
  compressionWarningThreshold: number;
  /** Number of recent tool_result messages kept at full size. */
  keepFullToolResults: number;
  /** Max tool calls before prompting the user to continue. */
  maxToolCalls: number;
  /** Max iterations of the tool loop. */
  maxToolIterations: number;
  /** How many times we retry after a capability-denial hallucination. */
  capabilityDenialMaxIteration: number;
  /** Friendly label for thinking-indicator messaging (e.g. "Deep analysis"). */
  thinkingLabel: string;
  /** Max tokens for the forced final response at tool limit. */
  forceFinalMaxTokens: number;
  /** Minimum response length (chars) before showing "Rendering response..." placeholder. */
  renderPlaceholderMinChars: number;
}

const HAIKU_LIMITS: Omit<ModelLimits, 'maxOutputTokens'> = {
  historyTokenBudget: 5_000,
  ttfbTimeoutMs: 30_000,
  heartbeatIntervalMs: 8_000,
  emergencyCompressionThreshold: 40_000,
  compressionWarningThreshold: 30_000,
  keepFullToolResults: 2,
  maxToolCalls: 100,
  maxToolIterations: 100,
  capabilityDenialMaxIteration: 3,
  thinkingLabel: 'Processing',
  forceFinalMaxTokens: 4_096,
  renderPlaceholderMinChars: 2_000,
};

const SONNET_LIMITS: Omit<ModelLimits, 'maxOutputTokens'> = {
  historyTokenBudget: 10_000,
  ttfbTimeoutMs: 90_000,
  heartbeatIntervalMs: 10_000,
  emergencyCompressionThreshold: 60_000,
  compressionWarningThreshold: 50_000,
  keepFullToolResults: 4,
  maxToolCalls: 100,
  maxToolIterations: 100,
  capabilityDenialMaxIteration: 2,
  thinkingLabel: 'Analyzing',
  forceFinalMaxTokens: 8_192,
  renderPlaceholderMinChars: 2_000,
};

const OPUS_LIMITS: Omit<ModelLimits, 'maxOutputTokens'> = {
  historyTokenBudget: 20_000,
  ttfbTimeoutMs: 300_000,
  heartbeatIntervalMs: 12_000,
  emergencyCompressionThreshold: 120_000,
  compressionWarningThreshold: 80_000,
  keepFullToolResults: 8,
  maxToolCalls: 100,
  maxToolIterations: 100,
  capabilityDenialMaxIteration: 2,
  thinkingLabel: 'Deep analysis',
  forceFinalMaxTokens: 16_384,
  renderPlaceholderMinChars: 3_000,
};

const TIER_LIMITS: Record<ModelTier, Omit<ModelLimits, 'maxOutputTokens'>> = {
  haiku: HAIKU_LIMITS,
  sonnet: SONNET_LIMITS,
  opus: OPUS_LIMITS,
};

/**
 * Return runtime limits tuned for the given model.
 *
 * Falls back to Sonnet-tier defaults for unknown model IDs.
 */
export function getModelLimits(modelId: string): ModelLimits {
  const config = getModelConfig(modelId);
  const tier = config?.tier ?? 'sonnet';
  const tierLimits = TIER_LIMITS[tier];
  const maxOutput = config?.maxOutputTokens ?? 64_000;

  return {
    ...tierLimits,
    maxOutputTokens: maxOutput,
    // Clamp forceFinalMaxTokens to model's actual max
    forceFinalMaxTokens: Math.min(tierLimits.forceFinalMaxTokens, maxOutput),
  };
}
