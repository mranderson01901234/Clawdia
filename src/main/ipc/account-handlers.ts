import { BrowserWindow } from 'electron';
import { IPC, IPC_EVENTS } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { listAccounts, addAccount, removeAccount } from '../accounts/account-store';

export interface AccountHandlerDeps {
  getMainWindow: () => BrowserWindow | null;
}

export function registerAccountHandlers(deps: AccountHandlerDeps): void {
  const { getMainWindow } = deps;

  handleValidated(IPC.ACCOUNTS_LIST, ipcSchemas[IPC.ACCOUNTS_LIST], async () => listAccounts());

  handleValidated(IPC.ACCOUNTS_ADD, ipcSchemas[IPC.ACCOUNTS_ADD], async (_event, payload) => {
    const account = addAccount({ ...payload, isManual: true });
    getMainWindow()?.webContents.send(IPC_EVENTS.ACCOUNTS_UPDATED, listAccounts());
    return account;
  });

  handleValidated(IPC.ACCOUNTS_REMOVE, ipcSchemas[IPC.ACCOUNTS_REMOVE], async (_event, payload) => {
    const removed = removeAccount(payload.id);
    if (removed) {
      getMainWindow()?.webContents.send(IPC_EVENTS.ACCOUNTS_UPDATED, listAccounts());
    }
    return { removed };
  });
}
