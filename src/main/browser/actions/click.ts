/**
 * Click actions module — extracted from tools.ts.
 *
 * Handles all click strategies: coordinate-based, CSS selector, text/ref matching,
 * action-map scoring, and platform-specific fallbacks (Twitter/X, extensible).
 */

import { Page } from 'playwright';
import { getActiveOrCreatePage } from '../helpers';
import { executeInBrowserView } from '../manager';
import { createLogger } from '../../logger';
import { siteKnowledge } from '../../learning';

const clickLog = createLogger('click-actions');

// ── Platform fallback config ─────────────────────────────────────────────────

/**
 * Per-platform fallback selector chains for common UI actions.
 * Each entry maps a normalized action keyword to an ordered list of CSS selectors.
 * The first selector that resolves and is clickable wins.
 */
type PlatformFallbackEntry = {
  /** Keywords that trigger this fallback (matched against normalized ref). */
  keywords: string[];
  /** Ordered list of CSS selectors to try. */
  selectors: string[];
  /** Optional: use getByRole instead of locator for some entries. */
  roles?: Array<{ role: string; name: RegExp }>;
};

type PlatformFallbackConfig = {
  actions: PlatformFallbackEntry[];
  /** Selectors for focusing the composer/input area (used by toolType). */
  composerSelectors: string[];
};

const PLATFORM_FALLBACKS: Record<string, PlatformFallbackConfig> = {
  'x.com': {
    actions: [
      {
        keywords: ['what', 'happening', 'compose'],
        selectors: [
          '[data-testid="tweetTextarea_0"]',
          '[data-testid="SideNav_NewTweet_Button"]',
          '[role="textbox"][contenteditable="true"]',
        ],
        roles: [
          { role: 'textbox', name: /post text/i },
          { role: 'textbox', name: /./i },
        ],
      },
      {
        keywords: ['post', 'tweet'],
        selectors: [
          '[data-testid="tweetButtonInline"]',
          '[data-testid="tweetButton"]',
        ],
        roles: [
          { role: 'button', name: /^post$/i },
          { role: 'button', name: /^tweet$/i },
        ],
      },
      {
        keywords: ['reply'],
        selectors: [
          '[data-testid="tweetButton"]',
        ],
        roles: [
          { role: 'button', name: /^reply$/i },
        ],
      },
    ],
    composerSelectors: [
      '[data-testid="tweetTextarea_0"]',
      '[role="textbox"][contenteditable="true"]',
    ],
  },
  'twitter.com': {
    // Alias — same config as x.com
    actions: [],
    composerSelectors: [],
  },
};

// twitter.com shares x.com's config
PLATFORM_FALLBACKS['twitter.com'] = PLATFORM_FALLBACKS['x.com'];

// ── Small helpers ────────────────────────────────────────────────────────────

async function tryClickLocators(
  locators: Array<ReturnType<Page['locator']> | ReturnType<Page['getByRole']>>,
): Promise<boolean> {
  for (const locator of locators) {
    try {
      await locator.scrollIntoViewIfNeeded({ timeout: 1500 });
      await locator.click({ timeout: 3000 });
      return true;
    } catch {
      // Try the next fallback locator.
    }
  }
  return false;
}

export async function tryClickRef(page: Page, ref: string): Promise<boolean> {
  const locators = [
    page.getByRole('button', { name: ref, exact: false }).first(),
    page.getByRole('link', { name: ref, exact: false }).first(),
    page.getByRole('menuitem', { name: ref, exact: false }).first(),
    page.getByText(ref, { exact: false }).first(),
  ];

  for (const locator of locators) {
    try {
      await locator.scrollIntoViewIfNeeded({ timeout: 2000 });
      await locator.click({ timeout: 4000 });
      return true;
    } catch {
      // Try the next semantic locator.
    }
  }
  return false;
}

// ── Platform detection ───────────────────────────────────────────────────────

export function isTwitterUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return host === 'x.com' || host === 'twitter.com';
  } catch {
    return false;
  }
}

/**
 * Returns true if the URL belongs to a platform with registered click fallbacks.
 */
export function isPlatformWithFallback(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return host in PLATFORM_FALLBACKS;
  } catch {
    return false;
  }
}

function getPlatformHost(url: string): string | null {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return host in PLATFORM_FALLBACKS ? host : null;
  } catch {
    return null;
  }
}

// ── Platform-specific click fallback ─────────────────────────────────────────

/**
 * Generalized platform fallback: looks up the page's host in PLATFORM_FALLBACKS
 * and tries the matching selector chains for the given ref.
 */
