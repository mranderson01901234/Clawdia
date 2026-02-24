/**
 * Response text deduplication — removes duplicated paragraphs and
 * overlapping continuations from the final LLM response text.
 *
 * Extracted from tool-loop.ts for clarity.
 */

// ── Internal helpers ───────────────────────────────────────────────────────

/** Collapse whitespace and lower-case for fingerprint comparison. */
function normalizeTextFingerprint(input: string): string {
  return input.replace(/\s+/g, ' ').trim().toLowerCase();
}

// ── Public helpers ─────────────────────────────────────────────────────────

/** Minimum character overlap to consider suffix/prefix a match. */
const DEFAULT_MIN_OVERLAP = 40;

/**
 * Find the longest suffix of `existing` that matches a prefix of `incoming`.
 * Returns the overlap length (0 when none found above `minOverlap`).
 */
export function findMaxOverlapSuffixPrefix(
  existing: string,
  incoming: string,
  minOverlap = DEFAULT_MIN_OVERLAP,
): number {
  const max = Math.min(existing.length, incoming.length);
  for (let size = max; size >= minOverlap; size -= 1) {
    if (existing.slice(-size) === incoming.slice(0, size)) return size;
  }
  return 0;
}

/**
 * Append `part` to the response parts array, skipping full duplicates
 * and trimming suffix/prefix overlap from continuations.
 */
export function appendUniqueResponsePart(parts: string[], part: string): void {
  const incoming = part.trim();
  if (!incoming) return;
  if (parts.length === 0) {
    parts.push(incoming);
    return;
  }

  const current = parts.join('\n').trim();
  if (!current) {
    parts.push(incoming);
    return;
  }

  // Fully duplicated continuation chunk.
  if (current.includes(incoming)) return;

  // If the model restarts and sends the full response again, keep the newer one.
  if (incoming.includes(current) && incoming.length > current.length) {
    parts.splice(0, parts.length, incoming);
    return;
  }

  // Trim overlap when continuation starts with already-emitted suffix.
  const overlap = findMaxOverlapSuffixPrefix(current, incoming);
  if (overlap > 0) {
    const remainder = incoming.slice(overlap).trim();
    if (remainder) parts.push(remainder);
    return;
  }

  parts.push(incoming);
}

/**
 * Post-process the concatenated response text: remove duplicate paragraphs
 * and detect full back-to-back repetition of the entire response.
 */
export function dedupeFinalResponseText(text: string): string {
  if (!text) return '';

  // Remove duplicate paragraphs while preserving order.
  const paragraphs = text.split(/\n{2,}/);
  const seen = new Set<string>();
  const uniqueParagraphs: string[] = [];
  for (const paragraph of paragraphs) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    const fp = normalizeTextFingerprint(trimmed);
    if (trimmed.length > 24 && seen.has(fp)) continue;
    seen.add(fp);
    uniqueParagraphs.push(trimmed);
  }

  const joined = uniqueParagraphs.join('\n\n');
  const normalized = joined.replace(/\s+/g, ' ').trim();

  // If text is repeated back-to-back, keep one copy.
  const half = Math.floor(normalized.length / 2);
  if (
    normalized.length > 200 &&
    normalized.length % 2 === 0 &&
    normalizeTextFingerprint(normalized.slice(0, half)) === normalizeTextFingerprint(normalized.slice(half))
  ) {
    return normalized.slice(0, half).trim();
  }

  return joined.trim();
}
