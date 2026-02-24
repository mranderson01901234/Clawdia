import { BrowserWindow } from 'electron';
import { IPC, IPC_EVENTS } from '../../shared/ipc-channels';
import { ToolLoopEmitter } from '../../shared/types';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { processChatMessage } from '../llm/chat-pipeline';
import { ToolLoop, clearPrefetchCache } from '../llm/tool-loop';
import { ConversationManager } from '../llm/conversation';
import { strategyCache } from '../llm/strategy-cache';
import { clearTaskApprovals } from '../autonomy-gate';
import { createHash } from 'crypto';
import { createLogger } from '../logger';
import type { LLMClient } from '../llm/client';
import type { LLMProvider } from '../../shared/models';
import type { ApprovalRequest, ApprovalDecision } from '../../shared/autonomy';
import type { ChatTabState, ClawdiaStoreSchema } from '../store';
import Store from 'electron-store';

const log = createLogger('ipc:chat');

const CHAT_FEEDBACK_STORE_KEY = 'chatFeedback';
const MAX_CHAT_FEEDBACK_ITEMS = 500;

type ChatFeedbackRecord = {
  conversationId: string;
  vote: 'up' | 'down';
  textHash: string;
  textPreview: string;
  provider: LLMProvider;
  model: string;
  timestamp: number;
};

function hashFeedbackText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function safeClearPrefetchCache(): void {
  try {
    if (typeof clearPrefetchCache === 'function') {
      clearPrefetchCache();
    }
  } catch (err: any) {
    log.warn(`[chat] clearPrefetchCache unavailable: ${err?.message || err}`);
  }
}

function sanitizeChatTabState(input: unknown): ChatTabState {
  const state = (input ?? {}) as Partial<ChatTabState>;
  const tabIds = Array.isArray(state.tabIds)
    ? state.tabIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  const activeId = typeof state.activeId === 'string' ? state.activeId : null;
  return { tabIds, activeId };
}

export interface ChatHandlerDeps {
  store: Store<ClawdiaStoreSchema>;
  getMainWindow: () => BrowserWindow | null;
  getClient: (apiKey: string, model: string, provider: LLMProvider) => LLMClient;
  getSelectedProvider: () => LLMProvider;
  getProviderApiKey: (provider: LLMProvider) => string;
  getSelectedModel: () => string;
  conversationManager: ConversationManager;
  wrapWindow: (win: BrowserWindow) => ToolLoopEmitter;
  solicitorApproval: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  getActiveToolLoop: () => ToolLoop | null;
  setActiveToolLoop: (loop: ToolLoop | null) => void;
}

const CHAT_TAB_STATE_KEY: keyof ClawdiaStoreSchema = 'chat_tab_state';

