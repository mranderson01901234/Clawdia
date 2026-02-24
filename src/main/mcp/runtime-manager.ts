/**
 * MCP Runtime Manager — lifecycle, health monitoring and external process management
 * for Model Context Protocol servers.
 *
 * Extracted from main.ts (Task 17).
 */

import { type ChildProcess, spawn } from 'child_process';
import { homedir } from 'os';
import { IPC_EVENTS } from '../../shared/ipc-channels';
import {
  type CapabilityPlatformStatus,
  type CapabilityRuntimeEvent,
  type MCPServerConfig,
  type MCPServerHealthEvent,
  type MCPServerHealthStatus,
} from '../../shared/types';
import { BROWSER_TOOL_DEFINITIONS, registerPlaywrightSearchFallback } from '../browser/tools';
import { initPlaywright, getBrowserStatus } from '../browser/manager';
import { getCapabilityPlatformFlags } from '../capabilities/feature-flags';
import { loadConfiguredMcpServersSync, type DiscoveredMcpServer } from '../capabilities/mcp-discovery';
import {
  buildContainerRunPlan,
  detectContainerRuntime,
  getContainerImage,
  getContainerNetworkMode,
} from '../capabilities/container-executor';
import { appendAuditEvent } from '../audit/audit-store';
import { createLogger } from '../logger';

const log = createLogger('mcp-runtime');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PLAYWRIGHT_MCP_SERVER_NAME = 'playwright-cdp';
const MCP_HEALTH_POLL_INTERVAL_MS = 7_500;
const MCP_HEALTH_RESTART_COOLDOWN_MS = 30_000;
const MCP_HEALTH_FAILURE_THRESHOLD = 3;

// ---------------------------------------------------------------------------
// Module-level state
// ---------------------------------------------------------------------------

let mcpHealthMonitorTimer: ReturnType<typeof setInterval> | null = null;
const lastMcpHealthKeyByServer = new Map<string, string>();
let lastMcpRestartAttemptAt = 0;
const externalMcpConfigs = new Map<string, DiscoveredMcpServer>();
const externalMcpProcesses = new Map<string, ChildProcess>();
const externalMcpProcessMeta = new Map<string, { containerized: boolean }>();
const externalMcpRestartAttempts = new Map<string, number>();

// ---------------------------------------------------------------------------
// Dependency injection — set once from main.ts at startup
// ---------------------------------------------------------------------------

interface McpRuntimeDeps {
  /** Returns the shared CapabilityPlatformServices.mcpRuntime handle. */
  getMcpRuntime: () => {
    registerServer(config: MCPServerConfig): any;
    updateHealth(name: string, status: MCPServerHealthStatus, detail?: string): any;
    recordRestart(name: string, reason?: string): any;
    list(): any[];
  };
  /** CDP debugging port chosen at startup. */
  remoteDebuggingPort: number;
  /** Sends IPC events to the renderer window (no-op when window is absent). */
  sendToRenderer: (channel: string, ...args: any[]) => void;
}

let deps: McpRuntimeDeps | null = null;

export function initMcpRuntime(d: McpRuntimeDeps): void {
  deps = d;
}

