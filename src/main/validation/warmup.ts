/**
 * Connection warmup — pre-establishes DNS + TCP + TLS connections to API endpoints
 * to eliminate cold-start latency on first real request.
 *
 * Extracted from main.ts (Task 19).
 */

import { createLogger } from '../logger';

const log = createLogger('warmup');

const CONNECTION_WARMUP_TARGETS = [
  'https://api.anthropic.com/',
  'https://generativelanguage.googleapis.com/',
  'https://google.serper.dev/',
];

/**
 * Fire-and-forget HEAD requests to warm DNS/TCP/TLS connections.
 */
export async function warmConnections(): Promise<void> {
  await Promise.allSettled(
    CONNECTION_WARMUP_TARGETS.map((url) =>
      fetch(url, {
        method: 'HEAD',
        signal: AbortSignal.timeout(3000),
      })
    )
  );
}

/**
 * Warm the Anthropic Messages endpoint with a minimal POST request.
 *
 * @param apiKey         - Anthropic API key.
 * @param getSelectedModel - Callback returning the currently selected model ID.
 */
export async function warmAnthropicMessagesConnection(
  apiKey: string,
  getSelectedModel: () => string,
): Promise<void> {
  const key = apiKey.trim();
  if (!key) return;
  const model = getSelectedModel();
  log.debug(`[API Request] model=${model} | endpoint=warmup`);
  try {
    await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1,
        messages: [{ role: 'user', content: '.' }],
      }),
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    // Connection warmup is best effort.
  }
}

/**
 * Warm the Gemini API endpoint with a minimal GET request.
 */
export async function warmGeminiConnection(apiKey: string): Promise<void> {
  const key = apiKey.trim();
  if (!key) return;
  try {
    await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    // Connection warmup is best effort.
  }
}
