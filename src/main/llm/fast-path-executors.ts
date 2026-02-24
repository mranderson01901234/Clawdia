/**
 * Fast-Path Executors — deterministic CLI execution for known URL patterns.
 *
 * These functions bypass the LLM entirely for known URL patterns (YouTube downloads,
 * PDF downloads, etc.). They are called from ToolLoop.run() before the LLM loop starts.
 *
 * Extracted from tool-loop.ts to reduce bloat.
 */

import { homedir } from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import { isToolAvailable } from './tool-bootstrap';
import { validateAndBuild, findFastPathEntryForUrl } from './fast-path-gate';
import { executeLocalTool } from '../local/tools';
import { exportCookiesForUrl } from '../browser/manager';
import { createLogger } from '../logger';

const log = createLogger('fast-path-executors');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a user-friendly directory hint (e.g. "desktop", "downloads")
 * to an absolute path. Returns undefined if the hint is unrecognized.
 */
export function resolveOutputDir(dirHint?: string): string | undefined {
  if (!dirHint) return undefined;
  const lower = dirHint.toLowerCase();
  if (lower === 'desktop') return path.join(homedir(), 'Desktop');
  if (lower === 'downloads' || lower === 'download') return path.join(homedir(), 'Downloads');
  if (lower === 'documents') return path.join(homedir(), 'Documents', 'Clawdia');
  return undefined;
}

/**
 * Check whether a URL is just a bare host (e.g. "https://example.com/")
 * with no meaningful path or query parameters. These are not suitable
 * for fast-path media extraction since there's no specific resource.
 */
export function isBareHostUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const urlPath = parsed.pathname || '';
    return urlPath === '/' && !parsed.search;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// yt-dlp
// ---------------------------------------------------------------------------

/**
 * Build a yt-dlp command with cookie support for a given URL.
 * Returns null if yt-dlp is not available or the URL doesn't match
 * any known yt-dlp host pattern.
 */
export function buildYtDlpCommand(
  url: string,
  preferredTool?: string,
  outputDirHint?: string,
): { argv: string[]; timeoutMs: number } | null {
  if (!isToolAvailable('yt-dlp')) return null;
  const entry = findFastPathEntryForUrl(url, preferredTool || 'yt-dlp');
  if (!entry || entry.id !== 'yt-dlp') return null;
  const outputDir = resolveOutputDir(outputDirHint);
  return validateAndBuild(entry, { url, outputDir: outputDir || '' });
}

/**
 * Execute a yt-dlp command with browser cookie export.
 * Exports cookies from the Playwright session for the target URL,
 * appends them as --cookies argument, then runs the command via shell_exec.
 * Cookie file is cleaned up in finally block.
 */
export async function runYtDlpWithCookies(
  url: string,
  safeCmd: { argv: string[]; timeoutMs: number },
): Promise<string> {
  let cookiesPath: string | null = null;
  try {
    cookiesPath = await exportCookiesForUrl(url).catch(() => null);
    const argv = cookiesPath ? [...safeCmd.argv, '--cookies', cookiesPath] : safeCmd.argv;
    return await executeLocalTool('shell_exec', {
      command: argv.join(' '),
      timeout: safeCmd.timeoutMs / 1000,
    });
  } finally {
    if (cookiesPath) {
      try { await fs.unlink(cookiesPath); } catch { /* ignore */ }
    }
  }
}
