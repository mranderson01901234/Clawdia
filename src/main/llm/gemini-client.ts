import { randomUUID } from 'crypto';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { GoogleAICacheManager } from '@google/generative-ai/server';
import { Message } from '../../shared/types';
import { DEFAULT_MODEL, getModelLimits, getModelsForProvider } from '../../shared/models';
import { RateLimiter } from '../rate-limiter';
import { usageTracker } from '../usage-tracker';
import { createLogger } from '../logger';
import type {
  ContentBlock,
  LLMChatOptions,
  LLMClient,
  LLMResponse,
  ToolDefinition,
  ToolUse,
} from './client';

const log = createLogger('gemini-client');

const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 1500;
const MAX_BACKOFF_MS = 20_000;
const GEMINI_MINIMAL_SCHEMA_TOOL_THRESHOLD = 16;
const GEMINI_PROMPT_CACHE_TTL_SECONDS = 3600;
const GEMINI_PROMPT_CACHE_LOCAL_TTL_MS = 45 * 60 * 1000;
const GEMINI_SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'BLOCK_NONE' },
];

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function getRetryDelay(attempt: number): number {
  const base = INITIAL_BACKOFF_MS * Math.pow(2, attempt);
  const jitter = Math.random() * 1000;
  return Math.min(base + jitter, MAX_BACKOFF_MS);
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      if (signal.aborted) {
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

type GeminiPart = Record<string, unknown>;
interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

const GEMINI_MAX_TOOL_RESULT_IMAGES_IN_CONTEXT = 1;

function sanitizeSchemaForGemini(input: unknown): unknown {
  if (Array.isArray(input)) {
    return input.map((item) => sanitizeSchemaForGemini(item));
  }
  if (!input || typeof input !== 'object') return input;

  const source = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(source)) {
    // Gemini function declaration schema rejects these JSON-Schema fields.
    if (key === 'additionalProperties') continue;
    if (key === '$schema' || key === '$id' || key === '$defs' || key === 'definitions') continue;
    out[key] = sanitizeSchemaForGemini(value);
  }

  // Gemini requires `items` for array schemas.
  if (out.type === 'array' && !('items' in out)) {
    out.items = { type: 'string' };
  }

  return out;
}

function sanitizeSchemaForGeminiMinimal(input: unknown, depth: number = 0): unknown {
  if (depth > 4) return { type: 'string' };
  if (!input || typeof input !== 'object') return { type: 'string' };

  const source = input as Record<string, unknown>;
  const type = typeof source.type === 'string' ? String(source.type) : undefined;

  if (type === 'array') {
    const rawItems = (source.items && typeof source.items === 'object')
      ? source.items
      : { type: 'string' };
    return {
      type: 'array',
      items: sanitizeSchemaForGeminiMinimal(rawItems, depth + 1),
    };
  }

  if (type === 'object' || source.properties) {
    const rawProps = (source.properties && typeof source.properties === 'object')
      ? (source.properties as Record<string, unknown>)
      : {};
    const nextProps: Record<string, unknown> = {};
    // Keep the schema shallow and bounded to avoid Gemini state explosion.
    for (const [key, value] of Object.entries(rawProps).slice(0, 40)) {
      const v = (value && typeof value === 'object') ? (value as Record<string, unknown>) : {};
      const vType = typeof v.type === 'string' ? String(v.type) : 'string';
      if (vType === 'object') {
        nextProps[key] = { type: 'object' };
      } else if (vType === 'array') {
        nextProps[key] = {
          type: 'array',
          items: sanitizeSchemaForGeminiMinimal(v.items, depth + 1),
        };
      } else if (vType === 'number' || vType === 'integer' || vType === 'boolean' || vType === 'string') {
        nextProps[key] = { type: vType };
      } else {
        nextProps[key] = { type: 'string' };
      }
    }
    const required = Array.isArray(source.required)
      ? source.required.filter((r): r is string => typeof r === 'string' && r in nextProps).slice(0, 30)
      : [];
    return {
      type: 'object',
      properties: nextProps,
      ...(required.length ? { required } : {}),
    };
  }

  if (type === 'number' || type === 'integer' || type === 'boolean' || type === 'string') {
    return { type };
  }

  return { type: 'string' };
}

function buildGeminiFunctionDeclarations(
  tools: ToolDefinition[],
  minimal: boolean = false,
  compactDescriptions: boolean = false,
): Array<{ name: string; description: string; parameters: unknown }> {
  const compact = (desc: string): string => {
    if (!compactDescriptions) return desc;
    const oneLine = desc.replace(/\s+/g, ' ').trim();
    const firstSentence = oneLine.split(/[.!?]/)[0] || oneLine;
    return firstSentence.slice(0, 180);
  };
  return tools.map((t) => ({
    name: t.name,
    description: compact(t.description),
    parameters: minimal
      ? sanitizeSchemaForGeminiMinimal(t.input_schema)
      : sanitizeSchemaForGemini(t.input_schema),
  }));
}

function pushContent(contents: GeminiContent[], role: 'user' | 'model', parts: GeminiPart[]): void {
  if (parts.length === 0) return;
  const last = contents[contents.length - 1];
  if (last && last.role === role) {
    last.parts.push(...parts);
    return;
  }
  contents.push({ role, parts });
}

function toGeminiInlineData(mediaType: string, base64: string): GeminiPart {
  return {
    inlineData: {
      mimeType: mediaType,
      data: base64,
    },
  };
}

function contentToString(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (typeof content === 'object') {
    try {
      return JSON.stringify(content);
    } catch {
      return String(content);
    }
  }
  return String(content);
}

function convertMessages(messages: Message[]): GeminiContent[] {
  const contents: GeminiContent[] = [];
  const toolIdToName = new Map<string, string>();
  const keepImageBlocks = new Set<string>();

  // Keep only the most recent tool-result images in context to control token/cost.
  let imageBudget = GEMINI_MAX_TOOL_RESULT_IMAGES_IN_CONTEXT;
  for (let mi = messages.length - 1; mi >= 0 && imageBudget > 0; mi -= 1) {
    const msg = messages[mi];
    if (msg.role !== 'user' || typeof msg.content !== 'string' || !msg.content.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(msg.content);
      if (!Array.isArray(parsed)) continue;
      for (let bi = parsed.length - 1; bi >= 0 && imageBudget > 0; bi -= 1) {
        const block = parsed[bi];
        if (block?.type !== 'tool_result' || !Array.isArray(block.content)) continue;
        const hasImage = block.content.some((p: any) => p?.type === 'image' && p?.source?.type === 'base64');
        if (!hasImage) continue;
        keepImageBlocks.add(`${mi}:${bi}`);
        imageBudget -= 1;
      }
    } catch {
      // ignore malformed blocks
    }
  }

  for (let mi = 0; mi < messages.length; mi += 1) {
    const msg = messages[mi];
    if (msg.role === 'system') continue;

    const role: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user';
    let parts: GeminiPart[] = [];

    let parsedJsonBlocks: unknown[] | null = null;
    if (typeof msg.content === 'string' && msg.content.startsWith('[')) {
      try {
        const parsed = JSON.parse(msg.content);
        if (Array.isArray(parsed)) parsedJsonBlocks = parsed;
      } catch {
        parsedJsonBlocks = null;
      }
    }

    if (parsedJsonBlocks) {
      for (let bi = 0; bi < (parsedJsonBlocks as Array<any>).length; bi += 1) {
        const block = (parsedJsonBlocks as Array<any>)[bi];
        if (block?.type === 'tool_use' && role === 'model') {
          const toolName = String(block.name || 'tool_call');
          const toolId = String(block.id || randomUUID());
          toolIdToName.set(toolId, toolName);
          parts.push({
            functionCall: {
              name: toolName,
              args: block.input && typeof block.input === 'object' ? block.input : {},
            },
          });
        } else if (block?.type === 'tool_result' && role === 'user') {
          const toolUseId = String(block.tool_use_id || '');
          const toolName = toolIdToName.get(toolUseId) || 'tool_result';
          let content = '';
          // Preserve multimodal tool results (e.g. browser_screenshot image blocks)
          // so Gemini can ground clicks/types on actual visuals.
          if (Array.isArray(block.content)) {
            const textParts: string[] = [];
            const allowImages = keepImageBlocks.has(`${mi}:${bi}`);
            for (const part of block.content as Array<any>) {
              if (part?.type === 'text' && typeof part.text === 'string') {
                textParts.push(part.text);
                continue;
              }
              if (part?.type === 'image' && part?.source?.type === 'base64') {
                if (!allowImages) continue;
                const mediaType = String(part.source.media_type || 'image/png');
                const base64 = String(part.source.data || '');
                if (base64) {
                  parts.push(toGeminiInlineData(mediaType, base64));
                }
              }
            }
            content = textParts.join('\n').trim() || (allowImages ? '[Tool result with image payload]' : '[Tool result with image omitted]');
          } else {
            content = contentToString(block.content);
          }
          parts.push({
            functionResponse: {
              name: toolName,
              response: {
                result: content,
              },
            },
          });
        } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          parts.push({ text: block.text });
        }
      }
    } else {
      if (msg.images && msg.images.length > 0 && role === 'user') {
        for (const img of msg.images) {
          parts.push(toGeminiInlineData(img.mediaType, img.base64));
        }
      }
      if (msg.content && msg.content.trim().length > 0) {
        parts.push({ text: msg.content });
      }
    }

    pushContent(contents, role, parts);
  }

  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: 'Continue.' }] });
  }

  return contents;
}

