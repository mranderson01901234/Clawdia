/**
 * Tool filtering — selects which tools are presented to the LLM each iteration.
 *
 * Extracted from tool-loop.ts to keep the main loop readable.
 */

import { BROWSER_TOOL_DEFINITIONS } from '../browser/tools';
import { LOCAL_TOOL_DEFINITIONS } from '../local/tools';
import { SEQUENTIAL_THINKING_TOOL_DEFINITION } from './sequential-thinking';
import { VAULT_TOOL_DEFINITIONS } from '../vault/tools';
import { TASK_TOOL_DEFINITIONS } from '../tasks/task-tools';
import { ARCHIVE_TOOL_DEFINITIONS } from '../archive/tools';
import { DEEP_RESEARCH_TOOL_DEFINITION } from './agents/research-agent';
import { getBrowserStatus } from '../browser/manager';
import { createLogger } from '../logger';
import type { ToolClass } from './intent-router';

const log = createLogger('tool-filter');

// ---------------------------------------------------------------------------
// Aggregate tool list
// ---------------------------------------------------------------------------

export const ALL_TOOLS = [
  ...BROWSER_TOOL_DEFINITIONS,
  ...LOCAL_TOOL_DEFINITIONS,
  SEQUENTIAL_THINKING_TOOL_DEFINITION,
  ...VAULT_TOOL_DEFINITIONS,
  ...TASK_TOOL_DEFINITIONS,
  ...ARCHIVE_TOOL_DEFINITIONS,
  DEEP_RESEARCH_TOOL_DEFINITION,
];

/** Convenience type for the full tool array. */
export type ToolArray = typeof ALL_TOOLS;

// ---------------------------------------------------------------------------
// Named tool-set constants
// ---------------------------------------------------------------------------

export const VAULT_TOOL_NAMES = new Set(VAULT_TOOL_DEFINITIONS.map(t => t.name));
export const TASK_TOOL_NAMES = new Set(TASK_TOOL_DEFINITIONS.map(t => t.name));
export const ARCHIVE_TOOL_NAMES = new Set(ARCHIVE_TOOL_DEFINITIONS.map(t => t.name));

const ALWAYS_INCLUDE_LOCAL = new Set(['create_document']);
const ALWAYS_INCLUDE_REASONING = new Set(['sequential_thinking']);

const BROWSER_CORE_TOOL_NAMES = new Set([
  'browser_navigate',
  'browser_read_page',
  'browser_read_tabs',
  'browser_extract',
  'browser_tab',
  'browser_click',
  'browser_type',
  'browser_press_key',
  'browser_scroll',
  'browser_screenshot',
  'browser_search',
  'browser_search_rich',
  'browser_news',
  'browser_images',
  'cache_read',
  ...Array.from(ALWAYS_INCLUDE_REASONING),
]);

const BROWSER_EXPANDED_TOOL_NAMES = new Set([
  ...Array.from(BROWSER_CORE_TOOL_NAMES),
  'browser_batch',
  'browser_visual_extract',
  'browser_interact',
  'browser_fill_form',
  'browser_shopping',
  'browser_places',
  'memory_search',
  'file_read',
  'directory_tree',
  'process_manager',
  'shell_exec',
]);

const LOCAL_CORE_TOOL_NAMES = new Set([
  'file_read',
  'file_write',
  'file_edit',
  'directory_tree',
  'process_manager',
  'shell_exec',
  'cache_read',
  'cache_write',
  'memory_search',
  ...Array.from(ALWAYS_INCLUDE_REASONING),
  ...Array.from(ALWAYS_INCLUDE_LOCAL),
]);

const LOCAL_EXPANDED_TOOL_NAMES = new Set([
  ...Array.from(LOCAL_CORE_TOOL_NAMES),
  'browser_navigate',
  'browser_read_page',
  'browser_extract',
  'browser_read_tabs',
  'browser_tab',
  'browser_search',
  'browser_search_rich',
  'browser_news',
  'browser_images',
]);

// These two sets are currently unused but document the design intent for
// cross-class bridging.  They live here so a future Task-15 prune pass can
// decide whether to keep or remove them.
export const EXPANDED_LOCAL_FOR_BROWSER = new Set([
  'shell_exec',
  'file_read',
  'file_edit',
  'file_write',
  'directory_tree',
  'process_manager',
  'memory_search',
  'cache_read',
  'cache_write',
  'sequential_thinking',
  ...Array.from(ALWAYS_INCLUDE_LOCAL),
]);

export const BROWSER_BRIDGE_TOOLS_FOR_LOCAL = new Set([
  'browser_navigate',
  'browser_read_page',
  'browser_extract',
  'browser_read_tabs',
  'browser_tab',
  'browser_search',
  'browser_search_rich',
  'browser_news',
  'browser_images',
]);

// ---------------------------------------------------------------------------
// Media-extract filter sets
// ---------------------------------------------------------------------------

export const MEDIA_EXTRACT_FORBIDDEN_BROWSER_TOOLS = new Set([
  'browser_screenshot',
  'browser_click',
  'browser_type',
  'browser_scroll',
  'browser_interact',
  'browser_fill_form',
  'browser_visual_extract',
]);

const MEDIA_EXTRACT_ALLOWED_BROWSER_READ = new Set([
  'browser_navigate',
  'browser_read_page',
  'browser_extract',
  'browser_read_tabs',
  'browser_batch',
  'browser_search',
  'browser_search_rich',
]);

// ---------------------------------------------------------------------------
// Browser-health degraded-mode allowlist
// ---------------------------------------------------------------------------

const BROWSER_TOOLS_ALLOWED_WITHOUT_PLAYWRIGHT = new Set([
  'browser_search',
  'browser_news',
  'browser_shopping',
  'browser_places',
  'browser_images',
  'browser_navigate',
  'browser_tab',
]);

