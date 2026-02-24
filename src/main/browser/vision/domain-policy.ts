import { createHash } from 'crypto';
import { store } from '../../store';

// ── Constants ──────────────────────────────────────────────────────────────────
export const MAX_EXTRACT_CHARS = 16_000; // ~4000 tokens heuristic
export const VISION_RESULT_CACHE_TTL_MS = 8 * 60_000;
export const VISION_RESULT_CACHE_MAX_ENTRIES = 220;
export const ROI_ESCALATION_MIN_TEXT = 260;
export const DOMAIN_VISION_POLICY_KEY = 'browserVisionPolicyV1';

// ── Interfaces ─────────────────────────────────────────────────────────────────
export interface DomainVisionPolicy {
  domStrongMinChars: number;
  domStructuredMinChars: number;
  remoteDomMinChars: number;
  roiSuccesses: number;
  roiFailures: number;
  preferFullPageUntil: number;
  updatedAt: number;
}

export interface VisionCacheEntry {
  fingerprint: string;
  extractedText: string;
  createdAt: number;
  mode: 'roi' | 'full';
}

// ── Defaults & caches ──────────────────────────────────────────────────────────
export const DEFAULT_DOMAIN_VISION_POLICY: DomainVisionPolicy = {
  domStrongMinChars: 1400,
  domStructuredMinChars: 900,
  remoteDomMinChars: 1200,
  roiSuccesses: 0,
  roiFailures: 0,
  preferFullPageUntil: 0,
  updatedAt: 0,
};

export const visionResultCache = new Map<string, VisionCacheEntry>();
let domainVisionPolicyCache: Record<string, DomainVisionPolicy> | null = null;

// ── Utility helpers ────────────────────────────────────────────────────────────
export function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function hashToken(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 16);
}

export function normalizeDomain(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Adds a protocol prefix if missing.
 * Duplicated from tools.ts to avoid circular imports.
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

export function getDomainFromUrl(url: string | null): string {
  if (!url) return 'local';
  try {
    return normalizeDomain(new URL(withProtocol(url)).hostname || 'local');
  } catch {
    return 'local';
  }
}

// ── Persistent policy store ────────────────────────────────────────────────────
export function loadDomainVisionPolicyCache(): Record<string, DomainVisionPolicy> {
  if (domainVisionPolicyCache) return domainVisionPolicyCache;
  const raw = store.get(DOMAIN_VISION_POLICY_KEY);
  if (raw && typeof raw === 'object') {
    domainVisionPolicyCache = raw as Record<string, DomainVisionPolicy>;
  } else {
    domainVisionPolicyCache = {};
  }
  return domainVisionPolicyCache;
}

export function saveDomainVisionPolicyCache(): void {
  if (!domainVisionPolicyCache) return;
  store.set(DOMAIN_VISION_POLICY_KEY, domainVisionPolicyCache);
}

export function getDomainVisionPolicy(url: string | null): DomainVisionPolicy {
  const domain = getDomainFromUrl(url);
  const map = loadDomainVisionPolicyCache();
  const policy = map[domain];
  if (!policy) {
    return { ...DEFAULT_DOMAIN_VISION_POLICY };
  }
  return {
    ...DEFAULT_DOMAIN_VISION_POLICY,
    ...policy,
  };
}

export function updateDomainVisionPolicy(url: string | null, updater: (policy: DomainVisionPolicy) => DomainVisionPolicy): DomainVisionPolicy {
  const domain = getDomainFromUrl(url);
  const map = loadDomainVisionPolicyCache();
  const current = getDomainVisionPolicy(url);
  const next = updater(current);
  map[domain] = {
    ...DEFAULT_DOMAIN_VISION_POLICY,
    ...next,
    updatedAt: Date.now(),
  };
  saveDomainVisionPolicyCache();
  return map[domain];
}

// ── Vision result cache management ─────────────────────────────────────────────
export function evictExpiredVisionCache(): void {
  const now = Date.now();
  for (const [key, entry] of visionResultCache.entries()) {
    if (now - entry.createdAt > VISION_RESULT_CACHE_TTL_MS) {
      visionResultCache.delete(key);
    }
  }
  while (visionResultCache.size > VISION_RESULT_CACHE_MAX_ENTRIES) {
    const oldest = visionResultCache.keys().next().value;
    if (!oldest) break;
    visionResultCache.delete(oldest);
  }
}
