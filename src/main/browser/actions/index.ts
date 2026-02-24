/**
 * Browser action modules — extracted from the monolithic tools.ts.
 * Each sub-module handles a specific category of browser interactions.
 */

export {
  toolClick,
  tryClickRef,
  isTwitterUrl,
  isPlatformWithFallback,
  tryPlatformClickFallback,
  focusPlatformComposer,
  clickFromActionMap,
  isAmbiguousClickRef,
  type ClickToolDeps,
} from './click';

export {
  toolBatch,
  toolReadTabs,
  generateSourcesCollageHtml,
  runBrowserViewBatchFallback,
  MAX_BATCH_CONCURRENCY,
  type LlmExtractorFn,
} from './batch';

export {
  toolExtract,
  toolVisualExtract,
  toolSearchRich,
  llmExtract,
  llmExtractFromText,
} from './extract';

export {
  toolInteract,
  resolveFormLocator,
  toolFillForm,
  toolDetectAccount,
  toolCacheRead,
  type FormField,
  type SubmitTarget,
  type InteractDeps,
} from './form';
