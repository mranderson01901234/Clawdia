import { IPC } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { llmExecutorRegistry } from '../llm/executor-registry';

export function registerExecutorHandlers(): void {
  handleValidated(IPC.EXECUTORS_GET_OVERVIEW, (ipcSchemas as any)[IPC.EXECUTORS_GET_OVERVIEW], async () => {
    await llmExecutorRegistry.ensureLoaded();
    return llmExecutorRegistry.getOverview();
  });

  handleValidated(IPC.EXECUTORS_SET_MODE, (ipcSchemas as any)[IPC.EXECUTORS_SET_MODE], async (_event, payload: any) => {
    await llmExecutorRegistry.ensureLoaded();
    const mode = llmExecutorRegistry.setMode(payload.mode);
    return { success: true, mode };
  });

  handleValidated(IPC.EXECUTORS_UPSERT_SPEC, (ipcSchemas as any)[IPC.EXECUTORS_UPSERT_SPEC], async (_event, payload: any) => {
    await llmExecutorRegistry.ensureLoaded();
    const spec = llmExecutorRegistry.upsertManualSpec(payload);
    return { success: true, spec };
  });

  handleValidated(IPC.EXECUTORS_SET_SPEC_ENABLED, (ipcSchemas as any)[IPC.EXECUTORS_SET_SPEC_ENABLED], async (_event, payload: any) => {
    await llmExecutorRegistry.ensureLoaded();
    const updated = llmExecutorRegistry.setSpecEnabled(payload.id, payload.enabled);
    return { success: updated };
  });

  handleValidated(IPC.EXECUTORS_DELETE_SPEC, (ipcSchemas as any)[IPC.EXECUTORS_DELETE_SPEC], async (_event, payload: any) => {
    await llmExecutorRegistry.ensureLoaded();
    const deleted = llmExecutorRegistry.deleteSpec(payload.id);
    return { success: deleted };
  });

  handleValidated(IPC.EXECUTORS_BUILD_NOW, (ipcSchemas as any)[IPC.EXECUTORS_BUILD_NOW], async (_event, payload: any) => {
    await llmExecutorRegistry.ensureLoaded();
    const result = llmExecutorRegistry.buildExecutorsNow(payload || {});
    return { success: true, ...result };
  });
}
