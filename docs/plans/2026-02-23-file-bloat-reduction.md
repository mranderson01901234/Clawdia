# Top-3 File Bloat Reduction Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Reduce the three largest source files (`browser/tools.ts`, `llm/tool-loop.ts`, `main.ts`) from ~10,300 lines to ~5,000 lines through module extraction, dead code pruning, and logic simplification.

**Architecture:** Extract cohesive function groups into focused modules (~100-250 lines each). Original files become thin dispatchers that import from new modules. No behavior changes — every extraction is a pure move + re-export. Dead code is identified by what's no longer imported after extraction.

**Tech Stack:** TypeScript/CommonJS (main process), Electron IPC, Playwright browser automation, Anthropic + Gemini LLM clients.

**Key systems to preserve:**
- Gemini provider (`gemini-client.ts`) — provider-polymorphic via `LLMClient` interface; tool loop is provider-agnostic
- Executor registry (`executor-registry.ts`) — scripted tool sequences that bypass LLM; integrated via `tryRegisteredExecutor()` + `trySimpleBrowserExecutor()` in tool-loop
- Both are provider-agnostic and self-contained; extraction must not break their integration points

---

## Phase 1: `browser/tools.ts` (3,961 lines -> ~1,800)

### Task 1: Extract vision domain policy module

**Files:**
- Create: `src/main/browser/vision/domain-policy.ts`
- Modify: `src/main/browser/tools.ts:442-476`
- Test: compile check only (pure data/types, no logic to unit test)

**Step 1: Create the new module**

Move from `tools.ts` lines 442-476 into `src/main/browser/vision/domain-policy.ts`:
- Constants: `MAX_EXTRACT_CHARS`, `VISION_CACHE_TTL_MS`, `DOMAIN_VISION_POLICY_KEY`
- Interfaces: `DomainVisionPolicy`, `VisionCacheEntry`
- `DEFAULT_DOMAIN_VISION_POLICY` object
- `visionResultCache` Map
- `domainVisionPolicyCache` Map

Export everything. Add a barrel `src/main/browser/vision/index.ts` that re-exports.

**Step 2: Update imports in tools.ts**

Replace the moved block with:
```typescript
import { MAX_EXTRACT_CHARS, VISION_CACHE_TTL_MS, DOMAIN_VISION_POLICY_KEY, DomainVisionPolicy, VisionCacheEntry, DEFAULT_DOMAIN_VISION_POLICY, visionResultCache, domainVisionPolicyCache } from './vision/domain-policy';
```

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS (no type errors)

**Step 4: Commit**

```bash
git add src/main/browser/vision/
git add src/main/browser/tools.ts
git commit -m "refactor: extract vision domain policy from browser/tools"
```

---

### Task 2: Extract vision pipeline module

**Files:**
- Create: `src/main/browser/vision/pipeline.ts`
- Modify: `src/main/browser/tools.ts:698-971`
- Test: compile check

**Step 1: Create the new module**

Move from `tools.ts` lines 698-971 into `src/main/browser/vision/pipeline.ts`:
- `llmExtract()` (698-754)
- `buildDomVisionProbe()` (762-783)
- `detectRoiRegions()` (784-828)
- `captureVisionInputs()` (829-868)
- `llmVisionExtractText()` (869-909)
- `resolveVisionExtraction()` (914-938)
- `llmExtractFromText()` (939-971)

These functions depend on:
- `domainVisionPolicyCache`, `visionResultCache`, `DEFAULT_DOMAIN_VISION_POLICY` from `./domain-policy`
- `getSharedClient()` from `../../llm/client` (or passed as parameter)
- `clampText`, `parseJsonObject` helpers from tools.ts — move those to a shared helpers file (see Task 3)

Export all functions.

**Step 2: Update imports in tools.ts**

Replace the moved functions with imports from `./vision/pipeline`.

**Step 3: Update barrel export**

Add pipeline exports to `src/main/browser/vision/index.ts`.

**Step 4: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 5: Commit**

```bash
git add src/main/browser/vision/
git add src/main/browser/tools.ts
git commit -m "refactor: extract vision pipeline from browser/tools"
```

---

### Task 3: Extract browser helpers module

**Files:**
- Create: `src/main/browser/helpers.ts`
- Modify: `src/main/browser/tools.ts:410-435,653-697`

