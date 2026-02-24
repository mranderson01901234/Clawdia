/**
 * API key validation for Anthropic and Gemini providers.
 *
 * Extracted from main.ts (Task 18).
 */

import { getModelsForProvider, getModelProvider, type LLMProvider } from '../../shared/models';
import { createLogger } from '../logger';

const log = createLogger('key-validator');

/**
 * Validate an Anthropic API key by making a minimal messages request.
 *
 * @param key   - The raw API key string.
 * @param model - Optional model ID to validate against (defaults to caller-chosen model).
 * @param getSelectedModel - Callback that returns the currently selected model.
 */
export async function validateAnthropicApiKey(
  key: string,
  model: string | undefined,
  getSelectedModel: () => string,
): Promise<{ valid: boolean; error?: string }> {
  const normalized = key.trim();
  if (!normalized) {
    return { valid: false, error: 'API key is required.' };
  }

  const validationModel = model || getSelectedModel();
  log.info(`[API Request] model=${validationModel} | endpoint=validateApiKey`);

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': normalized,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: validationModel,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (response.ok || response.status === 200) {
      return { valid: true };
    }

    let payload: any = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (response.status === 401) {
      return { valid: false, error: 'Invalid API key.' };
    }
    if (response.status === 403) {
      return { valid: false, error: 'API key lacks permissions. Check your Anthropic console.' };
    }
    return {
      valid: false,
      error: payload?.error?.message || 'Validation failed.',
    };
  } catch {
    return { valid: false, error: 'Could not reach Anthropic API. Check your internet connection.' };
  }
}

/**
 * Validate a Gemini API key by making a minimal generateContent request.
 */
export async function validateGeminiApiKey(
  key: string,
  model?: string,
): Promise<{ valid: boolean; error?: string }> {
  const normalized = key.trim();
  if (!normalized) {
    return { valid: false, error: 'API key is required.' };
  }

  const providerModels = getModelsForProvider('gemini');
  const fallbackModel = providerModels[0]?.id || 'gemini-2.5-flash';
  const validationModel = model && getModelProvider(model) === 'gemini' ? model : fallbackModel;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(validationModel)}:generateContent?key=${encodeURIComponent(normalized)}`;

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'hi' }] }],
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (response.ok || response.status === 200) {
      return { valid: true };
    }

    let payload: any = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (response.status === 401 || response.status === 403) {
      return { valid: false, error: 'Invalid Gemini API key or missing permissions.' };
    }
    return {
      valid: false,
      error: payload?.error?.message || 'Validation failed.',
    };
  } catch {
    return { valid: false, error: 'Could not reach Gemini API. Check your internet connection.' };
  }
}

/**
 * Validate an API key for the given provider.
 */
export async function validateProviderApiKey(
  provider: LLMProvider,
  key: string,
  model: string | undefined,
  getSelectedModel: () => string,
): Promise<{ valid: boolean; error?: string }> {
  if (provider === 'gemini') return validateGeminiApiKey(key, model);
  return validateAnthropicApiKey(key, model, getSelectedModel);
}
