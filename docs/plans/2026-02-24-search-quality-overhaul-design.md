# Search Quality Overhaul — Design Document

**Date:** 2026-02-24
**Status:** Approved
**Scope:** Full pipeline — search backend, research agent, task archetype, system prompt, renderer

---

## Problem Statement

Clawdia's search responses have three core issues:

1. **Accuracy**: Both the main LLM and the research agent produce hallucinated model names, fabricated statistics, and confident claims without source backing. The main LLM has no anti-hallucination pressure in its search rules. The research agent uses Haiku for both planning AND synthesis — Haiku is especially prone to filling evidence gaps with plausible-sounding fabrications.
2. **Transparency**: Tool activity (search calls, page reads, evidence gathering) is visible during execution but removed from chat upon completion. Users lose all visibility into what sources were actually consulted.
3. **Presentation**: Tables are basic markdown, no inline citations, no source section, and formatting lacks enterprise polish.

**Key insight**: The test query ("best LLM models for coding") likely never hit the research agent at all. The task archetype classifier scores it as `web-search` (~0.75) via the "search" action verb, generating a strategy hint to use `browser_search`. The main model then does a few browser searches, reads thin snippets, and synthesizes a response itself — with zero anti-hallucination guardrails. Fixing only the research agent would miss the most common failure path.

---

## Design

### Layer 0.5: Main LLM Anti-Hallucination (P0)

**File:** `src/main/llm/system-prompt.ts`

The main system prompt's `SEARCH RULES` section currently has no guardrails against fabrication. Add these rules **inside `CORE_TOOL_RULES`**, directly after the existing `SEARCH RULES` bullet list — same indentation level, same formatting rhythm. Co-locating with the search behavior rules ensures the model treats them as equally important (a standalone section risks being treated as lower-priority):

```
- Never fabricate benchmark scores, model names, rankings, or statistics not present in search results.
- If search snippets are insufficient for a comparison or ranking, say so explicitly. Do not fill gaps with plausible-sounding data.
- When presenting comparative data (tables, rankings), every row must trace back to a specific search result. If you cannot source a claim, omit it.
- Distinguish between data found in search results vs. your own inference. Label inferences clearly.
```

This applies to ALL search-derived responses, not just deep_research outputs.

---

### Layer 1: Research Agent Quality (P0)

**File:** `src/main/llm/agents/research-agent.ts`

#### 1a. Split planner/synthesizer models (tier-aware)

Currently a single `subAgentModelId` (Haiku) handles both planning and synthesis. Split into two, respecting the user's selected model tier:

- **Planner**: Always Haiku — cheap, fast, good enough for decomposing topics into search angles
- **Synthesizer**: User's selected tier if Sonnet or above; falls back to Sonnet if user is on Haiku

```ts
const plannerModelId = resolveModelId('haiku', provider);

// Don't downgrade the user: if they're on Opus, synthesize with Opus
const userModel = store.get('selectedModel') as string;
const userTier = getModelConfig(userModel)?.tier || 'sonnet';
const synthTier = userTier === 'haiku' ? 'sonnet' : userTier;
const synthesizerModelId = resolveModelId(synthTier, provider);
```

#### 1b. Anti-hallucination guardrails in synthesis prompt

Add to `buildSynthesisSystemPrompt()`:

```
- NEVER invent model names, benchmark scores, or statistics not present in the evidence.
- If evidence is missing for a category, explicitly state "insufficient data found" rather than filling gaps.
- Distinguish between data found in sources vs. your own inference. Label inferences with [Inference].
- Every factual claim MUST include [Source: exact-url]. If you cannot cite a source for a claim, do not include the claim.
- If a search angle returned insufficient results, say so rather than generating a generic overview.
```

#### 1c. Planning prompt improvements — few-shot examples

Add few-shot examples to `buildPlanningSystemPrompt()` showing good vs. bad query decomposition (~200 tokens):

