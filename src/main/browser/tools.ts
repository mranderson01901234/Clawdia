import { Page } from 'playwright';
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
} from './manager';
import { dismissPopups } from './popup-dismissal';
import {
  search as apiSearch,
  SearchResult,
  setPlaywrightSearchFallback,
  searchNews,
  searchShopping,
  searchPlaces,
  searchImages,
} from '../search/backends';
import type { ConsensusResult } from '../search/backends';
import { getPlaywrightPool, PageOperation, PageResult } from './pool';
import { createLogger, perfLog } from '../logger';
import { compressPageContent } from '../content/compressor';
import {
  storePage,
  getPage,
  getPageByUrl,
  getPageSection,
  getPageReference,
  isCacheAvailable,
  CACHE_MAX_AGE,
} from '../cache/search-cache';
import { store } from '../store';
import { detectAccountOnPage } from '../accounts/detector';
import { findAccount, addAccount, touchAccount } from '../accounts/account-store';
import { siteKnowledge } from '../learning';
import { resolveAuthenticatedUrl } from '../tasks/service-urls';
import {
  ROI_ESCALATION_MIN_TEXT,
  type VisionImageInput,
  clampNumber,
  getDomainFromUrl,
  getDomainVisionPolicy,
  // Vision pipeline functions
  readVisionCache,
  writeVisionCache,
  buildDomFingerprint,
  shouldPreferFullPage,
  updateVisionDomainOutcome,
  isDomProbeSufficient,
  buildDomVisionProbe,
  captureVisionInputs,
  normalizedTextLength,
  resolveVisionExtraction,
  llmExtract as _llmExtractRaw,
  llmExtractFromText as _llmExtractFromTextRaw,
} from './vision';
import {
  withProtocol,
  clampText,
  parseJsonObject,
  getActiveOrCreatePage,
  getOverridePage,
  setOverridePage,
  getSharedClient,
  getTabUrlById,
  domExtractJs,
  getBrowserViewSnapshot,
  getBrowserViewMeta,
} from './helpers';
import {
  toolClick,
  tryClickRef,
  isPlatformWithFallback,
  focusPlatformComposer,
  type ClickToolDeps,
  toolBatch,
  toolReadTabs,
  runBrowserViewBatchFallback,
  MAX_BATCH_CONCURRENCY,
} from './actions';

const toolsLog = createLogger('browser-tools');

export interface BrowserToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export const BROWSER_TOOL_DEFINITIONS: BrowserToolDefinition[] = [
  {
    name: 'browser_search',
    description:
      'Search Google and return top results with title, URL, and snippet. Snippets often directly answer factual questions. For time-sensitive queries (pricing, docs, APIs, news), include the current year in the query.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query. Include current year for time-sensitive topics.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate to a URL and return title + a structured page snapshot.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to navigate to' },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_read_page',
    description:
      'Read a page and return a structured text snapshot. Default reads the current visible page (best for follow-up clicking/typing). Optional url performs a direct URL read; use this for analysis/extraction, not immediate click refs.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional URL to read directly' },
      },
    },
  },
  {
    name: 'browser_action_map',
    description:
      'Return an accessibility-first map of actionable UI elements (role, label/name, stable_id, selector, bounding box). Use this before complex clicking/typing on dense dashboards.',
    input_schema: {
      type: 'object',
      properties: {
        max_items: {
          type: 'number',
          description: 'Maximum number of elements to return. Default 80, max 200.',
        },
      },
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element. Provide EITHER ref (text/accessible name), OR x+y coordinates (from a screenshot), OR selector (CSS selector). For icon-only buttons or elements without text, take a browser_screenshot first, then click using x,y coordinates.',
    input_schema: {
      type: 'object',
      properties: {
        ref: {
          type: 'string',
          description: 'Visible text / accessible name of the element to click',
        },
        x: {
          type: 'number',
          description: 'X coordinate in pixels (from screenshot). Use with y.',
        },
        y: {
          type: 'number',
          description: 'Y coordinate in pixels (from screenshot). Use with x.',
        },
        selector: {
          type: 'string',
          description: 'CSS selector to click (e.g. "button[aria-label=Menu]", "[data-testid=sidebar-toggle]")',
        },
      },
    },
  },
  {
    name: 'browser_type',
    description: 'Type text into an input (by ref) or currently focused element.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type' },
        ref: { type: 'string', description: 'Optional input label/placeholder/name' },
        pressEnter: { type: 'boolean', description: 'Press Enter after typing' },
      },
      required: ['text'],
    },
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the current page up or down by a number of pixels.',
    input_schema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'] },
        amount: { type: 'number', description: 'Scroll amount in pixels. Defaults to 600.' },
      },
    },
  },
  {
    name: 'browser_tab',
    description:
      'Manage tabs. Actions: new (optional url), list, switch (tabId), close (tabId).',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['new', 'list', 'switch', 'close'] },
        tabId: { type: 'string' },
        url: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Take a screenshot of the active page. Returns the actual image so you can SEE the page. Use this when you need to identify elements visually — especially icon-only buttons, narrow sidebars, or elements that browser_read_page cannot describe. After viewing the screenshot, use browser_click with x/y coordinates to click specific elements.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'browser_news',
    description:
      'Search recent news articles. Returns headlines, sources, dates, and snippets. Use for questions about current events, recent developments, or "what happened with X."',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'News search query' },
      },
      required: ['query'],
    },
  },
  {
    name: 'browser_shopping',
    description:
      'Search for products with prices and ratings. Use for questions like "how much does X cost", "best X under $Y", "compare prices of X." Returns product name, price, store, and rating.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Product search query' },
      },
      required: ['query'],
    },
  },
  {
    name: 'browser_places',
    description:
      'Search for local businesses, restaurants, stores. Returns name, address, rating, hours, phone. Use for "where is X", "when does X close", "restaurants near Y."',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Place or business search query' },
      },
      required: ['query'],
    },
  },
  {
    name: 'browser_images',
    description:
      'Search for images. Returns image URLs and titles. Use when the user asks to see what something looks like, find pictures of X, etc.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Image search query' },
      },
      required: ['query'],
    },
  },
  {
    name: 'browser_batch',
    description:
      'Execute operations on multiple web pages in parallel. Use this for any task that involves visiting more than one URL. Supports extraction, screenshots, PDF generation, and network interception.',
    input_schema: {
      type: 'object',
      properties: {
        operations: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              actions: {
                type: 'array',
                items: { type: 'string', enum: ['extract', 'screenshot', 'pdf', 'intercept_network'] },
              },
              extract_schema: {
                type: 'object',
                additionalProperties: { type: 'string' },
              },
              wait_for: { type: 'string' },
              evaluate: { type: 'string' },
              full_page: { type: 'boolean' },
            },
            required: ['url', 'actions'],
          },
        },
        parallel: { type: 'boolean', description: 'Run operations in parallel. Defaults to true.' },
      },
      required: ['operations'],
    },
  },
  {
    name: 'browser_read_tabs',
    description:
      'Read content from multiple open browser tabs at once without switching. If tab_ids is omitted, reads all open tabs.',
    input_schema: {
      type: 'object',
      properties: {
        tab_ids: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'browser_extract',
    description: 'Extract structured data from a page using a schema and return JSON.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        tab_id: { type: 'string' },
        schema: {
          type: 'object',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['schema'],
    },
  },
  {
    name: 'browser_visual_extract',
    description:
      'Screenshot a page and extract visible text using vision OCR. Use when DOM extraction returns minimal text. Higher token cost due image input.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        tab_id: { type: 'string' },
        full_page: { type: 'boolean' },
      },
    },
  },
  {
    name: 'browser_search_rich',
    description:
      'Search and extract structured entity data (company/person/product/topic) from top sources.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        entity_type: { type: 'string' },
        extract: { type: 'array', items: { type: 'string' } },
      },
      required: ['query'],
    },
  },
  {
    name: 'cache_read',
    description:
      'Retrieve the full cached content of a previously fetched web page by its cache ID. Use this when you need detailed information from a page you\'ve already visited. The page content has been cleaned and compressed for efficient reading.',
    input_schema: {
      type: 'object',
      properties: {
        page_id: {
          type: 'string',
          description: 'The cache ID (e.g., \'abc123\' from a [cached:abc123] reference)',
        },
        section: {
          type: 'string',
          description: 'Optional: request only a specific section by keyword (e.g., \'pricing\', \'features\'). Returns the most relevant ~5000 chars instead of the full page.',
        },
      },
      required: ['page_id'],
    },
  },
  {
    name: 'browser_detect_account',
    description: 'Detect the logged-in user account on the current page and save it to the account registry. Use this when you want to confirm which account is active on the current site.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'browser_interact',
    description: 'Execute a sequence of browser actions in one call. Prefer this over separate browser_click/browser_type/browser_scroll calls for 2+ sequential actions. Use url to combine navigation with interaction.',
    input_schema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Optional: navigate to this URL before executing steps',
        },
        steps: {
          type: 'array',
          maxItems: 8,
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['click', 'type', 'scroll', 'wait', 'screenshot', 'read'] },
              ref: { type: 'string', description: 'Text/accessible name for click, or input label for type' },
              text: { type: 'string', description: 'Text to type (for type action)' },
              x: { type: 'number', description: 'X coordinate (for click)' },
              y: { type: 'number', description: 'Y coordinate (for click)' },
              selector: { type: 'string', description: 'CSS selector (for click)' },
              enter: { type: 'boolean', description: 'Press Enter after typing' },
              dir: { type: 'string', enum: ['up', 'down'], description: 'Scroll direction' },
              amount: { type: 'number', description: 'Scroll pixels' },
              ms: { type: 'number', description: 'Wait duration in ms (max 3000)' },
            },
            required: ['action'],
          },
        },
        stopOnError: {
          type: 'boolean',
          description: 'Stop after first failure. Default: false.',
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'browser_fill_form',
    description: 'Fill multiple form fields at once by label or selector, and optionally submit. More reliable than sequential click+type for forms.',
    input_schema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Input label, placeholder, or name attribute' },
              selector: { type: 'string', description: 'CSS selector fallback' },
              value: { type: 'string', description: 'Value to fill. For selects, option text or value.' },
              type: { type: 'string', enum: ['text', 'select', 'checkbox', 'radio', 'textarea'], description: 'Input type hint. Default: text.' },
            },
            required: ['value'],
          },
        },
        submit: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: 'Button label to click after filling' },
            selector: { type: 'string', description: 'CSS selector for submit button' },
          },
          description: 'Optional: click this element after filling all fields',
        },
      },
      required: ['fields'],
    },
  },
];


