import { Page } from 'playwright';
import type { LLMClient } from '../../llm/client';
import { compressPageContent } from '../../content/compressor';
import {
  MAX_EXTRACT_CHARS,
  ROI_ESCALATION_MIN_TEXT,
  type DomainVisionPolicy,
  type VisionCacheEntry,
  visionResultCache,
  clampNumber,
  hashToken,
  getDomainFromUrl,
  getDomainVisionPolicy,
  updateDomainVisionPolicy,
  evictExpiredVisionCache,
} from './domain-policy';

// ── Types ───────────────────────────────────────────────────────────────────────

export type VisionMediaType = 'image/png' | 'image/jpeg';

export interface VisionImageInput {
  label: string;
  base64: string;
  mediaType: VisionMediaType;
}

export interface DomVisionProbe {
  text: string;
  mainTextLength: number;
  headingCount: number;
  inputCount: number;
  buttonCount: number;
  linkCount: number;
}

export interface RoiRegion {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

// ── Vision cache helpers ────────────────────────────────────────────────────────

/**
 * Adds a protocol prefix if missing.
 * Local copy to avoid circular imports with tools.ts.
 */
function withProtocol(url: string): string {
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

export function makeVisionCacheKey(url: string | null, mode: 'roi' | 'full'): string {
  const normalizedUrl = url ? withProtocol(url) : 'active-page';
  return `${mode}:${normalizedUrl}`;
}

export function readVisionCache(url: string | null, mode: 'roi' | 'full', fingerprint: string): VisionCacheEntry | null {
  evictExpiredVisionCache();
  const key = makeVisionCacheKey(url, mode);
  const cached = visionResultCache.get(key);
  if (!cached) return null;
  if (cached.fingerprint !== fingerprint) return null;
  return cached;
}

export function writeVisionCache(url: string | null, mode: 'roi' | 'full', fingerprint: string, extractedText: string): void {
  evictExpiredVisionCache();
  const key = makeVisionCacheKey(url, mode);
  visionResultCache.set(key, {
    fingerprint,
    extractedText,
    createdAt: Date.now(),
    mode,
  });
}

// ── Fingerprinting ──────────────────────────────────────────────────────────────

export function buildDomFingerprint(url: string | null, probe: DomVisionProbe, fullPage: boolean, policy: DomainVisionPolicy): string {
  const payload = [
    url || 'active-page',
    fullPage ? 'full' : 'roi',
    probe.mainTextLength,
    probe.headingCount,
    probe.inputCount,
    probe.buttonCount,
    probe.linkCount,
    policy.domStrongMinChars,
    policy.domStructuredMinChars,
    probe.text.slice(0, 2000),
  ].join('|');
  return hashToken(payload);
}

export function buildImageFingerprint(url: string | null, images: VisionImageInput[], fullPage: boolean, policy: DomainVisionPolicy): string {
  const imageSignature = images
    .map((img) => `${img.label}:${img.base64.length}:${img.base64.slice(0, 96)}:${img.base64.slice(-96)}`)
    .join('|');
  const payload = [
    url || 'active-page',
    fullPage ? 'full' : 'roi',
    policy.preferFullPageUntil,
    imageSignature,
  ].join('|');
  return hashToken(payload);
}

// ── Policy helpers ──────────────────────────────────────────────────────────────

export function shouldPreferFullPage(policy: DomainVisionPolicy): boolean {
  return policy.preferFullPageUntil > Date.now();
}

export function updateVisionDomainOutcome(url: string | null, mode: 'roi' | 'full', textLength: number): DomainVisionPolicy {
  return updateDomainVisionPolicy(url, (policy) => {
    const next = { ...policy };
    const roiSuccess = mode === 'roi' && textLength >= ROI_ESCALATION_MIN_TEXT;
    const roiFailure = mode === 'roi' && textLength < ROI_ESCALATION_MIN_TEXT;

    if (roiSuccess) next.roiSuccesses += 1;
    if (roiFailure) next.roiFailures += 1;

    if (roiFailure && next.roiFailures >= 2 && next.roiFailures > next.roiSuccesses) {
      next.preferFullPageUntil = Date.now() + (15 * 60_000);
    } else if (roiSuccess && next.roiSuccesses >= Math.max(3, next.roiFailures * 2)) {
      next.preferFullPageUntil = 0;
    }

    const bias = next.roiFailures - next.roiSuccesses;
    next.domStrongMinChars = clampNumber(1400 + (bias * 120), 1000, 2400);
    next.domStructuredMinChars = clampNumber(900 + (bias * 90), 700, 1900);
    next.remoteDomMinChars = clampNumber(1200 + (bias * 100), 900, 2200);
    return next;
  });
}

export function isDomProbeSufficient(probe: DomVisionProbe, policy: DomainVisionPolicy): boolean {
  const hasStrongContent = probe.mainTextLength >= policy.domStrongMinChars;
  const hasStructuredContent = probe.mainTextLength >= policy.domStructuredMinChars && probe.headingCount >= 3;
  const heavyInteractiveUi = probe.inputCount >= 6 || probe.buttonCount >= 18;
  return (hasStrongContent || hasStructuredContent) && !heavyInteractiveUi;
}

// ── DOM probing ─────────────────────────────────────────────────────────────────

export async function buildDomVisionProbe(page: Page): Promise<DomVisionProbe> {
  const raw = await page.evaluate(() => {
    const main = document.querySelector('main, article, [role="main"]') || document.body;
    const mainText = (main.textContent || '').trim();
    const headingCount = main.querySelectorAll('h1,h2,h3').length;
    const inputCount = document.querySelectorAll('input, textarea, select').length;
    const buttonCount = document.querySelectorAll('button, [role="button"]').length;
    const linkCount = document.querySelectorAll('a[href]').length;
    return { mainText, headingCount, inputCount, buttonCount, linkCount };
  });

  const compressed = compressPageContent(raw.mainText || '', { maxChars: 5_500 }).text;
  return {
    text: compressed,
    mainTextLength: raw.mainText?.length || 0,
    headingCount: raw.headingCount || 0,
    inputCount: raw.inputCount || 0,
    buttonCount: raw.buttonCount || 0,
    linkCount: raw.linkCount || 0,
  };
}

// ── ROI region detection ────────────────────────────────────────────────────────

export async function detectRoiRegions(page: Page): Promise<RoiRegion[]> {
  const regions = await page.evaluate(() => {
    type Region = { label: string; x: number; y: number; width: number; height: number };

    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);

    const rectToRegion = (label: string, rect: DOMRect | null): Region | null => {
      if (!rect) return null;
      const x = clamp(Math.floor(rect.left), 0, vw - 1);
      const y = clamp(Math.floor(rect.top), 0, vh - 1);
      const maxWidth = vw - x;
      const maxHeight = vh - y;
      const width = clamp(Math.floor(rect.width), 120, maxWidth);
      const height = clamp(Math.floor(rect.height), 120, maxHeight);
      if (width < 120 || height < 120) return null;
      return { label, x, y, width, height };
    };

    const list: Region[] = [];
    const seen = new Set<string>();
    const pushUnique = (region: Region | null) => {
      if (!region) return;
      const key = `${region.x}:${region.y}:${region.width}:${region.height}`;
      if (seen.has(key)) return;
      seen.add(key);
      list.push(region);
    };

    const main = document.querySelector('main, article, [role="main"]') as HTMLElement | null;
    const form = document.querySelector('form, [role="form"], input, textarea, select') as HTMLElement | null;
    const nav = document.querySelector('nav, [role="navigation"], aside') as HTMLElement | null;

    pushUnique(rectToRegion('main-content', main?.getBoundingClientRect() || null));
    pushUnique(rectToRegion('form-area', form?.closest('form')?.getBoundingClientRect() || form?.getBoundingClientRect() || null));
    pushUnique(rectToRegion('navigation', nav?.getBoundingClientRect() || null));

    pushUnique({ label: 'viewport-overview', x: 0, y: 0, width: vw, height: Math.min(vh, 900) });
    return list.slice(0, 3);
  });

  return regions;
}

// ── Screenshot capture ──────────────────────────────────────────────────────────

export async function captureVisionInputs(page: Page, fullPage: boolean): Promise<VisionImageInput[]> {
  if (fullPage) {
    const full = await page.screenshot({ type: 'jpeg', quality: 55, fullPage: true, scale: 'css' });
    return [{ label: 'full-page', base64: full.toString('base64'), mediaType: 'image/jpeg' }];
  }

  const regions = await detectRoiRegions(page);
  const images: VisionImageInput[] = [];

  for (const region of regions) {
    try {
      const buffer = await page.screenshot({
        type: 'jpeg',
        quality: 55,
        scale: 'css',
        clip: {
          x: region.x,
          y: region.y,
          width: region.width,
          height: region.height,
        },
      });
      images.push({
        label: region.label,
        base64: buffer.toString('base64'),
        mediaType: 'image/jpeg',
      });
    } catch {
      // Best-effort region capture; continue with others.
    }
  }

  if (images.length === 0) {
    const fallback = await page.screenshot({ type: 'jpeg', quality: 55, fullPage: false, scale: 'css' });
    images.push({ label: 'viewport-fallback', base64: fallback.toString('base64'), mediaType: 'image/jpeg' });
  }

  return images;
}

// ── LLM-based extraction ────────────────────────────────────────────────────────

/**
 * Uses LLM vision to extract readable text from screenshot images.
 * Requires a client factory since the pipeline module does not own the client.
 */
export async function llmVisionExtractText(
  images: VisionImageInput[],
  getClient: () => LLMClient | null,
): Promise<string> {
  const client = getClient();
  if (!client) return 'Missing provider API key for visual extraction.';

  const valid = images.filter((img) => img.base64 && img.base64.length > 0);
  if (valid.length === 0) return 'No image content available for visual extraction.';

  const content: any[] = [
    {
      type: 'text',
      text: `You will receive ${valid.length} screenshot region(s) from a web page. Merge them into one coherent reading order.`,
    },
  ];

  for (const [index, image] of valid.entries()) {
    content.push({ type: 'text', text: `Region ${index + 1}: ${image.label}` });
    content.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: image.mediaType,
        data: image.base64,
      },
    });
  }

  content.push({
    type: 'text',
    text: 'Extract visible text for action planning. Preserve headings, labels, and buttons. Return plain text only.',
  });

  const { text } = await client.complete([
    {
      role: 'user',
      content,
    },
  ], { maxTokens: 1_600 });

  return text.trim();
}

