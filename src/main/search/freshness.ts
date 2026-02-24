/**
 * Shared freshness/date utilities for search and research pipelines.
 *
 * Centralises:
 *  - isFreshnessSensitive()  — detects queries that need live data
 *  - appendYearIfMissing()   — adds the current year to temporal queries
 */

// Broad freshness signals — covers both explicit keywords and implicit patterns
// that indicate the user wants current / real-time information.
const FRESHNESS_HINT_REGEX =
  /\b(latest|today|yesterday|this week|this month|just announced|breaking|new release|released|launch|launched|recent|current|up[-\s]?to[-\s]?date|live|right now|minute|minutes|hour|hours|now|who won|score|standings|weather|stock price|\d{4})\b/i;

export function isFreshnessSensitive(query: string): boolean {
  return FRESHNESS_HINT_REGEX.test(query);
}

// 4-digit year pattern — matches years in a plausible range (2000-2099)
const YEAR_RE = /\b20\d{2}\b/;

/**
 * Append the current year to a search query when:
 *  - The query is 3+ words (short single-term queries like "bitcoin" don't need it)
 *  - The query doesn't already contain a 4-digit year
 *
 * This nudges search backends to prefer fresh pages indexed in the current year.
 */
export function appendYearIfMissing(query: string): string {
  const words = query.trim().split(/\s+/);
  if (words.length < 3) return query;
  if (YEAR_RE.test(query)) return query;
  return `${query} ${new Date().getFullYear()}`;
}
