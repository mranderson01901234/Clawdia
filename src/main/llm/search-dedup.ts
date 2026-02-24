/**
 * Search query deduplication — detects when the LLM re-issues a search
 * that is effectively identical to one already executed in the same session.
 *
 * Extracted from tool-loop.ts for clarity.
 */

// ── Types ──────────────────────────────────────────────────────────────────

export interface SearchEntry {
  toolName: string;
  tokens: string[];
  signature: string;
  raw: string;
}

// ── Constants ──────────────────────────────────────────────────────────────

export const SEARCH_TOOL_NAMES = new Set([
  'browser_search',
  'browser_search_rich',
  'browser_news',
  'browser_shopping',
  'browser_places',
  'browser_images',
]);

const SEARCH_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'in', 'is', 'it', 'of', 'on', 'or', 'that',
  'the', 'to', 'was', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'with', 'near', 'latest', 'new', 'news',
  'about', 'vs', 'versus', 'today', 'current', 'now',
]);

/** Minimum token-overlap ratio to consider two queries duplicates. */
const DUPLICATE_OVERLAP_THRESHOLD = 0.7;

// ── Public helpers ─────────────────────────────────────────────────────────

/** Tokenise a search query into sorted, deduplicated, stop-word-free tokens. */
export function normalizeTokens(query: string): string[] {
  return Array.from(
    new Set(
      query
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((token) => token && !SEARCH_STOPWORDS.has(token))
    )
  ).sort();
}

/** Build a stable signature from sorted tokens (used for exact-match check). */
export function makeSearchSignature(tokens: string[]): string {
  return tokens.join('|');
}

/**
 * Returns `true` when `query` is a near-duplicate of any previous search
 * issued by the *same* tool in `history`.
 */
export function isDuplicateSearch(
  toolName: string,
  query: string,
  history: SearchEntry[],
): boolean {
  const tokens = normalizeTokens(query);
  if (!tokens.length) return false;
  const signature = makeSearchSignature(tokens);
  for (const entry of history) {
    // Avoid suppressing distinct search intents across different specialized tools.
    if (entry.toolName !== toolName) continue;
    if (entry.signature === signature) return true;
    if (!entry.tokens.length) continue;
    const overlap = entry.tokens.filter((token) => tokens.includes(token)).length;
    const base = Math.max(entry.tokens.length, tokens.length);
    if (base > 0 && overlap / base >= DUPLICATE_OVERLAP_THRESHOLD) {
      return true;
    }
  }
  return false;
}
