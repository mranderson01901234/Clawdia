// Log tap — mirrors all stdout/stderr to ~/.clawdia-live.log for AI monitoring
import './log-tap';

import { app, BrowserWindow, Menu, nativeImage, nativeTheme, Notification, Tray } from 'electron';
import { execSync, spawn, type ChildProcess } from 'child_process';
import { homedir } from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { IPC, IPC_EVENTS } from '../shared/ipc-channels';
import {
  ToolLoopEmitter,
  type CapabilityPlatformStatus,
  type CapabilityRuntimeEvent,
  type MCPServerConfig,
  type MCPServerHealthEvent,
  type MCPServerHealthStatus,
} from '../shared/types';
import { setupBrowserIpc, setMainWindow, closeBrowser, initPlaywright, setCdpPort, stopSessionReaper, killOrphanedCDPProcesses } from './browser/manager';
import { BROWSER_TOOL_DEFINITIONS, registerPlaywrightSearchFallback } from './browser/tools';
import { AnthropicClient, type LLMClient } from './llm/client';
import { GeminiClient } from './llm/gemini-client';
import { ConversationManager } from './llm/conversation';
import { ToolLoop } from './llm/tool-loop';
import { initHeadlessRunner } from './tasks/headless-runner';
import { shutdown as shutdownTaskBrowser } from './tasks/task-browser';
import { TaskScheduler, setSchedulerInstance } from './tasks/scheduler';
import { getTaskDashboardItems } from './tasks/task-dashboard';
import { getTask, listTasks, cleanupZombieRuns } from './tasks/task-store';
import { detectFastPathTools } from './llm/tool-bootstrap';
import { initializeCapabilityRegistry } from './capabilities/registry';
import { getCapabilityPlatformFlags } from './capabilities/feature-flags';
import { loadConfiguredMcpServersSync, type DiscoveredMcpServer } from './capabilities/mcp-discovery';
import { createCapabilityPlatformServices } from './capabilities/services';
import {
  buildContainerRunPlan,
  detectContainerRuntime,
  getContainerImage,
  getContainerNetworkMode,
} from './capabilities/container-executor';
import { setAmbientSummary } from './llm/system-prompt';
import { store, runMigrations, type AmbientSettings, type ClawdiaStoreSchema } from './store';
import { DEFAULT_MODEL, DEFAULT_PROVIDER, getModelsForProvider, getModelProvider, type LLMProvider } from '../shared/models';
import { usageTracker } from './usage-tracker';
import { createLogger } from './logger';
import { initSearchCache, closeSearchCache } from './cache/search-cache';
import { initArchive, closeArchive } from './archive/writer';
import { initLearningSystem, shutdownLearningSystem, siteKnowledge, userMemory } from './learning';
import { initVault } from './vault/db';
import { generateDashboardInsights, getCachedInsights } from './dashboard/suggestions';
import { DashboardExecutor } from './dashboard/executor';
import {
  ApprovalRequest,
  ApprovalDecision,
} from '../shared/autonomy';
import { collectAmbientData, collectAmbientContext, formatCompactSummary } from './dashboard/ambient';
import { loadDashboardState, saveDashboardState, computeContextHash, sessionHadActivity } from './dashboard/persistence';
import { buildProjectCards, buildActivityFeed } from './dashboard/state-builder';
import { setTokenUsageCallback } from './llm/tool-loop';
import { getBrowserStatus } from './browser/manager';
import { logCookieDiagnostic } from './tasks/cookie-export';
import { startTelegramBot, stopTelegramBot, notifyTaskResult } from './integrations/telegram-bot';

const log = createLogger('main');
// TEST FIX: Verifying cascade restart issue is resolved - 2026-02-07 TESTING NOW


// Pick a free CDP port before Electron starts.
// Must be synchronous because appendSwitch must run at module load time.
function pickFreePort(candidates: number[]): number {
  for (const port of candidates) {
    try {
      // ss output format: "LISTEN  0  10  127.0.0.1:9222  0.0.0.0:*"
      // Use grep -E with word boundary after port number to avoid partial matches.
      execSync(`ss -tln | grep -qE ':${port}\\b'`, { stdio: 'ignore' });
      // grep succeeded → port is in use, skip.
      log.debug(`Port ${port} in use, trying next...`);
    } catch {
      // grep failed → port is free.
      return port;
    }
  }
  return candidates[0];
}

function buildCdpCandidates(): number[] {
  // Prefer a process-scoped high port first to avoid collisions with
  // system Chrome instances that often occupy 9222/9223.
  const processScoped = 12000 + (process.pid % 1000);
  const legacy = [9222, 9223, 9224, 9225, 9226, 9227];
  const expanded: number[] = [];
  for (let port = 9228; port <= 9260; port += 1) {
    expanded.push(port);
  }
  return Array.from(new Set([processScoped, ...legacy, ...expanded]));
}

const CDP_CANDIDATES = buildCdpCandidates();
const envPort = process.env.CLAWDIA_CDP_PORT ? Number(process.env.CLAWDIA_CDP_PORT) : null;
const portList = envPort ? [envPort, ...CDP_CANDIDATES.filter((p) => p !== envPort)] : CDP_CANDIDATES;
const REMOTE_DEBUGGING_PORT = pickFreePort(portList);

app.commandLine.appendSwitch('remote-debugging-port', String(REMOTE_DEBUGGING_PORT));
if (process.platform === 'linux') {
  // GPU stability: prevent GPU process crashes that kill the app on Linux/NVIDIA
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('in-process-gpu');
}
// FedCM is currently flaky in embedded Chromium flows (e.g., Google sign-in on claude.ai).
// Force classic OAuth popup/redirect fallback instead of navigator.credentials.get().
app.commandLine.appendSwitch('disable-features', 'FedCm');
log.info(`CDP debug port: ${REMOTE_DEBUGGING_PORT}`);

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let trayFirstMinimize = true; // Show notification only on first minimize-to-tray
let savedWindowBounds: Electron.Rectangle | null = null; // Restore size after hide on Linux
let conversationManager: ConversationManager;
let activeToolLoop: ToolLoop | null = null;
let dashboardExecutor: DashboardExecutor | null = null;
let taskScheduler: TaskScheduler | null = null;
let lastMessageTimestamp: number | null = null;
let taskUnreadCount = 0;
const capabilityPlatform = createCapabilityPlatformServices();
const PLAYWRIGHT_MCP_SERVER_NAME = 'playwright-cdp';
const MCP_HEALTH_POLL_INTERVAL_MS = 7_500;
const MCP_HEALTH_RESTART_COOLDOWN_MS = 30_000;
const MCP_HEALTH_FAILURE_THRESHOLD = 3;
let mcpHealthMonitorTimer: ReturnType<typeof setInterval> | null = null;
const lastMcpHealthKeyByServer = new Map<string, string>();
let lastMcpRestartAttemptAt = 0;
const externalMcpConfigs = new Map<string, DiscoveredMcpServer>();
const externalMcpProcesses = new Map<string, ChildProcess>();
const externalMcpProcessMeta = new Map<string, { containerized: boolean }>();
const externalMcpRestartAttempts = new Map<string, number>();

