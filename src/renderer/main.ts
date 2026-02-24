import { ensureLandingTab, initBrowser, syncBrowserBounds } from './modules/browser';
import { ensureChatShellInitialized, initChat, loadConversationsView, loadTelegramView } from './modules/chat';
import { initAttachments } from './modules/attachments';
import { initTaskNotifications } from './modules/dashboard';
import { initDocuments } from './modules/documents';
import { initMarkdown } from './modules/markdown';
import { initSettings, syncAllModelSelects, loadSettingsView } from './modules/settings';
import { initSetup, setSetupMode } from './modules/setup';
import { appState, elements, initElements } from './modules/state';
import { initStream } from './modules/stream';
import { initAffirmationWidget } from './modules/affirmation-widget';
import { initEnhancedActivityFeed } from './modules/enhanced-activity-feed';
import { initActivityPulse } from './modules/activity-pulse';
import { initTokenStats } from './modules/token-stats';
import { initVaultUI } from './modules/vault-ui';
import { initAutonomyMode } from './modules/autonomy-mode';
import { initApprovalPanel } from './modules/approval-panel';
import { initTaskView, showTaskView, hideTaskView, highlightTaskInView } from './modules/task-view';
import { initTimeline, loadTimeline } from './modules/security-timeline';
import { initExecutorsView, loadExecutorsView } from './modules/executors-view';

function initClock(): void {
  const clockElement = document.getElementById('header-clock');
  if (!clockElement) return;

  const updateClock = () => {
    const now = new Date();
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    clockElement.textContent = `${hours}:${minutes}`;
  };

  // Update immediately
  updateClock();

  // Update every minute
  setInterval(updateClock, 60000);
}

function switchView(view: 'chat' | 'tasks' | 'conversations' | 'settings' | 'timeline' | 'telegram' | 'executors'): void {
  // Keep active tool-call execution anchored in chat UI.
  // This prevents background focus events from pulling users out of chat mid-run.
  if (appState.isStreaming && appState.activeView === 'chat' && view !== 'chat') {
    return;
  }

  if (appState.activeView === view) return;
  appState.activeView = view;

  // Update sidebar buttons — chat and conversations share the same nav button
  const chatOrConvActive = view === 'chat' || view === 'conversations';
  const navBtns = [
    { btn: elements.navChatBtn, active: chatOrConvActive },
    { btn: elements.navTasksBtn, active: view === 'tasks' },
    { btn: elements.navTimelineBtn, active: view === 'timeline' },
    { btn: elements.navExecutorsBtn, active: view === 'executors' },
    { btn: elements.navTelegramBtn, active: view === 'telegram' },
    { btn: elements.navSettingsBtn, active: view === 'settings' },
  ];
  for (const { btn, active } of navBtns) {
    btn.classList.toggle('sidebar-nav-btn--active', active);
  }

  // Toggle views — chat and telegram both show the chat shell
  const showChat = view === 'chat' || view === 'telegram';
  elements.chatAppShell.classList.toggle('hidden', !showChat);
  elements.taskView.classList.toggle('hidden', view !== 'tasks');
  elements.timelineView.classList.toggle('hidden', view !== 'timeline');
  elements.executorsView.classList.toggle('hidden', view !== 'executors');
  elements.conversationsView.classList.toggle('hidden', view !== 'conversations');
  elements.settingsView.classList.toggle('hidden', view !== 'settings');

  if (view === 'tasks') {
    void showTaskView();
  } else {
    hideTaskView();
  }

  if (view === 'conversations') {
    void loadConversationsView();
  }

  if (view === 'settings') {
    void loadSettingsView();
  }

  if (view === 'timeline') {
    void loadTimeline();
  }

  if (view === 'executors') {
    void loadExecutorsView();
  }

  if (view === 'telegram') {
    void loadTelegramView();
  }
}