// ---------------------------------------------------------------------------
// Page-read minimal set
// ---------------------------------------------------------------------------

export const PAGE_READ_MINIMAL_TOOL_NAMES = new Set([
  'browser_navigate',
  'browser_read_page',
  'browser_read_tabs',
  'browser_extract',
  'browser_tab',
  'cache_read',
]);

// ---------------------------------------------------------------------------
// Uncached-runtime priority (prompt-cache miss fallback)
// ---------------------------------------------------------------------------

const UNCACHED_RUNTIME_MAX_TOOLS = 18;

const UNCACHED_RUNTIME_TOOL_PRIORITY = [
  'browser_navigate',
  'browser_read_page',
  'browser_read_tabs',
  'browser_extract',
  'browser_tab',
  'browser_click',
  'browser_type',
  'browser_press_key',
  'browser_scroll',
  'browser_screenshot',
  'browser_search',
  'browser_search_rich',
  'browser_news',
  'browser_images',
  'cache_read',
  'sequential_thinking',
  'memory_search',
  'file_read',
  'directory_tree',
  'process_manager',
];

// ---------------------------------------------------------------------------
// Filter functions
// ---------------------------------------------------------------------------

/**
 * Merge of applyToolClassFilter (tier 0) and applyExpandedClassFilter (tier 1).
 *
 * When `expanded` is false (tier 0), returns core tools for the requested class.
 * When `expanded` is true  (tier 1), returns core + cross-class bridge tools,
 * vault tools, and deep_research.
 *
 * For toolClass === 'all', always returns the full tool set.
 */
export function applyToolClassFilter(
  toolClass: ToolClass,
  expanded: boolean = false,
): ToolArray {
  if (toolClass === 'all') return ALL_TOOLS;

  if (toolClass === 'browser') {
    const nameSet = expanded ? BROWSER_EXPANDED_TOOL_NAMES : BROWSER_CORE_TOOL_NAMES;
    return ALL_TOOLS.filter((tool) =>
      nameSet.has(tool.name) ||
      TASK_TOOL_NAMES.has(tool.name) ||
      ARCHIVE_TOOL_NAMES.has(tool.name) ||
      (expanded && (VAULT_TOOL_NAMES.has(tool.name) || tool.name === 'deep_research'))
    ) as ToolArray;
  }

  // toolClass === 'local'
  const nameSet = expanded ? LOCAL_EXPANDED_TOOL_NAMES : LOCAL_CORE_TOOL_NAMES;
  return ALL_TOOLS.filter((tool) =>
    nameSet.has(tool.name) ||
    TASK_TOOL_NAMES.has(tool.name) ||
    ARCHIVE_TOOL_NAMES.has(tool.name) ||
    (expanded && (VAULT_TOOL_NAMES.has(tool.name) || tool.name === 'deep_research'))
  ) as ToolArray;
}

/**
 * When Playwright is in error/busy state, strip browser tools that require
 * a live page — but keep API-backed tools so the model isn't trapped.
 */
export function filterToolsForBrowserHealth(tools: ToolArray | []): ToolArray | [] {
  if (!Array.isArray(tools) || tools.length === 0) return tools;

  const browserStatus = getBrowserStatus().status;
  if (browserStatus !== 'error' && browserStatus !== 'busy') return tools;

  // In degraded mode, always restore the full non-browser capability set so
  // a browser-only intent classification never traps the model.
  const filtered = ALL_TOOLS.filter((tool) => {
    if (!tool.name.startsWith('browser_')) return true;
    return BROWSER_TOOLS_ALLOWED_WITHOUT_PLAYWRIGHT.has(tool.name);
  }) as ToolArray;

  log.warn(
    `[BrowserHealth] status=${browserStatus}; forcing degraded toolset (${filtered.length}/${ALL_TOOLS.length} tools)`
  );

  return filtered;
}

/**
 * For media-extract archetype, restrict browser tools to read-only subset.
 */
export function filterMediaExtractTools(tools: ToolArray, allowBrowserAuth: boolean): ToolArray {
  return tools.filter((t) => {
    if (!t.name.startsWith('browser_')) return true;
    if (MEDIA_EXTRACT_FORBIDDEN_BROWSER_TOOLS.has(t.name)) return false;
    if (allowBrowserAuth) {
      return MEDIA_EXTRACT_ALLOWED_BROWSER_READ.has(t.name);
    }
    return MEDIA_EXTRACT_ALLOWED_BROWSER_READ.has(t.name);
  });
}

/**
 * When prompt-cache is cold, limit tool count to reduce uncached input tokens.
 */
export function optimizeToolsForUncachedRuntime(tools: ToolArray | []): ToolArray | [] {
  if (!Array.isArray(tools) || tools.length <= UNCACHED_RUNTIME_MAX_TOOLS) return tools;

  const byName = new Map<string, typeof tools[number]>();
  for (const tool of tools) byName.set(tool.name, tool);

  const selected: Array<typeof tools[number]> = [];
  for (const name of UNCACHED_RUNTIME_TOOL_PRIORITY) {
    const tool = byName.get(name);
    if (!tool) continue;
    selected.push(tool);
    byName.delete(name);
    if (selected.length >= UNCACHED_RUNTIME_MAX_TOOLS) break;
  }

  if (selected.length < UNCACHED_RUNTIME_MAX_TOOLS) {
    for (const tool of tools) {
      if (selected.length >= UNCACHED_RUNTIME_MAX_TOOLS) break;
      if (selected.some((t) => t.name === tool.name)) continue;
      selected.push(tool);
    }
  }

  return selected as ToolArray;
}
