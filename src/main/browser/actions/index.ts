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