/** Thin wrapper: delegates to vision/pipeline with local helpers bound. */
async function llmExtract(pageData: Record<string, unknown>, schema: Record<string, string>): Promise<Record<string, unknown>> {
  return _llmExtractRaw(pageData, schema, getSharedClient);
}

/** Thin wrapper: delegates to vision/pipeline with local helpers bound. */
async function llmExtractFromText(
  sourceText: string,
  schema: Record<string, string>,
  extraInstructions?: string,
): Promise<Record<string, unknown>> {
  return _llmExtractFromTextRaw(sourceText, schema, getSharedClient, extraInstructions);
}

async function toolTypeInBrowserView(text: string, ref: unknown, pressEnter: boolean): Promise<string> {
  const payload = {
    text,
    ref: typeof ref === 'string' ? ref.trim() : '',
    pressEnter: Boolean(pressEnter),
  };

  const result = await executeInBrowserView<Record<string, unknown>>(`(() => {
    const p = ${JSON.stringify(payload)};
    const needle = (p.ref || '').toLowerCase();

    const isEditable = (el) => {
      if (!el) return false;
      const tag = (el.tagName || '').toLowerCase();
      return tag === 'input' || tag === 'textarea' || el.isContentEditable === true;
    };

    const findByLabel = () => {
      if (!needle) return null;
      const labels = Array.from(document.querySelectorAll('label'));
      for (const label of labels) {
        const text = (label.textContent || '').trim().toLowerCase();
        if (!text.includes(needle)) continue;
        const forId = label.getAttribute('for');
        if (forId) {
          const byId = document.getElementById(forId);
          if (isEditable(byId)) return byId;
        }
        const nested = label.querySelector('input, textarea');
        if (isEditable(nested)) return nested;
      }
      return null;
    };

    const findByAttrs = () => {
      if (!needle) return null;
      const candidates = Array.from(document.querySelectorAll('input, textarea'));
      return candidates.find((el) => {
        const attrs = [
          el.getAttribute('name') || '',
          el.getAttribute('aria-label') || '',
          el.getAttribute('placeholder') || '',
          el.id || '',
        ].join(' ').toLowerCase();
        return attrs.includes(needle);
      }) || null;
    };

    let target = findByLabel() || findByAttrs();
    if (!target) target = document.activeElement;
    if (!isEditable(target)) {
      return { ok: false, message: p.ref ? 'Could not find input "' + p.ref + '".' : 'No focused editable input found.' };
    }

    target.focus?.();

    if (target.isContentEditable) {
      target.textContent = p.text;
      target.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      target.value = p.text;
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
    }

    if (p.pressEnter) {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      target.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
      if (target.form && typeof target.form.requestSubmit === 'function') {
        target.form.requestSubmit();
      }
    }

    const label = p.ref || target.getAttribute?.('name') || target.getAttribute?.('aria-label') || target.id || 'focused element';
    return { ok: true, label };
  })()`);

  if (!result) return 'No active page.';
  if (!result.ok) return String(result.message || 'Failed to type into target input.');
  return `Typed "${text}"${pressEnter ? ' +Enter' : ''} into ${String(result.label || 'focused element')}.`;
}
async function toolActionMap(maxItemsInput: unknown): Promise<string> {
  const page = getActiveOrCreatePage();
  if (!page) {
    const maxItems = clampNumber(Number(maxItemsInput) || 80, 10, 200);
    const elements = await executeInBrowserView<Array<Record<string, unknown>>>(`(() => {
      const roleFromTag = (el) => {
        const explicitRole = (el.getAttribute('role') || '').trim();
        if (explicitRole) return explicitRole;
        const tag = el.tagName.toLowerCase();
        if (tag === 'a') return 'link';
        if (tag === 'button') return 'button';
        if (tag === 'textarea') return 'textbox';
        if (tag === 'select') return 'combobox';
        if (tag === 'input') return 'textbox';
        return tag;
      };
      const textFor = (el) => {
        const aria = (el.getAttribute('aria-label') || '').trim();
        const title = (el.getAttribute('title') || '').trim();
        const value = ('value' in el ? String(el.value || '').trim() : '');
        const text = (el.textContent || '').trim().replace(/\\s+/g, ' ');
        return aria || title || value || text;
      };
      const all = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role=\"button\"],[role=\"link\"],[role=\"textbox\"],summary'));
      const out = [];
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        const rect = el.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) continue;
        const name = textFor(el);
        out.push({
          stable_id: 'bv-' + i,
          role: roleFromTag(el),
          name: name,
          selector: '',
          text: name,
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          in_viewport: rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth,
          disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        });
      }
      return out.slice(0, ${maxItems});
    })()`);
    const meta = await getBrowserViewMeta();
    if (!elements) return 'No active page.';
    return JSON.stringify({
      status: 'success',
      url: meta?.url || null,
      count: elements.length,
      elements,
      note: 'BrowserView fallback map (Playwright unavailable).',
    }, null, 2);
  }

  const maxItems = clampNumber(Number(maxItemsInput) || 80, 10, 200);
  const elements = await page.evaluate((limit) => {
    type ActionEntry = {
      stable_id: string;
      role: string;
      name: string;
      selector: string;
      text: string;
      x: number;
      y: number;
      width: number;
      height: number;
      in_viewport: boolean;
      disabled: boolean;
    };

    const roleFromTag = (el: Element): string => {
      const explicitRole = (el.getAttribute('role') || '').trim();
      if (explicitRole) return explicitRole;
      const tag = el.tagName.toLowerCase();
      if (tag === 'a') return 'link';
      if (tag === 'button') return 'button';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'select') return 'combobox';
      if (tag === 'input') {
        const type = ((el as HTMLInputElement).type || '').toLowerCase();
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'submit' || type === 'button') return 'button';
        return 'textbox';
      }
      return 'generic';
    };

    const readLabelledBy = (el: Element): string => {
      const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
      if (ids.length === 0) return '';
      const labels: string[] = [];
      for (const id of ids) {
        const node = document.getElementById(id);
        const text = (node?.textContent || '').trim();
        if (text) labels.push(text);
      }
      return labels.join(' ').trim();
    };

    const nameFor = (el: Element): string => {
      const aria = (el.getAttribute('aria-label') || '').trim();
      if (aria) return aria;
      const labelledBy = readLabelledBy(el);
      if (labelledBy) return labelledBy;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
        const placeholder = (el.getAttribute('placeholder') || '').trim();
        if (placeholder) return placeholder;
        const labelNode = (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) || el.closest('label');
        const labelText = (labelNode?.textContent || '').trim();
        if (labelText) return labelText;
        const value = ('value' in el ? String((el as any).value || '').trim() : '');
        if (value) return value;
      }
      return (el.textContent || '').replace(/\s+/g, ' ').trim();
    };

    const selectorFor = (el: Element): string => {
      const id = (el.id || '').trim();
      if (id) return `#${CSS.escape(id)}`;
      const testId = (el.getAttribute('data-testid') || el.getAttribute('data-test') || '').trim();
      if (testId) return `[data-testid="${testId}"]`;
      const name = (el.getAttribute('name') || '').trim();
      if (name) return `${el.tagName.toLowerCase()}[name="${name}"]`;
      const role = (el.getAttribute('role') || '').trim();
      if (role) return `${el.tagName.toLowerCase()}[role="${role}"]`;
      const parts: string[] = [];
      let node: Element | null = el;
      let depth = 0;
      while (node && depth < 4 && node !== document.body) {
        const parentEl: Element | null = node.parentElement;
        const tag = node.tagName.toLowerCase();
        if (!parentEl) {
          parts.unshift(tag);
          break;
        }
        const nodeTag = node.tagName;
        const siblings = Array.from(parentEl.children).filter((c: Element) => c.tagName === nodeTag);
        const index = siblings.indexOf(node) + 1;
        parts.unshift(`${tag}:nth-of-type(${Math.max(1, index)})`);
        node = parentEl;
        depth += 1;
      }
      return parts.join(' > ');
    };

    const stableIdFor = (el: Element, role: string, name: string, selector: string): string => {
      const text = `${role}|${name}|${selector}`;
      let hash = 0;
      for (let i = 0; i < text.length; i += 1) {
        hash = ((hash << 5) - hash) + text.charCodeAt(i);
        hash |= 0;
      }
      return `am_${Math.abs(hash).toString(36)}`;
    };

    const candidates = Array.from(
      document.querySelectorAll(
        'button, a[href], input, textarea, select, [role], [tabindex]:not([tabindex="-1"])',
      ),
    );

    const seen = new Set<string>();
    const results: ActionEntry[] = [];
    for (const el of candidates) {
      if (!(el instanceof HTMLElement)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;

      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;

      const role = roleFromTag(el);
      const name = nameFor(el);
      const selector = selectorFor(el);
      const stableId = stableIdFor(el, role, name, selector);
      const key = `${stableId}:${Math.round(rect.x)}:${Math.round(rect.y)}:${Math.round(rect.width)}:${Math.round(rect.height)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const inViewport =
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.left < window.innerWidth &&
        rect.top < window.innerHeight;

      results.push({
        stable_id: stableId,
        role,
        name,
        selector,
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        in_viewport: inViewport,
        disabled: Boolean((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true'),
      });
    }

    results.sort((a, b) => {
      if (a.in_viewport !== b.in_viewport) return a.in_viewport ? -1 : 1;
      if (a.y !== b.y) return a.y - b.y;
      return a.x - b.x;
    });

    return results.slice(0, limit);
  }, maxItems);

  const currentUrl = page.url() || null;
  return JSON.stringify({
    status: 'success',
    url: currentUrl,
    count: elements.length,
    elements,
  }, null, 2);
}

/**
 * Execute a browser tool.
 *
 * @param name Tool name (e.g. 'browser_navigate')
 * @param input Tool input parameters
 * @param overridePage Optional isolated Playwright Page for headless tasks.
 *   When provided, all page-dependent tools use this instead of the interactive BrowserView page.
 *   When omitted, falls back to getActivePage() (existing interactive behavior).
 */
/** Produce an actionable hint from a navigation error so the LLM can adapt. */
function diagnoseNavError(error: string | undefined, url: string): string {
  if (!error) return '';
  const e = error.toLowerCase();
  if (e.includes('timeout') || e.includes('timed out'))
    return '[Hint: Page load timed out. Try again or use browser_search to find a working URL.]';
  if (e.includes('err_name_not_resolved') || e.includes('could not resolve'))
    return '[Hint: Domain not found. Check the URL spelling or search for the correct domain.]';
  if (e.includes('err_connection_refused'))
    return '[Hint: Connection refused. The server may be down or the port is wrong.]';
  if (e.includes('err_cert') || e.includes('ssl'))
    return '[Hint: SSL/certificate error. Try http:// instead of https:// or verify the domain.]';
  if (e.includes('404') || e.includes('not found'))
    return '[Hint: Page not found (404). The URL may be incorrect — use browser_search to find the right page.]';
  if (e.includes('403') || e.includes('forbidden'))
    return '[Hint: Access forbidden. You may need to log in first or the page blocks automated access.]';
  if (e.includes('net::err_'))
    return `[Hint: Network error. Verify the URL "${url}" is correct and the site is reachable.]`;
  return '';
}

export async function executeTool(name: string, input: any, overridePage?: Page | null): Promise<string> {
  // Set module-level override so getActiveOrCreatePage() returns the isolated page
  setOverridePage(overridePage ?? null);
  const t0 = performance.now();
  let result: string;
  try {
    switch (name) {
      case 'browser_search':
        result = await toolSearch(String(input?.query || '')); break;
      case 'browser_navigate':
        result = await toolNavigate(String(input?.url || '')); break;
      case 'browser_read_page':
        result = await toolReadPage(input?.url); break;
      case 'browser_action_map':
        result = await toolActionMap(input?.max_items); break;
      case 'browser_click':
        result = await toolClick(String(input?.ref || ''), clickDeps, input?.x, input?.y, input?.selector); break;
      case 'browser_type':
        result = await toolType(String(input?.text || ''), input?.ref, Boolean(input?.pressEnter)); break;
      case 'browser_scroll':
        result = await toolScroll(input?.direction, input?.amount); break;
      case 'browser_tab':
        result = await toolTab(String(input?.action || ''), input?.tabId, input?.url); break;
      case 'browser_screenshot':
        result = await toolScreenshot(); break;
      case 'browser_news':
        result = await toolNews(String(input?.query || '')); break;
      case 'browser_shopping':
        result = await toolShopping(String(input?.query || '')); break;
      case 'browser_places':
        result = await toolPlaces(String(input?.query || '')); break;
      case 'browser_images':
        result = await toolImages(String(input?.query || '')); break;
      case 'browser_batch':
        result = await toolBatch(input, llmExtract); break;
      case 'browser_read_tabs':
        result = await toolReadTabs(input?.tab_ids); break;
      case 'browser_extract':
        result = await toolExtract(input?.url, input?.tab_id, input?.schema); break;
      case 'browser_visual_extract':
        result = await toolVisualExtract(input?.url, input?.tab_id, input?.full_page); break;
      case 'browser_search_rich':
        result = await toolSearchRich(String(input?.query || ''), input?.entity_type, input?.extract); break;
      case 'cache_read':
        result = toolCacheRead(String(input?.page_id || ''), input?.section); break;
      case 'browser_detect_account':
        result = await toolDetectAccount(); break;
      case 'browser_interact':
        result = await toolInteract(input?.url, input?.steps, Boolean(input?.stopOnError)); break;
      case 'browser_fill_form':
        result = await toolFillForm(input?.fields || [], input?.submit); break;
      default:
        result = `Unknown tool: ${name}`;
    }
  } finally {
    // Always clear the override after execution to prevent leaking into interactive calls
    setOverridePage(null);
  }
  const ms = performance.now() - t0;
  perfLog('browser-tool', name, ms, { chars: result.length });
  return result;
}

// Register Playwright Google scraping as last-resort fallback for search API.
// Called once after Playwright is initialized.
export function registerPlaywrightSearchFallback(): void {
  setPlaywrightSearchFallback(async (query: string): Promise<SearchResult[]> => {
    const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;

    // Use isolated page directly if available; otherwise navigate via BrowserView.
    const page = getOverridePage() ?? getActiveOrCreatePage();
    if (getOverridePage()) {
      await getOverridePage()!.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    } else {
      await managerNavigate(searchUrl);
      await waitForLoad(3000);
    }

    if (!page) throw new Error('Playwright not connected — cannot scrape search results');
    await dismissPopups(page);

    return page.evaluate(() => {
      const items: Array<{ title: string; url: string; snippet: string }> = [];
      const candidates = document.querySelectorAll('div.g, div[data-sokoban-container], [data-hveid]');
      for (const element of candidates) {
        const titleEl = element.querySelector('h3');
        const linkEl = element.querySelector('a[href]');
        if (!titleEl || !linkEl) continue;
        const url = linkEl.getAttribute('href') || '';
        if (!url || !/^https?:\/\//i.test(url)) continue;
        const snippetEl = element.querySelector('.VwiC3b, .IsZvec, [data-sncf], .lEBKkf');
        items.push({
          title: (titleEl.textContent || '').trim(),
          url,
          snippet: (snippetEl?.textContent || '').trim(),
        });
        if (items.length >= 10) break;
      }
      return items;
    });
  });
}

async function toolSearch(query: string): Promise<string> {
  if (!query.trim()) return 'Missing query.';

  // Fire-and-forget visual sync — show SERP in browser panel without blocking.
  // Skip for isolated contexts (headless tasks) — they don't own the BrowserView.
  if (!getOverridePage()) {
    const serpUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
    void managerNavigate(serpUrl).catch(() => {});
  }

  const response: ConsensusResult = await apiSearch(query);

  const primaryFiltered = response.results.filter((r) => r.title);
  const secondaryFiltered = (response.secondaryResults || []).filter((r) => r.title);
  const filtered = primaryFiltered.length > 0 ? primaryFiltered : secondaryFiltered;

  if (filtered.length === 0) {
    return `No results found for "${query}".`;
  }

  let output = '';

  // Lead with consensus answer if found
  if (response.consensus && response.confidence === 'high') {
    output += `[DIRECT ANSWER — high confidence, confirmed by ${response.source}]\n`;
    output += `${response.consensus}\n\n`;
    output += `You can respond with this answer directly. Only visit a page if the user needs more detail.\n\n`;
  } else if (response.consensus && response.confidence === 'medium') {
    output += `[LIKELY ANSWER — medium confidence]\n`;
    output += `${response.consensus}\n\n`;
  }

  output += `"${query}" results (${response.source}):\n\n`;
  for (const [index, result] of filtered.slice(0, 5).entries()) {
    output += `${index + 1}. ${result.title}\n   ${result.url}\n`;
    if (result.snippet) {
      const snippet = result.snippet.length > 150 ? result.snippet.slice(0, 150) + '...' : result.snippet;
      output += `   ${snippet}\n`;
    }
    output += '\n';
  }

  // Add unique secondary results
  const supplementalPool = primaryFiltered.length > 0 ? secondaryFiltered : primaryFiltered;
  if (supplementalPool.length > 0) {
    const primaryUrls = new Set(filtered.map((r) => r.url));
    const uniqueSecondary = supplementalPool
      .filter((r) => !primaryUrls.has(r.url))
      .slice(0, 3);

    if (uniqueSecondary.length > 0) {
      output += `Additional sources:\n`;
      for (const r of uniqueSecondary) {
        output += `  • ${r.title} — ${r.url}\n`;
        if (r.snippet) output += `    ${r.snippet}\n`;
      }
    }
  }

  return output.trim();
}

async function toolNavigate(url: string): Promise<string> {
  if (!url.trim()) return 'Missing URL.';
  let targetUrl = withProtocol(url);

  // Isolated context path: navigate the isolated page directly, skip BrowserView
  if (getOverridePage()) {
    // Resolve authenticated URLs for headless tasks (e.g., gmail.com → mail.google.com/mail/u/0/#inbox)
    const resolved = resolveAuthenticatedUrl(targetUrl);
    if (resolved !== targetUrl) {
      toolsLog.info(`[Navigate] Resolved ${targetUrl} → ${resolved} (authenticated URL)`);
      targetUrl = resolved;
    }

    try {
      await getOverridePage()!.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    } catch (err: any) {
      return `Failed to navigate to ${targetUrl}: ${err?.message || 'unknown error'}. ${diagnoseNavError(err?.message, targetUrl)}`;
    }
    await dismissPopups(getOverridePage()!);
    return getPageSnapshot(getOverridePage()!);
  }

  // Interactive path: navigate via BrowserView (always works).
  const result = await managerNavigate(targetUrl);
  if (!result.success) {
    return `Failed to navigate to ${targetUrl}: ${result.error || 'unknown error'}. ${diagnoseNavError(result.error, targetUrl)}`;
  }

  // Wait for BrowserView to finish loading (event-driven, up to 5s timeout).
  // SPAs like Yahoo Mail, Gmail, etc. need more time for JS bundles and OAuth redirects.
  await waitForLoad(5000);

  // Try to read the page via Playwright if available.
  const page = getActiveOrCreatePage();
  if (page) {
    await dismissPopups(page);
    return getPageSnapshot(page);
  }

  // BrowserView fallback when Playwright is unavailable.
  const browserViewSnapshot = await getBrowserViewSnapshot(30_000);
  if (browserViewSnapshot) return browserViewSnapshot;
  return `Navigated to ${targetUrl}. Page content could not be read. Use browser_screenshot to see the page visually and continue with the task.`;
}

async function toolReadPage(url?: unknown): Promise<string> {
  const requestedUrl = typeof url === 'string' ? url.trim() : '';
  if (requestedUrl) {
    const targetUrl = withProtocol(requestedUrl);

    // Isolated/headless context: navigate the isolated page directly.
    if (getOverridePage()) {
      try {
        await getOverridePage()!.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      } catch (err: any) {
        return `Failed to read ${targetUrl}: ${err?.message || 'unknown error'}. ${diagnoseNavError(err?.message, targetUrl)}`;
      }
      await dismissPopups(getOverridePage()!);
      const snapshot = await getPageSnapshot(getOverridePage()!);
      return `[Headless URL read]\n${snapshot}\n\n[Note] This snapshot is optimized for analysis. Before clicking/typing on this URL, run browser_navigate + browser_read_page (without url) on the visible browser tab.`;
    }

    // Interactive context: explicit URL means "navigate then read".
    const navResult = await managerNavigate(targetUrl);
    if (!navResult.success) {
      return `Failed to read ${targetUrl}: ${navResult.error || 'unknown error'}. ${diagnoseNavError(navResult.error, targetUrl)}`;
    }
    await waitForLoad(5000);
  }

  const page = getActiveOrCreatePage();
  if (!page) {
    const browserViewSnapshot = await getBrowserViewSnapshot(30_000);
    return browserViewSnapshot || 'No active page.';
  }
  return getPageSnapshot(page);
}

// Click helper deps — injected into toolClick from the dispatcher.
const clickDeps: ClickToolDeps = {
  actionMapFn: (maxItems: unknown) => toolActionMap(maxItems),
  screenshotFn: () => toolScreenshot(),
};


async function toolType(text: string, ref: unknown, pressEnter: boolean): Promise<string> {
  if (!text) return 'Missing text.';
  const page = getActiveOrCreatePage();
  if (!page) return toolTypeInBrowserView(text, ref, pressEnter);

  let hostname = '';
  try {
    hostname = new URL(page.url()).hostname.replace('www.', '');
  } catch {
    hostname = '';
  }

  let usedMethod = '';
  let usedSelector: string | undefined;
  const targetRef = typeof ref === 'string' ? ref.trim() : '';

  try {
    if (typeof ref === 'string' && ref.trim()) {
      const key = ref.trim();
      const locators: Array<{ locator: any; method: string }> = [
        { locator: page.getByRole('textbox', { name: key, exact: false }).first(), method: 'role' },
        { locator: page.getByPlaceholder(key).first(), method: 'placeholder' },
        { locator: page.locator(`[name="${key}"]`).first(), method: 'name' },
        { locator: page.locator(`[aria-label="${key}"]`).first(), method: 'aria-label' },
      ];

      if (hostname && siteKnowledge) {
        const known = siteKnowledge.getKnownApproach(hostname, 'type', key);
        if (known?.working_method === 'selector' && known.working_selector) {
          locators.unshift({
            locator: page.locator(known.working_selector).first(),
            method: 'selector',
          });
          console.log(`[Learning] Using learned selector for input "${key}" on ${hostname}: ${known.working_selector}`);
        }
      }

      let filled = false;
      for (const { locator, method } of locators) {
        try {
          await locator.fill(text, { timeout: 4000 });
          if (pressEnter) {
            await locator.press('Enter', { timeout: 2000 }).catch(() => null);
          }
          filled = true;
          usedMethod = method;
          usedSelector = method === 'selector' ? locator.toString?.() : undefined;
          break;
        } catch {
          // Try the next locator.
        }
      }

      if (!filled && isPlatformWithFallback(page.url())) {
        const focused = await focusPlatformComposer(page);
        if (focused) {
          await page.keyboard.type(text, { delay: 8 });
          if (pressEnter) {
            await page.keyboard.press('Enter');
          }
          filled = true;
          usedMethod = 'platform-composer';
        }
      }

      if (!filled) {
        if (hostname && siteKnowledge) {
          siteKnowledge.recordOutcome({
            hostname,
            action: 'type',
            targetRef: key,
            success: false,
            method: usedMethod || 'ref',
          });
        }
        return `Could not find input "${key}".`;
      }
    } else {
      if (isPlatformWithFallback(page.url())) {
        await focusPlatformComposer(page).catch(() => false);
      }
      await page.keyboard.type(text, { delay: 8 });
      if (pressEnter) {
        await page.keyboard.press('Enter');
      }
      usedMethod = 'keyboard';
    }
  } catch (error: any) {
    return `Failed to type: ${error?.message || 'unknown error'}`;
  }

  if (hostname && siteKnowledge) {
    siteKnowledge.recordOutcome({
      hostname,
      action: 'type',
      targetRef: targetRef || '[focused]',
      success: true,
      method: usedMethod || 'ref',
      selector: usedSelector,
    });
  }

  return `Typed "${text}"${pressEnter ? ' +Enter' : ''}.`;
}

async function toolScroll(directionInput: unknown, amountInput: unknown): Promise<string> {
  const page = getActiveOrCreatePage();
  if (!page) {
    const direction = String(directionInput || 'down').toLowerCase() === 'up' ? 'up' : 'down';
    const parsedAmount = Number(amountInput);
    const amount = Number.isFinite(parsedAmount) && parsedAmount > 0 ? Math.floor(parsedAmount) : 600;
    const deltaY = direction === 'up' ? -amount : amount;
    const result = await executeInBrowserView<Record<string, unknown>>(`(() => {
      window.scrollBy(0, ${deltaY});
      return { y: window.scrollY || 0 };
    })()`);
    if (!result) return 'No active page.';
    return `Scrolled ${direction} ${amount}px.`;
  }

  const direction = String(directionInput || 'down').toLowerCase() === 'up' ? 'up' : 'down';
  const parsedAmount = Number(amountInput);
  const amount = Number.isFinite(parsedAmount) && parsedAmount > 0 ? Math.floor(parsedAmount) : 600;
  const deltaY = direction === 'up' ? -amount : amount;

  try {
    await page.mouse.wheel(0, deltaY);
    return `Scrolled ${direction} ${amount}px.`;
  } catch (error: any) {
    return `Failed to scroll: ${error?.message || 'unknown error'}`;
  }
}

async function toolTab(action: string, tabId?: string, url?: string): Promise<string> {
  // Tab management is a BrowserView concept — not available in isolated contexts.
  if (getOverridePage()) return 'Tab management is not available in headless mode.';

  switch (action) {
    case 'new': {
      const id = await createTab(url ? withProtocol(url) : 'about:blank');
      return `Tab ${id}${url ? ` → ${url}` : ''}`;
    }
    case 'list': {
      const tabs = listTabs();
      if (tabs.length === 0) return 'No tabs open.';
      const lines = tabs.map((tab) => {
        const marker = tab.active ? '*' : '-';
        const title = tab.title || 'Untitled';
        const url = tab.url || 'about:blank';
        return `${marker} ${tab.id}: ${title} (${url})`;
      });
      return `Open tabs:\n${lines.join('\n')}`;
    }
    case 'switch': {
      if (!tabId) return 'Missing tabId for switch.';
      await switchTab(tabId);
      return `Switched → ${tabId}.`;
    }
    case 'close': {
      if (!tabId) return 'Missing tabId for close.';
      await closeTab(tabId);
      return `Closed ${tabId}`;
    }
    default:
      return `Unknown tab action: ${action}`;
  }
}

async function toolScreenshot(): Promise<string> {
  const page = getActiveOrCreatePage();
  if (page) {
    const buffer = await page.screenshot({ fullPage: false, type: 'jpeg', quality: 50, scale: 'css' });
    const base64 = buffer.toString('base64');
    const url = page.url() || 'about:blank';
    const title = await page.title().catch(() => '');
    // Return structured image result — tool-loop detects the prefix and builds
    // a multi-part tool_result with an image content block so the LLM can see the page.
    return JSON.stringify({
      __clawdia_image_result__: true,
      image_base64: base64,
      media_type: 'image/jpeg',
      text: `Screenshot of "${title}" — ${url}\nViewport size: ${page.viewportSize()?.width ?? '?'}x${page.viewportSize()?.height ?? '?'}px. Use coordinates (x, y) from this image with browser_click to click elements.`,
    });
  }

  const [buffer, meta] = await Promise.all([
    captureBrowserViewScreenshot(60),
    getBrowserViewMeta(),
  ]);
  if (!buffer) return 'No active page.';

  const base64 = buffer.toString('base64');
  const url = meta?.url || 'about:blank';
  const title = meta?.title || '';
  const width = meta?.width || '?';
  const height = meta?.height || '?';
  return JSON.stringify({
    __clawdia_image_result__: true,
    image_base64: base64,
    media_type: 'image/jpeg',
    text: `Screenshot of "${title}" — ${url}\nViewport size: ${width}x${height}px. Use coordinates (x, y) from this image with browser_click to click elements.`,
  });
}

async function toolExtract(urlInput: unknown, tabIdInput: unknown, schemaInput: unknown): Promise<string> {
  const schema = schemaInput && typeof schemaInput === 'object'
    ? schemaInput as Record<string, string>
    : null;
  if (!schema || Object.keys(schema).length === 0) return 'Missing schema.';

  const activeTabId = getActiveTabId();
  const tabId = typeof tabIdInput === 'string' ? tabIdInput : null;
  const url = typeof urlInput === 'string' && urlInput.trim() ? withProtocol(urlInput) : null;

  try {
    if (!url && (!tabId || tabId === activeTabId)) {
      // In isolated mode, evaluate on the isolated page; otherwise use BrowserView.
      const rawPageData: Record<string, unknown> | null = getOverridePage()
        ? await getOverridePage()!.evaluate(() => {
            const main = document.querySelector('main, article, [role="main"]') || document.body;
            const links = Array.from(document.querySelectorAll('a[href]')).slice(0, 50).map((a) => ({
              text: (a.textContent || '').trim(),
              href: (a as HTMLAnchorElement).href,
            }));
            return {
              title: document.title || '',
              url: location.href,
              content: (main.textContent || '').trim().substring(0, 16000),
              headings: Array.from(document.querySelectorAll('h1,h2,h3')).map((h) => (h.textContent || '').trim()).filter(Boolean),
              links,
            };
          })
        : await executeInBrowserView<Record<string, unknown>>(domExtractJs(16_000));
      // Compress the content field before LLM extraction
      if (rawPageData && typeof (rawPageData as any).content === 'string') {
        (rawPageData as any).content = compressPageContent((rawPageData as any).content, { maxChars: 4_000 }).text;
      }
      const pageData = rawPageData;
      if (!pageData) return 'Failed to read page content for extraction.';
      const extracted = await llmExtract(pageData, schema);
      const result = {
        status: extracted._error ? 'error' : 'success',
        tab_id: activeTabId,
        url: (pageData.url as string) || null,
        extracted,
        ...(extracted._error ? { error: String(extracted._error) } : {}),
      };
      return JSON.stringify(result, null, 2);
    }

    const targetUrl = url || (tabId ? getTabUrlById(tabId) : null);
    if (!targetUrl) return 'Unable to resolve target URL for extraction.';

    if (!getOverridePage() && !getActiveOrCreatePage()) {
      try {
        await managerNavigate(withProtocol(targetUrl));
        await waitForLoad(12_000).catch(() => undefined);
        const rawPageData = await executeInBrowserView<Record<string, unknown>>(domExtractJs(16_000));
        if (rawPageData && typeof rawPageData.content === 'string') {
          rawPageData.content = compressPageContent(rawPageData.content, { maxChars: 4_000 }).text;
        }
        if (!rawPageData) return 'Failed to read page content for extraction.';
        const extracted = await llmExtract(rawPageData, schema);
        return JSON.stringify(
          {
            status: extracted._error ? 'error' : 'success',
            mode: 'browserview_fallback',
            url: (rawPageData.url as string) || withProtocol(targetUrl),
            extracted,
            ...(extracted._error ? { error: String(extracted._error) } : {}),
          },
          null,
          2,
        );
      } catch (error: any) {
        return `Extraction failed (BrowserView fallback): ${error?.message || 'unknown error'}`;
      }
    }

    const pool = getPlaywrightPool({ maxConcurrency: MAX_BATCH_CONCURRENCY });
    const [result] = await pool.execute(
      [{ url: withProtocol(targetUrl), actions: ['extract'], extract_schema: schema }],
      { parallel: true, extractor: llmExtract }
    );

    if (result.status === 'success') {
      return JSON.stringify(result, null, 2);
    }

    return JSON.stringify({
      ...result,
      fallback_note: 'Extraction failed; returning raw page content is unavailable for this target.',
    }, null, 2);
  } catch (error: any) {
    return `Extraction failed: ${error?.message || 'unknown error'}`;
  }
}

async function toolVisualExtract(urlInput: unknown, tabIdInput: unknown, fullPageInput: unknown): Promise<string> {
  const requestedFullPage = Boolean(fullPageInput);
  const activePage = getActiveOrCreatePage();
  const activeTabId = getActiveTabId();
  const tabId = typeof tabIdInput === 'string' ? tabIdInput : null;
  const inputUrl = typeof urlInput === 'string' && urlInput.trim().length > 0 ? withProtocol(urlInput) : null;

  try {
    let sourceUrl = inputUrl || null;

    if (!inputUrl && (!tabId || tabId === activeTabId) && activePage) {
      sourceUrl = activePage.url() || sourceUrl;
      let policy = getDomainVisionPolicy(sourceUrl);
      const domProbe = await buildDomVisionProbe(activePage);
      const domFingerprint = buildDomFingerprint(sourceUrl, domProbe, requestedFullPage, policy);
      const domCacheMode: 'roi' | 'full' = requestedFullPage ? 'full' : 'roi';
      const cachedFromDomFingerprint = readVisionCache(sourceUrl, domCacheMode, domFingerprint);

      if (isDomProbeSufficient(domProbe, policy)) {
        return JSON.stringify({
          status: 'success',
          url: sourceUrl,
          full_page: requestedFullPage,
          method: 'dom_fast_path',
          dom_metrics: {
            main_text_length: domProbe.mainTextLength,
            heading_count: domProbe.headingCount,
            input_count: domProbe.inputCount,
            button_count: domProbe.buttonCount,
            link_count: domProbe.linkCount,
          },
          routing_policy: {
            domain: getDomainFromUrl(sourceUrl),
            dom_strong_min_chars: policy.domStrongMinChars,
            dom_structured_min_chars: policy.domStructuredMinChars,
          },
          extracted_text: domProbe.text,
        }, null, 2);
      }

      if (cachedFromDomFingerprint) {
        const updatedPolicy = updateVisionDomainOutcome(sourceUrl, cachedFromDomFingerprint.mode, normalizedTextLength(cachedFromDomFingerprint.extractedText));
        return JSON.stringify({
          status: 'success',
          url: sourceUrl,
          full_page: cachedFromDomFingerprint.mode === 'full',
          method: 'vision_cache_hit_dom',
          cache_hit: true,
          routing_policy: {
            domain: getDomainFromUrl(sourceUrl),
            dom_strong_min_chars: updatedPolicy.domStrongMinChars,
            dom_structured_min_chars: updatedPolicy.domStructuredMinChars,
            prefer_full_page: shouldPreferFullPage(updatedPolicy),
          },
          extracted_text: cachedFromDomFingerprint.extractedText,
        }, null, 2);
      }

      const initialMode: 'roi' | 'full' = (requestedFullPage || shouldPreferFullPage(policy)) ? 'full' : 'roi';
      const initialImages = await captureVisionInputs(activePage, initialMode === 'full');
      const initialResult = await resolveVisionExtraction(sourceUrl, initialMode, initialImages, policy, getSharedClient);

      let finalMode: 'roi' | 'full' = initialMode;
      let finalImages = initialImages;
      let finalText = initialResult.text;
      let cacheHit = initialResult.cacheHit;
      let escalationTriggered = false;

      if (initialMode === 'roi' && normalizedTextLength(initialResult.text) < ROI_ESCALATION_MIN_TEXT) {
        escalationTriggered = true;
        const fullImages = await captureVisionInputs(activePage, true);
        const fullResult = await resolveVisionExtraction(sourceUrl, 'full', fullImages, policy, getSharedClient);
        if (normalizedTextLength(fullResult.text) >= normalizedTextLength(initialResult.text)) {
          finalMode = 'full';
          finalImages = fullImages;
          finalText = fullResult.text;
        }
        cacheHit = cacheHit || fullResult.cacheHit;
      }

      writeVisionCache(sourceUrl, finalMode, domFingerprint, finalText);
      const updatedPolicy = updateVisionDomainOutcome(sourceUrl, finalMode, normalizedTextLength(finalText));
      return JSON.stringify({
        status: 'success',
        url: sourceUrl,
        full_page: finalMode === 'full',
        method: finalMode === 'full' ? 'vision_full_page' : 'vision_roi',
        cache_hit: cacheHit,
        escalation_triggered: escalationTriggered,
        image_regions: finalImages.map((img) => img.label),
        routing_policy: {
          domain: getDomainFromUrl(sourceUrl),
          dom_strong_min_chars: updatedPolicy.domStrongMinChars,
          dom_structured_min_chars: updatedPolicy.domStructuredMinChars,
          prefer_full_page: shouldPreferFullPage(updatedPolicy),
          roi_failures: updatedPolicy.roiFailures,
          roi_successes: updatedPolicy.roiSuccesses,
        },
        extracted_text: finalText,
      }, null, 2);
    } else {
      const targetUrl = inputUrl || (tabId ? getTabUrlById(tabId) : null);
      if (!targetUrl) return 'Unable to resolve target URL for visual extraction.';

      if (!getOverridePage() && !activePage) {
        sourceUrl = withProtocol(targetUrl);
        let policy = getDomainVisionPolicy(sourceUrl);
        await managerNavigate(sourceUrl);
        await waitForLoad(12_000).catch(() => undefined);

        const rawPageData = await executeInBrowserView<Record<string, unknown>>(domExtractJs(16_000));
        const contentText = rawPageData && typeof rawPageData['content'] === 'string'
          ? rawPageData['content'].trim()
          : '';
        if (contentText.length >= policy.remoteDomMinChars) {
          return JSON.stringify({
            status: 'success',
            mode: 'browserview_fallback',
            url: sourceUrl,
            full_page: false,
            method: 'dom_fast_path_browserview',
            routing_policy: {
              domain: getDomainFromUrl(sourceUrl),
              remote_dom_min_chars: policy.remoteDomMinChars,
            },
            extracted_text: contentText,
          }, null, 2);
        }

        const screenshot = await captureBrowserViewScreenshot(60);
        if (!screenshot) {
          return JSON.stringify({
            status: 'error',
            mode: 'browserview_fallback',
            url: sourceUrl,
            error: 'Unable to capture BrowserView screenshot for visual extraction.',
          }, null, 2);
        }

        const images: VisionImageInput[] = [
          {
            label: 'browserview-viewport',
            base64: screenshot.toString('base64'),
            mediaType: 'image/jpeg',
          },
        ];
        const visionResult = await resolveVisionExtraction(sourceUrl, 'roi', images, policy, getSharedClient);
        const updatedPolicy = updateVisionDomainOutcome(sourceUrl, 'roi', normalizedTextLength(visionResult.text));
        return JSON.stringify({
          status: 'success',
          mode: 'browserview_fallback',
          url: sourceUrl,
          full_page: false,
          requested_full_page: requestedFullPage,
          method: 'vision_browserview_viewport',
          cache_hit: visionResult.cacheHit,
          image_regions: images.map((img) => img.label),
          routing_policy: {
            domain: getDomainFromUrl(sourceUrl),
            remote_dom_min_chars: updatedPolicy.remoteDomMinChars,
            prefer_full_page: shouldPreferFullPage(updatedPolicy),
            roi_failures: updatedPolicy.roiFailures,
            roi_successes: updatedPolicy.roiSuccesses,
          },
          extracted_text: visionResult.text,
        }, null, 2);
      }

      let policy = getDomainVisionPolicy(targetUrl);
      const firstPassFullPage = requestedFullPage || shouldPreferFullPage(policy);
      const pool = getPlaywrightPool({ maxConcurrency: MAX_BATCH_CONCURRENCY });
      const [result] = await pool.execute(
        [{ url: withProtocol(targetUrl), actions: ['extract', 'screenshot'], full_page: firstPassFullPage }],
        { parallel: true }
      );

      if (result.status !== 'success' || !result.screenshot_base64) {
        return JSON.stringify(result, null, 2);
      }

      sourceUrl = result.url;
      policy = getDomainVisionPolicy(sourceUrl);

      const contentText = typeof result.content === 'string' ? result.content.trim() : '';
      if (contentText.length >= policy.remoteDomMinChars) {
        return JSON.stringify({
          status: 'success',
          url: sourceUrl,
          full_page: firstPassFullPage,
          method: 'dom_fast_path_remote',
          routing_policy: {
            domain: getDomainFromUrl(sourceUrl),
            remote_dom_min_chars: policy.remoteDomMinChars,
          },
          extracted_text: contentText,
        }, null, 2);
      }

      const initialMode: 'roi' | 'full' = firstPassFullPage ? 'full' : 'roi';
      const initialImages: VisionImageInput[] = [
        {
          label: 'remote-page',
          base64: result.screenshot_base64,
          mediaType: 'image/png',
        },
      ];

      const initialResult = await resolveVisionExtraction(sourceUrl, initialMode, initialImages, policy, getSharedClient);
      let finalMode: 'roi' | 'full' = initialMode;
      let finalImages = initialImages;
      let finalText = initialResult.text;
      let cacheHit = initialResult.cacheHit;
      let escalationTriggered = false;

      if (initialMode === 'roi' && normalizedTextLength(initialResult.text) < ROI_ESCALATION_MIN_TEXT && !requestedFullPage) {
        escalationTriggered = true;
        const [fullResultPage] = await pool.execute(
          [{ url: withProtocol(targetUrl), actions: ['screenshot'], full_page: true }],
          { parallel: true },
        );
        if (fullResultPage.status === 'success' && fullResultPage.screenshot_base64) {
          const fullImages: VisionImageInput[] = [
            {
              label: 'remote-full-page',
              base64: fullResultPage.screenshot_base64,
              mediaType: 'image/png',
            },
          ];
          const fullResult = await resolveVisionExtraction(sourceUrl, 'full', fullImages, policy, getSharedClient);
          if (normalizedTextLength(fullResult.text) >= normalizedTextLength(initialResult.text)) {
            finalMode = 'full';
            finalImages = fullImages;
            finalText = fullResult.text;
          }
          cacheHit = cacheHit || fullResult.cacheHit;
        }
      }

      const updatedPolicy = updateVisionDomainOutcome(sourceUrl, finalMode, normalizedTextLength(finalText));
      return JSON.stringify({
        status: 'success',
        url: sourceUrl,
        full_page: finalMode === 'full',
        method: finalMode === 'full' ? 'vision_full_page_remote' : 'vision_roi_remote',
        cache_hit: cacheHit,
        escalation_triggered: escalationTriggered,
        image_regions: finalImages.map((img) => img.label),
        routing_policy: {
          domain: getDomainFromUrl(sourceUrl),
          remote_dom_min_chars: updatedPolicy.remoteDomMinChars,
          prefer_full_page: shouldPreferFullPage(updatedPolicy),
          roi_failures: updatedPolicy.roiFailures,
          roi_successes: updatedPolicy.roiSuccesses,
        },
        extracted_text: finalText,
      }, null, 2);
    }
  } catch (error: any) {
    return `Visual extraction failed: ${error?.message || 'unknown error'}`;
  }
}

function getDefaultEntitySchema(entityType: string): Record<string, string> {
  switch (entityType) {
    case 'person':
      return {
        name: 'Full name',
        summary: 'Short description of who this person is',
        current_role: 'Current role/title',
        organization: 'Current organization',
        notable_work: 'Most notable work/achievement',
      };
    case 'product':
      return {
        name: 'Product name',
        company: 'Company that makes the product',
        category: 'Product category',
        price: 'Current typical price',
        key_features: 'Top features',
      };
    case 'topic':
      return {
        name: 'Topic name',
        summary: 'Summary of the topic',
        key_points: 'Major points/facts',
        recent_developments: 'Recent developments',
      };
    default:
      return {
        name: 'Company name',
        summary: 'What the company does',
        founded: 'Founding year/date',
        headquarters: 'Headquarters location',
        ceo: 'Current CEO',
        products: 'Main products/services',
      };
  }
}

async function toolSearchRich(query: string, entityTypeInput: unknown, extractInput: unknown): Promise<string> {
  if (!query.trim()) return 'Missing query.';

  // Fire-and-forget visual sync — skip for isolated contexts (headless tasks).
  if (!getOverridePage()) {
    const serpUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
    void managerNavigate(serpUrl).catch(() => {});
  }

  const entityType = typeof entityTypeInput === 'string' && entityTypeInput.trim()
    ? entityTypeInput.trim().toLowerCase()
    : 'company';

  const searchResponse = await apiSearch(query);
  const topResults = searchResponse.results
    .filter((r) => r.url && r.title)
    .slice(0, 5);

  if (topResults.length === 0) {
    return JSON.stringify({
      query,
      entity_type: entityType,
      error: 'No search results found.',
    }, null, 2);
  }

  const topUrls = topResults.slice(0, 3).map((r) => withProtocol(r.url));
  const useBrowserViewFallback = !getOverridePage() && !getActiveOrCreatePage();
  const fetched = useBrowserViewFallback
    ? await runBrowserViewBatchFallback(topUrls.map((url) => ({ url, actions: ['extract'] })), llmExtract)
    : await getPlaywrightPool({ maxConcurrency: MAX_BATCH_CONCURRENCY }).execute(
      topUrls.map((url) => ({ url, actions: ['extract'] })),
      { parallel: true }
    );

  const requestedFields = Array.isArray(extractInput)
    ? extractInput.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const defaultSchema = getDefaultEntitySchema(entityType);
  const schema = requestedFields.length > 0
    ? Object.fromEntries(requestedFields.map((f) => [f, `Extract ${f} from sources.`]))
    : defaultSchema;

  const corpusParts: string[] = [];
  for (const result of fetched) {
    if (result.status !== 'success') continue;
    const compressedContent = compressPageContent(result.content || '', { maxChars: 4_000 }).text;
    corpusParts.push(
      `URL: ${result.url}\nTitle: ${result.title || ''}\nContent:\n${compressedContent}`
    );
  }
  const corpus = corpusParts.join('\n\n---\n\n');

  const entity = await llmExtractFromText(
    corpus || topResults.map((r) => `${r.title}\n${r.snippet}\n${r.url}`).join('\n\n'),
    schema,
    `Entity type: ${entityType}. Query: ${query}. Use only provided source material.`,
  );

  return JSON.stringify({
    query,
    entity_type: entityType,
    ...(useBrowserViewFallback ? { mode: 'browserview_fallback' } : {}),
    sources: topResults.map((r) => r.url),
    entity,
  }, null, 2);
}

async function getPageSnapshot(page: Page): Promise<string> {
  const title = await page.title().catch(() => '');
  const url = page.url() || 'about:blank';

  // Known interactive webapp domains — always use ARIA snapshot for these.
  // These are SPAs or webapps where text extraction would lose all interactive metadata.
  const INTERACTIVE_DOMAINS = /\b(mail\.|outlook\.|gmail|yahoo\.com|slack\.com|discord\.com|notion\.so|docs\.google|drive\.google|github\.com|trello\.com|figma\.com|airtable\.com|asana\.com|jira|linear\.app|twitter\.com|x\.com|facebook\.com|instagram\.com|reddit\.com|messenger\.com|web\.whatsapp|teams\.microsoft|calendar\.google)\b/i;
  const isKnownWebapp = INTERACTIVE_DOMAINS.test(url);

  // Classify page type: content pages get direct text extraction (less noise),
  // interactive pages get ARIA snapshot (preserves element roles for clicking).
  const pageType = isKnownWebapp ? 'interactive' : await page.evaluate(() => {
    const main = document.querySelector('article, main, [role="main"]');
    const inputs = document.querySelectorAll('input, select, textarea').length;
    const buttons = document.querySelectorAll('button, [role="button"]').length;
    const links = document.querySelectorAll('a[href]').length;
    const ariaElements = document.querySelectorAll('[role="tab"], [role="menuitem"], [role="listbox"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="combobox"], [role="link"], [role="treeitem"]').length;
    const totalInteractive = inputs + buttons + links + ariaElements;
    const contentLen = main?.textContent?.trim().length || 0;
    // Only classify as content if clearly article-like with minimal interactivity
    if (contentLen > 5000 && totalInteractive < 15) return 'content';
    return 'interactive';
  }).catch(() => 'interactive' as const);

  let content = '';

  if (pageType === 'content') {
    // Content pages: direct text extraction is more token-efficient than ARIA
    const rawText = await page.evaluate(() => {
      const main = document.querySelector('article, main, [role="main"]') || document.body;
      return (main?.textContent || '').trim().substring(0, 30_000);
    });
    content = compressPageContent(rawText, { maxChars: 6_000 }).text;
  } else {
    // Interactive pages: ARIA snapshot preserves roles/labels for element targeting
    try {
      const ariaSnapshot = await page.locator('body').ariaSnapshot({ timeout: 4000 });
      if (ariaSnapshot && ariaSnapshot.trim()) {
        content = compressPageContent(ariaSnapshot, { maxChars: 6_000 }).text;
      }
    } catch {
      // Fallback to text extraction if ARIA snapshot is unavailable or timed out.
    }

    if (!content) {
      const rawText = await page.evaluate(() => {
        const main = document.querySelector('article, main, [role="main"]') || document.body;
        return (main?.textContent || '').trim().substring(0, 30_000);
      });
      content = compressPageContent(rawText, { maxChars: 6_000 }).text;
    }
  }

  // Store in cache for later retrieval via cache_read
  if (url && url !== 'about:blank') {
    try {
      storePage(url, title, content, {
        contentType: 'article',
        compressedLength: content.length,
      });
    } catch {
      // Cache storage is best-effort
    }
  }

  return `${title} (${url})\n\n${content}`;
}

// --- Specialized search tool implementations ---

async function toolNews(query: string): Promise<string> {
  if (!query.trim()) return 'Missing query.';

  // Fire-and-forget visual sync — skip for isolated contexts.
  if (!getOverridePage()) {
    const newsUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}&tbm=nws`;
    void managerNavigate(newsUrl).catch(() => {});
  }

  const results = await searchNews(query);

  if (results.length === 0) {
    return `No recent news found for "${query}". Try browser_search for general web results.`;
  }

  let output = `Recent news for "${query}":\n\n`;
  results.forEach((r, i) => {
    output += `${i + 1}. ${r.title}\n`;
    output += `   ${r.source}${r.date ? ' · ' + r.date : ''}\n`;
    output += `   ${r.snippet}\n`;
    output += `   ${r.url}\n\n`;
  });

  return output;
}