function initSidebarNav(): void {
  // Chat icon toggles between chat view and conversations list
  elements.navChatBtn.addEventListener('click', () => {
    if (appState.activeView === 'chat') {
      switchView('conversations');
    } else if (appState.activeView === 'conversations') {
      switchView('chat');
    } else {
      switchView('chat');
    }
  });

  // New Chat button — always creates a new conversation and switches to chat
  elements.navNewChatBtn.addEventListener('click', () => {
    document.dispatchEvent(new CustomEvent('clawdia:new-chat'));
  });

  elements.navTasksBtn.addEventListener('click', () => switchView('tasks'));
  elements.navTimelineBtn.addEventListener('click', () => switchView('timeline'));
  elements.navExecutorsBtn.addEventListener('click', () => switchView('executors'));
  elements.navTelegramBtn.addEventListener('click', () => switchView('telegram'));
  elements.navSettingsBtn.addEventListener('click', () => switchView('settings'));

  // Listen for programmatic view switch events (from chat.ts conversation selection)
  document.addEventListener('clawdia:switch-view', ((e: CustomEvent) => {
    switchView(e.detail);
  }) as EventListener);

  // Wire dashboard task card clicks to switch to task view
  window.api.onTaskFocus((taskId) => {
    switchView('tasks');
    // Give DOM time to render, then highlight
    setTimeout(() => highlightTaskInView(taskId), 100);
  });

  // Sync Telegram nav visibility when config changes
  document.addEventListener('clawdia:telegram-config-updated', () => {
    void syncTelegramNavVisibility();
  });
}

async function syncTelegramNavVisibility(): Promise<void> {
  try {
    const config = await window.api.telegramGetConfig();
    const show = Boolean(config.enabled && config.authorizedChatId);
    elements.navTelegramBtn.classList.toggle('hidden', !show);
  } catch {
    elements.navTelegramBtn.classList.add('hidden');
  }
}

async function init(): Promise<void> {
  initElements();

  initMarkdown();
  initDocuments();
  initAttachments();
  initStream();
  initEnhancedActivityFeed(); // Initialize enhanced activity feed
  initActivityPulse();
  initTokenStats();
  initBrowser();
  initSettings();
  initSetup();
  initChat();
  initTaskNotifications();
  initTaskView();
  initExecutorsView();
  initSidebarNav();
  initAffirmationWidget();
  initVaultUI();
  void initAutonomyMode();
  initApprovalPanel();
  initTimeline();
  initClock();

  requestAnimationFrame(() => syncBrowserBounds());

  await ensureLandingTab();

  try {
    appState.currentSelectedProvider = await window.api.getSelectedProvider();
  } catch {
    // Keep default provider from state.
  }

  try {
    appState.currentSelectedModel = await window.api.getSelectedModel();
  } catch {
    // Keep default model from state.
  }
  console.log(`[Renderer:Init] loadedProvider=${appState.currentSelectedProvider} loadedModel=${appState.currentSelectedModel}`);
  syncAllModelSelects(appState.currentSelectedModel, appState.currentSelectedProvider);

  const hasCompletedSetup = await window.api.hasCompletedSetup();
  if (!hasCompletedSetup) {
    setSetupMode(true);
    return;
  }

  setSetupMode(false);
  await ensureChatShellInitialized();
  await syncTelegramNavVisibility();
}

// CSP violation listener — logs violations during development so they're visible
// immediately rather than silently failing. Tree-shaken in production builds.
if (import.meta.env.DEV) {
  document.addEventListener('securitypolicyviolation', (event) => {
    console.warn('[CSP VIOLATION]', {
      directive: event.violatedDirective,
      blocked: event.blockedURI,
      source: event.sourceFile,
      line: event.lineNumber,
    });
  });
}

console.log('[Renderer] Starting...');
console.log('[Renderer] window.api:', window.api);

if (!window.api) {
  console.error('[Renderer] ERROR: window.api is not defined! Preload script may not have loaded.');
  document.body.innerHTML = '<h1 style="color: red; padding: 20px;">Error: Preload script not loaded. Check console.</h1>';
} else {
  console.log('[Renderer] API available, initializing...');
  void init();
}
