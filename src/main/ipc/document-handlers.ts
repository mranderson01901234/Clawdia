import { BrowserWindow, dialog, shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { extractDocument } from '../documents/extractor';
import * as fs from 'fs';

export interface DocumentHandlerDeps {
  getMainWindow: () => BrowserWindow | null;
}

export function registerDocumentHandlers(deps: DocumentHandlerDeps): void {
  const { getMainWindow } = deps;

  handleValidated(IPC.DOCUMENT_EXTRACT, ipcSchemas[IPC.DOCUMENT_EXTRACT], async (_event, data) => {
    try {
      const buf = Buffer.from(data.buffer);
      const result = await extractDocument(buf, data.filename, data.mimeType);
      return { success: true, ...result };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Extraction failed' };
    }
  });

  handleValidated(IPC.DOCUMENT_SAVE, ipcSchemas[IPC.DOCUMENT_SAVE], async (_event, payload) => {
    const { sourcePath, suggestedName } = payload;
    const mainWindow = getMainWindow();
    if (!mainWindow) return { success: false };
    const result = await dialog.showSaveDialog(mainWindow, {
      defaultPath: suggestedName,
      filters: [{ name: 'All Files', extensions: ['*'] }],
    });
    if (result.canceled || !result.filePath) return { success: false };
    try {
      await fs.promises.copyFile(sourcePath, result.filePath);
      return { success: true, filePath: result.filePath };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Save failed' };
    }
  });

  handleValidated(IPC.DOCUMENT_OPEN_FOLDER, ipcSchemas[IPC.DOCUMENT_OPEN_FOLDER], async (_event, payload) => {
    const { filePath } = payload;
    shell.showItemInFolder(filePath);
    return { success: true };
  });
}