export async function tryPlatformClickFallback(page: Page, ref: string): Promise<boolean> {
  const host = getPlatformHost(page.url());
  if (!host) return false;

  const config = PLATFORM_FALLBACKS[host];
  if (!config) return false;

  const normalized = ref.trim().toLowerCase();

  for (const entry of config.actions) {
    const matches = entry.keywords.some((kw) => normalized.includes(kw) || normalized === kw);
    if (!matches) continue;

    // Build locator list: CSS selectors first, then role-based
    const locators: Array<ReturnType<Page['locator']> | ReturnType<Page['getByRole']>> = [];
    for (const sel of entry.selectors) {
      locators.push(page.locator(sel).first());
    }
    if (entry.roles) {
      for (const r of entry.roles) {
        locators.push(page.getByRole(r.role as any, { name: r.name }).first());
      }
    }

    if (await tryClickLocators(locators)) return true;
  }

  return false;
}

/**
 * Focuses the composer/input area on a platform with registered fallbacks.
 * Used by toolType for Twitter/X composer focusing.
 */
export async function focusPlatformComposer(page: Page): Promise<boolean> {
  const host = getPlatformHost(page.url());
  if (!host) return false;

  const config = PLATFORM_FALLBACKS[host];
  if (!config?.composerSelectors?.length) return false;

  const locators: Array<ReturnType<Page['locator']> | ReturnType<Page['getByRole']>> = [];
  for (const sel of config.composerSelectors) {
    locators.push(page.locator(sel).first());
  }
  // Also add generic textbox roles
  locators.push(page.getByRole('textbox', { name: /post text/i }).first());
  locators.push(page.getByRole('textbox').first());

  return tryClickLocators(locators);
}

// ── Action map click ─────────────────────────────────────────────────────────

type ActionMapElement = {
  role?: string;
  name?: string;
  text?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  in_viewport?: boolean;
  disabled?: boolean;
};

function normalizeClickText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function isAmbiguousClickRef(ref: string): boolean {
  const v = normalizeClickText(ref);
  if (!v) return true;
  if (v.length <= 14) return true;
  if (v.split(' ').length <= 3) return true;
  return /\b(first|last|next|previous|open|delete|remove|email|message|item|button|icon|menu|that|this|here|more)\b/i.test(v);
}

function scoreActionMapCandidate(el: ActionMapElement, ref: string): number {
  const target = normalizeClickText(ref);
  if (!target) return 0;
  const hay = normalizeClickText([el.name || '', el.text || ''].join(' '));
  if (!hay) return 0;
  let score = 0;
  if (hay === target) score += 100;
  if (hay.includes(target)) score += 70;
  const targetTokens = target.split(' ').filter(Boolean);
  const hayTokens = new Set(hay.split(' ').filter(Boolean));
  const overlap = targetTokens.filter((t) => hayTokens.has(t)).length;
  score += overlap * 12;
  if (el.in_viewport) score += 10;
  if (el.disabled) score -= 80;
  if ((el.role || '').toLowerCase().includes('button')) score += 6;
  if ((el.role || '').toLowerCase().includes('link')) score += 4;
  return score;
}

/**
 * Clicks an element found via the action map by scoring candidates against the ref.
 * `actionMapFn` is the toolActionMap function — injected to avoid circular deps.
 */
