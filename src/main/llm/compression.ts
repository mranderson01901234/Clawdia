/**
 * Message compression and tool-result truncation helpers.
 *
 * Pure functions that take conversation messages in and return compressed
 * versions out. Extracted from tool-loop.ts to keep the main loop focused
 * on orchestration.
 */

import type { Message } from '../../shared/types';
import { createLogger } from '../logger';

const compLog = createLogger('compression');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Chars — compact carryover to reduce iterative token growth. */
export const MAX_TOOL_RESULT_IN_HISTORY = 1200;

/** Hard cap on any single tool result before it enters conversation. */
export const MAX_TOOL_RESULT_CHARS = 12_000;

const IMAGE_RESULT_TOKEN_FLOOR = 600;
const IMAGE_RESULT_TOKEN_CEIL = 5_000;

// ---------------------------------------------------------------------------
// Image result detection
// ---------------------------------------------------------------------------

/**
 * Detect a tool result that contains an image (e.g. browser_screenshot).
 * Returns a multi-part content array for the Anthropic API tool_result,
 * or null if the result is a normal text string.
 */
export function parseImageResult(
  result: string,
): Array<{ type: string;[key: string]: unknown }> | null {
  if (!result.startsWith('{"__clawdia_image_result__":true')) return null;
  try {
    const parsed = JSON.parse(result);
    if (!parsed.__clawdia_image_result__ || !parsed.image_base64) return null;
    const blocks: Array<{ type: string;[key: string]: unknown }> = [
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: parsed.media_type || 'image/png',
          data: parsed.image_base64,
        },
      },
    ];
    if (parsed.text) {
      blocks.push({ type: 'text', text: parsed.text });
    }
    return blocks;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Truncation helpers
// ---------------------------------------------------------------------------

/**
 * Truncate a tool result string for storage in conversation history.
 * The LLM already saw the full result in the current iteration;
 * subsequent API calls only need a summary. Kept tight (~375 tokens)
 * to prevent context bloat on Opus which lacks compaction.
 */
export function truncateForHistory(result: string): string {
  if (result.length <= MAX_TOOL_RESULT_IN_HISTORY) return result;
  const MAX = MAX_TOOL_RESULT_IN_HISTORY;
  const SEPARATOR_BUDGET = 60; // room for "[... truncated N chars, ~N lines ...]" line
  const TAIL_RATIO = 0.3;
  const tail = Math.floor((MAX - SEPARATOR_BUDGET) * TAIL_RATIO);
  const head = MAX - SEPARATOR_BUDGET - tail;
  const lineCount = (result.match(/\n/g) || []).length;
  const truncated = result.length - head - tail;
  return `${result.slice(0, head)}\n\n[... truncated ${truncated} chars, ~${lineCount} lines ...]\n\n${result.slice(-tail)}`;
}

/**
 * Per-tool caps on how much result text to keep when the result first enters
 * the conversation. Applied before the message is stored.
 */
export function getToolResultInputCap(toolName: string): number {
  if (toolName === 'browser_read_page') return 3500;
  if (toolName === 'browser_extract' || toolName === 'browser_visual_extract') return 4500;
  if (toolName.startsWith('browser_search') || toolName === 'browser_news' || toolName === 'browser_images' || toolName === 'browser_places' || toolName === 'browser_shopping') return 3000;
  if (toolName === 'shell_exec') return 8000;
  if (toolName === 'file_read') return 12000;
  return 6000;
}

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

export function estimateImageTokensFromBase64(base64: string): number {
  // Base64 length is a poor proxy for image-token accounting, but this is
  // close enough for warning/compression heuristics and avoids 10x overestimates.
  const estimate = Math.ceil(base64.length / 45);
  return Math.min(IMAGE_RESULT_TOKEN_CEIL, Math.max(IMAGE_RESULT_TOKEN_FLOOR, estimate));
}

export function estimateJsonBlockTokens(block: any): number {
  if (!block || typeof block !== 'object') return 0;

  if (block.type === 'tool_result') {
    if (Array.isArray(block.content)) {
      let total = 0;
      for (const part of block.content) {
        if (part?.type === 'text' && typeof part.text === 'string') {
          total += Math.ceil(part.text.length / 4);
        } else if (part?.type === 'image' && part?.source?.type === 'base64') {
          total += estimateImageTokensFromBase64(String(part.source.data || ''));
        }
      }
      return total;
    }
    if (typeof block.content === 'string') {
      return Math.ceil(block.content.length / 4);
    }
  }

  if (block.type === 'tool_use') {
    const inputStr = JSON.stringify(block.input || {});
    return Math.ceil(inputStr.length / 4);
  }

  if (typeof block.text === 'string') {
    return Math.ceil(block.text.length / 4);
  }

  return Math.ceil(JSON.stringify(block).length / 4);
}