**Step 1: Create the new module**

Move shared utility functions into `src/main/browser/helpers.ts`:
- `withProtocol()` (410-435)
- `clampText()` (653-656)
- `parseJsonObject()` (657-687)
- Any other small helpers used across multiple extracted modules (check for `getSelectedModel()`, `getTabUrlById()`, etc.)

Export all.

**Step 2: Update imports**

Update `tools.ts`, `vision/pipeline.ts`, and any other files that use these helpers.

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 4: Commit**

```bash
git add src/main/browser/helpers.ts src/main/browser/tools.ts src/main/browser/vision/
git commit -m "refactor: extract shared browser helpers"
```

---

### Task 4: Extract click actions module

**Files:**
- Create: `src/main/browser/actions/click.ts`
- Modify: `src/main/browser/tools.ts:1780-2122`
- Test: compile check

**Step 1: Create the new module**

Move from `tools.ts` into `src/main/browser/actions/click.ts`:
- `tryClickRef()` (1780-1799)
- `isTwitterUrl()` (1800-1808)
- `tryTwitterClickFallback()` (1822-1856)
- `clickFromActionMap()` (1909-1947)
- `toolClick()` (1948-2122)

**Step 2: Generalize Twitter fallback**

While extracting, refactor `tryTwitterClickFallback()`:
- Rename to `tryPlatformClickFallback()`
- Extract the data-testid chain logic into a config map: `{ 'twitter.com': [...selectors], 'x.com': [...selectors] }`
- This makes it extensible without code changes

**Step 3: Update imports in tools.ts**

Replace the moved block with imports. `toolClick` is called from the tool dispatcher — ensure it's re-exported or the dispatcher imports from the new module.

**Step 4: Create barrel**

Create `src/main/browser/actions/index.ts` re-exporting from `click.ts`.

**Step 5: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 6: Commit**

```bash
git add src/main/browser/actions/
git add src/main/browser/tools.ts
git commit -m "refactor: extract click actions, generalize platform fallbacks"
```

---

### Task 5: Extract batch operations module

**Files:**
- Create: `src/main/browser/actions/batch.ts`
- Modify: `src/main/browser/tools.ts:2373-3075`
- Test: compile check

**Step 1: Create the new module**

Move from `tools.ts` into `src/main/browser/actions/batch.ts`:
- `generateSourcesCollageHtml()` (2373-2605)
- `toolBatch()` (2615-2921)
- `toolReadTabs()` (2922-3075)

**Step 2: Simplify `generateSourcesCollageHtml()`**

The inline HTML string building (~230 lines) is brittle. Replace with a template literal approach:
- Extract CSS into a const string at module top
- Build card HTML via a `renderCard()` helper
- Compose final HTML from parts

This doesn't change output, just readability.

**Step 3: Update imports and barrel**

Add batch exports to `src/main/browser/actions/index.ts`.

**Step 4: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 5: Commit**

```bash
git add src/main/browser/actions/
git add src/main/browser/tools.ts
git commit -m "refactor: extract batch operations, simplify collage HTML"
```

---

### Task 6: Extract extraction tools module

**Files:**
- Create: `src/main/browser/actions/extract.ts`
- Modify: `src/main/browser/tools.ts:3076-3536`
- Test: compile check

**Step 1: Create the new module**

Move from `tools.ts` into `src/main/browser/actions/extract.ts`:
- `toolExtract()` (3076-3169)
- `toolVisualExtract()` (3170-3431)
- `toolSearchRich()` (3469-3536)

These depend heavily on the vision pipeline — import from `../vision/pipeline`.

**Step 2: Update imports and barrel**

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 4: Commit**

```bash
git add src/main/browser/actions/
git add src/main/browser/tools.ts
git commit -m "refactor: extract extraction tools from browser/tools"
```

---

### Task 7: Extract form/interaction tools module

**Files:**
- Create: `src/main/browser/actions/form.ts`
- Modify: `src/main/browser/tools.ts:3714-3961`
- Test: compile check

**Step 1: Create the new module**

Move from `tools.ts` into `src/main/browser/actions/form.ts`:
- `toolInteract()` (3714-3818)
- `resolveFormLocator()` (3819-3854)
- `toolFillForm()` (3855-3912)
- `toolDetectAccount()` (3913-3941)
- `toolCacheRead()` (3942-3961)

