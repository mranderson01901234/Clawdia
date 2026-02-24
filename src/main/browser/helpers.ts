import { Page } from 'playwright';
import { AnthropicClient, type LLMClient } from '../llm/client';
import { GeminiClient } from '../llm/gemini-client';
import { store } from '../store';
import { DEFAULT_MODEL, DEFAULT_PROVIDER, type LLMProvider } from '../../shared/models';
import {
  getActivePage,
  listTabs,
  executeInBrowserView,
} from './manager';
import { compressPageContent } from '../content/compressor';
import {
  storePage,
} from '../cache/search-cache';

// ── URL helpers ─────────────────────────────────────────────────────────────────

/**
 * Adds a protocol prefix if missing.
 * Canonical version — imported by tools.ts, vision/domain-policy.ts, vision/pipeline.ts.
 */
export function withProtocol(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return 'about:blank';
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('about:') ||
    trimmed.startsWith('file://')
  ) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

// ── Text helpers ────────────────────────────────────────────────────────────────

/** Default max chars for clampText — matches MAX_EXTRACT_CHARS from vision/domain-policy. */
export const DEFAULT_CLAMP_CHARS = 16_000;

export function clampText(text: string, maxChars = DEFAULT_CLAMP_CHARS): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

// ── JSON helpers ────────────────────────────────────────────────────────────────

export function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/```json\s*([\s\S]*?)\s*```/i);
  if (fenced?.[1]) {
    try {
      const parsed = JSON.parse(fenced[1]);
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      // Continue.
    }
  }

  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    // Continue.
  }

  const objectMatch = trimmed.match(/\{[\s\S]*\}/);
  if (!objectMatch) return null;
  try {
    const parsed = JSON.parse(objectMatch[0]);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

// ── Override page (headless/isolated tool execution) ────────────────────────────

/**
 * Module-level override page for headless/isolated tool execution.
 * When set, all browser tools use this page instead of the interactive BrowserView page.
 * Set via setOverridePage() and cleared after execution.
 */
let _overridePage: Page | null = null;

export function setOverridePage(page: Page | null): void {
  _overridePage = page;
}

export function getOverridePage(): Page | null {
  return _overridePage;
}

/**
 * Returns the current page for tool execution.
 * If an override page is set (headless/isolated context), returns that.
 * Otherwise falls back to the interactive BrowserView page.
 */
export function getActiveOrCreatePage(): Page | null {
  return _overridePage ?? getActivePage();
}

// ── Store / model helpers ───────────────────────────────────────────────────────

export function getSelectedModel(): string {
  return (store.get('selectedModel') as string) || DEFAULT_MODEL;
}

export function getSelectedProvider(): LLMProvider {
  return (store.get('selectedProvider') as LLMProvider | undefined) || DEFAULT_PROVIDER;
}

export function getAnthropicApiKey(): string {
  return ((store.get('anthropicApiKey') as string) || '').trim();
}

export function getGeminiApiKey(): string {
  return ((store.get('geminiApiKey') as string) || '').trim();
}

export function getSharedClient(): LLMClient | null {
  const provider = getSelectedProvider();
  const apiKey = provider === 'gemini' ? getGeminiApiKey() : getAnthropicApiKey();
  if (!apiKey) return null;
  const model = getSelectedModel();
  return provider === 'gemini'
    ? new GeminiClient(apiKey, model)
    : new AnthropicClient(apiKey, model);
}

// ── Tab helpers ─────────────────────────────────────────────────────────────────

export function getTabUrlById(tabId: string): string | null {
  const tab = listTabs().find((t) => t.id === tabId);
  return tab?.url || null;
}

// ── DOM extraction JS snippet ───────────────────────────────────────────────────

export function domExtractJs(maxLen = 8_000): string {
  return `(() => {
    const main = document.querySelector('main, article, [role="main"]') || document.body;
    const links = Array.from(document.querySelectorAll('a[href]')).slice(0, 50).map((a) => ({
      text: (a.textContent || '').trim(),
      href: a.href
    }));
    return {
      title: document.title || '',
      url: location.href,
      content: (main.textContent || '').trim().substring(0, ${maxLen}),
      headings: Array.from(document.querySelectorAll('h1,h2,h3')).map((h) => (h.textContent || '').trim()).filter(Boolean),
      links,
    };
  })()`;
}

// ── BrowserView snapshot helpers ────────────────────────────────────────────────

export async function getBrowserViewSnapshot(maxLen = 30_000): Promise<string | null> {
  const pageData = await executeInBrowserView<Record<string, unknown>>(domExtractJs(maxLen));
  if (!pageData) return null;

  const title = typeof pageData.title === 'string' ? pageData.title : '';
  const url = typeof pageData.url === 'string' && pageData.url ? pageData.url : 'about:blank';
  const rawContent = typeof pageData.content === 'string' ? pageData.content : '';
  const content = compressPageContent(rawContent, { maxChars: 6_000 }).text;

  if (!title && !content) return null;

  if (url && url !== 'about:blank') {
    try {
      storePage(url, title, content, {
        contentType: 'article',
        compressedLength: content.length,
      });
    } catch {
      // Cache storage is best-effort.
    }
  }

  return `${title} (${url})\n\n${content}`;
}

export async function getBrowserViewMeta(): Promise<{ title: string; url: string; width: number; height: number } | null> {
  const meta = await executeInBrowserView<Record<string, unknown>>(`(() => ({
    title: document.title || '',
    url: location.href || 'about:blank',
    width: window.innerWidth || 0,
    height: window.innerHeight || 0
  }))()`);
  if (!meta) return null;
  return {
    title: typeof meta.title === 'string' ? meta.title : '',
    url: typeof meta.url === 'string' ? meta.url : 'about:blank',
    width: Number(meta.width) || 0,
    height: Number(meta.height) || 0,
  };
}