// Cache a single active provider client to reuse HTTP connection pooling.
let cachedClient: LLMClient | null = null;
let cachedClientApiKey: string | null = null;
let cachedClientModel: string | null = null;
let cachedClientProvider: LLMProvider | null = null;

// Autonomy approval tracking
const pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>();
/** Tracks the source of the last resolved approval for audit events. */
export const approvalSources = new Map<string, 'desktop' | 'telegram'>();

import { sendApprovalRequest } from './integrations/telegram-bot';
import { initAuditStore, closeAuditStore, appendAuditEvent, queryAuditEvents, getAuditSummary, clearAuditEvents, onAuditEvent } from './audit/audit-store';
import { setDecisionSourceResolver } from './autonomy-gate';
import {
  registerChatHandlers,
  registerSettingsHandlers,
  registerWindowHandlers,
  registerDocumentHandlers,
  registerAccountHandlers,
  registerMemoryHandlers,
  registerVaultHandlers,
  registerExecutorHandlers,
  registerDashboardHandlers,
  registerTaskHandlers,
  registerTelegramHandlers,
  registerCapabilityHandlers,
} from './ipc';

/**
 * Solicitor for autonomy approvals.
 * Emits event to renderer and waits for response.
 */
async function solicitorApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
  const { requestId, expiresAt } = request;

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      if (pendingApprovals.has(requestId)) {
        log.warn(`[Autonomy] Approval ${requestId} timed out, defaulting to DENY`);
        pendingApprovals.delete(requestId);
        appendAuditEvent({
          ts: Date.now(),
          kind: 'tool_expired',
          requestId,
          toolName: request.tool,
          risk: request.risk,
          outcome: 'expired',
          detail: 'Approval expired (no response within 90s)',
        });
        resolve('DENY');
      }
    }, expiresAt - Date.now());

    const resolveOnce = (decision: ApprovalDecision) => {
      if (pendingApprovals.has(requestId)) {
        clearTimeout(timeout);
        pendingApprovals.delete(requestId);
        resolve(decision);
      }
    };

    pendingApprovals.set(requestId, resolveOnce);

    // Desktop notification
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_EVENTS.APPROVAL_REQUEST, request);
    }

    // Telegram notification
    if (store.get('telegramEnabled')) {
      sendApprovalRequest(request, resolveOnce).catch(err => {
        log.warn(`[Autonomy] Telegram approval request failed: ${err.message}`);
      });
    }
  });
}

export function getClient(apiKey: string, model: string, provider: LLMProvider = getSelectedProvider()): LLMClient {
  if (
    cachedClient &&
    cachedClientApiKey === apiKey &&
    cachedClientModel === model &&
    cachedClientProvider === provider
  ) return cachedClient;
  cachedClient = provider === 'gemini'
    ? new GeminiClient(apiKey, model)
    : new AnthropicClient(apiKey, model);
  cachedClientApiKey = apiKey;
  cachedClientModel = model;
  cachedClientProvider = provider;
  return cachedClient;
}

const CONNECTION_WARMUP_TARGETS = [
  'https://api.anthropic.com/',
  'https://generativelanguage.googleapis.com/',
  'https://google.serper.dev/',
];

/** Wrap a BrowserWindow as a ToolLoopEmitter. */
function wrapWindow(win: BrowserWindow): ToolLoopEmitter {
  return {
    send(channel: string, ...args: any[]) { win.webContents.send(channel, ...args); },
    isDestroyed() { return win.isDestroyed(); },
  };
}

export function getAnthropicApiKey(): string {
  return ((store.get('anthropicApiKey') as string | undefined) ?? '').trim();
}

export function getGeminiApiKey(): string {
  return ((store.get('geminiApiKey') as string | undefined) ?? '').trim();
}

export function getSelectedProvider(): LLMProvider {
  return ((store.get('selectedProvider') as LLMProvider | undefined) || DEFAULT_PROVIDER);
}

export function getProviderApiKey(provider: LLMProvider): string {
  return provider === 'gemini' ? getGeminiApiKey() : getAnthropicApiKey();
}

export function getSelectedModel(): string {
  const configured = (store.get('selectedModel') as string) || DEFAULT_MODEL;
  const provider = getSelectedProvider();
  if (getModelProvider(configured) === provider) return configured;
  return getModelsForProvider(provider)[0]?.id || DEFAULT_MODEL;
}

function getMaskedAnthropicApiKey(): string {
  const key = getAnthropicApiKey();
  if (!key) return '';
  const suffix = key.slice(-4);
  return `sk-ant-...${suffix}`;
}

function getMaskedGeminiApiKey(): string {
  const key = getGeminiApiKey();
  if (!key) return '';
  const suffix = key.slice(-4);
  return `AIza...${suffix}`;
}


/** Broadcast current task list to renderer for dashboard update (debounced) */
let _broadcastTimer: ReturnType<typeof setTimeout> | null = null;
let _taskStateDirty = false;
function broadcastTaskState(): void {
  if (_broadcastTimer) return;              // already scheduled
  _broadcastTimer = setTimeout(() => {
    _broadcastTimer = null;
    if (!mainWindow || mainWindow.isDestroyed()) {
      // Window unavailable (tray mode) — mark dirty so next show picks it up
      _taskStateDirty = true;
      return;
    }
    _taskStateDirty = false;
    const items = getTaskDashboardItems();
    mainWindow.webContents.send(IPC_EVENTS.TASK_STATE_UPDATE, items);
  }, 300);
}

/** Flush pending task state update after window (re)creation. */
export function flushPendingTaskState(): void {
  if (_taskStateDirty && mainWindow && !mainWindow.isDestroyed()) {
    _taskStateDirty = false;
    const items = getTaskDashboardItems();
    mainWindow.webContents.send(IPC_EVENTS.TASK_STATE_UPDATE, items);
  }
}

export { broadcastTaskState };

export function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

function emitCapabilityRuntimeEvent(payload: CapabilityRuntimeEvent): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(IPC_EVENTS.CAPABILITY_EVENT, payload);
  if (!getCapabilityPlatformFlags().lifecycleEvents) return;

  if (payload.eventName === 'MCP_SERVER_HEALTH') {
    mainWindow.webContents.send(IPC_EVENTS.MCP_SERVER_HEALTH, payload);
  } else if (payload.eventName === 'TASK_EVIDENCE_SUMMARY') {
    mainWindow.webContents.send(IPC_EVENTS.TASK_EVIDENCE_SUMMARY, payload);
  }
}

function mapBrowserStatusToMcpHealth(
  status: ReturnType<typeof getBrowserStatus>['status'],
  consecutiveFailures: number,
): MCPServerHealthStatus {
  if (status === 'disabled') return 'stopped';
  if (status === 'error') {
    return consecutiveFailures >= MCP_HEALTH_FAILURE_THRESHOLD ? 'unhealthy' : 'degraded';
  }
  if (status === 'busy') return 'starting';
  return 'healthy';
}

function getMcpEventStatus(status: MCPServerHealthStatus): 'success' | 'error' | 'warning' | 'pending' {
  if (status === 'healthy') return 'success';
  if (status === 'starting') return 'pending';
  if (status === 'degraded' || status === 'stopped') return 'warning';
  return 'error';
}