```
GOOD search queries (targeted, benchmark-specific):
- "SWE-bench leaderboard 2026" (not "best coding LLM 2026")
- "chatbot arena rankings February 2026" (not "best chat LLM")
- "LLM coding benchmark results HumanEval SWE-bench 2026" (not "LLM performance")

BAD search queries (too generic, will return thin results):
- "best LLM 2026" — too broad, returns listicles
- "LLM search performance" — no established benchmark for this
- "top AI models" — returns marketing pages

If a search angle is unlikely to have strong benchmark data (e.g., "search performance" has no established benchmark), note this in the question field so the synthesizer knows to flag gaps.
```

---

### Layer 1.5: Structured Source Metadata (P1)

**File:** `src/main/llm/agents/research-agent.ts`, `src/shared/types.ts`

The `[Source: url]` citation format is fragile — LLMs truncate URLs, hallucinate paths, or use wrong formats. Instead, pass source URLs as **structured metadata** alongside the response text.

#### Source metadata type

```ts
// In src/shared/types.ts
interface SourceReference {
  url: string;
  title: string;
  domain: string;
  date?: string;
  angleId?: string;     // which research angle found this
  snippetPreview?: string; // first ~100 chars of snippet
}

interface ResearchResponse {
  text: string;            // LLM synthesis (markdown)
  sources: SourceReference[]; // structured, from actual tool data
  toolTrail: ToolTrailEntry[]; // semantically filtered tool calls
}
```

#### Built from actual tool data, not LLM output

The research agent already tracks URLs in `GatheredEvidence.searchResults`. After synthesis:

1. Collect all URLs from `GatheredEvidence[]` into `SourceReference[]`
2. Deduplicate by URL
3. The tool result string stays as-is (synthesis text) — the main LLM needs plain text to reason over
4. Sources and toolTrail are emitted as a **separate IPC event** (`RESEARCH_SOURCES`) that the renderer picks up and attaches to the assistant message
5. This avoids changing the tool result contract — `executeDeepResearch()` still returns `string`
6. The renderer builds the Sources section from the IPC event data — not from parsing `[Source: url]` tags in the LLM text
7. LLM inline citations are a nice-to-have visual, not the source of truth

**Serialization path:**
```
research-agent.ts  → emits IPC_EVENTS.RESEARCH_SOURCES { sources: SourceReference[], toolTrail: ToolTrailEntry[] }
                   → returns synthesis text string (unchanged contract)
renderer/chat.ts   → listens for RESEARCH_SOURCES, attaches to current assistant message
                   → renders Sources section + Research Trail from attached data
```

For non-deep-research responses (main LLM using `browser_search`):
- The tool loop already has access to `toolSearch()` results
- Accumulate URLs from search tool results during the response
- Emit as `SEARCH_SOURCES` IPC event (lighter-weight version of `RESEARCH_SOURCES`)
- Renderer handles both event types identically

---

### Layer 2: Routing & Depth (P1)

#### 2a. Comparison/research archetype

**File:** `src/main/llm/task-archetype.ts`

Add a new `scoreDeepResearch()` scorer:

- **High signals** (~0.85): `best X for Y`, `compare`, `vs`, `versus`, `ranking`, `top N`, `benchmark`, `which is better`, `pros and cons`
- **Medium signals** (~0.6): `recommend`, `recommendation`, `review`, `overview`
- **Negative signal**: If `s.hasExplicitUrl` (user pasted URLs), reduce score by 0.3. Deep research is for open-ended questions, not URL-specific comparisons. URL + "compare" should route to `multi-page`, not `deep-research`.
- Combined with question patterns (question mark, "which", "what are") for final score
- **Execution tier**: `api-only` — add explicit case in `determineTier()` for `'deep-research'` returning `'api-only'`. Without this, it falls through to `'llm-default'` and misses the optimization of excluding browser tools from the tool array.
- **Strategy hint**: `"Use deep_research tool for comprehensive multi-source comparison."`
- **ArchetypeId update**: Add `'deep-research'` to the `ArchetypeId` union type