**Step 2: Deduplicate locator resolution**

`resolveFormLocator()` duplicates playwright locator scanning from `toolActionMap()`. Extract the shared locator resolution logic into `helpers.ts` as `resolvePlaywrightLocator()` and have both call it.

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 4: Commit**

```bash
git add src/main/browser/actions/
git add src/main/browser/helpers.ts
git add src/main/browser/tools.ts
git commit -m "refactor: extract form/interaction tools, dedupe locator resolution"
```

---

### Task 8: Prune and verify browser/tools.ts

**Files:**
- Modify: `src/main/browser/tools.ts`
- Modify: `src/main/llm/tool-loop.ts` (update imports if tool-loop imports directly from tools.ts)

**Step 1: Verify remaining contents**

After all extractions, `tools.ts` should contain only:
- `BROWSER_TOOL_DEFINITIONS` array (lines 55-408)
- Tool dispatcher function (maps tool name -> extracted function)
- Navigation tools: `toolSearch()`, `toolNavigate()`, `toolReadPage()`
- Simple tools: `toolType()`, `toolScroll()`, `toolTab()`, `toolScreenshot()`
- `toolActionMap()` (complex but self-contained at ~230 lines)
- Specialized search wrappers: `toolNews()`, `toolShopping()`, `toolPlaces()`, `toolImages()`

**Step 2: Scan for dead code**

Search for any function that is no longer called from `tools.ts` or any other file. Remove it.

**Step 3: Verify domain key normalization**

Check that domain key normalization (previously duplicated ~5 times) now goes through a single `normalizeDomainKey()` in `helpers.ts`.

**Step 4: Full compile + runtime smoke test**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Run: `npm run build` (or equivalent) to verify the app starts

**Step 5: Commit**

```bash
git add -A src/main/browser/
git commit -m "refactor: browser/tools.ts cleanup complete (~3961 -> ~1800 lines)"
```

---

## Phase 2: `llm/tool-loop.ts` (3,931 lines -> ~2,000)

### Task 9: Extract message compression module

**Files:**
- Create: `src/main/llm/compression.ts`
- Modify: `src/main/llm/tool-loop.ts:828-1260`
- Test: write unit tests for `compressOldToolResults` and `emergencyCompressMessages`

**Step 1: Write failing tests**

