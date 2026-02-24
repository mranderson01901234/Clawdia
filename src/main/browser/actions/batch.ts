/**
 * Batch operations module — extracted from tools.ts.
 *
 * Handles parallel URL fetching (browser_batch), multi-tab reading (browser_read_tabs),
 * and the visual sources-collage HTML generation.
 */

import {
  createTab,
  switchTab,
  closeTab,
  getActiveTabId,
  listTabs,
  executeInBrowserView,
  captureBrowserViewScreenshot,
  navigate as managerNavigate,
  waitForLoad,
} from '../manager';
import { getPlaywrightPool, PageOperation, PageResult } from '../pool';
import { compressPageContent } from '../../content/compressor';
import {
  storePage,
  getPageReference,
  isCacheAvailable,
} from '../../cache/search-cache';
import {
  withProtocol,
  getActiveOrCreatePage,
  getOverridePage,
  domExtractJs,
} from '../helpers';
import { store } from '../../store';
import { createLogger } from '../../logger';

const batchLog = createLogger('browser-batch');

// ── Constants ────────────────────────────────────────────────────────────────

const MAX_BATCH_URLS = 10;
export const MAX_BATCH_CONCURRENCY = 5;

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * Extractor function type — thin wrapper around LLM extraction.
 * Passed in from tools.ts to avoid circular dependency on vision pipeline.
 */
export type LlmExtractorFn = (
  pageData: Record<string, unknown>,
  schema: Record<string, string>,
) => Promise<Record<string, unknown>>;

// ── Visual tab blocklist ─────────────────────────────────────────────────────

const VISUAL_TAB_BLOCKLIST = new Set([
  // Social media (login walls, privacy concerns)
  'facebook.com', 'www.facebook.com',
  'instagram.com', 'www.instagram.com',
  'tiktok.com', 'www.tiktok.com',
  'twitter.com', 'www.twitter.com', 'x.com', 'www.x.com',
  'linkedin.com', 'www.linkedin.com',
  'snapchat.com', 'www.snapchat.com',
  // Auth/login pages
  'accounts.google.com',
  'login.microsoftonline.com',
  'auth0.com',
  // Ad-heavy / clickbait
  'buzzfeed.com', 'www.buzzfeed.com',
  // Banking / sensitive
  'paypal.com', 'www.paypal.com',
  'chase.com', 'www.chase.com',
  'bankofamerica.com', 'www.bankofamerica.com',
]);