#### 2b. Increase page read limits

**File:** `src/main/llm/agents/research-agent.ts`

| Parameter | Current (standard) | New (standard) | Deep |
|-----------|-------------------|----------------|------|
| `maxPagesPerAngle` | 1 | 2 | 2 |
| Per-page char limit | 3,000 | 5,000 | 5,000 |
| `maxTotalPages` | 6 | 10 | 12 |

**Smart truncation**: Instead of head-truncating at 5000 chars, preserve the first 3500 chars and last 1500 chars of each page. This catches both intro summaries and conclusion sections, which often contain the key findings.

#### 2c. System prompt guidance

**File:** `src/main/llm/system-prompt.ts`

Add to `CORE_TOOL_RULES`:

```
SEARCH vs. DEEP RESEARCH:
- Simple factual lookups ("what is X", "when did Y happen") → browser_search
- Comparison queries ("best X for Y", "compare A vs B", "top N for Z", "pros and cons of X") → deep_research
- Ranking/benchmark queries → deep_research
- Recommendation requests ("recommend me a...", "which should I use") → deep_research
- If a search returns thin snippets for a complex question, escalate to deep_research
```

---

### Layer 3: Response Transparency & Presentation (P1-P2)

#### 3a. Persistent tool activity trail (scoped)

**Files:** `src/renderer/modules/enhanced-activity-feed.ts`, `src/renderer/modules/chat.ts`

Currently the activity feed is cleared when the response completes. Changes:

- After response completion, convert the activity feed into a static "Research Trail" section
- Render as a collapsible `<details>` block below the assistant message
- **Semantic filtering** — only show meaningful steps:
  - Search queries executed (with query text)
  - Pages read (with URLs)
  - Deep research phases (planning, synthesis)
  - Document creation
- **Exclude internal plumbing**: `browser_read_tabs`, `cache_read`, `browser_observe`, screenshot calls
- Group related calls (e.g., 3 parallel searches → "Searched 3 queries in parallel")
- Collapsed by default; header shows count: "Research Trail (5 steps)"
- Styled consistently with the chat message UI

#### 3b. Source citation rendering (nice-to-have layer)

**File:** `src/renderer/modules/markdown.ts`

Post-process rendered markdown to:

- Detect `[Source: url]` patterns and convert to clickable links with favicon
- Detect bare URLs in responses and linkify them
- This is supplemental — the Sources section (3c) is the source of truth

#### 3c. Collapsible "Sources" section (from structured metadata)

**File:** `src/renderer/modules/chat.ts`

Build from the `SourceReference[]` metadata attached to the message (Layer 1.5), NOT from parsing LLM output:

- Render a "Sources" footer as a collapsible `<details>` block:
  - Badge: "N sources consulted"
  - Each source: favicon + domain + title + full URL (clickable) + date if available
- Deduplicated by URL
- Falls back to extracting URLs from tool results if structured metadata is not present (non-deep-research responses)

#### 3d. Enterprise table styling

**File:** `src/renderer/styles.css` + `src/renderer/modules/markdown.ts`

Upgrade markdown table rendering:

- Alternating row background colors (subtle, e.g., `rgba(255,255,255,0.02)`)
- Sticky header row with distinct background
- Better typography: consistent padding, aligned columns
- Hover highlight on rows
- Optional: click-to-sort on column headers (JS enhancement)
- Border styling: subtle borders, rounded corners on table container
- Responsive: horizontal scroll on narrow viewports

---

## Files Changed

