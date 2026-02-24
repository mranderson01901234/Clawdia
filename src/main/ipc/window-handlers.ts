import { BrowserWindow, clipboard, shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { setLogLevel, type LogLevel } from '../logger';
import { resetStore, type ClawdiaStoreSchema } from '../store';
import { createLogger } from '../logger';
import { homedir } from 'os';
import * as path from 'path';
import * as fs from 'fs';
import Store from 'electron-store';

const log = createLogger('ipc:window');

export interface WindowHandlerDeps {
  store: Store<ClawdiaStoreSchema>;
  getMainWindow: () => BrowserWindow | null;
}

export function registerWindowHandlers(deps: WindowHandlerDeps): void {
  const { store, getMainWindow } = deps;

  handleValidated(IPC.WINDOW_MINIMIZE, ipcSchemas[IPC.WINDOW_MINIMIZE], () => {
    getMainWindow()?.minimize();
  });

  handleValidated(IPC.WINDOW_MAXIMIZE, ipcSchemas[IPC.WINDOW_MAXIMIZE], () => {
    const mainWindow = getMainWindow();
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });

  handleValidated(IPC.WINDOW_CLOSE, ipcSchemas[IPC.WINDOW_CLOSE], () => {
    getMainWindow()?.close();
  });

  handleValidated(IPC.CLIPBOARD_WRITE_TEXT, ipcSchemas[IPC.CLIPBOARD_WRITE_TEXT], async (_event, payload) => {
    const { text } = payload;
    clipboard.writeText(String(text ?? ''));
    return { success: true };
  });

  handleValidated(IPC.LOG_LEVEL_SET, ipcSchemas[IPC.LOG_LEVEL_SET], async (_event, payload) => {
    const { level } = payload;
    const valid: LogLevel[] = ['debug', 'info', 'warn', 'error'];
    if (valid.includes(level as LogLevel)) {
      setLogLevel(level as LogLevel);
      log.info(`Log level set to: ${level}`);
      return { success: true };
    }
    return { success: false, error: `Invalid log level: ${level}` };
  });

  handleValidated(IPC.STORE_RESET, ipcSchemas[IPC.STORE_RESET], async () => {
    resetStore(store);
    return { success: true };
  });

  handleValidated(IPC.FILE_OPEN, ipcSchemas[IPC.FILE_OPEN], async (_event, payload) => {
    try {
      let filePath = String(payload.filePath || '').trim();
      if (filePath.startsWith('~')) {
        filePath = path.join(homedir(), filePath.slice(1));
      }
      filePath = path.resolve(filePath);
      if (!filePath.startsWith(homedir())) {
        return { success: false, error: 'Refusing to open files outside the user home directory.' };
      }
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) {
        return { success: false, error: 'Path is not a file.' };
      }
      await shell.openPath(filePath);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to open file.' };
    }
  });
}
