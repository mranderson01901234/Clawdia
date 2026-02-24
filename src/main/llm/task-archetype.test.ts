import { describe, expect, it } from 'vitest';
import { classifyArchetype, extractSignals } from './task-archetype';

describe('task-archetype URL/context routing', () => {
  it('does not inherit current tab URL for generic local checks', () => {
    const signals = extractSignals('check system info', 'https://www.google.com');
    expect(signals.hasExplicitUrl).toBe(false);
    expect(signals.hasUrl).toBe(false);

    const strategy = classifyArchetype('check system info', [], 'https://www.google.com');
    expect(strategy.archetype).not.toBe('page-read');
  });

  it('allows current tab fallback only when message references current context', () => {
    const signals = extractSignals('check this page', 'https://www.google.com');
    expect(signals.hasExplicitUrl).toBe(false);
    expect(signals.referencesCurrentContext).toBe(true);
    expect(signals.hasUrl).toBe(true);

    const strategy = classifyArchetype('check this page', [], 'https://www.google.com');
    expect(strategy.archetype).toBe('page-read');
  });

  it('prefers explicit URL over current tab URL', () => {
    const signals = extractSignals('check https://example.com', 'https://www.google.com');
    expect(signals.hasExplicitUrl).toBe(true);
    expect(signals.urls[0]).toBe('https://example.com');

    const strategy = classifyArchetype('check https://example.com', [], 'https://www.google.com');
    expect(strategy.archetype).toBe('page-read');
    expect(strategy.extractedParams.url).toBe('https://example.com');
  });
});

describe('deep-research archetype routing', () => {
  it('routes "best X for Y" comparison queries to deep-research', () => {
    const strategy = classifyArchetype('what is the best LLM for coding', []);
    expect(strategy.archetype).toBe('deep-research');
    expect(strategy.score).toBeGreaterThanOrEqual(0.8);
  });

  it('routes "compare" queries without URLs to deep-research', () => {
    const strategy = classifyArchetype('compare Claude vs GPT for writing code', []);
    expect(strategy.archetype).toBe('deep-research');
  });

  it('routes "recommend" queries to deep-research', () => {
    const strategy = classifyArchetype('recommend me an LLM for data analysis', []);
    expect(strategy.archetype).toBe('deep-research');
  });

  it('routes "top N" queries to deep-research', () => {
    const strategy = classifyArchetype('what are the top 5 AI models for chatting', []);
    expect(strategy.archetype).toBe('deep-research');
  });

  it('does NOT route URL + compare to deep-research (goes to multi-page)', () => {
    const strategy = classifyArchetype(
      'compare these two pages https://example.com https://other.com',
      [],
    );
    expect(strategy.archetype).toBe('multi-page');
  });

  it('sets execution tier to api-only for deep-research', () => {
    const strategy = classifyArchetype('best database for web apps', []);
    expect(strategy.archetype).toBe('deep-research');
    expect(strategy.tier).toBe('api-only');
  });

  it('generates deep_research strategy hint', () => {
    const strategy = classifyArchetype('what are the pros and cons of React vs Vue', []);
    expect(strategy.archetype).toBe('deep-research');
    expect(strategy.systemHint).toContain('deep_research');
  });
});