async function toolShopping(query: string): Promise<string> {
  if (!query.trim()) return 'Missing query.';

  // Fire-and-forget visual sync — skip for isolated contexts.
  if (!getOverridePage()) {
    const shopUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}&tbm=shop`;
    void managerNavigate(shopUrl).catch(() => {});
  }

  const results = await searchShopping(query);

  if (results.length === 0) {
    return `No shopping results found for "${query}". Try browser_search for general web results.`;
  }

  let output = `Products for "${query}":\n\n`;
  results.forEach((r, i) => {
    output += `${i + 1}. ${r.title}\n`;
    output += `   ${r.price} — ${r.source}\n`;
    if (r.rating) output += `   ${r.rating}\n`;
    output += `   ${r.url}\n\n`;
  });

  return output;
}

async function toolPlaces(query: string): Promise<string> {
  if (!query.trim()) return 'Missing query.';

  // Fire-and-forget visual sync — skip for isolated contexts.
  if (!getOverridePage()) {
    const mapsUrl = `https://www.google.com/maps/search/${encodeURIComponent(query)}`;
    void managerNavigate(mapsUrl).catch(() => {});
  }

  const results = await searchPlaces(query);

  if (results.length === 0) {
    return `No places found for "${query}". Try browser_search for general web results.`;
  }

  let output = `Places for "${query}":\n\n`;
  results.forEach((r, i) => {
    output += `${i + 1}. ${r.title}\n`;
    output += `   ${r.address}\n`;
    if (r.rating) output += `   ${r.rating}\n`;
    if (r.hours) output += `   Hours: ${r.hours}\n`;
    if (r.phone) output += `   Phone: ${r.phone}\n`;
    output += '\n';
  });

  return output;
}