function convertCompleteMessages(messages: any[]): GeminiContent[] {
  const contents: GeminiContent[] = [];

  for (const msg of messages || []) {
    const role: 'user' | 'model' = msg?.role === 'assistant' ? 'model' : 'user';
    const parts: GeminiPart[] = [];
    const content = msg?.content;

    if (typeof content === 'string') {
      if (content.trim()) parts.push({ text: content });
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          parts.push({ text: block.text });
          continue;
        }
        if (block?.type === 'image' && block?.source?.type === 'base64') {
          const mediaType = String(block.source.media_type || 'image/jpeg');
          const base64 = String(block.source.data || '');
          if (base64) parts.push(toGeminiInlineData(mediaType, base64));
        }
      }
    }

    pushContent(contents, role, parts);
  }

  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: 'Continue.' }] });
  }

  return contents;
}

function pickGeminiDefaultModel(): string {
  return getModelsForProvider('gemini')[0]?.id || DEFAULT_MODEL;
}

function hasToolResultMessages(messages: Message[]): boolean {
  return messages.some((msg) => {
    if (msg.role !== 'user' || typeof msg.content !== 'string' || !msg.content.startsWith('[')) return false;
    try {
      const parsed = JSON.parse(msg.content);
      return Array.isArray(parsed) && parsed.some((b) => b?.type === 'tool_result');
    } catch {
      return false;
    }
  });
}