| File | Changes |
|------|---------|
| `src/main/llm/system-prompt.ts` | Anti-hallucination rules inside SEARCH RULES (co-located) + search vs. deep_research guidance |
| `src/main/llm/agents/research-agent.ts` | Split models (tier-aware), anti-hallucination prompts, few-shot planning, page limits, smart truncation, emit RESEARCH_SOURCES IPC event |
| `src/main/llm/task-archetype.ts` | New `scoreDeepResearch()` with URL downweight + `'deep-research'` in ArchetypeId union + `determineTier()` case |
| `src/shared/types.ts` | `SourceReference`, `ToolTrailEntry` types |
| `src/shared/ipc-channels.ts` | Add `RESEARCH_SOURCES` and `SEARCH_SOURCES` to IPC_EVENTS |
| `src/main/llm/tool-loop.ts` | Accumulate source URLs from search tool results, emit SEARCH_SOURCES IPC event |
| `src/renderer/modules/enhanced-activity-feed.ts` | Persistent research trail with semantic filtering |
| `src/renderer/modules/chat.ts` | Sources section from IPC event data, research trail integration |
| `src/renderer/modules/markdown.ts` | Source citation rendering (supplemental), table upgrades |
| `src/renderer/styles.css` | Enterprise table styles, sources section styles, research trail styles |

---

## Implementation Order

1. **P0 — Main LLM anti-hallucination** (system-prompt.ts): Immediate improvement for ALL search responses, not just deep_research.
2. **P0 — Research agent quality** (research-agent.ts): Split models (tier-aware) + anti-hallucination prompts + few-shot planning.
3. **P1 — Routing** (task-archetype.ts + system-prompt.ts): Comparison queries route to deep_research. Add `'deep-research'` to ArchetypeId.
4. **P1 — Structured source metadata** (types.ts + research-agent.ts + tool-loop.ts): Sources from tool data, not LLM output.
5. **P1 — Page depth + smart truncation** (research-agent.ts): More evidence, better truncation.
6. **P1 — Persistent tool trail** (renderer): Semantically filtered, meaningful steps only.
7. **P2 — Sources section** (renderer): Built from structured metadata.
8. **P2 — Source citation rendering** (markdown.ts): Supplemental inline citations.
9. **P2 — Table styling** (CSS + markdown): Enterprise polish.

---

## Success Criteria

- Comparison queries like "best LLM for coding" produce responses with:
  - Every claim backed by a source (verified via structured metadata, not LLM compliance)
  - No fabricated model names or statistics
  - "Insufficient data" noted where evidence is thin
- Main LLM search responses (non-deep-research) also avoid fabrication
- Tool activity persists as semantically filtered Research Trail below responses
- Tables render with enterprise styling (alternating rows, sticky headers, hover)
- Sources section shows all consulted URLs from actual tool data
- Simple factual queries still route to browser_search (no regression in speed)
- User on Opus gets Opus-quality synthesis; user on Haiku gets Sonnet synthesis (no downgrade)

---

## Risks & Mitigations

| Risk | Mitigation |
|------|-----------|
| Sonnet synthesis costs more than Haiku | ~3-5x cost per synthesis call; acceptable given quality improvement. Only used for deep_research, not every message. User on Opus already pays Opus prices. |
| Comparison archetype over-triggers | Conservative regex + score threshold 0.85 for high signals, 0.6 for medium. URL downweight (-0.3) prevents collision with multi-page archetype. Falls back to browser_search if no comparison signals detected. |
| scoreDeepResearch collides with scoreMultiPage | URL downweight on deep-research (-0.3 when `hasExplicitUrl`) ensures URL + "compare" routes to multi-page, not deep-research. |
| LLM still doesn't cite sources inline | Sources section is built from structured tool metadata via IPC — does not depend on LLM citation compliance. Inline citations are supplemental. |
| Increased page reads slow down responses | maxTotalPages capped at 10. Parallel reads via browser_batch. Acceptable ~2-3s increase for much better quality. |
| Few-shot examples in planning prompt add tokens | ~200 tokens. Negligible cost, significant quality improvement in search query targeting. |
| Smart truncation misses mid-page content | First 3500 + last 1500 chars covers intros and conclusions. For truly important mid-page content, increasing the overall limit to 5000 chars is the main lever. |
| determineTier() missing deep-research case | Explicitly handled — returns `'api-only'` to skip browser tools from the tool array. |
