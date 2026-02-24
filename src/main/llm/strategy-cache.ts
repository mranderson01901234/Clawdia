/**
 * Strategy Cache — per-session cache of successful tool sequences.
 *
 * Keyed by archetype + host + toolClass to prevent cross-contamination
 * (e.g., YouTube strategies don't poison Loom). Records exponential
 * moving averages of iteration counts and durations for strategy hints.
 */

import type { ArchetypeId } from './task-archetype';
import type { ToolClass } from './intent-router';
import { createHash } from 'crypto';
import { createLogger } from '../logger';

const log = createLogger('strategy-cache');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CacheKey {
  archetype: ArchetypeId;
  primaryHost: string | null;
  toolClass: ToolClass;
}

export interface CachedStrategy {
  key: CacheKey;
  toolSequence: string[];
  successCount: number;
  avgIterations: number;
  avgDurationMs: number;
  feedbackScore: number;
  upvotes: number;
  downvotes: number;
  recentResponseHashes: string[];
}

// ---------------------------------------------------------------------------
// Cache implementation
// ---------------------------------------------------------------------------

const EMA_ALPHA = 0.3; // exponential moving average smoothing factor
const MIN_SUCCESS_FOR_HINT = 2; // need at least 2 successes before we trust the cache
const FEEDBACK_EMA_ALPHA = 0.35;
const MAX_TRACKED_RESPONSE_HASHES = 12;

function keyToString(key: CacheKey): string {
  return `${key.archetype}|${key.primaryHost || '_'}|${key.toolClass}`;
}

function hashResponse(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export class StrategyCache {
  private cache = new Map<string, CachedStrategy>();

  /**
   * Record a completed tool loop run.
   */
  record(
    key: CacheKey,
    toolsUsed: string[],
    iterations: number,
    durationMs: number,
    success: boolean,
    finalResponseText?: string,
  ): void {
    if (!success) return; // Only cache successes

    const k = keyToString(key);
    const existing = this.cache.get(k);
    const responseHash = finalResponseText?.trim() ? hashResponse(finalResponseText.trim()) : null;

    if (existing) {
      existing.successCount += 1;
      existing.avgIterations =
        EMA_ALPHA * iterations + (1 - EMA_ALPHA) * existing.avgIterations;
      existing.avgDurationMs =
        EMA_ALPHA * durationMs + (1 - EMA_ALPHA) * existing.avgDurationMs;
      // Update tool sequence to latest successful one
      existing.toolSequence = toolsUsed;
      if (responseHash) {
        existing.recentResponseHashes = [
          responseHash,
          ...existing.recentResponseHashes.filter((h) => h !== responseHash),
        ].slice(0, MAX_TRACKED_RESPONSE_HASHES);
      }
      log.debug(
        `Cache update: ${k} successCount=${existing.successCount} avgIters=${existing.avgIterations.toFixed(1)}`
      );
    } else {
      this.cache.set(k, {
        key,
        toolSequence: toolsUsed,
        successCount: 1,
        avgIterations: iterations,
        avgDurationMs: durationMs,
        feedbackScore: 0,
        upvotes: 0,
        downvotes: 0,
        recentResponseHashes: responseHash ? [responseHash] : [],
      });
      log.debug(`Cache new: ${k} iters=${iterations}`);
    }
  }

  /**
   * Look up a cached strategy. Returns null if not enough data.
   */
  lookup(key: CacheKey): CachedStrategy | null {
    const k = keyToString(key);
    const cached = this.cache.get(k);
    if (!cached || cached.successCount < MIN_SUCCESS_FOR_HINT) return null;
    return cached;
  }

  /**
   * Get a system prompt hint from the cache. Empty string if no cache hit.
   */
  getHint(key: CacheKey): string {
    const cached = this.lookup(key);
    if (!cached) return '';
    if (cached.feedbackScore <= -0.4 && cached.downvotes >= cached.upvotes) {
      return '';
    }
    const feedbackHint =
      cached.feedbackScore >= 0.3
        ? ` User feedback trend is positive for this pattern.`
        : cached.feedbackScore <= -0.2
          ? ` User feedback trend is mixed/negative; verify each step carefully.`
          : '';
    return (
      `Previously successful approach for this task type: ` +
      `tools=[${cached.toolSequence.join(', ')}], ` +
      `avg ${cached.avgIterations.toFixed(1)} iterations.` +
      feedbackHint
    );
  }

  /**
   * Apply explicit user feedback to strategies that produced this response hash.
   */
  applyFeedbackByResponseHash(responseHash: string, vote: 'up' | 'down'): number {
    const normalized = responseHash.trim();
    if (!normalized) return 0;

    let updated = 0;
    const signal = vote === 'up' ? 1 : -1;
    for (const [cacheKey, strategy] of this.cache.entries()) {
      if (!strategy.recentResponseHashes.includes(normalized)) continue;
      strategy.feedbackScore =
        FEEDBACK_EMA_ALPHA * signal + (1 - FEEDBACK_EMA_ALPHA) * strategy.feedbackScore;
      if (vote === 'up') strategy.upvotes += 1;
      else strategy.downvotes += 1;
      updated += 1;
      log.debug(
        `Feedback applied: ${cacheKey} vote=${vote} score=${strategy.feedbackScore.toFixed(2)} up=${strategy.upvotes} down=${strategy.downvotes}`
      );
    }

    return updated;
  }

  /**
   * Clear the entire cache (called on new conversation).
   */
  clear(): void {
    const size = this.cache.size;
    this.cache.clear();
    if (size > 0) {
      log.debug(`Cache cleared (${size} entries)`);
    }
  }
}

/** Singleton instance. */
export const strategyCache = new StrategyCache();