export function estimateMessageTokens(msg: Message): number {
  if (typeof msg.content !== 'string') return 0;
  if (!msg.content.startsWith('[')) return Math.ceil(msg.content.length / 4);

  try {
    const parsed = JSON.parse(msg.content);
    if (!Array.isArray(parsed)) return Math.ceil(msg.content.length / 4);
    let total = 0;
    for (const block of parsed) total += estimateJsonBlockTokens(block);
    return total;
  } catch {
    return Math.ceil(msg.content.length / 4);
  }
}

// ---------------------------------------------------------------------------
// Conversation-history compression
// ---------------------------------------------------------------------------

// WeakSet to track messages already compressed — avoids re-parsing JSON on every iteration
const compressedMessages = new WeakSet<Message>();

/**
 * Compress old tool_result messages in the conversation history.
 * Keeps the last `keepFull` tool_result messages at full size;
 * truncates everything older. This dramatically reduces input tokens
 * on iterations 5+ of a tool loop.
 */
export function compressOldToolResults(messages: Message[], keepFull: number = 4): void {
  // Walk backwards to find tool_result messages (stored as JSON arrays)
  let toolResultCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user' || !msg.content.startsWith('[')) continue;

    // Skip if already compressed in a previous iteration
    if (compressedMessages.has(msg)) {
      toolResultCount++;
      continue;
    }

    let parsed: unknown[];
    try {
      parsed = JSON.parse(msg.content);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;

    const hasToolResult = parsed.some(
      (block: any) => block?.type === 'tool_result'
    );
    if (!hasToolResult) continue;

    toolResultCount++;
    if (toolResultCount <= keepFull) continue;

    // Truncate tool result content in this message.
    // For image results (content is an array), strip the image and keep only text.
    let changed = false;
    const compressed = parsed.map((block: any) => {
      if (block?.type !== 'tool_result') return block;

      // Image tool_result: content is an array with image + text blocks
      if (Array.isArray(block.content)) {
        changed = true;
        const textParts = block.content
          .filter((b: any) => b?.type === 'text' && b?.text)
          .map((b: any) => b.text)
          .join('\n');
        return { ...block, content: textParts || '[screenshot — image stripped from history]' };
      }

      if (
        typeof block.content === 'string' &&
        block.content.length > MAX_TOOL_RESULT_IN_HISTORY
      ) {
        changed = true;
        return { ...block, content: truncateForHistory(block.content) };
      }
      return block;
    });

    if (changed) {
      const newMsg = { ...msg, content: JSON.stringify(compressed) };
      messages[i] = newMsg;
      compressedMessages.add(newMsg);
    } else {
      // Mark as checked even if no changes needed — skip JSON.parse next time
      compressedMessages.add(msg);
    }
  }

  // ---- PHASE 2: Compress old tool_use INPUTS (assistant messages) ----
  // File writes, shell commands, etc. embed full file contents in tool_use input.
  // After the tool completes, the LLM doesn't need the full input — just a summary.
  // This is the #1 source of context bloat for multi-file write tasks.
  const TOOL_USE_INPUT_MAX = 1500; // chars to keep from old tool_use inputs
  const BULKY_TOOLS = new Set(['file_write', 'file_edit', 'shell_exec', 'create_document']);
  let toolUseCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    if (compressedMessages.has(msg)) {
      toolUseCount++;
      continue;
    }

    let parsed: unknown[];
    try {
      parsed = JSON.parse(msg.content);
    } catch {
      // Assistant messages might be plain text (final responses)
      continue;
    }
    if (!Array.isArray(parsed)) continue;

    const hasToolUse = parsed.some((block: any) => block?.type === 'tool_use');
    if (!hasToolUse) continue;

    toolUseCount++;
    // Keep the last N tool_use messages at full size too (model-tier aware)
    if (toolUseCount <= keepFull) continue;

    let changed = false;
    const compressedBlocks = parsed.map((block: any) => {
      if (block?.type !== 'tool_use') return block;
      if (!BULKY_TOOLS.has(block.name)) return block;

      const input = block.input;
      if (!input || typeof input !== 'object') return block;

      // Compress file_write: keep path + mode, replace content with byte count summary.
      // After a file is written, the conversation only needs to know WHAT was written WHERE,
      // not the full content. This is the #1 cause of context bloat in multi-file sessions.
      if (block.name === 'file_write' && typeof input.content === 'string' && input.content.length > 200) {
        changed = true;
        const lineCount = (input.content.match(/\n/g) || []).length + 1;
        return {
          ...block,
          input: {
            path: input.path,
            mode: input.mode,
            content: `[written: ${input.content.length} chars, ~${lineCount} lines]`,
          },
        };
      }

      // Compress file_edit: keep path, aggressive truncate old/new strings
      if (block.name === 'file_edit') {
        let editChanged = false;
        const newInput = { ...input };
        if (typeof input.old_string === 'string' && input.old_string.length > 200) {
          newInput.old_string = input.old_string.slice(0, 100) + `\n[... ${input.old_string.length} chars total]`;
          editChanged = true;
        }
        if (typeof input.new_string === 'string' && input.new_string.length > 200) {
          newInput.new_string = input.new_string.slice(0, 100) + `\n[... ${input.new_string.length} chars total]`;
          editChanged = true;
        }
        if (editChanged) {
          changed = true;
          return { ...block, input: newInput };
        }
      }

      // Compress shell_exec: truncate long commands
      if (block.name === 'shell_exec' && typeof input.command === 'string' && input.command.length > TOOL_USE_INPUT_MAX) {
        changed = true;
        return {
          ...block,
          input: {
            ...input,
            command: input.command.slice(0, TOOL_USE_INPUT_MAX) + `\n[... truncated ...]`,
          },
        };
      }

      // Compress create_document: keep filename/format, replace content with summary
      if (block.name === 'create_document' && typeof input.content === 'string' && input.content.length > 200) {
        changed = true;
        return {
          ...block,
          input: {
            filename: input.filename,
            format: input.format,
            title: input.title,
            content: `[document created: ${input.content.length} chars]`,
          },
        };
      }

      return block;
    });

    if (changed) {
      const newMsg = { ...msg, content: JSON.stringify(compressedBlocks) };
      messages[i] = newMsg;
      compressedMessages.add(newMsg);
    } else {
      compressedMessages.add(msg);
    }
  }
}

