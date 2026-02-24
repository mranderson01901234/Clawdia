import { BrowserWindow } from 'electron';
import { IPC, IPC_EVENTS } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { IngestionManager, ingestionEmitter } from '../ingestion/manager';
import { VaultSearch } from '../vault/search';
import { getIngestionJob } from '../vault/documents';
import { createPlan, addAction, getPlan, getActions } from '../actions/ledger';
import { ActionExecutor } from '../actions/executor';
import { ActionType, IngestionJob } from '../../shared/vault-types';

export function registerVaultHandlers(): void {
  // Forward ingestion job updates to all windows
  ingestionEmitter.on('job-update', (job: IngestionJob) => {
    BrowserWindow.getAllWindows().forEach((win) => {
      win.webContents.send(IPC_EVENTS.VAULT_JOB_UPDATE, job);
    });
  });

  handleValidated(IPC.VAULT_INGEST_FILE, ipcSchemas[IPC.VAULT_INGEST_FILE], async (_event, payload) => {
    try {
      const docId = await IngestionManager.ingest(payload.filePath);
      return { success: true, docId };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  handleValidated(IPC.VAULT_SEARCH, ipcSchemas[IPC.VAULT_SEARCH], async (_event, payload) => {
    const results = await VaultSearch.search(payload.query, payload.limit);
    return { success: true, results };
  });

  handleValidated(IPC.VAULT_GET_JOB, ipcSchemas[IPC.VAULT_GET_JOB], async (_event, payload) => {
    const job = getIngestionJob(payload.id);
    return { success: true, job };
  });

  // Action Handlers
  handleValidated(IPC.ACTION_CREATE_PLAN, ipcSchemas[IPC.ACTION_CREATE_PLAN], async (_event, payload) => {
    const plan = createPlan(payload.description);
    return { success: true, plan };
  });

  handleValidated(IPC.ACTION_ADD_ITEM, ipcSchemas[IPC.ACTION_ADD_ITEM], async (_event, payload) => {
    const action = addAction(payload.planId, payload.type as ActionType, payload.payload, payload.sequenceOrder);
    return { success: true, action };
  });

  handleValidated(IPC.ACTION_EXECUTE_PLAN, ipcSchemas[IPC.ACTION_EXECUTE_PLAN], async (_event, payload) => {
    try {
      await ActionExecutor.executePlan(payload.planId);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  handleValidated(IPC.ACTION_UNDO_PLAN, ipcSchemas[IPC.ACTION_UNDO_PLAN], async (_event, payload) => {
    try {
      await ActionExecutor.undoPlan(payload.planId);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  handleValidated(IPC.ACTION_GET_PLAN, ipcSchemas[IPC.ACTION_GET_PLAN], async (_event, payload) => {
    const plan = getPlan(payload.planId);
    return { success: true, plan };
  });

  handleValidated(IPC.ACTION_GET_ITEMS, ipcSchemas[IPC.ACTION_GET_ITEMS], async (_event, payload) => {
    const items = getActions(payload.planId);
    return { success: true, items };
  });
}