function requireDeps(): McpRuntimeDeps {
  if (!deps) throw new Error('MCP runtime not initialised — call initMcpRuntime() first');
  return deps;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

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

function emitCapabilityRuntimeEvent(payload: CapabilityRuntimeEvent): void {
  const { sendToRenderer } = requireDeps();
  sendToRenderer(IPC_EVENTS.CAPABILITY_EVENT, payload);
  if (!getCapabilityPlatformFlags().lifecycleEvents) return;

  if (payload.eventName === 'MCP_SERVER_HEALTH') {
    sendToRenderer(IPC_EVENTS.MCP_SERVER_HEALTH, payload);
  } else if (payload.eventName === 'TASK_EVIDENCE_SUMMARY') {
    sendToRenderer(IPC_EVENTS.TASK_EVIDENCE_SUMMARY, payload);
  }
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
  const { remoteDebuggingPort } = requireDeps();
  return {
    name: PLAYWRIGHT_MCP_SERVER_NAME,
    command: 'electron-cdp',
    args: [`--port=${remoteDebuggingPort}`],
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

// ---------------------------------------------------------------------------
// External MCP process management
// ---------------------------------------------------------------------------

async function startExternalMcpProcess(config: DiscoveredMcpServer, reason: string): Promise<void> {
  if (externalMcpProcesses.has(config.name)) return;
  const { getMcpRuntime } = requireDeps();
  const mcpRuntime = getMcpRuntime();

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
    const state = mcpRuntime.updateHealth(
      config.name,
      'unhealthy',
      `${reason}: spawn failed (${err?.message || err})`,
    );
    if (state) emitMcpHealthState(state, `${reason}: spawn failed`);
    return;
  }

  externalMcpProcesses.set(config.name, child);
  externalMcpProcessMeta.set(config.name, { containerized });
  const startedState = mcpRuntime.updateHealth(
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
    const state = mcpRuntime.updateHealth(
      config.name,
      'healthy',
      `spawned pid=${child.pid ?? 'unknown'}`,
    );
    if (state) emitMcpHealthState(state, `spawned pid=${child.pid ?? 'unknown'}`);
  });

  child.on('error', (err: Error) => {
    externalMcpProcesses.delete(config.name);
    externalMcpProcessMeta.delete(config.name);
    const state = mcpRuntime.updateHealth(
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
    const state = mcpRuntime.updateHealth(config.name, 'unhealthy', detail);
    if (state) emitMcpHealthState(state, detail);
  });
}

// ---------------------------------------------------------------------------
// Health monitoring
// ---------------------------------------------------------------------------

export async function refreshMcpRuntimeHealth(reason: string): Promise<void> {
  const flags = getCapabilityPlatformFlags();
  if (!flags.enabled || !flags.mcpRuntimeManager) return;
  const { getMcpRuntime, remoteDebuggingPort: _port } = requireDeps();
  const mcpRuntime = getMcpRuntime();

  const browser = getBrowserStatus();
  const baselineStatus = mapBrowserStatusToMcpHealth(browser.status, 0);
  const initial = mcpRuntime.updateHealth(
    PLAYWRIGHT_MCP_SERVER_NAME,
    baselineStatus,
    `${reason}: browser=${browser.status}`,
  );
  if (!initial) return;

  let current = initial;
  if (browser.status === 'error' && current.consecutiveFailures >= MCP_HEALTH_FAILURE_THRESHOLD) {
    const unhealthy = mcpRuntime.updateHealth(
      PLAYWRIGHT_MCP_SERVER_NAME,
      'unhealthy',
      `${reason}: repeated browser CDP failures`,
    );
    if (unhealthy) current = unhealthy;

    const now = Date.now();
    if (now - lastMcpRestartAttemptAt >= MCP_HEALTH_RESTART_COOLDOWN_MS) {
      lastMcpRestartAttemptAt = now;
      const restarted = mcpRuntime.recordRestart(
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
      const postRestartState = mcpRuntime.updateHealth(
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
      const healthyState = mcpRuntime.updateHealth(
        serverName,
        'healthy',
        `${reason}: process running pid=${proc.pid ?? 'unknown'}`,
      );
      if (healthyState) {
        emitMcpHealthState(healthyState, `${reason}: process running pid=${proc.pid ?? 'unknown'}`);
      }
      continue;
    }

    const unhealthyState = mcpRuntime.updateHealth(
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

    const restartState = mcpRuntime.recordRestart(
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

// ---------------------------------------------------------------------------
// Lifecycle — start / stop
// ---------------------------------------------------------------------------

export async function startMcpRuntimeManager(): Promise<void> {
  const flags = getCapabilityPlatformFlags();
  if (!flags.enabled || !flags.mcpRuntimeManager) return;
  const { getMcpRuntime, remoteDebuggingPort } = requireDeps();
  const mcpRuntime = getMcpRuntime();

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

  if (!mcpRuntime.list().some((s: any) => s.name === PLAYWRIGHT_MCP_SERVER_NAME)) {
    const config: MCPServerConfig = buildPlaywrightMcpConfig();
    const state = mcpRuntime.registerServer(config);
    emitMcpHealthState(state, `registered on port ${remoteDebuggingPort}`);
  }

  for (const server of externalMcpConfigs.values()) {
    if (!mcpRuntime.list().some((s: any) => s.name === server.name)) {
      const state = mcpRuntime.registerServer(server);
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

export function stopMcpRuntimeManager(): void {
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

  if (!deps) return;
  const mcpRuntime = deps.getMcpRuntime();
  for (const state of mcpRuntime.list()) {
    const next = mcpRuntime.updateHealth(
      state.name,
      'stopped',
      'application shutdown',
    );
    if (next) {
      emitMcpHealthState(next, 'application shutdown');
    }
  }
}

// ---------------------------------------------------------------------------
// Status snapshot (for IPC capability status response)
// ---------------------------------------------------------------------------

export async function buildCapabilityPlatformStatus(
  capabilityPlatform: { sandbox: { activeRuntime(): 'container' | 'host' } },
): Promise<CapabilityPlatformStatus> {
  const { getMcpRuntime, remoteDebuggingPort } = requireDeps();
  const flags = getCapabilityPlatformFlags();
  const containerRuntime = await detectContainerRuntime();
  const mcpRuntime = getMcpRuntime().list();
  const allowedRoots = [homedir(), '/tmp'];

  const mcpProcesses = [
    {
      name: PLAYWRIGHT_MCP_SERVER_NAME,
      source: 'internal',
      command: 'electron-cdp',
      args: [`--port=${remoteDebuggingPort}`],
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
