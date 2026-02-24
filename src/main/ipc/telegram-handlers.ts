import { IPC } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { isTelegramBotRunning, stopTelegramBot } from '../integrations/telegram-bot';
import type { ClawdiaStoreSchema } from '../store';
import Store from 'electron-store';

export interface TelegramHandlerDeps {
  store: Store<ClawdiaStoreSchema>;
  initTelegramIfEnabled: () => void;
}

export function registerTelegramHandlers(deps: TelegramHandlerDeps): void {
  const { store, initTelegramIfEnabled } = deps;

  handleValidated(IPC.TELEGRAM_GET_CONFIG, ipcSchemas[IPC.TELEGRAM_GET_CONFIG], async () => ({
    enabled: Boolean(store.get('telegramEnabled')),
    hasToken: Boolean((store.get('telegramBotToken') as string | undefined)?.trim()),
    authorizedChatId: store.get('telegramAuthorizedChatId') as number | undefined,
    conversationId: (store.get('telegramConversationId') as string | undefined) || null,
    running: isTelegramBotRunning(),
  }));

  handleValidated(IPC.TELEGRAM_SET_TOKEN, ipcSchemas[IPC.TELEGRAM_SET_TOKEN], async (_event, { token }) => {
    store.set('telegramBotToken', token.trim());
    // Restart bot if enabled
    if (store.get('telegramEnabled')) initTelegramIfEnabled();
    return { success: true };
  });

  handleValidated(IPC.TELEGRAM_SET_ENABLED, ipcSchemas[IPC.TELEGRAM_SET_ENABLED], async (_event, { enabled }) => {
    store.set('telegramEnabled', enabled);
    if (enabled) {
      initTelegramIfEnabled();
    } else {
      stopTelegramBot();
    }
    return { success: true };
  });

  handleValidated(IPC.TELEGRAM_CLEAR_AUTH, ipcSchemas[IPC.TELEGRAM_CLEAR_AUTH], async () => {
    store.set('telegramAuthorizedChatId', undefined as any);
    store.delete('telegramConversationId');
    return { success: true };
  });
}