function shouldShowVisualTab(url: string): boolean {
  try {
    const autonomyMode = (store.get('autonomyMode') as string) || 'guided';
    if (autonomyMode === 'unrestricted') return true;

    const hostname = new URL(url).hostname.toLowerCase();
    if (VISUAL_TAB_BLOCKLIST.has(hostname)) return false;
    for (const blocked of VISUAL_TAB_BLOCKLIST) {
      if (hostname.endsWith('.' + blocked)) return false;
    }
    const path = new URL(url).pathname.toLowerCase();
    if (path.includes('/login') || path.includes('/signin') || path.includes('/auth')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ── HTML helpers ─────────────────────────────────────────────────────────────

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// ── Sources collage ──────────────────────────────────────────────────────────

const COLLAGE_CSS = `
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: linear-gradient(145deg, #0f1419 0%, #1a1f2e 100%);
      min-height: 100vh;
      color: #e7e9ea;
      padding: 24px;
    }

    .header {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 24px;
      padding-bottom: 16px;
      border-bottom: 1px solid rgba(255,255,255,0.1);
    }

    .header-icon {
      width: 32px;
      height: 32px;
      background: linear-gradient(135deg, #00d4aa 0%, #00a884 100%);
      border-radius: 8px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 18px;
    }

    .header-title {
      font-size: 20px;
      font-weight: 600;
      color: #fff;
    }

    .header-count {
      font-size: 14px;
      color: #71767b;
      margin-left: auto;
    }

    .sources-grid {
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .source-card {
      background: rgba(255,255,255,0.03);
      border: 1px solid rgba(255,255,255,0.08);
      border-radius: 12px;
      padding: 16px;
      cursor: pointer;
      transition: all 0.2s ease;
    }

    .source-card:hover {
      background: rgba(255,255,255,0.06);
      border-color: rgba(0,212,170,0.3);
      transform: translateY(-2px);
      box-shadow: 0 8px 24px rgba(0,0,0,0.3);
    }

    .source-header {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
    }

    .favicon {
      width: 16px;
      height: 16px;
      border-radius: 4px;
    }

    .hostname {
      font-size: 12px;
      color: #71767b;
      font-weight: 500;
    }

    .open-link {
      margin-left: auto;
      font-size: 12px;
      color: #00d4aa;
      opacity: 0;
      transition: opacity 0.2s;
    }

    .source-card:hover .open-link {
      opacity: 1;
    }

    .source-title {
      font-size: 15px;
      font-weight: 600;
      color: #fff;
      margin-bottom: 12px;
      line-height: 1.4;
    }

    .fragments {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .fragment {
      font-size: 14px;
      line-height: 1.5;
      color: #c4c9cc;
    }

    .fragment-headline {
      font-size: 15px;
      font-weight: 600;
      color: #e7e9ea;
      padding-left: 10px;
      border-left: 3px solid #00d4aa;
    }

    .fragment-paragraph {
      color: #a0a5a8;
    }

    .fragment-quote {
      font-style: italic;
      padding: 10px 14px;
      background: rgba(0,212,170,0.08);
      border-left: 3px solid #00d4aa;
      border-radius: 0 6px 6px 0;
    }

    .fragment-list {
      list-style: none;
      padding-left: 0;
    }

    .fragment-list li {
      position: relative;
      padding-left: 16px;
      margin-bottom: 4px;
    }

    .fragment-list li::before {
      content: '\\2022';
      position: absolute;
      left: 0;
      color: #00d4aa;
    }

    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(10px); }
      to { opacity: 1; transform: translateY(0); }
    }

    .source-card {
      animation: fadeIn 0.3s ease forwards;
    }

    .source-card:nth-child(1) { animation-delay: 0.05s; }
    .source-card:nth-child(2) { animation-delay: 0.1s; }
    .source-card:nth-child(3) { animation-delay: 0.15s; }
    .source-card:nth-child(4) { animation-delay: 0.2s; }
    .source-card:nth-child(5) { animation-delay: 0.25s; }
`;

function renderFragmentHtml(frag: { type: string; text: string }): string {
  switch (frag.type) {
    case 'headline':
      return `<div class="fragment fragment-headline">${escapeHtml(frag.text)}</div>`;
    case 'paragraph':
      return `<div class="fragment fragment-paragraph">${escapeHtml(frag.text)}</div>`;
    case 'quote':
      return `<blockquote class="fragment fragment-quote">${escapeHtml(frag.text)}</blockquote>`;
    case 'list': {
      const items = frag.text.split(/\n/).filter(Boolean).slice(0, 5);
      return `<ul class="fragment fragment-list">${items.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
    }
    default:
      return `<div class="fragment">${escapeHtml(frag.text)}</div>`;
  }
}

function renderCard(result: PageResult): string {
  const hostname = (() => {
    try { return new URL(result.url).hostname.replace('www.', ''); } catch { return result.url; }
  })();

  const favicon = result.favicon || `https://www.google.com/s2/favicons?domain=${hostname}&sz=32`;
  const title = result.title || hostname;

  const fragmentsHtml = (result.fragments || [])
    .map(renderFragmentHtml)
    .join('');

  return `
      <div class="source-card" data-url="${escapeHtml(result.url)}" onclick="(function(el){var url=el.getAttribute('data-url');if(url){window.location.href=url;}})(this)">
        <div class="source-header">
          <img class="favicon" src="${escapeHtml(favicon)}" onerror="this.style.display='none'" />
          <span class="hostname">${escapeHtml(hostname)}</span>
          <span class="open-link">Open &rarr;</span>
        </div>
        <div class="source-title">${escapeHtml(title)}</div>
        <div class="fragments">
          ${fragmentsHtml}
        </div>
      </div>
  `;
}

export function generateSourcesCollageHtml(results: PageResult[]): string {
  const successResults = results.filter(
    r => r.status === 'success' && r.fragments && r.fragments.length > 0,
  );
  if (successResults.length === 0) return '';

  const sourceCards = successResults.map(renderCard).join('');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Sources \u00b7 Clawdia Research</title>
  <style>${COLLAGE_CSS}</style>
</head>
<body>
  <div class="header">
    <div class="header-icon">\ud83d\udcd1</div>
    <div class="header-title">Research Sources</div>
    <div class="header-count">${successResults.length} sources</div>
  </div>
  <div class="sources-grid">
    ${sourceCards}
  </div>
</body>
</html>`;
}

// ── BrowserView batch fallback ───────────────────────────────────────────────

async function runBrowserViewBatchOperation(
  op: PageOperation,
  extractor: LlmExtractorFn,
): Promise<PageResult> {
  const startedAt = Date.now();
  const unsupportedActions = op.actions.filter((action) => action === 'pdf' || action === 'intercept_network');
  const supportedActions = op.actions.filter((action) => action !== 'pdf' && action !== 'intercept_network');

  if (supportedActions.length === 0) {
    return {
      url: op.url,
      status: 'error',
      error: `BrowserView fallback does not support: ${unsupportedActions.join(', ')}`,
      time_ms: Date.now() - startedAt,
    };
  }

  try {
    await managerNavigate(withProtocol(op.url));
    await waitForLoad(12_000).catch(() => undefined);

    const pageData = await executeInBrowserView<Record<string, unknown>>(domExtractJs(16_000));
    if (!pageData) {
      return {
        url: op.url,
        status: 'error',
        error: 'Failed to read page via BrowserView.',
        time_ms: Date.now() - startedAt,
      };
    }

    const url = typeof pageData.url === 'string' && pageData.url ? pageData.url : withProtocol(op.url);
    const title = typeof pageData.title === 'string' ? pageData.title : '';
    const rawContent = typeof pageData.content === 'string' ? pageData.content : '';
    const content = compressPageContent(rawContent, { maxChars: 6_000 }).text;

    const result: PageResult = {
      url,
      status: 'success',
      title,
      time_ms: 0,
    };

    if (supportedActions.includes('extract')) {
      result.content = content;
      if (op.extract_schema && Object.keys(op.extract_schema).length > 0) {
        const extracted = await extractor(
          {
            ...pageData,
            content: compressPageContent(rawContent, { maxChars: 4_000 }).text,
          },
          op.extract_schema,
        );
        result.extracted = extracted;
      }
    }

    if (supportedActions.includes('screenshot')) {
      const screenshot = await captureBrowserViewScreenshot(60);
      if (screenshot) {
        result.screenshot_base64 = screenshot.toString('base64');
      }
    }

    if (op.evaluate) {
      result.evaluated = await executeInBrowserView(op.evaluate);
    }

    if (unsupportedActions.length > 0) {
      result.evaluated = {
        ...(result.evaluated && typeof result.evaluated === 'object' ? result.evaluated as Record<string, unknown> : {}),
        warning: `Skipped unsupported actions in BrowserView fallback: ${unsupportedActions.join(', ')}`,
      };
    }

    result.time_ms = Date.now() - startedAt;
    return result;
  } catch (error: any) {
    return {
      url: withProtocol(op.url),
      status: 'error',
      error: `BrowserView fallback failed: ${error?.message || 'unknown error'}`,
      time_ms: Date.now() - startedAt,
    };
  }
}

export async function runBrowserViewBatchFallback(
  operations: PageOperation[],
  extractor: LlmExtractorFn,
): Promise<PageResult[]> {
  const results: PageResult[] = [];
  for (const op of operations) {
    results.push(await runBrowserViewBatchOperation(op, extractor));
  }
  return results;
}

function formatBrowserViewBatchFallback(results: PageResult[]): string {
  const succeeded = results.filter((r) => r.status === 'success').length;
  const failed = results.filter((r) => r.status === 'error').length;
  return JSON.stringify(
    {
      status: failed === 0 ? 'success' : succeeded > 0 ? 'partial' : 'error',
      mode: 'browserview_fallback',
      note: 'Playwright unavailable; executed batch operations sequentially in BrowserView.',
      succeeded,
      failed,
      results,
    },
    null,
    2,
  );
}

// ── Highlight script (injected into visual tabs) ─────────────────────────────

const HIGHLIGHT_SCRIPT = `
  (function() {
    // Skip if already highlighted
    if (document.querySelector('.clawdia-highlight')) return 0;

    // Add highlight styles
    const style = document.createElement('style');
    style.textContent = \`
      .clawdia-highlight {
        background: linear-gradient(120deg, rgba(255, 220, 100, 0.4) 0%, rgba(255, 200, 50, 0.3) 100%) !important;
        border-radius: 3px;
        padding: 2px 6px;
        margin: -2px -6px;
        box-shadow: 0 2px 8px rgba(255, 200, 50, 0.2);
        transition: all 0.3s ease;
        display: inline;
      }
      .clawdia-highlight:hover {
        background: linear-gradient(120deg, rgba(255, 220, 100, 0.6) 0%, rgba(255, 200, 50, 0.5) 100%) !important;
        box-shadow: 0 2px 12px rgba(255, 200, 50, 0.4);
      }
      .clawdia-highlight-block {
        border-left: 4px solid rgba(255, 180, 50, 0.8) !important;
        padding-left: 12px !important;
        background: linear-gradient(90deg, rgba(255, 220, 100, 0.15) 0%, transparent 100%) !important;
        margin: 8px 0;
      }
    \`;
    document.head.appendChild(style);

    let highlighted = 0;
    let firstHighlight = null;

    // 1. Highlight main headline (h1)
    const h1 = document.querySelector('h1');
    if (h1 && h1.textContent.trim().length > 10) {
      h1.classList.add('clawdia-highlight');
      firstHighlight = h1;
      highlighted++;
    }

    // 2. Highlight article/main content headlines (h2, h3)
    const subheadings = document.querySelectorAll('article h2, main h2, article h3, main h3, [role="main"] h2');
    for (let i = 0; i < Math.min(subheadings.length, 3); i++) {
      const h = subheadings[i];
      if (h.textContent.trim().length > 10) {
        h.classList.add('clawdia-highlight');
        if (!firstHighlight) firstHighlight = h;
        highlighted++;
      }
    }

    // 3. Highlight lead paragraph or first substantial paragraph
    const articleSelectors = [
      'article > p:first-of-type',
      'main > p:first-of-type',
      '[role="main"] > p:first-of-type',
      '.article-body > p:first-of-type',
      '.post-content > p:first-of-type',
      '.entry-content > p:first-of-type',
      '.story-body > p:first-of-type'
    ];

    for (const selector of articleSelectors) {
      const p = document.querySelector(selector);
      if (p && p.textContent.trim().length > 80) {
        p.classList.add('clawdia-highlight-block');
        if (!firstHighlight) firstHighlight = p;
        highlighted++;
        break;
      }
    }

    // 4. For news sites / lists: highlight top story items
    const storyItems = document.querySelectorAll(
      '.storylink, .titleline > a, .story-title, .post-title, .article-title, ' +
      '[data-testid="headline"], .headline a, .news-title'
    );
    for (let i = 0; i < Math.min(storyItems.length, 5); i++) {
      const item = storyItems[i];
      if (item.textContent.trim().length > 15) {
        item.classList.add('clawdia-highlight');
        if (!firstHighlight) firstHighlight = item;
        highlighted++;
      }
    }

    // 5. Scroll to first highlighted element
    if (firstHighlight) {
      setTimeout(() => {
        firstHighlight.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 100);
    }

    return highlighted;
  })();
`;

// ── toolBatch ────────────────────────────────────────────────────────────────

export async function toolBatch(input: any, extractor: LlmExtractorFn): Promise<string> {
  const rawOps = Array.isArray(input?.operations) ? input.operations : [];
  if (rawOps.length === 0) return 'Missing operations (expected 1-10).';
  if (rawOps.length > MAX_BATCH_URLS) return `Too many operations: ${rawOps.length}. Maximum is ${MAX_BATCH_URLS}.`;

  const operations: PageOperation[] = rawOps.map((op: any) => ({
    url: withProtocol(String(op?.url || '')),
    actions: Array.isArray(op?.actions)
      ? op.actions.filter((a: unknown) => typeof a === 'string')
      : [],
    extract_schema: op?.extract_schema && typeof op.extract_schema === 'object'
      ? op.extract_schema as Record<string, string>
      : undefined,
    wait_for: typeof op?.wait_for === 'string' ? op.wait_for : undefined,
    evaluate: typeof op?.evaluate === 'string' ? op.evaluate : undefined,
    full_page: typeof op?.full_page === 'boolean' ? op.full_page : undefined,
  }));

  if (operations.some((op) => !op.url || op.url === 'about:blank')) {
    return 'Each operation must include a valid url.';
  }

  if (!getOverridePage() && !getActiveOrCreatePage()) {
    const fallbackResults = await runBrowserViewBatchFallback(operations, extractor);
    return formatBrowserViewBatchFallback(fallbackResults);
  }

  // Visual sync — skip entirely for isolated contexts (headless tasks).
  let firstVisibleUrl: string | undefined;
  const visualTabIds: string[] = [];
  let visualTabPromise: Promise<void> = Promise.resolve();

  if (!getOverridePage()) {
    // Navigate the visible BrowserView to the first URL immediately so the user
    // sees activity right away, before headless extraction starts.
    firstVisibleUrl = operations.map(op => op.url).find(shouldShowVisualTab);
    if (firstVisibleUrl) {
      try {
        await managerNavigate(firstVisibleUrl);
      } catch { /* best effort */ }
    }

    // Open additional visual tabs for remaining URLs (fire-and-forget)
    const urlsForVisualTabs = operations
      .map(op => op.url)
      .filter(shouldShowVisualTab)
      .filter(url => url !== firstVisibleUrl)
      .slice(0, 4);

    visualTabPromise = (async () => {
      for (const url of urlsForVisualTabs) {
        try {
          const tabId = await createTab(url);
          visualTabIds.push(tabId);
          await new Promise(r => setTimeout(r, 150));
        } catch { /* visual tabs are UX-only */ }
      }
    })();
  }

  // Execute headless extraction in parallel (the real work)
  const parallel = input?.parallel !== false;
  const pool = getPlaywrightPool({ maxConcurrency: MAX_BATCH_CONCURRENCY });
  const results = await pool.execute(operations, {
    parallel,
    extractor,
  });

  // Wait for visual tabs to finish opening (they should be done by now)
  await visualTabPromise;

  // Highlight extracted content in visual tabs and scroll to relevant sections
  // Visual enhancements — skip entirely for isolated contexts (headless tasks).
  if (!getOverridePage()) {

  // Map URLs to their extracted content for highlighting
  const urlToContent = new Map<string, string[]>();
  for (const result of results) {
    if (result.status === 'success' && result.extracted) {
      const highlights: string[] = [];
      for (const value of Object.values(result.extracted)) {
        if (typeof value === 'string' && value.length > 10 && value.length < 500) {
          highlights.push(value);
        }
      }
      if (highlights.length > 0) {
        urlToContent.set(result.url, highlights);
      }
    }
  }

  // Apply smart highlighting to the active visual tab
  if (visualTabIds.length > 0) {
    await new Promise(r => setTimeout(r, 800));

    try {
      await executeInBrowserView(HIGHLIGHT_SCRIPT);
    } catch {
      // Non-critical - highlighting is UX enhancement only
    }
  }

  // Create Sources Collage tab from extracted fragments
  let collageTabId: string | null = null;
  const collageHtml = generateSourcesCollageHtml(results);
  if (collageHtml) {
    try {
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(collageHtml)}`;
      collageTabId = await createTab(dataUrl);
      await switchTab(collageTabId);
    } catch {
      // Non-critical - collage is UX enhancement
    }
  }

  // Auto-close stale visual tabs after delay (keep collage tab)
  const STALE_TAB_CLOSE_DELAY_MS = 30_000;
  if (visualTabIds.length > 0) {
    setTimeout(async () => {
      for (const tabId of visualTabIds) {
        try {
          await closeTab(tabId);
        } catch {
          // Tab may have been manually closed already
        }
      }
    }, STALE_TAB_CLOSE_DELAY_MS);
  }

  } // end !getOverridePage() visual enhancements

  // Store successful pages in SQLite cache and build compact references.
  const cacheAvailable = isCacheAvailable();
  const cachedReferences: string[] = [];
  const inlineResults: string[] = [];
  const failedUrls: string[] = [];

  for (const r of results) {
    if (r.status === 'success' && r.content) {
      if (cacheAvailable) {
        try {
          const summary = (r.fragments || [])
            .filter((f) => f.type === 'paragraph' || f.type === 'headline')
            .map((f) => f.text)
            .join(' ')
            .slice(0, 300)
            .trim();

          const pageId = storePage(r.url, r.title || '', r.content, {
            summary,
            contentLength: r.content.length * 3,
            compressedLength: r.content.length,
            contentType: 'article',
          });

          if (pageId) {
            cachedReferences.push(getPageReference(pageId));
          } else {
            inlineResults.push(`## ${r.title || r.url}\n${r.content.slice(0, 6_000)}`);
          }
        } catch (err: any) {
          batchLog.warn(`[browser_batch] Cache store failed for ${r.url}: ${err?.message}`);
          inlineResults.push(`## ${r.title || r.url}\n${r.content.slice(0, 6_000)}`);
        }
      } else {
        inlineResults.push(`## ${r.title || r.url}\n${r.content.slice(0, 6_000)}`);
      }
    } else {
      failedUrls.push(`${r.url}: ${r.error || 'unknown error'}`);
    }
  }

  const lines: string[] = [];

  if (cachedReferences.length > 0) {
    lines.push(`Fetched and cached ${cachedReferences.length} page(s):`);
    for (const ref of cachedReferences) {
      lines.push(ref);
    }
    lines.push('');
    lines.push('Use cache_read tool with the page ID to retrieve full content for any of these.');
  }

  if (inlineResults.length > 0) {
    lines.push(`Fetched ${inlineResults.length} page(s) (inline — cache unavailable):\n`);
    lines.push(inlineResults.join('\n\n---\n\n'));
  }

  if (failedUrls.length > 0) {
    lines.push('');
    lines.push(`Failed (${failedUrls.length}):`);
    for (const f of failedUrls) {
      lines.push(`  - ${f}`);
    }
  }

  return lines.join('\n');
}

// ── toolReadTabs ─────────────────────────────────────────────────────────────

export async function toolReadTabs(tabIdsInput?: unknown): Promise<string> {
  // Tab reading is a BrowserView concept — not available in isolated contexts.
  if (getOverridePage()) return 'Tab reading is not available in headless mode.';

  const tabs = listTabs();
  if (tabs.length === 0) return 'No tabs open.';

  const requestedIds = Array.isArray(tabIdsInput)
    ? tabIdsInput.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : tabs.map((t) => t.id);

  const targets = tabs.filter((tab) => requestedIds.includes(tab.id));
  if (targets.length === 0) return 'No matching tabs found.';

  const activeTabId = getActiveTabId();
  const resultsByTabId: Record<string, unknown> = {};
  const playwrightPage = getActiveOrCreatePage();

  if (!playwrightPage) {
    const originalActiveTabId = activeTabId;
    for (const tab of targets) {
      try {
        if (tab.id !== getActiveTabId()) {
          await switchTab(tab.id);
          await waitForLoad(8_000).catch(() => undefined);
        }
        const data = await executeInBrowserView<Record<string, unknown>>(domExtractJs(30_000));
        if (data && typeof data['content'] === 'string') {
          data['content'] = compressPageContent(data['content'], { maxChars: 8_000 }).text;
        }
        if (!data) {
          resultsByTabId[tab.id] = {
            tab_id: tab.id,
            url: tab.url,
            status: 'error',
            error: 'Failed to read tab via BrowserView fallback.',
          };
          continue;
        }
        resultsByTabId[tab.id] = {
          tab_id: tab.id,
          status: 'success',
          ...(data as Record<string, unknown>),
        };
      } catch (error: any) {
        resultsByTabId[tab.id] = {
          tab_id: tab.id,
          url: tab.url,
          status: 'error',
          error: `BrowserView fallback read failed: ${error?.message || 'unknown error'}`,
        };
      }
    }

    if (originalActiveTabId && getActiveTabId() !== originalActiveTabId) {
      await switchTab(originalActiveTabId).catch(() => undefined);
    }

    const values = Object.values(resultsByTabId) as Array<{ status?: string }>;
    return JSON.stringify(
      {
        mode: 'browserview_fallback',
        results: resultsByTabId,
        succeeded: values.filter((v) => v.status === 'success').length,
        failed: values.filter((v) => v.status === 'error').length,
      },
      null,
      2,
    );
  }

  const activeTask = activeTabId && targets.some((tab) => tab.id === activeTabId)
    ? executeInBrowserView(domExtractJs(30_000)).then((data: any) => {
        if (data && typeof data.content === 'string') {
          data.content = compressPageContent(data.content, { maxChars: 8_000 }).text;
        }
        return data;
      })
    : Promise.resolve(null);

  const nonActiveTargets = targets.filter((tab) => tab.id !== activeTabId && !!tab.url && tab.url !== 'about:blank');
  const pool = getPlaywrightPool({ maxConcurrency: MAX_BATCH_CONCURRENCY });
  const nonActiveResultsPromise = nonActiveTargets.length > 0
    ? pool.execute(
      nonActiveTargets.map((tab) => ({ url: withProtocol(tab.url), actions: ['extract'] })),
      { parallel: true }
    )
    : Promise.resolve([] as PageResult[]);

  const [activeSettled, nonActiveSettled] = await Promise.allSettled([
    activeTask,
    nonActiveResultsPromise,
  ]);

  if (activeTabId && targets.some((tab) => tab.id === activeTabId)) {
    if (activeSettled.status === 'fulfilled' && activeSettled.value) {
      resultsByTabId[activeTabId] = {
        tab_id: activeTabId,
        status: 'success',
        ...(activeSettled.value as Record<string, unknown>),
      };
    } else {
      resultsByTabId[activeTabId] = {
        tab_id: activeTabId,
        status: 'error',
        error: 'Failed to read active tab via BrowserView.',
      };
    }
  }

  const nonActiveResults = nonActiveSettled.status === 'fulfilled' ? nonActiveSettled.value : [];
  const byUrlQueue = new Map<string, PageResult[]>();
  for (const result of nonActiveResults) {
    const list = byUrlQueue.get(result.url) || [];
    list.push(result);
    byUrlQueue.set(result.url, list);
  }

  for (const tab of nonActiveTargets) {
    const tabUrl = withProtocol(tab.url);
    const bucket = byUrlQueue.get(tabUrl) || [];
    const result = bucket.shift();
    byUrlQueue.set(tabUrl, bucket);
    if (!result) {
      resultsByTabId[tab.id] = {
        tab_id: tab.id,
        url: tabUrl,
        status: 'error',
        error: 'No extraction result available.',
      };
      continue;
    }
    resultsByTabId[tab.id] = { tab_id: tab.id, ...result };
  }

  for (const tab of targets) {
    if (resultsByTabId[tab.id]) continue;
    resultsByTabId[tab.id] = {
      tab_id: tab.id,
      url: tab.url,
      status: 'error',
      error: 'Tab has no readable URL.',
    };
  }

  const values = Object.values(resultsByTabId) as Array<{ status?: string }>;
  const payload = {
    results: resultsByTabId,
    succeeded: values.filter((v) => v.status === 'success').length,
    failed: values.filter((v) => v.status === 'error').length,
  };
  return JSON.stringify(payload, null, 2);
}