function emitMcpHealthState(state: {
  name: string;
  status: MCPServerHealthStatus;
  restartCount: number;
  consecutiveFailures: number;
  lastError?: string;
}, detail: string): void {
  const dedupeKey = `${state.status}|${detail}`;
  if (lastMcpHealthKeyByServer.get(state.name) === dedupeKey) {
    return;
  }
  lastMcpHealthKeyByServer.set(state.name, dedupeKey);

  const metadata: MCPServerHealthEvent = {
    serverName: state.name,
    status: state.status,
    detail,
    restartCount: state.restartCount,
    consecutiveFailures: state.consecutiveFailures,
    timestamp: Date.now(),
  };
  const payload: CapabilityRuntimeEvent = {
    toolId: 'mcp-runtime',
    toolName: 'mcp_runtime_manager',
    type: 'mcp_server_health',
    eventName: 'MCP_SERVER_HEALTH',
    status: getMcpEventStatus(state.status),
    message: `MCP server ${state.name} is ${state.status}.`,
    detail,
    metadata: metadata as unknown as Record<string, unknown>,
  };
  emitCapabilityRuntimeEvent(payload);

  appendAuditEvent({
    ts: Date.now(),
    kind: 'capability_event',
    toolName: 'mcp_runtime_manager',
    outcome: state.status === 'healthy' ? 'info' : state.status === 'unhealthy' ? 'blocked' : 'pending',
    detail: `${state.name} ${state.status} | ${detail}`.slice(0, 300),
    errorPreview: state.status === 'healthy' ? undefined : (state.lastError || detail).slice(0, 200),
  });
}

function buildPlaywrightMcpConfig(): MCPServerConfig {
  return {
    name: PLAYWRIGHT_MCP_SERVER_NAME,
    command: 'electron-cdp',
    args: [`--port=${REMOTE_DEBUGGING_PORT}`],
    tools: BROWSER_TOOL_DEFINITIONS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.input_schema,
    })),
  };
}

function safeTerminateProcess(proc: ChildProcess, name: string): void {
  if (proc.killed || proc.exitCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch (err: any) {
    log.warn(`[MCP Runtime] Failed to SIGTERM ${name}: ${err?.message || err}`);
  }
  setTimeout(() => {
    if (proc.exitCode !== null || proc.killed) return;
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }, 1500);
}

function shellQuote(input: string): string {
  return `'${input.replace(/'/g, `'\\''`)}'`;
}

function buildMcpCommand(config: DiscoveredMcpServer): string {
  const parts = [config.command, ...(config.args || [])].map((part) => shellQuote(part));
  return parts.join(' ');
}

async function startExternalMcpProcess(config: DiscoveredMcpServer, reason: string): Promise<void> {
  if (externalMcpProcesses.has(config.name)) return;

  let child: ChildProcess;
  let containerized = false;
  try {
    const flags = getCapabilityPlatformFlags();
    const shouldContainerize = flags.containerExecution && flags.containerizeMcpServers;
    if (shouldContainerize) {
      const runtime = await detectContainerRuntime();
      if (runtime.available && runtime.runtime) {
        const image = getContainerImage();
        const plan = buildContainerRunPlan(runtime.runtime, image, homedir(), {
          networkMode: getContainerNetworkMode(),
          allowedRoots: [homedir()],
          cwd: homedir(),
        });
        const command = buildMcpCommand(config);
        const args = [...plan.args, command];
        child = spawn(runtime.runtime, args, {
          cwd: plan.hostWorkspacePath,
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        containerized = true;
      } else {
        log.warn(`[MCP Runtime] Container runtime unavailable for ${config.name}; falling back to host.`);
        child = spawn(config.command, config.args, {
          cwd: homedir(),
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
    } else {
      child = spawn(config.command, config.args, {
        cwd: homedir(),
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
  } catch (err: any) {
    const state = capabilityPlatform.mcpRuntime.updateHealth(
      config.name,
      'unhealthy',
      `${reason}: spawn failed (${err?.message || err})`,
    );
    if (state) emitMcpHealthState(state, `${reason}: spawn failed`);
    return;
  }

  externalMcpProcesses.set(config.name, child);
  externalMcpProcessMeta.set(config.name, { containerized });
  const startedState = capabilityPlatform.mcpRuntime.updateHealth(
    config.name,
    'starting',
    `${reason}: pid=${child.pid ?? 'unknown'}`,
  );
  if (startedState) {
    emitMcpHealthState(startedState, `${reason}: pid=${child.pid ?? 'unknown'}`);
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    const line = chunk.toString().trim();
    if (line) log.debug(`[MCP:${config.name}] ${line.slice(0, 220)}`);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    const line = chunk.toString().trim();
    if (line) log.warn(`[MCP:${config.name}] ${line.slice(0, 220)}`);
  });

  child.on('spawn', () => {
    const state = capabilityPlatform.mcpRuntime.updateHealth(
      config.name,
      'healthy',
      `spawned pid=${child.pid ?? 'unknown'}`,
    );
    if (state) emitMcpHealthState(state, `spawned pid=${child.pid ?? 'unknown'}`);
  });

  child.on('error', (err: Error) => {
    externalMcpProcesses.delete(config.name);
    externalMcpProcessMeta.delete(config.name);
    const state = capabilityPlatform.mcpRuntime.updateHealth(
      config.name,
      'unhealthy',
      `process error: ${err.message}`,
    );
    if (state) emitMcpHealthState(state, `process error: ${err.message}`);
  });

  child.on('exit', (code, signal) => {
    externalMcpProcesses.delete(config.name);
    externalMcpProcessMeta.delete(config.name);
    const detail = `process exited code=${code ?? 'null'} signal=${signal ?? 'none'}`;
    const state = capabilityPlatform.mcpRuntime.updateHealth(config.name, 'unhealthy', detail);
    if (state) emitMcpHealthState(state, detail);
  });
}

async function refreshMcpRuntimeHealth(reason: string): Promise<void> {
  const flags = getCapabilityPlatformFlags();
  if (!flags.enabled || !flags.mcpRuntimeManager) return;

  const browser = getBrowserStatus();
  const baselineStatus = mapBrowserStatusToMcpHealth(browser.status, 0);
  const initial = capabilityPlatform.mcpRuntime.updateHealth(
    PLAYWRIGHT_MCP_SERVER_NAME,
    baselineStatus,
    `${reason}: browser=${browser.status}`,
  );
  if (!initial) return;

  let current = initial;
  if (browser.status === 'error' && current.consecutiveFailures >= MCP_HEALTH_FAILURE_THRESHOLD) {
    const unhealthy = capabilityPlatform.mcpRuntime.updateHealth(
      PLAYWRIGHT_MCP_SERVER_NAME,
      'unhealthy',
      `${reason}: repeated browser CDP failures`,
    );
    if (unhealthy) current = unhealthy;

    const now = Date.now();
    if (now - lastMcpRestartAttemptAt >= MCP_HEALTH_RESTART_COOLDOWN_MS) {
      lastMcpRestartAttemptAt = now;
      const restarted = capabilityPlatform.mcpRuntime.recordRestart(
        PLAYWRIGHT_MCP_SERVER_NAME,
        'Automatic restart after health threshold breach',
      );
      if (restarted) {
        emitMcpHealthState(
          restarted,
          `${reason}: attempting runtime restart (#${restarted.restartCount})`,
        );
      }
      try {
        await initPlaywright();
        registerPlaywrightSearchFallback();
      } catch (err: any) {
        log.warn(`[CapabilityPlatform] MCP runtime restart attempt failed: ${err?.message || err}`);
      }
      const postRestartBrowser = getBrowserStatus();
      const postRestartState = capabilityPlatform.mcpRuntime.updateHealth(
        PLAYWRIGHT_MCP_SERVER_NAME,
        mapBrowserStatusToMcpHealth(postRestartBrowser.status, current.consecutiveFailures),
        `${reason}: post-restart browser=${postRestartBrowser.status}`,
      );
      if (postRestartState) current = postRestartState;
    }
  }

  const playwrightDetail = [
    `reason=${reason}`,
    `browser=${browser.status}`,
    current.lastError ? `error=${current.lastError}` : '',
    `failures=${current.consecutiveFailures}`,
    `restarts=${current.restartCount}`,
  ].filter(Boolean).join(' | ');
  emitMcpHealthState(current, playwrightDetail);

  for (const [serverName, config] of externalMcpConfigs.entries()) {
    const proc = externalMcpProcesses.get(serverName);
    if (proc && proc.exitCode === null && !proc.killed) {
      const healthyState = capabilityPlatform.mcpRuntime.updateHealth(
        serverName,
        'healthy',
        `${reason}: process running pid=${proc.pid ?? 'unknown'}`,
      );
      if (healthyState) {
        emitMcpHealthState(healthyState, `${reason}: process running pid=${proc.pid ?? 'unknown'}`);
      }
      continue;
    }

    const unhealthyState = capabilityPlatform.mcpRuntime.updateHealth(
      serverName,
      'unhealthy',
      `${reason}: process not running`,
    );
    if (unhealthyState) {
      emitMcpHealthState(unhealthyState, `${reason}: process not running`);
    }

    const failures = unhealthyState?.consecutiveFailures || 0;
    if (failures < MCP_HEALTH_FAILURE_THRESHOLD) continue;

    const now = Date.now();
    const lastRestartAt = externalMcpRestartAttempts.get(serverName) || 0;
    if (now - lastRestartAt < MCP_HEALTH_RESTART_COOLDOWN_MS) continue;
    externalMcpRestartAttempts.set(serverName, now);

    const restartState = capabilityPlatform.mcpRuntime.recordRestart(
      serverName,
      `${reason}: automatic restart after ${failures} failures`,
    );
    if (restartState) {
      emitMcpHealthState(
        restartState,
        `${reason}: restarting ${serverName} (#${restartState.restartCount})`,
      );
    }
    void startExternalMcpProcess(config, `${reason}: health-restart`);
  }
}

