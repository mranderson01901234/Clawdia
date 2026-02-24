import { describe, expect, it } from 'vitest';
import { isFreshnessSensitive, appendYearIfMissing } from './freshness';

describe('isFreshnessSensitive', () => {
  // --- Existing keywords that should already work ---
  it('detects "latest"', () => {
    expect(isFreshnessSensitive('latest Claude model')).toBe(true);
  });
  it('detects "today"', () => {
    expect(isFreshnessSensitive('what happened today')).toBe(true);
  });
  it('detects "breaking"', () => {
    expect(isFreshnessSensitive('breaking news')).toBe(true);
  });

  // --- Broader patterns that currently FAIL ---
  it('detects "current price"', () => {
    expect(isFreshnessSensitive('current price of bitcoin')).toBe(true);
  });
  it('detects "who won" (election/award queries)', () => {
    expect(isFreshnessSensitive('who won the Super Bowl')).toBe(true);
  });
  it('detects "what is the score"', () => {
    expect(isFreshnessSensitive('what is the score of the game')).toBe(true);
  });
  it('detects "stock price"', () => {
    expect(isFreshnessSensitive('Apple stock price')).toBe(true);
  });
  it('detects "now" as standalone word', () => {
    expect(isFreshnessSensitive('what is happening now')).toBe(true);
  });
  it('detects "2026" year in query (already fresh)', () => {
    expect(isFreshnessSensitive('AI news 2026')).toBe(true);
  });
  it('detects "weather"', () => {
    expect(isFreshnessSensitive('weather in New York')).toBe(true);
  });
  it('detects "standings" (sports)', () => {
    expect(isFreshnessSensitive('NFL standings')).toBe(true);
  });

  // --- Should NOT be freshness-sensitive ---
  it('does not flag generic historical queries', () => {
    expect(isFreshnessSensitive('history of the Roman Empire')).toBe(false);
  });
  it('does not flag static factual queries', () => {
    expect(isFreshnessSensitive('how does photosynthesis work')).toBe(false);
  });
});

describe('appendYearIfMissing', () => {
  const currentYear = new Date().getFullYear().toString();

  it('appends current year to a query with no year', () => {
    const result = appendYearIfMissing('Claude API pricing');
    expect(result).toContain(currentYear);
    expect(result).toBe(`Claude API pricing ${currentYear}`);
  });

  it('does NOT append year if query already contains a 4-digit year', () => {
    const result = appendYearIfMissing(`Claude API pricing ${currentYear}`);
    expect(result).toBe(`Claude API pricing ${currentYear}`);
    // Should not double-append
    expect(result.split(currentYear).length).toBe(2);
  });

  it('does NOT append year to short queries under 3 words (likely not temporal)', () => {
    const result = appendYearIfMissing('bitcoin');
    expect(result).toBe('bitcoin');
  });

  it('does NOT append year if query already has a past year', () => {
    const result = appendYearIfMissing('React 2023 tutorial');
    expect(result).toBe('React 2023 tutorial');
  });

  it('appends year to a multi-word query about versioned software', () => {
    const result = appendYearIfMissing('OpenAI GPT-4 pricing plans');
    expect(result).toContain(currentYear);
  });
});