export function normalizedTextLength(text: string): number {
  return text.replace(/\s+/g, ' ').trim().length;
}

/**
 * Resolves vision extraction: checks cache first, falls back to LLM vision.
 */
export async function resolveVisionExtraction(
  sourceUrl: string | null,
  mode: 'roi' | 'full',
  images: VisionImageInput[],
  policy: DomainVisionPolicy,
  getClient: () => LLMClient | null,
): Promise<{ text: string; cacheHit: boolean; fingerprint: string }> {
  const fingerprint = buildImageFingerprint(sourceUrl, images, mode === 'full', policy);
  const cached = readVisionCache(sourceUrl, mode, fingerprint);
  if (cached) {
    return {
      text: cached.extractedText,
      cacheHit: true,
      fingerprint,
    };
  }

  const text = await llmVisionExtractText(images, getClient);
  writeVisionCache(sourceUrl, mode, fingerprint, text);
  return {
    text,
    cacheHit: false,
    fingerprint,
  };
}

/**
 * Extracts structured data from page data object using LLM.
 */
export async function llmExtract(
  pageData: Record<string, unknown>,
  schema: Record<string, string>,
  getClient: () => LLMClient | null,
  clampText: (text: string, maxChars?: number) => string,
  parseJsonObject: (text: string) => Record<string, unknown> | null,
): Promise<Record<string, unknown>> {
  const client = getClient();
  if (!client) {
    return {
      _error: 'Missing provider API key for extraction.',
      _raw: pageData,
    };
  }

  const schemaJson = JSON.stringify(schema, null, 2);
  const pageJson = clampText(JSON.stringify(pageData, null, 2));

  const { text } = await client.complete([
    {
      role: 'user',
      content:
        `Extract data into JSON using this schema (field -> requirement):\n${schemaJson}\n\n` +
        `Source page data:\n${pageJson}\n\n` +
        'Return only a valid JSON object with exactly the schema keys. Use null for unknown values.',
    },
  ], { maxTokens: 700 });

  const parsed = parseJsonObject(text);
  if (parsed) return parsed;

  return {
    _error: 'Failed to parse extraction JSON.',
    _raw_response: clampText(text, 4_000),
    _raw: pageData,
  };
}

/**
 * Extracts structured data from plain text using LLM.
 */
export async function llmExtractFromText(
  sourceText: string,
  schema: Record<string, string>,
  getClient: () => LLMClient | null,
  clampText: (text: string, maxChars?: number) => string,
  parseJsonObject: (text: string) => Record<string, unknown> | null,
  extraInstructions?: string,
): Promise<Record<string, unknown>> {
  const client = getClient();
  if (!client) {
    return {
      _error: 'Missing provider API key for extraction.',
      _raw_text: clampText(sourceText),
    };
  }

  const { text } = await client.complete([
    {
      role: 'user',
      content:
        `Extract JSON using this schema (field -> requirement):\n${JSON.stringify(schema, null, 2)}\n\n` +
        `${extraInstructions ? `${extraInstructions}\n\n` : ''}` +
        `Source text:\n${clampText(sourceText)}\n\n` +
        'Return only one valid JSON object. Use null for unknown fields.',
    },
  ], { maxTokens: 900 });

  const parsed = parseJsonObject(text);
  if (parsed) return parsed;

  return {
    _error: 'Failed to parse extraction JSON.',
    _raw_response: clampText(text, 4_000),
  };
}