export class GeminiClient implements LLMClient {
  private apiKey: string;
  private model: string;
  private sdk: GoogleGenerativeAI;
  private cacheManager: GoogleAICacheManager;
  private seenPromptFrames = new Set<string>();
  private promptFrameCache = new Map<string, { cachedContent: any; expiresAtMs: number }>();

  constructor(apiKey: string, model?: string) {
    this.apiKey = apiKey;
    this.model = model && model.startsWith('gemini-') ? model : pickGeminiDefaultModel();
    this.sdk = new GoogleGenerativeAI(apiKey);
    this.cacheManager = new GoogleAICacheManager(apiKey);
  }

  getModel(): string {
    return this.model;
  }

  private async getOrCreatePromptFrameCache(
    frameKey: string,
    requestModel: string,
    fullSystemPrompt: string,
    functionDeclarations: Array<{ name: string; description: string; parameters: unknown }>,
  ): Promise<any | null> {
    const now = Date.now();
    const existing = this.promptFrameCache.get(frameKey);
    if (existing && existing.expiresAtMs > now) return existing.cachedContent;

    try {
      const cachePayload: Record<string, unknown> = {
        model: requestModel,
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Reusable prompt frame for iterative tool-calling.' }],
          },
        ],
        ttlSeconds: GEMINI_PROMPT_CACHE_TTL_SECONDS,
        displayName: `clawdia-${requestModel}-${now}`,
      };
      if (fullSystemPrompt) {
        cachePayload.systemInstruction = fullSystemPrompt;
      }
      if (functionDeclarations.length > 0) {
        cachePayload.tools = [{ functionDeclarations }];
      }

