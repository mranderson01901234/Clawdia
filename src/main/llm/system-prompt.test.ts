import { describe, expect, it } from 'vitest';
import { getStaticPrompt } from './system-prompt';

describe('system prompt anti-hallucination rules', () => {
  it('includes anti-hallucination rules in standard tier', () => {
    const prompt = getStaticPrompt('standard');
    expect(prompt).toContain('Never fabricate benchmark scores');
    expect(prompt).toContain('insufficient for a comparison');
    expect(prompt).toContain('every row must trace back');
  });

  it('includes anti-hallucination rules in full tier', () => {
    const prompt = getStaticPrompt('full');
    expect(prompt).toContain('Never fabricate benchmark scores');
  });

  it('does NOT include anti-hallucination rules in minimal tier', () => {
    const prompt = getStaticPrompt('minimal');
    expect(prompt).not.toContain('Never fabricate benchmark scores');
  });

  it('includes search vs deep-research guidance in standard tier', () => {
    const prompt = getStaticPrompt('standard');
    expect(prompt).toContain('SEARCH vs. DEEP RESEARCH');
    expect(prompt).toContain('browser_search');
    expect(prompt).toContain('deep_research');
  });

  it('includes search vs deep-research guidance in full tier', () => {
    const prompt = getStaticPrompt('full');
    expect(prompt).toContain('SEARCH vs. DEEP RESEARCH');
  });
});