async function startMcpRuntimeManager(): Promise<void> {
  const flags = getCapabilityPlatformFlags();
  if (!flags.enabled || !flags.mcpRuntimeManager) return;

  const discovered = loadConfiguredMcpServersSync();
  if (discovered.warnings.length > 0) {
    for (const warning of discovered.warnings) {
      log.warn(`[MCP Discovery] ${warning}`);
    }
  }
  externalMcpConfigs.clear();
  for (const server of discovered.servers) {
    if (server.name === PLAYWRIGHT_MCP_SERVER_NAME) {
      log.warn(`[MCP Discovery] Skipping ${server.name} from ${server.source}: reserved runtime name`);
      continue;
    }
    externalMcpConfigs.set(server.name, server);
  }

  if (!capabilityPlatform.mcpRuntime.list().some((s) => s.name === PLAYWRIGHT_MCP_SERVER_NAME)) {
    const config: MCPServerConfig = buildPlaywrightMcpConfig();
    const state = capabilityPlatform.mcpRuntime.registerServer(config);
    emitMcpHealthState(state, `registered on port ${REMOTE_DEBUGGING_PORT}`);
  }

  for (const server of externalMcpConfigs.values()) {
    if (!capabilityPlatform.mcpRuntime.list().some((s) => s.name === server.name)) {
      const state = capabilityPlatform.mcpRuntime.registerServer(server);
      emitMcpHealthState(state, `registered from ${server.source}`);
    }
    void startExternalMcpProcess(server, 'startup');
  }

  void refreshMcpRuntimeHealth('startup');
  if (mcpHealthMonitorTimer) clearInterval(mcpHealthMonitorTimer);
  mcpHealthMonitorTimer = setInterval(() => {
    void refreshMcpRuntimeHealth('poll');
  }, MCP_HEALTH_POLL_INTERVAL_MS);
}

function stopMcpRuntimeManager(): void {
  if (mcpHealthMonitorTimer) {
    clearInterval(mcpHealthMonitorTimer);
    mcpHealthMonitorTimer = null;
  }

  for (const [serverName, proc] of externalMcpProcesses.entries()) {
    safeTerminateProcess(proc, serverName);
    externalMcpProcesses.delete(serverName);
    externalMcpProcessMeta.delete(serverName);
  }
  externalMcpConfigs.clear();
  externalMcpRestartAttempts.clear();

  for (const state of capabilityPlatform.mcpRuntime.list()) {
    const next = capabilityPlatform.mcpRuntime.updateHealth(
      state.name,
      'stopped',
      'application shutdown',
    );
    if (next) {
      emitMcpHealthState(next, 'application shutdown');
    }
  }
}

async function buildCapabilityPlatformStatus(): Promise<CapabilityPlatformStatus> {
  const flags = getCapabilityPlatformFlags();
  const containerRuntime = await detectContainerRuntime();
  const mcpRuntime = capabilityPlatform.mcpRuntime.list();
  const allowedRoots = [homedir(), '/tmp'];

  const mcpProcesses = [
    {
      name: PLAYWRIGHT_MCP_SERVER_NAME,
      source: 'internal',
      command: 'electron-cdp',
      args: [`--port=${REMOTE_DEBUGGING_PORT}`],
      running: getBrowserStatus().status !== 'error',
      containerized: false,
    },
    ...Array.from(externalMcpConfigs.values()).map((config) => {
      const proc = externalMcpProcesses.get(config.name);
      const meta = externalMcpProcessMeta.get(config.name);
      return {
        name: config.name,
        source: config.source,
        command: config.command,
        args: config.args,
        pid: proc?.pid,
        running: Boolean(proc && proc.exitCode === null && !proc.killed),
        containerized: Boolean(meta?.containerized),
      };
    }),
  ];

  return {
    flags,
    sandboxRuntime: capabilityPlatform.sandbox.activeRuntime(),
    containerRuntime: {
      available: containerRuntime.available,
      runtime: containerRuntime.runtime,
      detail: containerRuntime.detail,
      checkedAt: containerRuntime.checkedAt,
    },
    containerPolicy: {
      networkMode: getContainerNetworkMode(),
      allowedRoots,
    },
    mcpRuntime,
    mcpProcesses,
  };
}

