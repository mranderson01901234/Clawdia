import { describe, expect, it } from 'vitest';
import { buildPlanningSystemPrompt, buildSynthesisSystemPrompt } from './agents/research-agent';

describe('research agent system prompts include date context', () => {
  const currentYear = new Date().getFullYear().toString();

  it('planning system prompt includes current year', () => {
    const prompt = buildPlanningSystemPrompt();
    expect(prompt).toContain(currentYear);
  });

  it('planning system prompt includes today\'s date in YYYY-MM-DD format', () => {
    const prompt = buildPlanningSystemPrompt();
    const todayStr = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    expect(prompt).toContain(todayStr);
  });

  it('synthesis system prompt includes current year', () => {
    const prompt = buildSynthesisSystemPrompt();
    expect(prompt).toContain(currentYear);
  });

  it('synthesis system prompt instructs model to flag stale data', () => {
    const prompt = buildSynthesisSystemPrompt();
    // Must have an instruction about not treating old projections as current facts
    expect(prompt.toLowerCase()).toMatch(/stale|outdated|old projection/);
  });

  it('planning system prompt instructs model to include year in search queries', () => {
    const prompt = buildPlanningSystemPrompt();
    expect(prompt.toLowerCase()).toMatch(/year|current year|include.*year|append.*year/);
  });
});

describe('research agent model split', () => {
  it('exports buildPlanningSystemPrompt and buildSynthesisSystemPrompt', () => {
    const planPrompt = buildPlanningSystemPrompt();
    const synthPrompt = buildSynthesisSystemPrompt();
    expect(planPrompt).toBeTruthy();
    expect(synthPrompt).toBeTruthy();
  });

  it('synthesis prompt includes anti-hallucination guardrails', () => {
    const prompt = buildSynthesisSystemPrompt();
    expect(prompt).toContain('NEVER invent model names');
    expect(prompt).toContain('insufficient data found');
    expect(prompt).toContain('[Inference]');
    expect(prompt).toContain('[Source:');
  });

  it('planning prompt includes few-shot examples', () => {
    const prompt = buildPlanningSystemPrompt();
    expect(prompt).toContain('SWE-bench leaderboard');
    expect(prompt).toContain('chatbot arena rankings');
    expect(prompt).toContain('BAD search queries');
  });
});
