/**
 * Form / interaction actions module — extracted from tools.ts.
 *
 * Handles compound interactions (multi-step sequences), form filling,
 * account detection, and cache reads.
 */

import { Page } from 'playwright';
import {
  withProtocol,
  getActiveOrCreatePage,
  getOverridePage,
  getBrowserViewSnapshot,
  getBrowserViewMeta,
} from '../helpers';
import {
  navigate as managerNavigate,
  waitForLoad,
} from '../manager';
import { detectAccountOnPage } from '../../accounts/detector';
import { findAccount, addAccount, touchAccount } from '../../accounts/account-store';
import {
  getPage,
  getPageSection,
  isCacheAvailable,
} from '../../cache/search-cache';
import { toolClick, tryClickRef, type ClickToolDeps } from './click';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface FormField {
  label?: string;
  selector?: string;
  value: string;
  type?: string;
}

export interface SubmitTarget {
  ref?: string;
  selector?: string;
}

/**
 * Dependencies injected from tools.ts to avoid circular imports.
 * toolInteract dispatches to toolType/toolScroll/toolScreenshot/getPageSnapshot
 * which remain in tools.ts.
 */
export interface InteractDeps {
  clickDeps: ClickToolDeps;
  typeFn: (text: string, ref: unknown, pressEnter: boolean) => Promise<string>;
  scrollFn: (direction: unknown, amount: unknown) => Promise<string>;
  screenshotFn: () => Promise<string>;
  snapshotFn: (page: Page) => Promise<string>;
}

// ── resolveFormLocator ────────────────────────────────────────────────────────

export async function resolveFormLocator(page: Page, field: FormField) {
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

// ── toolFillForm ──────────────────────────────────────────────────────────────

export async function toolFillForm(fields: FormField[], submit?: SubmitTarget): Promise<string> {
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

// ── toolInteract ──────────────────────────────────────────────────────────────

export async function toolInteract(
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
  stopOnError: boolean,
  deps: InteractDeps,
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
          result = await toolClick(step.ref || '', deps.clickDeps, step.x, step.y, step.selector);
          break;
        case 'type':
          result = await deps.typeFn(step.text || '', step.ref, Boolean(step.enter));
          break;
        case 'scroll':
          result = await deps.scrollFn(step.dir, step.amount);
          break;
        case 'wait': {
          const ms = Math.min(Number(step.ms) || 500, 3000);
          if (page) await page.waitForTimeout(ms);
          else await new Promise((resolve) => setTimeout(resolve, ms));
          result = `wait:${ms}ms`;
          break;
        }
        case 'screenshot':
          result = await deps.screenshotFn();
          break;
        case 'read':
          result = page ? await deps.snapshotFn(page) : ((await getBrowserViewSnapshot(30_000)) || 'No active page.');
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
  results.push(`\u2192 ${title} (${finalUrl})`);

  return results.join('\n');
}

// ── toolDetectAccount ─────────────────────────────────────────────────────────

export async function toolDetectAccount(): Promise<string> {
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

// ── toolCacheRead ─────────────────────────────────────────────────────────────

export function toolCacheRead(pageId: string, sectionInput: unknown): string {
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
