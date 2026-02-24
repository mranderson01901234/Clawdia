import { IPC } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { userMemory, siteKnowledge } from '../learning';

export function registerMemoryHandlers(): void {
  handleValidated(IPC.MEMORY_GET_ALL, ipcSchemas[IPC.MEMORY_GET_ALL], async () => {
    return userMemory?.recallAll() ?? [];
  });

  handleValidated(IPC.MEMORY_FORGET, ipcSchemas[IPC.MEMORY_FORGET], async (_event, payload) => {
    userMemory?.forget(payload.category, payload.key);
    return { success: true };
  });

  handleValidated(IPC.MEMORY_RESET, ipcSchemas[IPC.MEMORY_RESET], async () => {
    userMemory?.reset();
    return { success: true };
  });

  handleValidated(IPC.SITE_KNOWLEDGE_GET, ipcSchemas[IPC.SITE_KNOWLEDGE_GET], async (_event, payload) => {
    return siteKnowledge?.getContextForHostname(payload.hostname) ?? '';
  });

  handleValidated(IPC.SITE_KNOWLEDGE_RESET, ipcSchemas[IPC.SITE_KNOWLEDGE_RESET], async () => {
    siteKnowledge?.reset();
    return { success: true };
  });
}
