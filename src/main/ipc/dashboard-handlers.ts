import { IPC } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { DashboardExecutor } from '../dashboard/executor';
import { setAmbientSummary } from '../llm/system-prompt';
import { collectAmbientData, formatCompactSummary } from '../dashboard/ambient';
import { DEFAULT_AMBIENT_SETTINGS, type AmbientSettings, type ClawdiaStoreSchema } from '../store';
import { createLogger } from '../logger';
import Store from 'electron-store';

const log = createLogger('ipc:dashboard');

export interface DashboardHandlerDeps {
  store: Store<ClawdiaStoreSchema>;
  getDashboardExecutor: () => DashboardExecutor | null;
}

export function registerDashboardHandlers(deps: DashboardHandlerDeps): void {
  const { store, getDashboardExecutor } = deps;

  handleValidated(IPC.DASHBOARD_GET, ipcSchemas[IPC.DASHBOARD_GET], async () => {
    return getDashboardExecutor()?.getCurrentState() ?? null;
  });

  handleValidated(IPC.DASHBOARD_DISMISS_RULE, ipcSchemas[IPC.DASHBOARD_DISMISS_RULE], async (_event, { ruleId }) => {
    getDashboardExecutor()?.dismissAlert(ruleId);
    return { success: true };
  });

  handleValidated(IPC.DASHBOARD_DISMISS_ALERT, ipcSchemas[IPC.DASHBOARD_DISMISS_ALERT], async (_event, { alertId }) => {
    getDashboardExecutor()?.dismissAlert(alertId);
    return { success: true };
  });

  handleValidated(IPC.DASHBOARD_SET_VISIBLE, ipcSchemas[IPC.DASHBOARD_SET_VISIBLE], async (_event, { visible }) => {
    getDashboardExecutor()?.setDashboardVisible(visible);
    return { success: true };
  });

  // Ambient settings
  handleValidated(IPC.AMBIENT_SETTINGS_GET, ipcSchemas[IPC.AMBIENT_SETTINGS_GET], async () => {
    const saved = store.get('ambientSettings') as AmbientSettings | undefined;
    return saved ?? { ...DEFAULT_AMBIENT_SETTINGS };
  });

  handleValidated(IPC.AMBIENT_SETTINGS_SET, ipcSchemas[IPC.AMBIENT_SETTINGS_SET], async (_event, { settings }) => {
    const current = (store.get('ambientSettings') as AmbientSettings | undefined) ?? { ...DEFAULT_AMBIENT_SETTINGS };
    const merged = { ...current, ...settings } as AmbientSettings;
    // Validate scanRoots is an array of strings
    if (Array.isArray(merged.scanRoots)) {
      merged.scanRoots = merged.scanRoots.filter((r: unknown) => typeof r === 'string' && r.trim().length > 0);
    } else {
      merged.scanRoots = DEFAULT_AMBIENT_SETTINGS.scanRoots;
    }
    // Clamp browserHistoryHours
    if (typeof merged.browserHistoryHours !== 'number' || merged.browserHistoryHours < 1) {
      merged.browserHistoryHours = DEFAULT_AMBIENT_SETTINGS.browserHistoryHours;
    }
    store.set('ambientSettings', merged);

    // Re-scan immediately so changes take effect without restart
    void (async () => {
      try {
        const rawData = await collectAmbientData();
        const compact = formatCompactSummary(rawData);
        if (compact) setAmbientSummary(compact);
        log.info('[Ambient] Re-scanned after settings change');
      } catch (err: any) {
        log.warn(`[Ambient] Re-scan failed: ${err?.message || err}`);
      }
    })();

    return { success: true };
  });
}
