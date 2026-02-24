/**
 * Extraction tools — schema-driven, visual, and rich search extraction.
 * Moved from the monolithic tools.ts to reduce bloat.
 */

import {
  ROI_ESCALATION_MIN_TEXT,
  type VisionImageInput,
  getDomainFromUrl,
  getDomainVisionPolicy,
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
} from '../vision';
import {
  withProtocol,
  getActiveOrCreatePage,
  getOverridePage,
  getSharedClient,
  getTabUrlById,
  domExtractJs,
} from '../helpers';
import {
  getActiveTabId,
  executeInBrowserView,
  captureBrowserViewScreenshot,
  navigate as managerNavigate,
  waitForLoad,
} from '../manager';
import {
  runBrowserViewBatchFallback,
  MAX_BATCH_CONCURRENCY,
} from './batch';
import { search as apiSearch } from '../../search/backends';
import { getPlaywrightPool } from '../pool';
import { compressPageContent } from '../../content/compressor';
import { createLogger } from '../../logger';

const extractLog = createLogger('browser-extract');

/* ------------------------------------------------------------------ */
/*  LLM extract wrappers — bind getSharedClient to the raw functions  */
/* ------------------------------------------------------------------ */

/** Thin wrapper: delegates to vision/pipeline with local helpers bound. */
export async function llmExtract(
  pageData: Record<string, unknown>,
  schema: Record<string, string>,
): Promise<Record<string, unknown>> {
  return _llmExtractRaw(pageData, schema, getSharedClient);
}

/** Thin wrapper: delegates to vision/pipeline with local helpers bound. */
export async function llmExtractFromText(
  sourceText: string,
  schema: Record<string, string>,
  extraInstructions?: string,
): Promise<Record<string, unknown>> {
  return _llmExtractFromTextRaw(sourceText, schema, getSharedClient, extraInstructions);
}

/* ------------------------------------------------------------------ */
/*  toolExtract — schema-driven structured data extraction            */
/* ------------------------------------------------------------------ */

export async function toolExtract(
  urlInput: unknown,
  tabIdInput: unknown,
  schemaInput: unknown,
): Promise<string> {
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

/* ------------------------------------------------------------------ */
/*  toolVisualExtract — vision-based extraction via screenshots        */
/* ------------------------------------------------------------------ */

export async function toolVisualExtract(
  urlInput: unknown,
  tabIdInput: unknown,
  fullPageInput: unknown,
): Promise<string> {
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

/* ------------------------------------------------------------------ */
/*  getDefaultEntitySchema — entity-type → field map                  */
/* ------------------------------------------------------------------ */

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

/* ------------------------------------------------------------------ */
/*  toolSearchRich — search + multi-page extraction                   */
/* ------------------------------------------------------------------ */

export async function toolSearchRich(
  query: string,
  entityTypeInput: unknown,
  extractInput: unknown,
): Promise<string> {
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
