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

/**
 * Remove non-user-facing tool narration and duplicate URL-only lines from
 * assistant output before streaming/final rendering.
 */
export function cleanUserFacingResponse(text: string): string {
  if (!text) return '';
  const lines = text.split('\n');

  const TOOL_PREAMBLE_RE =
    /^(?:i\s+(?:already|have|just)\s+(?:executed|called|ran|used|completed)\b|i\s+(?:used|called)\s+the\b|let\s+me\s+(?:provide|share|give)\b|here(?:'s| is)\s+(?:the|your)\s+(?:comprehensive|consolidated|complete)\s+(?:results?|response))/i;
  const URL_LABEL_RE = /^-?\s*url:\s*https?:\/\/\S+/i;
  const STANDALONE_URL_RE = /^-?\s*https?:\/\/\S+\s*$/i;
  const ORPHAN_PROTOCOL_RE = /^https?:\s*$/i;

  const kept: string[] = [];
  let skippedPreamble = false;
  let idx = 0;
  while (idx < lines.length) {
    const trimmed = lines[idx].trim();
    if (!trimmed) {
      if (skippedPreamble) break;
      idx += 1;
      continue;
    }
    if (TOOL_PREAMBLE_RE.test(trimmed)) {
      skippedPreamble = true;
      idx += 1;
      continue;
    }
    break;
  }

  const bodyStart = idx;
  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (URL_LABEL_RE.test(trimmed) || ORPHAN_PROTOCOL_RE.test(trimmed)) {
      continue;
    }
    if (STANDALONE_URL_RE.test(trimmed)) {
      const prev = kept.length > 0 ? kept[kept.length - 1].trim() : '';
      if (!prev || /\]\(https?:\/\/|https?:\/\/|(?:^|\s)[\w.-]+\.[a-z]{2,}(?:\b|\/)/i.test(prev)) {
        continue;
      }
    }
    kept.push(line);
  }

  const compacted: string[] = [];
  let lastFingerprint = '';
  for (const line of kept) {
    const fp = normalizeTextFingerprint(line);
    if (fp && fp === lastFingerprint) continue;
    compacted.push(line);
    lastFingerprint = fp;
  }

  return compacted.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