// ---------------------------------------------------------------------------
// Emergency compression
// ---------------------------------------------------------------------------

/**
 * Emergency compression — when context exceeds ~80K tokens, aggressively
 * truncate ALL tool results and tool_use inputs except the very last message.
 * This is a safety valve to prevent API timeouts on Opus.
 */
export function emergencyCompressMessages(messages: Message[]): void {
  const EMERGENCY_MAX = 800; // chars per tool result/input — very aggressive
  let compressed = 0;

  for (let i = 0; i < messages.length - 1; i++) {
    const msg = messages[i];
    if (typeof msg.content !== 'string' || msg.content.length <= EMERGENCY_MAX) continue;

    let parsed: unknown[];
    try { parsed = JSON.parse(msg.content); } catch { continue; }
    if (!Array.isArray(parsed)) continue;

    let changed = false;
    const newBlocks = parsed.map((block: any) => {
      if (block?.type === 'tool_result' && typeof block.content === 'string' && block.content.length > EMERGENCY_MAX) {
        changed = true;
        compressed++;
        return { ...block, content: block.content.slice(0, EMERGENCY_MAX) + '\n[... emergency truncated ...]' };
      }
      if (block?.type === 'tool_result' && Array.isArray(block.content)) {
        const textOnly = block.content
          .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
          .map((p: any) => p.text)
          .join('\n')
          .trim();
        changed = true;
        compressed++;
        const compactText = textOnly
          ? (textOnly.length > EMERGENCY_MAX ? `${textOnly.slice(0, EMERGENCY_MAX)}\n[... emergency truncated ...]` : textOnly)
          : '[screenshot omitted by emergency compression]';
        return { ...block, content: compactText };
      }
      if (block?.type === 'tool_use' && block.input) {
        const inputStr = JSON.stringify(block.input);
        if (inputStr.length > EMERGENCY_MAX * 2) {
          changed = true;
          compressed++;
          // Keep tool name and a summary of the input
          const summary: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(block.input as Record<string, unknown>)) {
            if (typeof v === 'string' && v.length > 200) {
              summary[k] = v.slice(0, 200) + `... [${v.length} chars truncated]`;
            } else {
              summary[k] = v;
            }
          }
          return { ...block, input: summary };
        }
      }
      return block;
    });

    if (changed) {
      messages[i] = { ...msg, content: JSON.stringify(newBlocks) };
      compressedMessages.add(messages[i]);
    }
  }

  if (compressed > 0) {
    compLog.info(`[EMERGENCY] Compressed ${compressed} blocks to prevent context overflow`);
  }
}