async function toolImages(query: string): Promise<string> {
  if (!query.trim()) return 'Missing query.';

  // Fire-and-forget visual sync — skip for isolated contexts.
  if (!getOverridePage()) {
    const imgUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}&tbm=isch`;
    void managerNavigate(imgUrl).catch(() => {});
  }

  const results = await searchImages(query);

  if (results.length === 0) {
    return `No images found for "${query}".`;
  }

  let output = `Images for "${query}":\n\n`;
  results.forEach((r, i) => {
    output += `${i + 1}. ${r.title}\n`;
    output += `   Image: ${r.imageUrl}\n`;
    output += `   Source: ${r.url}\n\n`;
  });

  return output;
}

// --- Compound action tools ---

async function toolInteract(
  url: string | undefined,
  steps: Array<{
    action: string;
    ref?: string;
    text?: string;
    x?: number;
    y?: number;
    selector?: string;
    enter?: boolean;
    dir?: string;
    amount?: number;
    ms?: number;
  }>,
  stopOnError = false,
): Promise<string> {
  if (!steps || steps.length === 0) return 'No steps provided.';

  // Optional: navigate before executing steps
  if (url && url.trim()) {
    const targetUrl = withProtocol(url);
    if (getOverridePage()) {
      try {
        await getOverridePage()!.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      } catch (err: any) {
        return `Navigation failed: ${err?.message || 'unknown'}`;
      }
    } else {
      const navResult = await managerNavigate(targetUrl);
      if (!navResult.success) return `Navigation failed: ${navResult.error || 'unknown'}`;
      await waitForLoad(3000);
    }
  }

  const page = getActiveOrCreatePage();

  const results: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    let result: string;
    try {
      switch (step.action) {
        case 'click':
          result = await toolClick(step.ref || '', clickDeps, step.x, step.y, step.selector);
          break;
        case 'type':
          result = await toolType(step.text || '', step.ref, Boolean(step.enter));
          break;
        case 'scroll':
          result = await toolScroll(step.dir, step.amount);
          break;
        case 'wait': {
          const ms = Math.min(Number(step.ms) || 500, 3000);
          if (page) await page.waitForTimeout(ms);
          else await new Promise((resolve) => setTimeout(resolve, ms));
          result = `wait:${ms}ms`;
          break;
        }
        case 'screenshot':
          result = await toolScreenshot();
          break;
        case 'read':
          result = page ? await getPageSnapshot(page) : ((await getBrowserViewSnapshot(30_000)) || 'No active page.');
          break;
        default:
          result = `Unknown action: ${step.action}`;
      }
    } catch (err: any) {
      result = `Step ${i + 1} error: ${err?.message || 'unknown'}`;
    }
    results.push(`[${i + 1}] ${result}`);

    // Abort remaining steps if this one failed and stopOnError is true
    if (stopOnError && /could not|failed|error/i.test(result)) {
      const skipped = steps.length - i - 1;
      if (skipped > 0) results.push(`Stopped: step ${i + 1} failed. ${skipped} step(s) skipped.`);
      break;
    }
  }

  const meta = page
    ? {
      title: await page.title().catch(() => ''),
      url: page.url(),
    }
    : await getBrowserViewMeta();
  const title = meta?.title || '';
  const finalUrl = meta?.url || 'about:blank';
  results.push(`→ ${title} (${finalUrl})`);

  return results.join('\n');
}

interface FormField {
  label?: string;
  selector?: string;
  value: string;
  type?: string;
}

interface SubmitTarget {
  ref?: string;
  selector?: string;
}

async function resolveFormLocator(page: Page, field: FormField) {
  const label = field.label?.trim();
  if (label) {
    // Try matching strategies in order of preference
    const strategies = [
      // 1. label[for] association
      () => page.locator(`label:has-text("${label}") + input, label:has-text("${label}") + select, label:has-text("${label}") + textarea`).first(),
      // 2. aria-label
      () => page.locator(`[aria-label="${label}"]`).first(),
      // 3. placeholder
      () => page.locator(`[placeholder="${label}"]`).first(),
      // 4. name attribute
      () => page.locator(`[name="${label}"]`).first(),
      // 5. Playwright getByLabel
      () => page.getByLabel(label).first(),
    ];

    for (const strategy of strategies) {
      const locator = strategy();
      try {
        await locator.waitFor({ timeout: 1500, state: 'attached' });
        return locator;
      } catch {
        // Try next strategy
      }
    }
  }

  // Fallback: CSS selector
  if (field.selector?.trim()) {
    return page.locator(field.selector.trim()).first();
  }

  return null;
}

async function toolFillForm(fields: FormField[], submit?: SubmitTarget): Promise<string> {
  const page = getActiveOrCreatePage();
  if (!page) return 'No active page.';

  const results: string[] = [];
  for (const field of fields) {
    const locator = await resolveFormLocator(page, field);
    const fieldLabel = field.label || field.selector || '(unknown)';
    if (!locator) {
      results.push(`${fieldLabel}: FAILED — no matching element`);
      continue;
    }
    try {
      const inputType = (field.type || 'text').toLowerCase();
      switch (inputType) {
        case 'select':
          await locator.selectOption(field.value, { timeout: 3000 });
          break;
        case 'checkbox':
        case 'radio':
          if (field.value === 'true' || field.value === '1' || field.value === 'yes') {
            await locator.check({ timeout: 3000 });
          } else {
            await locator.uncheck({ timeout: 3000 });
          }
          break;
        default:
          await locator.fill(field.value, { timeout: 3000 });
      }
      results.push(`${fieldLabel}: ok`);
    } catch (e: any) {
      results.push(`${fieldLabel}: FAILED — ${e?.message || 'unknown'}`);
    }
  }

  if (submit) {
    try {
      if (submit.selector) {
        await page.locator(submit.selector).first().click({ timeout: 4000 });
      } else if (submit.ref) {
        const clicked = await tryClickRef(page, submit.ref);
        if (!clicked) {
          results.push(`Submit "${submit.ref}": FAILED — button not found`);
        }
      }
      if (!results[results.length - 1]?.includes('FAILED')) {
        results.push(`Submitted via "${submit.ref || submit.selector}".`);
      }
    } catch (e: any) {
      results.push(`Submit: FAILED — ${e?.message || 'unknown'}`);
    }
  }

  return results.join('\n');
}

// --- Account detection tool ---

async function toolDetectAccount(): Promise<string> {
  const page = getActiveOrCreatePage();
  if (!page) return 'No active page.';

  const url = page.url();
  if (!url || url === 'about:blank') return 'No URL loaded.';

  const detected = await detectAccountOnPage(url);
  if (!detected) return `No account detected on ${url}. This site may not be supported or no user is logged in.`;

  const existing = findAccount(detected.domain, detected.username);
  if (existing) {
    touchAccount(existing.id);
    return `Account already registered: ${detected.platform} — ${detected.username} (${detected.domain})`;
  }

  const account = addAccount({
    domain: detected.domain,
    platform: detected.platform,
    username: detected.username,
    profileUrl: detected.profileUrl,
    isManual: false,
  });

  return `Account detected and saved: ${account.platform} — ${account.username} (${account.domain})`;
}

// --- Cache read tool ---

function toolCacheRead(pageId: string, sectionInput: unknown): string {
  if (!pageId.trim()) return 'Missing page_id.';

  if (!isCacheAvailable()) {
    return `Cache is not available. The page content was returned inline in the previous tool result. Re-read the earlier browser_batch or browser_navigate result for this page's content.`;
  }

  const section = typeof sectionInput === 'string' && sectionInput.trim() ? sectionInput.trim() : null;

  if (section) {
    const content = getPageSection(pageId, section);
    if (!content) return `Page [cached:${pageId}] not found in cache.`;
    return `Content from [cached:${pageId}] (section: "${section}"):\n\n${content}`;
  }

  const page = getPage(pageId);
  if (!page) return `Page [cached:${pageId}] not found in cache.`;

  return `Content from [cached:${pageId}] "${page.title}" (${page.url}):\n\n${page.content}`;
}