export async function clickFromActionMap(
  page: Page,
  ref: string,
  actionMapFn: (maxItems: unknown) => Promise<string>,
  maxItems: number = 120,
): Promise<{
  clicked: boolean;
  label?: string;
  coordinates?: string;
  reason?: string;
}> {
  try {
    const mapRaw = await actionMapFn(maxItems);
    const parsed = JSON.parse(mapRaw) as { elements?: ActionMapElement[] };
    const elements = Array.isArray(parsed?.elements) ? parsed.elements : [];
    if (elements.length === 0) {
      return { clicked: false, reason: 'action-map-empty' };
    }
    const scored = elements
      .map((el) => ({ el, score: scoreActionMapCandidate(el, ref) }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score);
    const best = scored[0]?.el;
    if (!best) return { clicked: false, reason: 'action-map-no-match' };
    if (
      typeof best.x !== 'number' || typeof best.y !== 'number' ||
      typeof best.width !== 'number' || typeof best.height !== 'number'
    ) {
      return { clicked: false, reason: 'action-map-invalid-box' };
    }
    const cx = Math.round(best.x + Math.max(1, best.width) / 2);
    const cy = Math.round(best.y + Math.max(1, best.height) / 2);
    await page.mouse.click(cx, cy);
    const label = best.name || best.text || ref;
    return {
      clicked: true,
      label: `action_map "${label}" @ (${cx}, ${cy})`,
      coordinates: `${cx},${cy}`,
    };
  } catch {
    return { clicked: false, reason: 'action-map-error' };
  }
}

// ── BrowserView click (fallback when no Playwright page) ─────────────────────

async function toolClickInBrowserView(
  ref: string,
  x?: unknown,
  y?: unknown,
  selector?: unknown,
): Promise<string> {
  const payload = {
    ref: typeof ref === 'string' ? ref.trim() : '',
    selector: typeof selector === 'string' ? selector.trim() : '',
    x: typeof x === 'number' ? x : null,
    y: typeof y === 'number' ? y : null,
  };

  const result = await executeInBrowserView<Record<string, unknown>>(`(() => {
    const p = ${JSON.stringify(payload)};
    const clickEl = (el) => {
      if (!el) return false;
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
      try { el.click(); } catch {}
      try { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })); } catch {}
      return true;
    };
    const textOf = (el) => {
      const own = (el.innerText || el.textContent || '').trim();
      const aria = (el.getAttribute?.('aria-label') || '').trim();
      const value = (el.value || '').trim();
      return (own || aria || value || '').toLowerCase();
    };
    const targetUrl = location.href || 'about:blank';
    const targetTitle = document.title || '';

    if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
      const el = document.elementFromPoint(p.x, p.y);
      if (!el) return { ok: false, message: 'No element found at the provided coordinates.' };
      clickEl(el);
      return { ok: true, label: 'coordinates (' + p.x + ', ' + p.y + ')', url: targetUrl, title: targetTitle };
    }

    if (p.selector) {
      const el = document.querySelector(p.selector);
      if (!el) return { ok: false, message: 'No element matched selector "' + p.selector + '".' };
      clickEl(el);
      return { ok: true, label: 'selector "' + p.selector + '"', url: targetUrl, title: targetTitle };
    }

    if (p.ref) {
      const needle = String(p.ref).toLowerCase();
      const candidates = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"], input[type="button"], input[type="submit"], summary'));
      const match = candidates.find((el) => textOf(el).includes(needle));
      if (!match) return { ok: false, message: 'Could not find element matching "' + p.ref + '".' };
      clickEl(match);
      return { ok: true, label: '"' + p.ref + '"', url: targetUrl, title: targetTitle };
    }

    return { ok: false, message: 'No click target specified. Provide ref, selector, or x+y coordinates.' };
  })()`);

  if (!result) return 'No active page.';
  if (result.ok) {
    return `Clicked ${String(result.label || 'target')}. → ${String(result.title || '')} (${String(result.url || 'about:blank')})`;
  }
  return String(result.message || 'Failed to click target.');
}

// ── Main click handler ───────────────────────────────────────────────────────

/**
 * Deps injected from tools.ts to avoid circular imports.
 */
export interface ClickToolDeps {
  actionMapFn: (maxItems: unknown) => Promise<string>;
  screenshotFn: () => Promise<string>;
}

export async function toolClick(
  ref: string,
  deps: ClickToolDeps,
  x?: unknown,
  y?: unknown,
  selector?: unknown,
): Promise<string> {
  const page = getActiveOrCreatePage();
  if (!page) return toolClickInBrowserView(ref, x, y, selector);

  let clicked = false;
  let clickLabel = '';
  let usedMethod = '';
  let usedSelector: string | undefined;
  let usedCoordinates: string | undefined;
  const targetRef = typeof ref === 'string' ? ref.trim() : '';

  let hostname = '';
  try {
    hostname = new URL(page.url()).hostname.replace('www.', '');
  } catch {
    hostname = '';
  }

  // If we know a working approach for this action, try it first.
  if (siteKnowledge && targetRef && !selector && typeof x !== 'number' && typeof y !== 'number' && hostname) {
    const known = siteKnowledge.getKnownApproach(hostname, 'click', targetRef);
    if (known) {
      if (known.working_method === 'selector' && known.working_selector) {
        selector = known.working_selector;
        clickLog.info(`[Learning] Using learned selector for "${targetRef}" on ${hostname}: ${selector}`);
      } else if (known.working_method === 'coordinates' && known.working_coordinates) {
        const [cx, cy] = known.working_coordinates.split(',').map(Number);
        if (Number.isFinite(cx) && Number.isFinite(cy)) {
          x = cx;
          y = cy;
          clickLog.info(`[Learning] Using learned coordinates for "${targetRef}" on ${hostname}: ${x},${y}`);
        }
      }
    }
  }

  // Strategy 1: Coordinate-based click (from screenshot)
  if (typeof x === 'number' && typeof y === 'number') {
    try {
      await page.mouse.click(x, y);
      clicked = true;
      clickLabel = `coordinates (${x}, ${y})`;
      usedMethod = 'coordinates';
      usedCoordinates = `${x},${y}`;
    } catch (err: any) {
      return `Failed to click at (${x}, ${y}): ${err?.message || 'unknown error'}`;
    }
  }

  // Strategy 2: CSS selector click
  if (!clicked && typeof selector === 'string' && selector.trim()) {
    try {
      const locator = page.locator(selector.trim()).first();
      await locator.scrollIntoViewIfNeeded({ timeout: 2000 });
      await locator.click({ timeout: 4000 });
      clicked = true;
      clickLabel = `selector "${selector}"`;
      usedMethod = 'selector';
      usedSelector = selector.trim();
    } catch {
      // Fall through to text-based matching
    }
  }

  // Strategy 3: Text/accessible name click (original behavior)
  if (!clicked && ref.trim()) {
    // On ambiguous refs, map actionable elements first and click by center-point
    // before trying text-only matching.
    if (!selector && typeof x !== 'number' && typeof y !== 'number' && isAmbiguousClickRef(ref)) {
      const mapped = await clickFromActionMap(page, ref, deps.actionMapFn);
      if (mapped.clicked) {
        clicked = true;
        clickLabel = mapped.label || `"${ref}"`;
        usedMethod = 'action_map';
        usedCoordinates = mapped.coordinates;
      }
    }
  }

  if (!clicked && ref.trim()) {
    clicked = await tryClickRef(page, ref);
    if (!clicked && isPlatformWithFallback(page.url())) {
      clicked = await tryPlatformClickFallback(page, ref);
    }
    clickLabel = `"${ref}"`;
    if (clicked) {
      usedMethod = 'ref';
    }
  }

  if (!clicked) {
    if (ref.trim()) {
      // Automatic fallback chain: action_map -> screenshot -> coordinate click
      // This improves reliability on dense/icon-heavy UIs.
      if (!selector && typeof x !== 'number' && typeof y !== 'number') {
        const mappedRetry = await clickFromActionMap(page, ref, deps.actionMapFn, 160);
        if (mappedRetry.clicked) {
          await page.waitForLoadState('domcontentloaded', { timeout: 800 }).catch(() => null);
          const title = await page.title().catch(() => '');
          return `Clicked ${mappedRetry.label}. → ${title} (${page.url()})`;
        }
      }
      // Auto-screenshot to save a round trip — LLM can click by coordinates directly
      try {
        const screenshot = await deps.screenshotFn();
        const parsed = JSON.parse(screenshot);
        if (hostname && siteKnowledge) {
          siteKnowledge.recordOutcome({
            hostname,
            action: 'click',
            targetRef: targetRef,
            success: false,
            method: typeof selector === 'string' && selector.trim() ? 'selector' : 'ref',
          });
        }
        return JSON.stringify({
          __clawdia_image_result__: true,
          image_base64: parsed.image_base64,
          media_type: 'image/jpeg',
          text: `Could not click "${ref}". Here is the current page — use x,y coordinates to click the element.`,
        });
      } catch {
        if (hostname && siteKnowledge) {
          siteKnowledge.recordOutcome({
            hostname,
            action: 'click',
            targetRef: targetRef,
            success: false,
            method: typeof selector === 'string' && selector.trim() ? 'selector' : 'ref',
          });
        }
        return `Could not click "${ref}". Try browser_screenshot to see the page, then click with x/y coordinates.`;
      }
    }
    if (hostname && siteKnowledge) {
      siteKnowledge.recordOutcome({
        hostname,
        action: 'click',
        targetRef: targetRef || (typeof selector === 'string' ? selector : ''),
        success: false,
        method: typeof selector === 'string' && selector.trim() ? 'selector' : 'unknown',
      });
    }
    return 'No click target specified. Provide ref (text), x+y (coordinates), or selector (CSS).';
  }

  // Event-driven stabilization — wait for any SPA navigation the click might trigger.
  // Do NOT call dismissPopups here: clicks are in-page interactions, not navigations.
  await page.waitForLoadState('domcontentloaded', { timeout: 800 }).catch(() => null);
  const title = await page.title().catch(() => '');

  if (hostname && siteKnowledge) {
    const attemptedMethod =
      usedMethod ||
      (typeof x === 'number' && typeof y === 'number'
        ? 'coordinates'
        : typeof selector === 'string' && selector.trim()
        ? 'selector'
        : targetRef
        ? 'ref'
        : 'unknown');
    siteKnowledge.recordOutcome({
      hostname,
      action: 'click',
      targetRef: targetRef || (typeof selector === 'string' ? selector : ''),
      success: true,
      method: attemptedMethod,
      selector: usedSelector,
      coordinates: usedCoordinates,
    });
  }

  return `Clicked ${clickLabel}. → ${title} (${page.url()})`;
}
