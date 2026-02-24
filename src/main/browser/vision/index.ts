export {
  // Constants
  MAX_EXTRACT_CHARS,
  VISION_RESULT_CACHE_TTL_MS,
  VISION_RESULT_CACHE_MAX_ENTRIES,
  ROI_ESCALATION_MIN_TEXT,
  DOMAIN_VISION_POLICY_KEY,
  // Interfaces (re-exported as types)
  type DomainVisionPolicy,
  type VisionCacheEntry,
  // Defaults & caches
  DEFAULT_DOMAIN_VISION_POLICY,
  visionResultCache,
  // Utility helpers
  clampNumber,
  hashToken,
  normalizeDomain,
  getDomainFromUrl,
  // Persistent policy store
  loadDomainVisionPolicyCache,
  saveDomainVisionPolicyCache,
  getDomainVisionPolicy,
  updateDomainVisionPolicy,
  // Vision result cache management
  evictExpiredVisionCache,
} from './domain-policy';