Create `src/main/llm/compression.test.ts`:
```typescript
import { compressOldToolResults, emergencyCompressMessages, truncateForHistory } from './compression';

describe('compressOldToolResults', () => {
  it('replaces old tool results with summary text', () => {
    const messages = [
      { role: 'assistant', content: JSON.stringify([{ type: 'tool_use', id: 't1', name: 'browser_read_page', input: {} }]) },
      { role: 'user', content: JSON.stringify([{ type: 'tool_result', tool_use_id: 't1', content: 'A'.repeat(5000) }]) },
      { role: 'assistant', content: 'Here is the summary' },
    ];
    const result = compressOldToolResults(messages, 2);
    // Old tool result should be compressed
    const parsed = JSON.parse(result[1].content);
    expect(parsed[0].content.length).toBeLessThan(5000);
  });
});

describe('truncateForHistory', () => {
  it('truncates strings beyond MAX_TOOL_RESULT_IN_HISTORY', () => {
    const long = 'x'.repeat(2000);
    const result = truncateForHistory(long);
    expect(result.length).toBeLessThanOrEqual(1100); // 1000 + some suffix
  });

  it('passes through short strings unchanged', () => {
    expect(truncateForHistory('short')).toBe('short');
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx vitest run src/main/llm/compression.test.ts`
Expected: FAIL (module doesn't exist)

**Step 3: Create the module**

Move from `tool-loop.ts` into `src/main/llm/compression.ts`:
- `parseImageResult()` (828-859)
- `truncateForHistory()` (860-880)
- `estimateImageTokensFromBase64()` (881-943)
- `compressOldToolResults()` (944-1125)
- `emergencyCompressMessages()` (1126-1260)

Export all functions.

**Step 4: Run tests**

Run: `npx vitest run src/main/llm/compression.test.ts`
Expected: PASS

**Step 5: Update imports in tool-loop.ts**

Replace moved code with:
```typescript
import { parseImageResult, truncateForHistory, estimateImageTokensFromBase64, compressOldToolResults, emergencyCompressMessages } from './compression';
```

**Step 6: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 7: Commit**

```bash
git add src/main/llm/compression.ts src/main/llm/compression.test.ts src/main/llm/tool-loop.ts
git commit -m "refactor: extract message compression from tool-loop"
```

---

### Task 10: Extract search dedup module

**Files:**
- Create: `src/main/llm/search-dedup.ts`
- Modify: `src/main/llm/tool-loop.ts:652-827`
- Test: write unit tests

**Step 1: Write failing tests**

Create `src/main/llm/search-dedup.test.ts`:
```typescript
import { normalizeTokens, isDuplicateSearch } from './search-dedup';

describe('normalizeTokens', () => {
  it('lowercases and deduplicates tokens', () => {
    const result = normalizeTokens('Hello World hello');
    expect(result).toEqual(new Set(['hello', 'world']));
  });
});

describe('isDuplicateSearch', () => {
  it('detects duplicate queries with high overlap', () => {
    const history = [{ query: 'best restaurants NYC', results: [] }];
    expect(isDuplicateSearch('best restaurants in NYC', history)).toBe(true);
  });

  it('allows distinct queries', () => {
    const history = [{ query: 'best restaurants NYC', results: [] }];
    expect(isDuplicateSearch('weather forecast London', history)).toBe(false);
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx vitest run src/main/llm/search-dedup.test.ts`
Expected: FAIL

**Step 3: Create the module**

Move from `tool-loop.ts` into `src/main/llm/search-dedup.ts`:
- `normalizeTokens()` (652-663)
- `isDuplicateSearch()` (668-715)

Also move:
- `findMaxOverlapSuffixPrefix()` (716-757)
- `dedupeFinalResponseText()` (758-827)

into `src/main/llm/response-dedup.ts` (these are response dedup, not search dedup — separate concern).

**Step 4: Run tests**

Run: `npx vitest run src/main/llm/search-dedup.test.ts`
Expected: PASS

**Step 5: Update imports in tool-loop.ts**

**Step 6: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 7: Commit**

```bash
git add src/main/llm/search-dedup.ts src/main/llm/search-dedup.test.ts src/main/llm/response-dedup.ts src/main/llm/tool-loop.ts
git commit -m "refactor: extract search dedup and response dedup from tool-loop"
```

---

### Task 11: Extract fast-path executors module

**Files:**
- Create: `src/main/llm/fast-path-executors.ts`
- Modify: `src/main/llm/tool-loop.ts:298-502`
- Test: compile check (CLI commands are hard to unit test without mocking)

**Step 1: Create the new module**

Move from `tool-loop.ts` into `src/main/llm/fast-path-executors.ts`:
- `buildYtDlpCommand()` (298-328)
- `runYtDlpWithCookies()` (follows buildYtDlpCommand)
- Any wget/curl fast-path construction functions in the 340-502 range

These currently run before the LLM loop in `run()`. They'll be imported and called the same way.

**Step 2: Update imports in tool-loop.ts**

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 4: Commit**

```bash
git add src/main/llm/fast-path-executors.ts src/main/llm/tool-loop.ts
git commit -m "refactor: extract fast-path executors (yt-dlp, wget) from tool-loop"
```

---

### Task 12: Extract tool filtering module

**Files:**
- Create: `src/main/llm/tool-filter.ts`
- Modify: `src/main/llm/tool-loop.ts:259-357`
- Test: compile check

**Step 1: Create the new module**

Move from `tool-loop.ts` into `src/main/llm/tool-filter.ts`:
- `filterToolsForBrowserHealth()` (259-297)
- `applyToolClassFilter()` (340-357)
- Merge `applyExpandedClassFilter()` into `applyToolClassFilter()` — they do the same thing with slightly different filter sets. One function, one pass.

**Step 2: Update imports in tool-loop.ts**

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 4: Commit**

```bash
git add src/main/llm/tool-filter.ts src/main/llm/tool-loop.ts
git commit -m "refactor: extract tool filtering, merge redundant filter passes"
```

---

### Task 13: Extract executor integration from ToolLoop

**Files:**
- Create: `src/main/llm/executors/loop-integration.ts`
- Modify: `src/main/llm/tool-loop.ts:1471-1662`
- Test: compile check

**Step 1: Create the new module**

Move from `tool-loop.ts` into `src/main/llm/executors/loop-integration.ts`:
- `tryRegisteredExecutor()` (1471-1572) — keep together as one unit
- `trySimpleBrowserExecutor()` (1573-1662) — keep together as one unit

These must stay together because they share the same fallback flow. Extract them as standalone async functions that accept a context object (client, messages, tools, emitters) rather than accessing `this.*` properties.

**Important:** These functions integrate with `executor-registry.ts` — verify that `llmExecutorRegistry.match()` and `llmExecutorRegistry.recordTrace()` calls still work after extraction.

**Step 2: Update ToolLoop class**

Replace the methods with thin wrappers that call the extracted functions:
```typescript
private async tryRegisteredExecutor(...) {
  return tryRegisteredExecutorFn(this.buildExecutorContext(), ...);
}
```

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 4: Commit**

```bash
git add src/main/llm/executors/ src/main/llm/tool-loop.ts
git commit -m "refactor: extract executor integration from ToolLoop class"
```

---

### Task 14: Break up `ToolLoop.run()` into phases

**Files:**
- Modify: `src/main/llm/tool-loop.ts` (the `run()` method, ~1663-2989)
- Test: compile check + runtime smoke test

This is the most important task. The 1,100-line `run()` method must be broken into named phases.

**Step 1: Identify phase boundaries**

Read through `run()` and identify these natural phases:
1. **Setup** (~50 lines): archetype classification, tool filtering, strategy hint injection
2. **Fast-path check** (~80 lines): deterministic tier check, yt-dlp/wget
3. **Executor check** (~30 lines): `tryRegisteredExecutor()`, `trySimpleBrowserExecutor()`
4. **LLM iteration loop** (~400 lines): the core `while (iteration < maxIterations)` loop — API call, stream processing, tool dispatch
5. **Streaming HTML handling** (~150 lines): HTML fence detection, BrowserView write queue
6. **Response synthesis** (~100 lines): dedup, compression, final text assembly
7. **Trace recording + cleanup** (~80 lines): strategy cache write, executor trace, prefetch cleanup

**Step 2: Extract each phase as a private method**

```typescript
async run(userMessage: string, ...): Promise<string> {
  const ctx = this.setupContext(userMessage, ...);

  const fastResult = await this.tryFastPath(ctx);
  if (fastResult !== null) return fastResult;

  const executorResult = await this.tryExecutors(ctx);
  if (executorResult !== null) return executorResult;

  const llmResult = await this.runLlmLoop(ctx);

  return this.synthesizeResponse(llmResult, ctx);
}
```

Each extracted method should be 50-200 lines. No method should exceed 300 lines.

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 4: Runtime smoke test**

Start the app, send a simple chat message, verify it responds correctly. Send a browser navigation request, verify it works.

**Step 5: Commit**

```bash
git add src/main/llm/tool-loop.ts
git commit -m "refactor: break ToolLoop.run() into named phases"
```

---

### Task 15: Prune dead code from tool-loop.ts

**Files:**
- Modify: `src/main/llm/tool-loop.ts`

**Step 1: Remove prefetch cache if unused cross-instance**

Check if `consumePrefetchedFile()` and `clearPrefetchCache()` (1261-1330) are called from outside tool-loop.ts. If only used internally and the prefetch behavior is unreliable/unused, remove it.

**Step 2: Check `detectFabrication()`**

This is a 9-line stub (1331-1339) that detects false tool call claims. Check if it ever triggers an action or just logs. If it only logs and never blocks, consider removing or inlining the check.

**Step 3: Clean up redundant tool filtering**

After Task 12 merged the two filter passes, verify no dead filter logic remains in tool-loop.ts.

**Step 4: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 5: Commit**

```bash
git add src/main/llm/tool-loop.ts
git commit -m "refactor: prune dead code from tool-loop"
```

---

## Phase 3: `main.ts` (2,406 lines -> ~1,200)

### Task 16: Extract IPC handler modules

**Files:**
- Create: `src/main/ipc/chat-handlers.ts`
- Create: `src/main/ipc/settings-handlers.ts`
- Create: `src/main/ipc/browser-handlers.ts`
- Create: `src/main/ipc/document-handlers.ts`
- Create: `src/main/ipc/account-handlers.ts`
- Create: `src/main/ipc/memory-handlers.ts`
- Create: `src/main/ipc/executor-handlers.ts`
- Create: `src/main/ipc/task-handlers.ts`
- Create: `src/main/ipc/dashboard-handlers.ts`
- Create: `src/main/ipc/capability-handlers.ts`
- Modify: `src/main/main.ts:1434-2353`
- Test: compile check

**Step 1: Define handler registration pattern**

Each handler module exports a `register(deps)` function:
```typescript
// src/main/ipc/chat-handlers.ts
import { handleValidated } from '../ipc-validator';
import { IPC } from '../../shared/ipc-channels';

interface ChatHandlerDeps {
  getClient: (apiKey: string, model: string) => LLMClient;
  store: Store;
  mainWindow: BrowserWindow | null;
  // ... only what this handler group needs
}

export function registerChatHandlers(deps: ChatHandlerDeps): void {
  handleValidated(IPC.CHAT_SEND, ..., async (_event, payload) => {
    // ... existing handler logic
  });
  // ... other chat handlers
}
```

**Step 2: Extract each handler group**

Move handler blocks from `setupIpcHandlers()` into their respective modules:
- Chat handlers (1436-1527) -> `chat-handlers.ts`
- API key + provider + model + autonomy + settings (1529-1704) -> `settings-handlers.ts`
- Browser handlers (search `BROWSER_` channels) -> `browser-handlers.ts`
- Document handlers (1710-1726) -> `document-handlers.ts`
- Account handlers (1766-1774) -> `account-handlers.ts`
- Memory handlers (1779-1787) -> `memory-handlers.ts`
- Executor handlers (1828-1844) -> `executor-handlers.ts`
- Task handlers (1897-1948) -> `task-handlers.ts`
- Dashboard handlers (1845-1860) -> `dashboard-handlers.ts`
- Capability/MCP handlers -> `capability-handlers.ts`

**Step 3: Rewrite `setupIpcHandlers()` as a thin dispatcher**

```typescript
function setupIpcHandlers(): void {
  const deps = { getClient, store, mainWindow, ... };
  registerChatHandlers(deps);
  registerSettingsHandlers(deps);
  registerBrowserHandlers(deps);
  registerDocumentHandlers(deps);
  registerAccountHandlers(deps);
  registerMemoryHandlers(deps);
  registerExecutorHandlers(deps);
  registerTaskHandlers(deps);
  registerDashboardHandlers(deps);
  registerCapabilityHandlers(deps);
}
```

This replaces ~920 lines with ~15 lines.

**Step 4: Create barrel**

Create `src/main/ipc/index.ts` exporting all register functions.

**Step 5: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 6: Commit**

```bash
git add src/main/ipc/ src/main/main.ts
git commit -m "refactor: extract IPC handlers into domain-specific modules"
```

---

### Task 17: Extract MCP runtime manager

**Files:**
- Create: `src/main/mcp/runtime-manager.ts`
- Modify: `src/main/main.ts:674-712`
- Test: compile check

**Step 1: Create the new module**

Move `startMcpRuntimeManager()` and related MCP server lifecycle code (lines 674-712, plus any health polling helpers nearby) into `src/main/mcp/runtime-manager.ts`.

**Step 2: Update imports in main.ts**

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 4: Commit**

```bash
git add src/main/mcp/ src/main/main.ts
git commit -m "refactor: extract MCP runtime manager from main.ts"
```

---

### Task 18: Extract API key validation

**Files:**
- Create: `src/main/validation/key-validator.ts`
- Modify: `src/main/main.ts:855-949`
- Test: compile check

**Step 1: Create the new module**

Move from `main.ts` into `src/main/validation/key-validator.ts`:
- `validateAnthropicApiKey()` (855-905)
- `validateGeminiApiKey()` (906-949)

**Step 2: Update imports in main.ts**

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 4: Commit**

```bash
git add src/main/validation/ src/main/main.ts
git commit -m "refactor: extract API key validation from main.ts"
```

---

### Task 19: Extract connection warmup

**Files:**
- Create: `src/main/validation/warmup.ts` (or add to `key-validator.ts` if small enough)
- Modify: `src/main/main.ts:788-855`
- Test: compile check

**Step 1: Create the new module**

Move from `main.ts` into `src/main/validation/warmup.ts`:
- `warmConnections()` (788-798)
- `warmAnthropicMessagesConnection()` and any related warming functions

**Step 2: Update imports in main.ts**

**Step 3: Compile check**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: PASS

**Step 4: Commit**

```bash
git add src/main/validation/ src/main/main.ts
git commit -m "refactor: extract connection warmup from main.ts"
```

---

### Task 20: Prune and verify main.ts

**Files:**
- Modify: `src/main/main.ts`

**Step 1: Verify remaining contents**

After all extractions, `main.ts` should contain only:
- Imports (~50 lines)
- `getClient()` with cache (~25 lines)
- `createWindow()` (~400 lines — large but cohesive, leave for now)
- `setupIpcHandlers()` (~15 lines — thin dispatcher)
- `gracefulShutdown()` (~50 lines)
- App lifecycle (`app.whenReady()`, `app.on('window-all-closed')`, etc.)
- Globals and state

Target: ~1,200 lines.

**Step 2: Scan for dead imports**

Remove any imports that are no longer used after extraction.

**Step 3: Full compile + runtime smoke test**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Start the app. Verify: settings load, chat works, browser navigates, executors fire.

**Step 4: Commit**

```bash
git add src/main/main.ts
git commit -m "refactor: main.ts cleanup complete (~2406 -> ~1200 lines)"
```

---

## Phase 4: Final verification

### Task 21: Full integration test

**Step 1: Build the project**

Run: `npm run build`
Expected: No errors

**Step 2: Start the app**

Run: `npm start`
Expected: App launches, main window appears

**Step 3: Test critical paths**

1. Send a chat message -> verify response
2. Navigate browser to a URL -> verify page loads
3. Check executor mode in settings -> verify it shows specs
4. Switch model to Gemini (if key available) -> verify it responds
5. Check dashboard suggestions load

**Step 4: Run existing tests**

Run: `npx vitest run`
Expected: All existing tests pass

**Step 5: Final commit**

```bash
git add -A
git commit -m "refactor: file bloat reduction complete - top 3 files reduced ~51%"
```

---

## Summary

| Phase | Tasks | Files Created | Lines Moved |
|-------|-------|---------------|-------------|
| Phase 1: browser/tools.ts | Tasks 1-8 | ~10 modules | ~2,100 |
| Phase 2: llm/tool-loop.ts | Tasks 9-15 | ~7 modules | ~1,900 |
| Phase 3: main.ts | Tasks 16-20 | ~13 modules | ~1,200 |
| Phase 4: verification | Task 21 | 0 | 0 |

**Expected result:** 3 files go from ~10,300 lines to ~5,000 lines. ~30 new focused modules averaging 100-200 lines each.

**New directory structure:**
```
src/main/
  browser/
    tools.ts          (~1,800 lines, down from 3,961)
    helpers.ts         (new)
    vision/
      domain-policy.ts (new)
      pipeline.ts      (new)
      index.ts         (new)
    actions/
      click.ts         (new)
      batch.ts         (new)
      extract.ts       (new)
      form.ts          (new)
      index.ts         (new)
  llm/
    tool-loop.ts       (~2,000 lines, down from 3,931)
    compression.ts     (new)
    search-dedup.ts    (new)
    response-dedup.ts  (new)
    fast-path-executors.ts (new)
    tool-filter.ts     (new)
    executors/
      loop-integration.ts (new)
  ipc/
    chat-handlers.ts    (new)
    settings-handlers.ts (new)
    browser-handlers.ts  (new)
    document-handlers.ts (new)
    account-handlers.ts  (new)
    memory-handlers.ts   (new)
    executor-handlers.ts (new)
    task-handlers.ts     (new)
    dashboard-handlers.ts (new)
    capability-handlers.ts (new)
    index.ts             (new)
  mcp/
    runtime-manager.ts   (new)
  validation/
    key-validator.ts     (new)
    warmup.ts            (new)
  main.ts              (~1,200 lines, down from 2,406)
```