      const created = await this.cacheManager.create(cachePayload as any);
      if (!created?.name) return null;
      this.promptFrameCache.set(frameKey, {
        cachedContent: created,
        expiresAtMs: now + GEMINI_PROMPT_CACHE_LOCAL_TTL_MS,
      });
      log.info(`[Gemini Cache] Created prompt cache ${created.name} (tools=${functionDeclarations.length})`);
      return created;
    } catch (err: any) {
      log.warn(`[Gemini Cache] create failed: ${err?.message || err}`);
      return null;
    }
  }

  async chat(
    messages: Message[],
    tools: ToolDefinition[],
    systemPrompt: string,
    onText?: (text: string) => void,
    options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    const requestModel = options?.model ?? this.model;
    const contents = convertMessages(messages);
    const limiter = RateLimiter.getInstance('gemini', {
      maxTokens: 20,
      refillRate: 10,
      maxQueueDepth: 10,
      maxWaitMs: 10_000,
    });

    await limiter.acquire();
    usageTracker.trackApiCall('gemini');

    const fullSystemPrompt = [systemPrompt, options?.dynamicSystemPrompt].filter(Boolean).join('\n\n');
    const frameKey = `${requestModel}::${tools.map((t) => t.name).join(',')}::${fullSystemPrompt.slice(0, 256)}`;
    const compactDeclarations = this.seenPromptFrames.has(frameKey);
    this.seenPromptFrames.add(frameKey);
    const shouldStartWithMinimalSchema = tools.length >= GEMINI_MINIMAL_SCHEMA_TOOL_THRESHOLD;
    const buildBody = (minimalSchema: boolean): Record<string, unknown> => {
      const nextBody: Record<string, unknown> = {
        contents,
        generationConfig: {
          maxOutputTokens: options?.maxTokens ?? 4096,
        },
        safetySettings: GEMINI_SAFETY_SETTINGS,
      };

      if (fullSystemPrompt) {
        nextBody.systemInstruction = { parts: [{ text: fullSystemPrompt }] };
      }

      if (tools.length > 0) {
        nextBody.tools = [{
          functionDeclarations: buildGeminiFunctionDeclarations(tools, minimalSchema, compactDeclarations),
        }];
        const functionMode = options?.forceToolUse ? 'ANY' : 'AUTO';
        nextBody.toolConfig = {
          functionCallingConfig: {
            mode: functionMode,
            ...(options?.forceToolUse
              ? { allowedFunctionNames: tools.map((t) => t.name) }
              : {}),
          },
        };
        log.debug(`[Gemini] functionCallingConfig.mode=${functionMode} tools=${tools.length} schema=${minimalSchema ? 'minimal' : 'full'} desc=${compactDeclarations ? 'compact' : 'full'}`);
      }
      return nextBody;
    };

    let useMinimalSchema = shouldStartWithMinimalSchema;

    let lastError: unknown;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) {
        await sleep(getRetryDelay(attempt - 1), options?.signal);
      }

      try {
        const body = buildBody(useMinimalSchema);
        const functionDeclarations = tools.length > 0
          ? buildGeminiFunctionDeclarations(tools, useMinimalSchema, compactDeclarations)
          : [];
        const cachedFrame = (fullSystemPrompt || functionDeclarations.length > 0)
          ? await this.getOrCreatePromptFrameCache(
              frameKey,
              requestModel,
              fullSystemPrompt,
              functionDeclarations,
            )
          : null;
        const model = this.sdk.getGenerativeModel(({
          ...(cachedFrame
            ? {
                model: requestModel,
                cachedContent: cachedFrame,
                safetySettings: GEMINI_SAFETY_SETTINGS as any,
              }
            : {
                model: requestModel,
                ...(fullSystemPrompt ? { systemInstruction: fullSystemPrompt } : {}),
                ...(tools.length > 0
                  ? {
                      tools: [{
                        functionDeclarations,
                      }],
                    }
                  : {}),
                safetySettings: GEMINI_SAFETY_SETTINGS as any,
              }),
        }) as any);

        const streamReq: Record<string, unknown> = {
          contents,
          generationConfig: body.generationConfig,
          ...(!cachedFrame && tools.length > 0 ? { toolConfig: body.toolConfig } : {}),
        };

        const streamResult = await model.generateContentStream(streamReq as any);
        let finalChunk: any = null;
        let streamedText = '';
        const seenToolSigs = new Set<string>();
        const streamedToolUses: ToolUse[] = [];
        let parsedChunks = 0;

        const handleChunk = (chunk: any): void => {
          if (!chunk || typeof chunk !== 'object') return;
          parsedChunks += 1;
          finalChunk = chunk;

          const candidate = chunk?.candidates?.[0] || {};
          const parts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
          const aggregateText = parts
            .map((part) => (typeof part?.text === 'string' ? part.text : ''))
            .join('');
          if (aggregateText) {
            // Gemini can stream either cumulative text-so-far or fresh delta chunks.
            let delta = '';
            if (aggregateText.startsWith(streamedText)) {
              delta = aggregateText.slice(streamedText.length);
              streamedText = aggregateText;
            } else if (streamedText.startsWith(aggregateText)) {
              // Older duplicate snapshot — ignore.
              delta = '';
            } else {
              // Non-cumulative chunk; treat as incremental delta.
              delta = aggregateText;
              streamedText += delta;
            }
            if (delta) onText?.(delta);
          }

          for (const part of parts) {
            if (!part?.functionCall?.name) continue;
            const name = String(part.functionCall.name);
            const args = (part.functionCall.args && typeof part.functionCall.args === 'object')
              ? part.functionCall.args
              : {};
            const signature = `${name}:${JSON.stringify(args)}`;
            if (seenToolSigs.has(signature)) continue;
            seenToolSigs.add(signature);
            const toolUse: ToolUse = {
              type: 'tool_use',
              id: randomUUID(),
              name,
              input: args,
            };
            streamedToolUses.push(toolUse);
            if (options?.onToolUse) {
              const started = options.onToolUse(toolUse);
              if (typeof started !== 'undefined') {
                void Promise.resolve(started);
              }
            }
          }
        };

        for await (const chunk of streamResult.stream) {
          handleChunk(chunk);
        }

        const finalResponse = await streamResult.response;
        if (finalResponse) {
          handleChunk(finalResponse);
        }

        if (!finalChunk) {
          log.warn('[Gemini] Stream parse yielded no response chunks.');
        } else if (parsedChunks > 0) {
          log.debug(`[Gemini] Parsed ${parsedChunks} stream chunk(s). streamedTextChars=${streamedText.length}`);
        }

        const data = finalChunk || {};
        const candidate = data?.candidates?.[0] || {};
        const parts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
        const contentBlocks: ContentBlock[] = [];
        let sawToolUse = streamedToolUses.length > 0;
        let finalText = '';

        for (const part of parts) {
          const text = typeof part?.text === 'string' ? part.text : '';
          if (text) {
            contentBlocks.push({ type: 'text', text });
            finalText += text;
          }
          // Tool uses are collected incrementally from all stream chunks and
          // appended below. Avoid relying only on the final chunk.
        }
        if (streamedToolUses.length > 0) {
          contentBlocks.push(...streamedToolUses);
        }

        // Safety net: if stream delta parsing produced no visible output,
        // emit final assembled text once.
        if (finalText && streamedText.length === 0) {
          onText?.(finalText);
        }

        const usage = data?.usageMetadata || {};
        const finishReason = String(candidate?.finishReason || '').toUpperCase();
        if (finishReason === 'SAFETY') {
          log.warn('[Gemini] finishReason=SAFETY. Response likely blocked by provider-level policy.');
        }
        const stopReason: LLMResponse['stopReason'] =
          sawToolUse
            ? 'tool_use'
            : finishReason === 'MAX_TOKENS'
              ? 'max_tokens'
              : 'end_turn';

        const hasText = contentBlocks.some((b) => b.type === 'text' && Boolean((b as any).text));
        if (!hasText && !sawToolUse && hasToolResultMessages(messages)) {
          // Recovery path for occasional empty post-tool Gemini turns:
          // force natural-language response by disabling function calling.
          const noneBody: Record<string, unknown> = {
            ...body,
            ...(!cachedFrame ? { toolConfig: { functionCallingConfig: { mode: 'NONE' } } } : {}),
          };
          try {
            const fallbackResp = await model.generateContent(noneBody as any);
            const fallbackData = fallbackResp.response as any;
            if (fallbackData) {
              const fallbackParts: any[] = Array.isArray(fallbackData?.candidates?.[0]?.content?.parts)
                ? fallbackData?.candidates?.[0]?.content?.parts
                : [];
              const fallbackText = fallbackParts
                .map((p) => (typeof p?.text === 'string' ? p.text : ''))
                .filter(Boolean)
                .join('');
              if (fallbackText) {
                if (!streamedText) onText?.(fallbackText);
                return {
                  content: [{ type: 'text', text: fallbackText }],
                  stopReason: 'end_turn',
                  model: requestModel,
                  usage: {
                    inputTokens: Math.max(
                      Number(fallbackData?.usageMetadata?.promptTokenCount || usage.promptTokenCount || 0) -
                      Number(fallbackData?.usageMetadata?.cachedContentTokenCount || usage.cachedContentTokenCount || 0),
                      0,
                    ),
                    outputTokens: Number(fallbackData?.usageMetadata?.candidatesTokenCount || usage.candidatesTokenCount || 0),
                    cacheReadInputTokens: Number(fallbackData?.usageMetadata?.cachedContentTokenCount || usage.cachedContentTokenCount || 0),
                    cacheCreationInputTokens: 0,
                  },
                };
              }
            }
          } catch (fallbackErr) {
            log.warn(`[Gemini] Empty-turn fallback (mode=NONE) failed: ${(fallbackErr as any)?.message || fallbackErr}`);
          }
        }

        return {
          content: contentBlocks,
          stopReason,
          model: requestModel,
          usage: {
            inputTokens: Math.max(
              Number(usage.promptTokenCount || 0) - Number(usage.cachedContentTokenCount || 0),
              0,
            ),
            outputTokens: Number(usage.candidatesTokenCount || 0),
            cacheReadInputTokens: Number(usage.cachedContentTokenCount || 0),
            cacheCreationInputTokens: 0,
          },
        };
      } catch (err: any) {
        lastError = err;
        if (err instanceof Error && err.name === 'AbortError') throw err;
        const errText = String(err?.message || '');
        const isSchemaStateError = /too many states|constraint that has too many states/i.test(errText);
        if (isSchemaStateError && tools.length > 0 && !useMinimalSchema) {
          useMinimalSchema = true;
          log.warn('[Gemini] Tool schema too complex for serving; retrying with minimized function schemas');
          continue;
        }
        const status = Number(err?.status || 0);
        if (!isRetryableStatus(status) || attempt === MAX_RETRIES) {
          throw err;
        }
        log.warn(`[Gemini Retry] attempt ${attempt + 1}/${MAX_RETRIES} after ${status || 'unknown'} error`);
      }
    }

    throw lastError;
  }

  async complete(
    messages: any[],
    options?: {
      maxTokens?: number;
      model?: string;
      signal?: AbortSignal;
    }
  ): Promise<{ text: string; usage: LLMResponse['usage'] }> {
    const requestModel = options?.model ?? this.model;
    const limiter = RateLimiter.getInstance('gemini', {
      maxTokens: 20,
      refillRate: 10,
      maxQueueDepth: 10,
      maxWaitMs: 10_000,
    });

    await limiter.acquire();
    usageTracker.trackApiCall('gemini');

    const body = {
      contents: convertCompleteMessages(messages),
      generationConfig: {
        maxOutputTokens: options?.maxTokens ?? Math.min(1024, getModelLimits(requestModel).maxOutputTokens),
      },
      safetySettings: GEMINI_SAFETY_SETTINGS,
    };
    const model = this.sdk.getGenerativeModel(({
      model: requestModel,
      safetySettings: GEMINI_SAFETY_SETTINGS as any,
    }) as any);
    const response = await model.generateContent(body as any);
    const data = response.response as any;
    const candidate = data?.candidates?.[0] || {};
    const parts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const text = parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');

    const usage = data?.usageMetadata || {};
    return {
      text,
      usage: {
        inputTokens: Math.max(Number(usage.promptTokenCount || 0) - Number(usage.cachedContentTokenCount || 0), 0),
        outputTokens: Number(usage.candidatesTokenCount || 0),
        cacheReadInputTokens: Number(usage.cachedContentTokenCount || 0),
        cacheCreationInputTokens: 0,
      },
    };
  }
}
