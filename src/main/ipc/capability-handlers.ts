import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { getCapabilityPlatformFlags, setCapabilityPlatformFlags } from '../capabilities/feature-flags';
import { detectContainerRuntime } from '../capabilities/container-executor';
import {
  AutonomyOverrides,
  RiskLevel,
  type ApprovalDecision,
} from '../../shared/autonomy';
import type { CapabilityPlatformStatus } from '../../shared/types';
import { createLogger } from '../logger';
import type { ClawdiaStoreSchema } from '../store';
import Store from 'electron-store';

const log = createLogger('ipc:capability');

export interface CapabilityHandlerDeps {
  store: Store<ClawdiaStoreSchema>;
  buildCapabilityPlatformStatus: () => Promise<CapabilityPlatformStatus>;
  startMcpRuntimeManager: () => Promise<void>;
  stopMcpRuntimeManager: () => void;
  appendAuditEvent: (event: any) => void;
  queryAuditEvents: (filters: any) => any;
  clearAuditEvents: () => number;
  getAuditSummary: () => any;
  pendingApprovals: Map<string, (decision: ApprovalDecision) => void>;
  approvalSources: Map<string, 'desktop' | 'telegram'>;
}

export function registerCapabilityHandlers(deps: CapabilityHandlerDeps): void {
  const {
    store, buildCapabilityPlatformStatus, startMcpRuntimeManager, stopMcpRuntimeManager,
    appendAuditEvent, queryAuditEvents, clearAuditEvents, getAuditSummary,
    pendingApprovals, approvalSources,
  } = deps;

  // Autonomy
  handleValidated(IPC.AUTONOMY_GET, ipcSchemas[IPC.AUTONOMY_GET], async () => ({
    mode: (store.get('autonomyMode') as string) || 'guided',
    unrestrictedConfirmed: Boolean(store.get('unrestrictedConfirmed')),
  }));

  log.info(`[Main] Registering IPC handler for ${IPC.AUTONOMY_SET}`);
  handleValidated(IPC.AUTONOMY_SET, (ipcSchemas as any)[IPC.AUTONOMY_SET], async (_event, payload) => {
    const { mode, confirmUnrestricted } = payload as any;
    log.info(`[AUTONOMY_SET] requested mode=${mode}, confirmUnrestricted=${confirmUnrestricted}`);

    if (mode === 'unrestricted' && !store.get('unrestrictedConfirmed') && !confirmUnrestricted) {
      log.warn('[AUTONOMY_SET] Unrestricted mode blocked: missing confirmation');
      return { success: false, error: 'Unrestricted mode requires confirmation' };
    }

    if (confirmUnrestricted) {
      store.set('unrestrictedConfirmed', true);
      log.info('[AUTONOMY_SET] Unrestricted mode confirmed');
    }

    const prevMode = (store.get('autonomyMode') as string) || 'guided';
    store.set('autonomyMode', mode);
    log.info(`[AUTONOMY_SET] Mode updated to: ${mode}`);
    if (prevMode !== mode) {
      appendAuditEvent({
        ts: Date.now(),
        kind: 'mode_changed',
        autonomyMode: mode,
        detail: `Autonomy mode changed from ${prevMode} to ${mode}`,
        outcome: 'info',
      });
    }
    return { success: true, mode };
  });

  // Capability Platform
  handleValidated(IPC.CAPABILITY_PLATFORM_STATUS_GET, (ipcSchemas as any)[IPC.CAPABILITY_PLATFORM_STATUS_GET], async () => {
    return buildCapabilityPlatformStatus();
  });

  handleValidated(IPC.CAPABILITY_PLATFORM_FLAGS_SET, (ipcSchemas as any)[IPC.CAPABILITY_PLATFORM_FLAGS_SET], async (_event, payload: any) => {
    const previous = getCapabilityPlatformFlags();
    const next = setCapabilityPlatformFlags(payload.flags || {});
    log.info(
      `[CapabilityPlatform] flags updated: mcpRuntimeManager=${next.mcpRuntimeManager} containerExecution=${next.containerExecution}`
    );

    if (!previous.mcpRuntimeManager && next.mcpRuntimeManager) {
      void startMcpRuntimeManager();
    } else if (previous.mcpRuntimeManager && !next.mcpRuntimeManager) {
      stopMcpRuntimeManager();
    }

    if (!previous.containerExecution && next.containerExecution) {
      const runtime = await detectContainerRuntime();
      log.info(`[CapabilityPlatform] container runtime after enable: ${runtime.detail}`);
    }

    return {
      success: true,
      status: await buildCapabilityPlatformStatus(),
    };
  });

  // Approval response
  handleValidated(IPC.APPROVAL_RESPONSE, (ipcSchemas as any)[IPC.APPROVAL_RESPONSE], async (_event, payload: any) => {
    const { id, decision } = payload;
    const resolver = pendingApprovals.get(id);
    if (resolver) {
      approvalSources.set(id, 'desktop');
      // Clean up source after 5s (autonomy-gate reads it synchronously after resolve)
      setTimeout(() => approvalSources.delete(id), 5000);
      // Call resolver BEFORE deleting from map — resolveOnce guards on pendingApprovals.has()
      resolver(decision as ApprovalDecision);
      return { success: true };
    }
    return { success: false, error: 'Approval request not found or expired' };
  });

  // Audit / Security Timeline
  ipcMain.handle(IPC.AUDIT_GET_EVENTS, async (_event, filters: any) => {
    return queryAuditEvents(filters || {});
  });

  ipcMain.handle(IPC.AUDIT_CLEAR, async () => {
    const count = clearAuditEvents();
    return { success: true, count };
  });

  ipcMain.handle(IPC.AUDIT_GET_SUMMARY, async () => {
    return getAuditSummary();
  });

  // Autonomy overrides
  handleValidated(IPC.AUTONOMY_GET_ALWAYS_APPROVALS, (ipcSchemas as any)[IPC.AUTONOMY_GET_ALWAYS_APPROVALS], async () => {
    return (store.get('autonomyOverrides' as any) as AutonomyOverrides) || {};
  });

  handleValidated(IPC.AUTONOMY_REMOVE_ALWAYS_APPROVAL, (ipcSchemas as any)[IPC.AUTONOMY_REMOVE_ALWAYS_APPROVAL], async (_event, payload: any) => {
    const { risk } = payload;
    const current = (store.get('autonomyOverrides' as any) as AutonomyOverrides) || {};
    const next = { ...current };
    delete next[risk as RiskLevel];
    store.set('autonomyOverrides' as any, next);
    log.info(`[Autonomy] Removed global override for ${risk}`);
    appendAuditEvent({
      ts: Date.now(),
      kind: 'override_removed',
      risk: risk as RiskLevel,
      detail: `Always-approve removed for ${risk}`,
      outcome: 'info',
    });
    return { success: true };
  });
}