async function warmConnections(): Promise<void> {
  await Promise.allSettled(
    CONNECTION_WARMUP_TARGETS.map((url) =>
      fetch(url, {
        method: 'HEAD',
        signal: AbortSignal.timeout(3000),
      })
    )
  );
}

async function warmAnthropicMessagesConnection(apiKey: string): Promise<void> {
  const key = apiKey.trim();
  if (!key) return;
  const model = getSelectedModel();
  log.debug(`[API Request] model=${model} | endpoint=warmup`);
  try {
    await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1,
        messages: [{ role: 'user', content: '.' }],
      }),
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    // Connection warmup is best effort.
  }
}

async function warmGeminiConnection(apiKey: string): Promise<void> {
  const key = apiKey.trim();
  if (!key) return;
  try {
    await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    // Connection warmup is best effort.
  }
}

runMigrations(store);
log.info(
  `[STARTUP] storedProvider=${(store.get('selectedProvider') as string) || '(none)'} | ` +
  `effectiveProvider=${getSelectedProvider()} | ` +
  `storedModel=${(store.get('selectedModel') as string) || '(none)'} | effectiveModel=${getSelectedModel()}`
);
const capabilityFlags = getCapabilityPlatformFlags();
log.info(
  `[CapabilityPlatform] enabled=${capabilityFlags.enabled} cohort=${capabilityFlags.cohort} ` +
  `install=${capabilityFlags.installOrchestrator} lifecycle=${capabilityFlags.lifecycleEvents} ` +
  `checkpoint=${capabilityFlags.checkpointRollback} container=${capabilityFlags.containerExecution}`,
);
if (capabilityFlags.containerExecution) {
  void detectContainerRuntime().then((status) => {
    log.info(`[CapabilityPlatform] container runtime: ${status.detail}`);
  });
}

async function validateAnthropicApiKey(key: string, model?: string): Promise<{ valid: boolean; error?: string }> {
  const normalized = key.trim();
  if (!normalized) {
    return { valid: false, error: 'API key is required.' };
  }

  const validationModel = model || getSelectedModel();
  log.info(`[API Request] model=${validationModel} | endpoint=validateApiKey`);

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': normalized,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: validationModel,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (response.ok || response.status === 200) {
      return { valid: true };
    }

    let payload: any = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (response.status === 401) {
      return { valid: false, error: 'Invalid API key.' };
    }
    if (response.status === 403) {
      return { valid: false, error: 'API key lacks permissions. Check your Anthropic console.' };
    }
    return {
      valid: false,
      error: payload?.error?.message || 'Validation failed.',
    };
  } catch {
    return { valid: false, error: 'Could not reach Anthropic API. Check your internet connection.' };
  }
}

