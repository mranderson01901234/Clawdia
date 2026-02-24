import { IPC } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { DEFAULT_MODEL, DEFAULT_PROVIDER, getModelsForProvider, getModelProvider, type LLMProvider } from '../../shared/models';
import { createLogger } from '../logger';
import type { ClawdiaStoreSchema } from '../store';
import type { LLMClient } from '../llm/client';
import Store from 'electron-store';

const log = createLogger('ipc:settings');

export interface SettingsHandlerDeps {
  store: Store<ClawdiaStoreSchema>;
  getSelectedProvider: () => LLMProvider;
  getSelectedModel: () => string;
  getProviderApiKey: (provider: LLMProvider) => string;
  getMaskedAnthropicApiKey: () => string;
  getMaskedGeminiApiKey: () => string;
  validateProviderApiKey: (provider: LLMProvider, key: string, model?: string) => Promise<{ valid: boolean; error?: string }>;
  warmAnthropicMessagesConnection: (key: string) => Promise<void>;
  warmGeminiConnection: (key: string) => Promise<void>;
  invalidateClientCache: () => void;
}

export function registerSettingsHandlers(deps: SettingsHandlerDeps): void {
  const {
    store, getSelectedProvider, getSelectedModel, getProviderApiKey,
    getMaskedAnthropicApiKey, getMaskedGeminiApiKey,
    validateProviderApiKey, warmAnthropicMessagesConnection, warmGeminiConnection,
    invalidateClientCache,
  } = deps;

  handleValidated(IPC.API_KEY_GET, ipcSchemas[IPC.API_KEY_GET], async () => {
    const provider = getSelectedProvider();
    return getProviderApiKey(provider);
  });

  handleValidated(IPC.API_KEY_SET, ipcSchemas[IPC.API_KEY_SET], async (_event, payload) => {
    const { key } = payload;
    const provider = payload.provider || getSelectedProvider();
    store.set('selectedProvider', provider);
    const normalized = key.trim();
    if (provider === 'gemini') {
      store.set('geminiApiKey', normalized);
      void warmGeminiConnection(normalized);
    } else {
      store.set('anthropicApiKey', normalized);
      void warmAnthropicMessagesConnection(normalized);
    }
    store.set('hasCompletedSetup', Boolean(normalized));
    return { success: true };
  });

  handleValidated(IPC.HAS_COMPLETED_SETUP, ipcSchemas[IPC.HAS_COMPLETED_SETUP], async () => Boolean(store.get('hasCompletedSetup')));

  handleValidated(IPC.API_KEY_CLEAR, ipcSchemas[IPC.API_KEY_CLEAR], async () => {
    const provider = getSelectedProvider();
    if (provider === 'gemini') {
      store.set('geminiApiKey', '');
    } else {
      store.set('anthropicApiKey', '');
    }
    store.set('hasCompletedSetup', false);
    return { success: true };
  });

  handleValidated(IPC.API_KEY_VALIDATE, ipcSchemas[IPC.API_KEY_VALIDATE], async (_event, payload) => {
    const { key, model } = payload;
    const provider = payload.provider || getSelectedProvider();
    const result = await validateProviderApiKey(provider, key, model);
    if (result.valid) {
      if (provider === 'gemini') {
        void warmGeminiConnection(key);
      } else {
        void warmAnthropicMessagesConnection(key);
      }
    }
    return result;
  });

  handleValidated(IPC.PROVIDER_GET, (ipcSchemas as any)[IPC.PROVIDER_GET], async () =>
    (store.get('selectedProvider') as LLMProvider | undefined) || DEFAULT_PROVIDER
  );

  handleValidated(IPC.PROVIDER_SET, (ipcSchemas as any)[IPC.PROVIDER_SET], async (_event, payload) => {
    const { provider } = payload as { provider: LLMProvider };
    const prevProvider = getSelectedProvider();
    store.set('selectedProvider', provider);
    const selectedModel = getSelectedModel();
    if (getModelProvider(selectedModel) !== provider) {
      const fallbackModel = getModelsForProvider(provider)[0]?.id;
      if (fallbackModel) {
        store.set('selectedModel', fallbackModel);
      }
    }
    store.set('hasCompletedSetup', Boolean(getProviderApiKey(provider)));
    log.info(`[PROVIDER_SET] previousProvider=${prevProvider} | newProvider=${provider}`);
    invalidateClientCache();
    return { success: true };
  });

  handleValidated(IPC.MODEL_GET, ipcSchemas[IPC.MODEL_GET], async () => (store.get('selectedModel') as string) || DEFAULT_MODEL);

  handleValidated(IPC.MODEL_SET, ipcSchemas[IPC.MODEL_SET], async (_event, payload) => {
    const { model } = payload;
    const previousModel = (store.get('selectedModel') as string) || DEFAULT_MODEL;
    const modelProvider = getModelProvider(model);
    store.set('selectedModel', model);
    if (getSelectedProvider() !== modelProvider) {
      store.set('selectedProvider', modelProvider);
      store.set('hasCompletedSetup', Boolean(getProviderApiKey(modelProvider)));
    }
    log.info(`[MODEL_SET] previousModel=${previousModel} | newModel=${model} | modelProvider=${modelProvider} | selectedProvider=${getSelectedProvider()}`);
    invalidateClientCache();
    return { success: true };
  });

  handleValidated(IPC.SETTINGS_GET, ipcSchemas[IPC.SETTINGS_GET], async () => ({
    selected_provider: getSelectedProvider(),
    anthropic_api_key: getMaskedAnthropicApiKey(),
    anthropic_key_masked: getMaskedAnthropicApiKey(),
    gemini_api_key: getMaskedGeminiApiKey(),
    gemini_key_masked: getMaskedGeminiApiKey(),
    has_completed_setup: Boolean(store.get('hasCompletedSetup')),
    selected_model: getSelectedModel(),
    serper_api_key: store.get('serper_api_key') ? '••••••••' : '',
    brave_api_key: store.get('brave_api_key') ? '••••••••' : '',
    serpapi_api_key: store.get('serpapi_api_key') ? '••••••••' : '',
    bing_api_key: store.get('bing_api_key') ? '••••••••' : '',
    search_backend: store.get('search_backend') || 'serper',
    mcp_servers_count: Array.isArray(store.get('mcpServers' as any)) ? (store.get('mcpServers' as any) as unknown[]).length : 0,
  }));

  handleValidated(IPC.SETTINGS_SET, ipcSchemas[IPC.SETTINGS_SET], async (_event, payload) => {
    const { key, value } = payload;
    if (key === 'anthropic_api_key' || key === 'anthropicApiKey') {
      const normalized = String(value ?? '').trim();
      store.set('anthropicApiKey', normalized);
      void warmAnthropicMessagesConnection(normalized);
      if (getSelectedProvider() === 'anthropic') {
        store.set('hasCompletedSetup', Boolean(normalized));
      }
      return { success: true };
    }
    if (key === 'gemini_api_key' || key === 'geminiApiKey') {
      const normalized = String(value ?? '').trim();
      store.set('geminiApiKey', normalized);
      void warmGeminiConnection(normalized);
      if (getSelectedProvider() === 'gemini') {
        store.set('hasCompletedSetup', Boolean(normalized));
      }
      return { success: true };
    }
    if (key === 'selectedProvider') {
      const provider = String(value || DEFAULT_PROVIDER) as LLMProvider;
      store.set('selectedProvider', provider);
      const selectedModel = getSelectedModel();
      if (getModelProvider(selectedModel) !== provider) {
        const fallbackModel = getModelsForProvider(provider)[0]?.id;
        if (fallbackModel) store.set('selectedModel', fallbackModel);
      }
      const hasKey = Boolean(getProviderApiKey(provider));
      store.set('hasCompletedSetup', hasKey);
      return { success: true };
    }
    store.set(key as keyof ClawdiaStoreSchema, value as any);
    return { success: true };
  });
}