export function registerChatHandlers(deps: ChatHandlerDeps): void {
  const {
    store, getMainWindow, getClient, getSelectedProvider, getProviderApiKey,
    getSelectedModel, conversationManager, wrapWindow, solicitorApproval,
    getActiveToolLoop, setActiveToolLoop,
  } = deps;
  let fallbackConversationManager: ConversationManager | null = null;
  const getConversationManagerSafe = (): ConversationManager => {
    if (conversationManager) return conversationManager;
    if (!fallbackConversationManager) {
      log.error('[chat] conversationManager dependency missing; creating fallback manager');
      fallbackConversationManager = new ConversationManager(store);
    }
    return fallbackConversationManager;
  };

  handleValidated(IPC.CHAT_SEND, ipcSchemas[IPC.CHAT_SEND], async (_event, payload) => {
    const { conversationId, message, images, documents, messageId } = payload;
    const mainWindow = getMainWindow();
    if (!mainWindow) return { error: 'No window' };

    const provider = getSelectedProvider();
    const apiKey = getProviderApiKey(provider);
    if (!apiKey) {
      mainWindow.webContents.send(IPC_EVENTS.CHAT_THINKING, '');
      mainWindow.webContents.send(IPC_EVENTS.CHAT_ERROR, { error: `No ${provider} API key configured` });
      return { error: 'No API key' };
    }

    const model = getSelectedModel();
    log.info(`[CHAT_SEND] provider=${provider} selectedModel=${model}`);
    const client = getClient(apiKey, model, provider);
    const win = mainWindow;

    try {
      const result = await processChatMessage({
        message,
        conversationId,
        messageId,
        emitter: wrapWindow(win),
        client,
        conversationManager: getConversationManagerSafe(),
        images,
        documents,
        requestApproval: solicitorApproval,
        onToolLoopCreated: (loop) => { setActiveToolLoop(loop); },
        onResponse: (response, loop) => {
          if (!win.isDestroyed()) {
            win.webContents.send(IPC_EVENTS.CHAT_STREAM_END, response);
          }
        },
        onError: (error) => {
          if (!win.isDestroyed()) {
            win.webContents.send(IPC_EVENTS.CHAT_THINKING, '');
            win.webContents.send(IPC_EVENTS.CHAT_ERROR, { error: error?.message || 'Unknown error' });
          }
        },
      });
      return { conversationId: result.conversationId };
    } catch (error: any) {
      return { error: error?.message || 'Unknown error' };
    }
  });

  handleValidated(IPC.CHAT_STOP, ipcSchemas[IPC.CHAT_STOP], async () => {
    const activeToolLoop = getActiveToolLoop();
    if (activeToolLoop) {
      activeToolLoop.abort();
      setActiveToolLoop(null);
    }
    getMainWindow()?.webContents.send(IPC_EVENTS.CHAT_THINKING, '');
    return { stopped: true };
  });

  handleValidated(IPC.CHAT_NEW, ipcSchemas[IPC.CHAT_NEW], async () => {
    safeClearPrefetchCache();
    strategyCache.clear();
    const conv = getConversationManagerSafe().create();
    clearTaskApprovals(conv.id);
    return { id: conv.id };
  });

  handleValidated(IPC.CHAT_LIST, ipcSchemas[IPC.CHAT_LIST], async () => getConversationManagerSafe().list());

  handleValidated(IPC.CHAT_LOAD, ipcSchemas[IPC.CHAT_LOAD], async (_event, payload) => {
    const { id } = payload;
    safeClearPrefetchCache();
    return getConversationManagerSafe().get(id);
  });

  handleValidated(IPC.CHAT_DELETE, ipcSchemas[IPC.CHAT_DELETE], async (_event, payload) => {
    const { id } = payload;
    getConversationManagerSafe().delete(id);
    safeClearPrefetchCache();
    return { deleted: true };
  });

  handleValidated(IPC.CHAT_GET_TITLE, ipcSchemas[IPC.CHAT_GET_TITLE], async (_event, payload) => {
    return getConversationManagerSafe().getTitle(payload.id);
  });

  handleValidated(IPC.CHAT_TABS_GET_STATE, ipcSchemas[IPC.CHAT_TABS_GET_STATE], async () => {
    const stored = store.get(CHAT_TAB_STATE_KEY);
    return sanitizeChatTabState(stored);
  });

  handleValidated(IPC.CHAT_TABS_SET_STATE, ipcSchemas[IPC.CHAT_TABS_SET_STATE], async (_event, payload) => {
    const sanitized = sanitizeChatTabState(payload);
    store.set(CHAT_TAB_STATE_KEY, sanitized);
    return { success: true };
  });

  handleValidated(IPC.CHAT_FEEDBACK, ipcSchemas[IPC.CHAT_FEEDBACK], async (_event, payload) => {
    const normalizedText = String(payload.assistantText || '').trim();
    if (!normalizedText) {
      return { success: false, error: 'assistantText is required' };
    }

    const conversationId = payload.conversationId || '';
    const textHash = hashFeedbackText(normalizedText);
    const provider = payload.provider || getSelectedProvider();
    const model = payload.model || getSelectedModel();

    const nextRecord: ChatFeedbackRecord = {
      conversationId,
      vote: payload.vote,
      textHash,
      textPreview: normalizedText.slice(0, 240),
      provider,
      model,
      timestamp: Date.now(),
    };

    const existingRaw = store.get(CHAT_FEEDBACK_STORE_KEY as any);
    const existing = Array.isArray(existingRaw) ? (existingRaw as ChatFeedbackRecord[]) : [];
    const filtered = existing.filter((entry) => !(entry.conversationId === conversationId && entry.textHash === textHash));
    const next = [nextRecord, ...filtered].slice(0, MAX_CHAT_FEEDBACK_ITEMS);
    store.set(CHAT_FEEDBACK_STORE_KEY as any, next as any);
    const strategyMatches = strategyCache.applyFeedbackByResponseHash(textHash, payload.vote);
    log.info(`[CHAT_FEEDBACK] vote=${payload.vote} provider=${provider} model=${model} conversationId=${conversationId || '-'}`);
    return { success: true, strategyMatches };
  });
}