async function validateGeminiApiKey(key: string, model?: string): Promise<{ valid: boolean; error?: string }> {
  const normalized = key.trim();
  if (!normalized) {
    return { valid: false, error: 'API key is required.' };
  }

  const providerModels = getModelsForProvider('gemini');
  const fallbackModel = providerModels[0]?.id || 'gemini-2.5-flash';
  const validationModel = model && getModelProvider(model) === 'gemini' ? model : fallbackModel;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(validationModel)}:generateContent?key=${encodeURIComponent(normalized)}`;

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'hi' }] }],
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (response.ok || response.status === 200) {
      return { valid: true };
    }

    let payload: any = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (response.status === 401 || response.status === 403) {
      return { valid: false, error: 'Invalid Gemini API key or missing permissions.' };
    }
    return {
      valid: false,
      error: payload?.error?.message || 'Validation failed.',
    };
  } catch {
    return { valid: false, error: 'Could not reach Gemini API. Check your internet connection.' };
  }
}

async function validateProviderApiKey(
  provider: LLMProvider,
  key: string,
  model?: string,
): Promise<{ valid: boolean; error?: string }> {
  if (provider === 'gemini') return validateGeminiApiKey(key, model);
  return validateAnthropicApiKey(key, model);
}

function showWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (process.platform !== 'linux') {
      // macOS/Windows: show() after hide() works reliably
      mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      log.info('[Tray] Window restored from tray');
      return;
    }
    // Linux: frameless windows produce a 10x10 ghost on show() after hide().
    // Remove the close-to-hide handler before destroying so it doesn't re-hide.
    mainWindow.removeAllListeners('close');
    mainWindow.destroy();
    mainWindow = null;
  }
  // (Re)create the window — all app state lives in memory, not the window.
  createWindow();
  log.info('[Tray] Window recreated from tray');
}

function initTelegramIfEnabled(): void {
  const enabled = store.get('telegramEnabled') as boolean | undefined;
  const token = (store.get('telegramBotToken') as string | undefined)?.trim();
  if (!enabled || !token) return;
  startTelegramBot(token, {
    getApiKey: () => getProviderApiKey(getSelectedProvider()),
    getSelectedModel,
    getClient,
    conversationManager,
    getMainWindow: () => mainWindow,
    getAuthorizedChatId: () => store.get('telegramAuthorizedChatId') as number | undefined,
    setAuthorizedChatId: (chatId: number) => { store.set('telegramAuthorizedChatId', chatId); },
    setTelegramConversationId: (conversationId: string | null) => {
      if (conversationId) store.set('telegramConversationId', conversationId);
      else store.delete('telegramConversationId');
    },
  });
}

function createTray(): void {
  // Resolve tray icon: prefer 32px for crisp tray rendering, fall back to build icon.
  // In packaged builds, extraResources places icon.png next to the asar.
  const candidates = [
    path.join(__dirname, '../../release/.icon-set/icon_32.png'),  // dev: small icon
    path.join(__dirname, '../../build/icon.png'),                  // dev: build icon
    path.join(process.resourcesPath || '', 'icon.png'),            // packaged: extraResources
  ];
  const usePath = candidates.find(p => fs.existsSync(p)) || candidates[1];

  const icon = nativeImage.createFromPath(usePath);
  tray = new Tray(icon);
  tray.setToolTip('Clawdia');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open Clawdia',
      click: () => showWindow(),
    },
    {
      label: 'Pause all tasks',
      click: () => {
        log.info('[Tray] Pause all tasks clicked (not yet implemented)');
      },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        (app as any).isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);

  // Left-click opens the window (Linux/Windows behavior)
  tray.on('click', () => showWindow());
}

function createWindow(): void {
  const preloadPath = path.join(__dirname, 'preload.js');
  log.debug(`Preload absolute path: ${preloadPath}`);
  const mainWindowSandbox = process.env.CLAWDIA_MAIN_WINDOW_SANDBOX !== '0';

  if (!fs.existsSync(preloadPath)) {
    log.error(`Preload file does not exist at: ${preloadPath}`);
  }

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#161616',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // Sandbox defaults to ON. Set CLAWDIA_MAIN_WINDOW_SANDBOX=0 only as a
      // temporary compatibility fallback while debugging preload issues.
      sandbox: mainWindowSandbox,
      preload: preloadPath,
    },
  });
  log.info(
    `[MainWindow] webPreferences: contextIsolation=true, nodeIntegration=false, sandbox=${mainWindowSandbox}`
  );

  // Prevent the native WM system menu on right-click of the title bar drag region.
  // On Linux this menu's Move/Resize actions enter a modal pointer grab that
  // freezes all input except the mouse and spins the CPU.
  mainWindow.on('system-context-menu', (event) => {
    event.preventDefault();
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F12') {
      event.preventDefault();
      mainWindow?.webContents.toggleDevTools();
    }
  });

  // -------------------------------------------------------------------
  // CSP header enforcement (defense in depth — HTTP headers override meta tags)
  // In production: locked-down policy, no eval, no inline scripts.
  // In development: permissive for Vite HMR hot reload.
  // Only applied to the renderer's own pages, NOT the BrowserView panel.
  // -------------------------------------------------------------------
  const PROD_CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "connect-src 'self'",
    "img-src 'self' data: blob: https://www.google.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
  ].join('; ');

  const DEV_CSP = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' http://localhost:*",
    "style-src 'self' 'unsafe-inline'",
    "connect-src 'self' http://localhost:* ws://localhost:*",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com",
  ].join('; ');

  const isDev = process.env.NODE_ENV === 'development';
  const mainWebContentsId = mainWindow.webContents.id;
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    // Only inject CSP for the main renderer window, not the BrowserView panel.
    // The BrowserView shares the default session but needs to load real websites
    // without our restrictive CSP blocking their external scripts/styles/fonts.
    if (details.webContentsId !== mainWebContentsId) {
      callback({ cancel: false });
      return;
    }
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [isDev ? DEV_CSP : PROD_CSP],
      },
    });
  });

  setMainWindow(mainWindow);
  usageTracker.setWarningEmitter((event, payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send(event, payload);
  });
  conversationManager = new ConversationManager(store);

  const DEV_LOAD_URL = 'http://localhost:5173';
  const MAX_LOAD_RETRIES = 5;
  const LOAD_RETRY_MS = 2000;
  const win = mainWindow!;

  const loadWindowUrl = () => {
    if (win.isDestroyed()) return;
    if (isDev) {
      win.loadURL(DEV_LOAD_URL);
    } else {
      win.loadFile(path.join(__dirname, '../renderer/index.html'));
    }
  };

  loadWindowUrl();

  win.webContents.on('did-fail-load', (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || win.isDestroyed()) return;
    if (isDev && validatedURL === DEV_LOAD_URL) {
      const retries = (win as any).__loadRetries ?? 0;
      (win as any).__loadRetries = retries + 1;
      if (retries < MAX_LOAD_RETRIES) {
        log.warn(`[Main] Dev load failed (${errorCode}), retrying in ${LOAD_RETRY_MS}ms (${retries + 1}/${MAX_LOAD_RETRIES})`);
        setTimeout(loadWindowUrl, LOAD_RETRY_MS);
      } else {
        const errorHtml = `data:text/html,${encodeURIComponent(
          `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Clawdia</title></head><body style="font-family:sans-serif;padding:2rem;max-width:32rem;">
            <h1>Could not load app</h1>
            <p>Dev server at <code>http://localhost:5173</code> did not respond after ${MAX_LOAD_RETRIES} attempts.</p>
            <p>Start the dev server with <code>npm run dev</code> (or ensure <code>npm run dev:renderer</code> is running), then click below.</p>
            <button onclick="location.href='${DEV_LOAD_URL}'" style="padding:0.5rem 1rem;cursor:pointer;">Retry</button>
          </body></html>`
        )}`;
        win.loadURL(errorHtml).catch(() => { });
      }
    } else if (!isDev) {
      log.error('[Main] Failed to load renderer', { errorCode, validatedURL });
    }
  });

  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    delete (win as any).__loadRetries;

    // In dev, ensure localhost:5173 is actually serving Clawdia before showing the window.
    // A different app on the same port can otherwise appear as a blank/wrong renderer.
    if (isDev) {
      void (async () => {
        const currentUrl = win.webContents.getURL();
        const isDevRendererUrl = currentUrl.startsWith(DEV_LOAD_URL);
        if (isDevRendererUrl) {
          let looksLikeClawdia = false;
          try {
            looksLikeClawdia = await win.webContents.executeJavaScript(
              "Boolean(document.getElementById('chat-app-shell') && document.getElementById('panel-container'))",
              true
            );
          } catch {
            looksLikeClawdia = false;
          }
          if (!looksLikeClawdia) {
            log.error('[Main] Dev renderer sanity check failed: localhost:5173 is not Clawdia UI');
            const wrongRendererHtml = `data:text/html,${encodeURIComponent(
              `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Clawdia Dev Error</title></head><body style="font-family:sans-serif;padding:2rem;max-width:36rem;line-height:1.5;">
                <h1>Wrong app on port 5173</h1>
                <p>Clawdia expected its Vite dev server at <code>http://localhost:5173</code>, but a different page was loaded.</p>
                <p>Stop the process using port 5173, then run <code>npm run dev</code> again.</p>
                <p>Helpful check: <code>ss -ltnp | rg 5173</code></p>
                <button onclick="location.href='${DEV_LOAD_URL}'" style="padding:0.5rem 1rem;cursor:pointer;">Retry</button>
              </body></html>`
            )}`;
            await win.loadURL(wrongRendererHtml).catch(() => {});
            if (!win.isDestroyed()) win.show();
            return;
          }
        }
        if (!win.isDestroyed()) win.show();
      })();
    }

    // Flush any task state updates that arrived while window was closed
    setTimeout(() => flushPendingTaskState(), 500);
  });

  mainWindow.once('ready-to-show', () => {
    if (!isDev) mainWindow?.show();
    // Kill any orphaned CDP processes from a prior crashed session before connecting.
    killOrphanedCDPProcesses();
    // CDP server is reliably up once the window is ready to show.
    // Kick off Playwright connection here so it doesn't race.
    void initPlaywright().then(() => {
      registerPlaywrightSearchFallback();
      void refreshMcpRuntimeHealth('playwright-init');
    });

    // Log diagnostic summary of available session cookies (fire-and-forget).
    void logCookieDiagnostic();

    // Warm DNS + TCP + TLS connections to API endpoints (fire-and-forget).
    // Eliminates cold-start latency on first search/LLM call.
    void warmConnections();

    // Initialize capability registry + detect fast-path CLI tools in background.
    void initializeCapabilityRegistry();
    void detectFastPathTools();
    void startMcpRuntimeManager();

    // Dashboard executor — starts immediately (static layer works without rules).
    // Haiku rules generation is async and loaded when ready.
    dashboardExecutor = new DashboardExecutor({
      getSelectedModel,
      storeGet: (key: string) => store.get(key as any),
      getBrowserStatus,
      lastMessageGetter: () => lastMessageTimestamp,
      getTaskDashboardItems,
      getTaskUnreadCount: () => taskUnreadCount,
    });

    dashboardExecutor.setUpdateEmitter((state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_EVENTS.DASHBOARD_UPDATE, state);
      }
    });

    // Forward token usage from tool-loop to executor
    setTokenUsageCallback((data) => dashboardExecutor?.addTokenUsage(data));

    dashboardExecutor.start();

    // Async: collect ambient data + generate insights via Haiku (with persistence)
    const dashApiKey = getProviderApiKey(getSelectedProvider());
    if (dashApiKey) {
      void (async () => {
        try {
          // Step 1: Load persisted state from disk
          const persisted = loadDashboardState();

          // Step 2: Collect fresh ambient data
          let ambientData;
          let ambientCtx = '';
          try {
            const [rawResult, fmtResult] = await Promise.all([
              collectAmbientData(),
              collectAmbientContext(),
            ]);
            ambientData = rawResult;
            ambientCtx = fmtResult.combined;
            log.info(`[Ambient] Collected raw data + ${ambientCtx.length} chars formatted context`);

            // Inject compact summary into LLM system prompt
            const compactSummary = formatCompactSummary(rawResult);
            if (compactSummary) {
              setAmbientSummary(compactSummary);
              log.info(`[Ambient] Summary injected: ${compactSummary.length} chars`);
            }
          } catch (err: any) {
            log.warn(`[Ambient] Context collection failed: ${err?.message || err}`);
          }

          // Step 3: Compute context hash and decide startup strategy
          const freshHash = ambientData ? computeContextHash(ambientData) : '';
          const hashesMatch = persisted && freshHash === persisted.contextHash;

          if (hashesMatch && !persisted.sessionHadActivity) {
            // Case A: Hashes match, last session idle → reuse persisted state, skip Haiku
            log.info(`[Dashboard] Persistence: reusing cached state (no activity change, hash=${freshHash.slice(0, 8)})`);
            dashboardExecutor?.setAmbientData(
              ambientData!,
              persisted.haiku,
            );
            // No Haiku call — render immediately from persisted data
          } else {
            // Case B (hash differs) or Case C (no persisted state)
            // Show persisted state as placeholder if available
            if (persisted && ambientData) {
              log.info(`[Dashboard] Persistence: showing cached state as placeholder, refreshing in background (hash ${persisted.contextHash.slice(0, 8)} → ${freshHash.slice(0, 8)})`);
              dashboardExecutor?.setAmbientData(ambientData, persisted.haiku);
            } else if (ambientData) {
              log.info(`[Dashboard] Persistence: no cached state, normal startup`);
              dashboardExecutor?.setAmbientData(ambientData, null);
            }

            // Haiku call for fresh insights
            const dashClient = getClient(dashApiKey, getSelectedModel(), getSelectedProvider());
            let memCtx = '';
            try { memCtx = userMemory?.getPromptContext(600) || ''; } catch { /* db may not be ready */ }

            let topSites = '';
            try {
              const sk = siteKnowledge;
              if (sk) {
                const sites = (sk as any).db
                  .prepare(`SELECT hostname, SUM(success_count) AS total FROM site_knowledge GROUP BY hostname ORDER BY total DESC LIMIT 10`)
                  .all() as Array<{ hostname: string; total: number }>;
                topSites = sites.map(s => `${s.hostname} (${s.total})`).join(', ');
                if (topSites) topSites = `Top sites: ${topSites}`;
              }
            } catch { /* site knowledge may not be ready */ }

            let recentConvos = '';
            try {
              const convos = conversationManager.list().slice(0, 5);
              if (convos.length > 0) {
                recentConvos = convos.map(c => {
                  const ago = Math.round((Date.now() - new Date(c.updatedAt).getTime()) / 60_000);
                  const agoStr = ago < 60 ? `${ago}m ago` : `${Math.round(ago / 60)}h ago`;
                  return `- "${c.title}" (${agoStr})`;
                }).join('\n');
              }
            } catch { /* conversations may not be ready */ }

            const haiku = await generateDashboardInsights(dashClient, {
              userMemoryContext: memCtx,
              topSitesContext: topSites,
              recentConversations: recentConvos,
              ambientContext: ambientCtx,
            });

            // Re-feed with Haiku enrichment
            if (ambientData) {
              dashboardExecutor?.setAmbientData(ambientData, haiku);

              // Save fresh state to disk
              saveDashboardState({
                haiku,
                projectCards: buildProjectCards(ambientData, haiku),
                activityFeed: buildActivityFeed(ambientData),
                contextHash: freshHash,
                sessionHadActivity: sessionHadActivity(),
                savedAt: Date.now(),
              });
            }
            log.info('[Dashboard] Insights ready');
          }
        } catch (err: any) {
          log.warn(`[Dashboard] Insights generation failed: ${err?.message || err}`);
        }
      })();
    }
  });

  // --- Crash recovery: GPU and renderer process deaths ---
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    log.error(`Renderer process gone: reason=${details.reason}, exitCode=${details.exitCode}`);
    if (details.reason === 'crashed' || details.reason === 'oom' || details.reason === 'killed') {
      log.warn('Attempting to reload renderer after crash...');
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          const isDev = process.env.NODE_ENV === 'development';
          if (isDev) {
            mainWindow.loadURL('http://localhost:5173');
          } else {
            mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
          }
        }
      } catch (reloadErr: any) {
        log.error(`Failed to reload after crash: ${reloadErr?.message}`);
      }
    }
  });

  mainWindow.webContents.on('unresponsive', () => {
    log.warn('Main window became unresponsive — waiting for recovery...');
  });

  mainWindow.webContents.on('responsive', () => {
    log.info('Main window is responsive again');
  });

  // Hide to tray instead of closing. The window is only actually destroyed when
  // app.quit() is called (via tray menu or gracefulShutdown), which sets app.isQuitting.
  mainWindow.on('close', (event) => {
    if (!(app as any).isQuitting) {
      event.preventDefault();
      if (mainWindow) {
        savedWindowBounds = mainWindow.getBounds();
        mainWindow.hide();
      }
      log.info('[Tray] Window hidden to tray');

      if (trayFirstMinimize && Notification.isSupported()) {
        trayFirstMinimize = false;
        new Notification({
          title: 'Clawdia',
          body: 'Still running in the background. Right-click the tray icon to quit.',
          silent: true,
        }).show();
      }
    }
  });

  mainWindow.on('closed', () => {
    usageTracker.setWarningEmitter(null);
    mainWindow = null;
    void closeBrowser();
  });
}

function setupIpcHandlers(): void {
  log.info('[IPC] setupIpcHandlers() starting — registering all IPC handlers');

  registerChatHandlers({
    store,
    getMainWindow: () => mainWindow,
    getClient,
    getSelectedProvider,
    getProviderApiKey,
    getSelectedModel,
    conversationManager,
    wrapWindow,
    solicitorApproval,
    getActiveToolLoop: () => activeToolLoop,
    setActiveToolLoop: (loop) => { activeToolLoop = loop; },
  });

  registerSettingsHandlers({
    store,
    getSelectedProvider,
    getSelectedModel,
    getProviderApiKey,
    getMaskedAnthropicApiKey,
    getMaskedGeminiApiKey,
    validateProviderApiKey,
    warmAnthropicMessagesConnection,
    warmGeminiConnection,
    invalidateClientCache: () => {
      cachedClient = null;
      cachedClientApiKey = null;
      cachedClientModel = null;
      cachedClientProvider = null;
    },
  });

  registerWindowHandlers({
    store,
    getMainWindow: () => mainWindow,
  });

  registerDocumentHandlers({
    getMainWindow: () => mainWindow,
  });

  registerAccountHandlers({
    getMainWindow: () => mainWindow,
  });

  registerMemoryHandlers();

  registerVaultHandlers();

  registerExecutorHandlers();

  registerDashboardHandlers({
    store,
    getDashboardExecutor: () => dashboardExecutor,
  });

  registerTaskHandlers({
    getTaskScheduler: () => taskScheduler,
    broadcastTaskState,
    getTaskUnreadCount: () => taskUnreadCount,
    setTaskUnreadCount: (count) => { taskUnreadCount = count; },
  });

  registerTelegramHandlers({
    store,
    initTelegramIfEnabled,
  });

  registerCapabilityHandlers({
    store,
    buildCapabilityPlatformStatus,
    startMcpRuntimeManager,
    stopMcpRuntimeManager,
    appendAuditEvent,
    queryAuditEvents,
    clearAuditEvents,
    getAuditSummary,
    pendingApprovals,
    approvalSources,
  });

  log.info('[IPC] setupIpcHandlers() complete — all handlers registered');
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showWindow();
  });

  app.whenReady().then(async () => {
    nativeTheme.themeSource = 'dark';
    setupIpcHandlers();
    setupBrowserIpc();
    setCdpPort(REMOTE_DEBUGGING_PORT);
    initSearchCache();
    initAuditStore();
    setDecisionSourceResolver((requestId) => approvalSources.get(requestId));
    // Push new audit events to renderer for live timeline updates
    onAuditEvent((event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_EVENTS.AUDIT_EVENT, event);
      }
    });
    initLearningSystem();
    initArchive();
    initVault();

    // Clean up zombie task runs left over from a prior crash/quit.
    // Must happen after initVault() (DB available) but before scheduler starts.
    const zombieCount = cleanupZombieRuns();
    if (zombieCount > 0) {
      log.info(`[Startup] Cleaned up ${zombieCount} zombie task run(s)`);
    }

    initHeadlessRunner({
      getApiKey: () => getProviderApiKey(getSelectedProvider()) || '',
      getClient: (key, mod) => getClient(key, mod, getSelectedProvider()),
      getDefaultModel: () => getSelectedModel(),
      requestApproval: solicitorApproval,
    });
    taskScheduler = new TaskScheduler({
      getApiKey: () => getProviderApiKey(getSelectedProvider()),
      getSelectedModel,
      lastMessageGetter: () => lastMessageTimestamp,
      getMainWindow: () => mainWindow,
      onRunCompleted: (task, result) => {
        // Track unread if window is hidden/minimized
        if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) {
          taskUnreadCount++;
        }
        // Push updated task state to renderer
        broadcastTaskState();
        // Notify Telegram if running
        notifyTaskResult(task, result);
      },
      onApprovalNeeded: (task, runId) => {
        if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) {
          taskUnreadCount++;
        }
        broadcastTaskState();
      },
    });
    setSchedulerInstance(taskScheduler);
    taskScheduler.start();
    createTray();
    createWindow();
    initTelegramIfEnabled();

    // initPlaywright() is now called from mainWindow 'ready-to-show' event
    // to ensure CDP server is up before attempting connection.

    app.on('activate', () => {
      // macOS dock click — show existing hidden window or create a new one
      if (mainWindow && !mainWindow.isDestroyed()) {
        showWindow();
      } else {
        createWindow();
        // initPlaywright will be triggered by ready-to-show in createWindow.
      }
    });
  });
}

app.on('window-all-closed', () => {
  // On Linux, we destroy + recreate the window on tray restore, which triggers
  // window-all-closed briefly. Only clean up if actually quitting.
  if (!(app as any).isQuitting) {
    log.info('[Tray] window-all-closed (tray mode — keeping background services alive)');
    return;
  }
  log.info('[Tray] window-all-closed (quitting — cleaning up)');
  try {
    const currentState = dashboardExecutor?.getCurrentState();
    if (currentState) {
      const existing = loadDashboardState();
      saveDashboardState({
        haiku: getCachedInsights() || existing?.haiku || null,
        projectCards: currentState.projects,
        activityFeed: currentState.activityFeed,
        contextHash: existing?.contextHash || '',
        sessionHadActivity: sessionHadActivity(),
        savedAt: Date.now(),
      });
    }
  } catch (err: any) {
    log.warn(`[Dashboard] Failed to save state on quit: ${err?.message || err}`);
  }
  dashboardExecutor?.stop();
  taskScheduler?.stop();
  stopMcpRuntimeManager();
  stopSessionReaper();
  closeSearchCache();
  closeArchive();
  closeAuditStore();
  shutdownLearningSystem();
});

// Ensure isQuitting is set for any quit path (Cmd+Q on macOS, SIGTERM, tray Quit, etc.)
app.on('before-quit', () => {
  (app as any).isQuitting = true;
  stopMcpRuntimeManager();
});

app.on('certificate-error', (event, _webContents, _url, _error, _certificate, callback) => {
  if (process.env.NODE_ENV === 'development') {
    event.preventDefault();
    callback(true);
  } else {
    callback(false);
  }
});

// GPU / child process crash recovery — prevent cascading app death.
app.on('child-process-gone', (_event, details) => {
  log.error(`Child process gone: type=${details.type}, reason=${details.reason}, exitCode=${details.exitCode}`);
  if (details.type === 'GPU') {
    log.warn('GPU process crashed — app continues with software rendering');
    // With --in-process-gpu on Linux this shouldn't happen, but if it does
    // the app can continue; Chromium falls back to software rendering automatically.
  }
});

// Hardened shutdown — clean up all sessions with a hard timeout.
const SHUTDOWN_TIMEOUT_MS = 10_000;

async function gracefulShutdown(signal: string): Promise<void> {
  log.info(`${signal} received, shutting down...`);
  (app as any).isQuitting = true;
  taskScheduler?.stop();
  stopTelegramBot();
  stopSessionReaper();

  if (tray) {
    tray.destroy();
    tray = null;
  }

  const shutdownTimer = setTimeout(() => {
    log.warn(`Shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms, forcing exit`);
    app.exit(0);
  }, SHUTDOWN_TIMEOUT_MS);

  try {
    await shutdownTaskBrowser();
    await closeBrowser();
    closeArchive();
    shutdownLearningSystem();
  } catch (err: any) {
    log.warn(`closeBrowser error during shutdown: ${err?.message}`);
  } finally {
    clearTimeout(shutdownTimer);
    await killOrphanedCDPProcesses();
    app.quit();
  }
}

process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

// SIGPIPE: broken pipe from stdout/stderr (e.g., piped to a dead process).
// Default Node.js behavior is to crash — we suppress it entirely.
process.on('SIGPIPE', () => {
  log.debug('SIGPIPE received (suppressed)');
});

process.on('uncaughtException', (error) => {
  // EPIPE / SIGPIPE errors should never crash the app — they just mean
  // a pipe (stdout/stderr) was broken, which is harmless.
  if (error && (error as any).code === 'EPIPE') {
    log.debug('EPIPE exception suppressed');
    return;
  }
  log.error('Uncaught exception:', error);
});

process.on('unhandledRejection', (reason) => {
  log.error('Unhandled rejection:', reason);
});
