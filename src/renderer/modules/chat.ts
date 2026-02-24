import type { DocumentAttachment, DocumentMeta, ImageAttachment, SourceReference, ToolCall } from '../../shared/types';
import { hideArcade, resetArcadeDismissed, showArcade } from '../arcade/menu';
import { fetchAndShowDashboard, hideDashboard, resetDashboardCache } from './dashboard';
import { clearPendingAttachments, renderMessageImages, showAttachmentError } from './attachments';
import { closeBrowserMenu, handleOutsideClick, handleSourceLinkClick } from './browser';
import { renderMessageDocuments } from './documents';
import { escapeHtml, handleCodeCopyClick, renderMarkdown } from './markdown';
import { attachAssistantFeedback } from './message-feedback';
import {
  appState,
  CHAT_TAB_TITLE_MAX,
  DEFAULT_CHAT_TAB_TITLE,
  MAX_PROMPT_CHARS,
  SCROLL_CHEVRON_EDGE_THRESHOLD_PX,
  SCROLL_CHEVRON_IDLE_TIMEOUT_MS,
  elements,
  type ChatConversation,
  type ChatTab,
} from './state';
import { appendError, handleOutputWheel, hideThinking, isOutputNearBottom, scrollToBottom, setStreaming, updateOutputAutoFollowState } from './stream';
import { renderStaticActivityFeed } from './activity-feed';
import { startEnhancedActivityFeed } from './enhanced-activity-feed';
import { beginActivityPulse, resetActivityPulse } from './activity-pulse';

// ---------------------------------------------------------------------------
// Sources tracking — accumulated during streaming, rendered on stream end
// ---------------------------------------------------------------------------

let pendingSources: SourceReference[] = [];

function deduplicateSources(sources: SourceReference[]): SourceReference[] {
  const seen = new Set<string>();
  const result: SourceReference[] = [];
  for (const src of sources) {
    if (seen.has(src.url)) continue;
    seen.add(src.url);
    result.push(src);
  }
  return result;
}

function renderSourcesSection(container: HTMLElement, sources: SourceReference[]): void {
  const deduped = deduplicateSources(sources);
  if (deduped.length === 0) return;

  const details = document.createElement('details');
  details.className = 'sources-section';

  const summary = document.createElement('summary');
  summary.className = 'sources-header';
  summary.textContent = `${deduped.length} source${deduped.length === 1 ? '' : 's'} consulted`;
  details.appendChild(summary);

  const list = document.createElement('div');
  list.className = 'sources-list';

  for (const src of deduped) {
    const link = document.createElement('a');
    link.className = 'source-item';
    link.href = src.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = src.title || src.url;

    const favicon = document.createElement('img');
    favicon.className = 'source-favicon';
    favicon.width = 14;
    favicon.height = 14;
    favicon.src = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(src.domain)}&sz=32`;
    favicon.alt = '';
    favicon.loading = 'lazy';
    link.appendChild(favicon);

    const text = document.createElement('span');
    text.className = 'source-text';
    text.textContent = src.title || src.url;
    link.appendChild(text);

    const domain = document.createElement('span');
    domain.className = 'source-domain';
    domain.textContent = src.domain;
    link.appendChild(domain);

    if (src.date) {
      const date = document.createElement('span');
      date.className = 'source-date';
      date.textContent = src.date;
      link.appendChild(date);
    }

    list.appendChild(link);
  }

  details.appendChild(list);
  container.appendChild(details);
}

function initSourceListeners(): void {
  window.api.onResearchSources((payload) => {
    if (payload.sources) {
      pendingSources.push(...payload.sources);
    }
  });

  window.api.onSearchSources((payload) => {
    if (payload.sources) {
      pendingSources.push(...payload.sources);
    }
  });

  // When the stream ends, attach accumulated sources to the last assistant message.
  // Render immediately — no RAF deferral. finalizeAssistantMessage() has already
  // completed synchronously before this handler runs, so the DOM is ready.
  window.api.onStreamEnd(() => {
    if (pendingSources.length === 0) return;

    const sources = [...pendingSources];
    pendingSources = [];

    const assistantMessages = elements.outputEl.querySelectorAll('.assistant-content');
    const lastAssistant = assistantMessages.length > 0
      ? (assistantMessages[assistantMessages.length - 1] as HTMLElement)
      : null;

    if (lastAssistant) {
      renderSourcesSection(lastAssistant, sources);
    }
  });

  // Clear pending sources when conversation resets
  document.addEventListener('clawdia:conversation:reset', () => {
    pendingSources = [];
  });
}

// ============================================================
// STRUCTURAL MAP (from pre-split renderer audit)
// ============================================================
// - App bootstrap/setup routing now in `src/renderer/main.ts`.
// - Shared state/DOM bindings in `src/renderer/modules/state.ts`.
// - Setup flow in `src/renderer/modules/setup.ts`.
// - Settings/readme/model picker in `src/renderer/modules/settings.ts`.
// - Browser/menu/address/history/source tabs in `src/renderer/modules/browser.ts`.
// - Attachments pipeline in `src/renderer/modules/attachments.ts`.
// - Markdown/copy helpers in `src/renderer/modules/markdown.ts`.
// - Stream/thinking/error/scroll state in `src/renderer/modules/stream.ts`.
// - Document cards/download cards in `src/renderer/modules/documents.ts`.
// - This file owns chat tabs, conversation loading, send flow, and chat shell init.
// ============================================================

export function initChat(): void {
  initSourceListeners();

  const chatScrollRegion = elements.outputEl.parentElement;
  if (chatScrollRegion) {
    setupScrollChevrons(elements.outputEl, chatScrollRegion as HTMLElement);
  }

  elements.sendBtn.addEventListener('click', sendMessage);

  // Toggle glow on send button when textarea has text
  elements.promptEl.addEventListener('input', () => {
    elements.sendBtn.classList.toggle('has-text', elements.promptEl.value.trim().length > 0);
  });

  elements.promptEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  });

  elements.cancelBtn.addEventListener('click', () => {
    void window.api.stopGeneration();
    hideThinking();
    setStreaming(false);
  });

  elements.newConversationBtn.addEventListener('click', async () => {
    await createNewChatTab();
    // Switch to chat view after creating new conversation
    const switchEvent = new CustomEvent('clawdia:switch-view', { detail: 'chat' });
    document.dispatchEvent(switchEvent);
  });

  // Sidebar new-chat button event
  document.addEventListener('clawdia:new-chat', async () => {
    await createNewChatTab();
    const switchEvent = new CustomEvent('clawdia:switch-view', { detail: 'chat' });
    document.dispatchEvent(switchEvent);
  });

  // Clear all conversations button
  const clearAllBtn = document.getElementById('clear-all-conversations-btn');
  if (clearAllBtn) {
    clearAllBtn.addEventListener('click', async () => {
      const conversations = await window.api.listConversations();
      if (conversations.length === 0) return;
      // Close all open chat tabs, delete every conversation
      for (const conv of conversations) {
        const tabIdx = getChatTabIndex(conv.id);
        if (tabIdx >= 0) {
          await closeChatTab(conv.id);
        }
        await window.api.deleteConversation(conv.id);
      }
      await createNewChatTab();
      void loadConversationsView();
    });
  }

  // Conversations search
  elements.conversationsSearch.addEventListener('input', () => {
    void loadConversationsView();
  });

  document.addEventListener('click', (e) => {
    const target = e.target as Node;
    handleOutsideClick(target);
  });

  elements.outputEl.addEventListener('click', handleSourceLinkClick);
  elements.outputEl.addEventListener('pointerdown', handleFileLinkClick);
  elements.outputEl.addEventListener('click', handleCodeCopyClick);
  elements.outputEl.addEventListener('scroll', updateOutputAutoFollowState, { passive: true });
  elements.outputEl.addEventListener('wheel', handleOutputWheel, { passive: true });

  // Auto-refresh when external source updates a conversation
  window.api.onChatUpdated(({ conversationId }) => {
    if (conversationId === appState.activeChatTabId) {
      // Avoid full chat re-render while transient activity UI is present.
      // switchChatTab() dispatches conversation:reset and clears the running
      // tool feed from the current turn, which causes it to "disappear".
      const hasTransientActivity = Boolean(
        elements.outputEl.querySelector('.enhanced-activity-feed')
      );
      if (appState.isStreaming || hasTransientActivity) return;
      void switchChatTab(conversationId, { persistState: false, restoreScroll: false, clearInput: false });
    }
  });
}

function updateEmptyState(): void {
  if (appState.isSetupMode) return;
  const hasMessages = elements.outputEl.children.length > 0;
  if (hasMessages) {
    hideDashboard();
    hideArcade();
  } else {
    // Dashboard first; arcade is available from setup screen
    void fetchAndShowDashboard(elements.outputEl);
  }
}

async function handleFileLinkClick(event: Event): Promise<void> {
  const target = (event.target as HTMLElement).closest('a.file-link') as HTMLAnchorElement | null;
  if (!target) return;
  event.preventDefault();
  event.stopPropagation();
  if (target.dataset.opening === 'true') return;
  const filePath = target.dataset.filePath || target.title || target.textContent || '';
  if (!filePath) return;
  target.dataset.opening = 'true';
  target.classList.add('is-opening');
  const result = await window.api.openFileInApp(filePath);
  target.classList.remove('is-opening');
  target.dataset.opening = 'false';
  if (result?.error) {
    showAttachmentError(result.error);
  }
}

function createScrollChevron(direction: 'up' | 'down'): HTMLButtonElement {
  const chevron = document.createElement('button');
  chevron.type = 'button';
  chevron.className = `scroll-chevron scroll-chevron-${direction}`;
  chevron.setAttribute('aria-label', `Scroll ${direction}`);
  chevron.innerHTML =
    direction === 'up'
      ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"></polyline></svg>'
      : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>';
  return chevron;
}

function setupScrollChevrons(scrollContainer: HTMLElement, positionParent: HTMLElement): void {
  if (positionParent.querySelector('.scroll-chevron-up') || positionParent.querySelector('.scroll-chevron-down')) {
    return;
  }

  const upChevron = createScrollChevron('up');
  const downChevron = createScrollChevron('down');
  positionParent.appendChild(upChevron);
  positionParent.appendChild(downChevron);
  let chevronInteractionActive = true;
  let chevronIdleTimer: number | null = null;

  function updateChevronVisibility(): void {
    const { scrollTop, scrollHeight, clientHeight } = scrollContainer;
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    const hasOverflow = maxScroll > 0;

    const showUp = hasOverflow && scrollTop > SCROLL_CHEVRON_EDGE_THRESHOLD_PX && chevronInteractionActive;
    const showDown = hasOverflow && scrollTop < maxScroll - SCROLL_CHEVRON_EDGE_THRESHOLD_PX && chevronInteractionActive;

    upChevron.classList.toggle('visible', showUp);
    downChevron.classList.toggle('visible', showDown);
  }

  function scheduleChevronIdle(): void {
    if (chevronIdleTimer !== null) {
      window.clearTimeout(chevronIdleTimer);
    }
    chevronIdleTimer = window.setTimeout(() => {
      chevronInteractionActive = false;
      updateChevronVisibility();
    }, SCROLL_CHEVRON_IDLE_TIMEOUT_MS);
  }

  function markChevronInteractionActive(): void {
    if (!chevronInteractionActive) {
      chevronInteractionActive = true;
      updateChevronVisibility();
    }
    scheduleChevronIdle();
  }

  upChevron.addEventListener('click', () => {
    markChevronInteractionActive();
    appState.shouldAutoFollowOutput = false;
    scrollContainer.scrollBy({ top: -scrollContainer.clientHeight, behavior: 'smooth' });
  });
  upChevron.addEventListener('dblclick', () => {
    markChevronInteractionActive();
    appState.shouldAutoFollowOutput = false;
    scrollContainer.scrollTo({ top: 0, behavior: 'smooth' });
  });

  downChevron.addEventListener('click', () => {
    markChevronInteractionActive();
    appState.shouldAutoFollowOutput = true;
    scrollContainer.scrollTo({ top: scrollContainer.scrollHeight, behavior: 'smooth' });
  });
  downChevron.addEventListener('dblclick', () => {
    markChevronInteractionActive();
    appState.shouldAutoFollowOutput = true;
    scrollContainer.scrollTo({ top: scrollContainer.scrollHeight, behavior: 'smooth' });
  });

  let ticking = false;
  const scheduleChevronUpdate = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      updateChevronVisibility();
      ticking = false;
    });
  };

  scrollContainer.addEventListener('scroll', scheduleChevronUpdate, { passive: true });
  positionParent.addEventListener('pointermove', markChevronInteractionActive, { passive: true });
  positionParent.addEventListener('pointerdown', markChevronInteractionActive, { passive: true });
  positionParent.addEventListener('wheel', markChevronInteractionActive, { passive: true });

  const observer = new MutationObserver(scheduleChevronUpdate);
  observer.observe(scrollContainer, { childList: true, subtree: true, characterData: true });

  const resizeObserver = new ResizeObserver(scheduleChevronUpdate);
  resizeObserver.observe(scrollContainer);

  window.addEventListener('resize', scheduleChevronUpdate);
  scheduleChevronIdle();
  requestAnimationFrame(updateChevronVisibility);
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isDefaultConversationTitle(title: string): boolean {
  return !title || title === 'New Conversation' || title === DEFAULT_CHAT_TAB_TITLE;
}

function truncate(text: string, max: number): string {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function deriveChatTabTitleFromText(text: string): string {
  const normalized = normalizeWhitespace(text);
  if (!normalized) return DEFAULT_CHAT_TAB_TITLE;
  return truncate(normalized, CHAT_TAB_TITLE_MAX);
}

function deriveChatTabTitle(conversation: ChatConversation): string {
  const explicitTitle = normalizeWhitespace(conversation.title || '');
  if (explicitTitle && !isDefaultConversationTitle(explicitTitle)) {
    return truncate(explicitTitle, CHAT_TAB_TITLE_MAX);
  }

  const firstUserMessage = conversation.messages.find((message) => message.role === 'user' && normalizeWhitespace(message.content).length > 0);
  if (firstUserMessage) {
    return deriveChatTabTitleFromText(firstUserMessage.content);
  }
  return DEFAULT_CHAT_TAB_TITLE;
}

function getChatTabIndex(conversationId: string): number {
  return appState.openChatTabs.findIndex((tab) => tab.id === conversationId);
}

function getChatTabTitle(conversationId: string): string | null {
  const index = getChatTabIndex(conversationId);
  if (index < 0) return null;
  return appState.openChatTabs[index].title;
}

function setChatTabTitle(conversationId: string, nextTitle: string): void {
  const index = getChatTabIndex(conversationId);
  if (index < 0) return;
  appState.openChatTabs[index].title = deriveChatTabTitleFromText(nextTitle);
}

async function persistChatTabState(): Promise<void> {
  await window.api.saveChatTabState({
    tabIds: appState.openChatTabs.map((tab) => tab.id),
    activeId: appState.activeChatTabId,
  });
}

async function refreshChatTabTitle(conversationId: string): Promise<void> {
  if (!conversationId) return;
  const title = await window.api.getConversationTitle(conversationId);
  if (!title) return;
  const previousTitle = getChatTabTitle(conversationId);
  const nextTitle = deriveChatTabTitleFromText(title);
  if (nextTitle === previousTitle) return;
  setChatTabTitle(conversationId, nextTitle);
  renderChatTabs();
  void persistChatTabState();
}

function renderChatTabs(): void {
  elements.chatTabsContainer.innerHTML = '';

  for (const tab of appState.openChatTabs) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.conversationId = tab.id;
    button.className = `source-tab${tab.id === appState.activeChatTabId ? ' active' : ''}`;

    const firstLetter = tab.title.charAt(0).toUpperCase() || 'C';
    button.innerHTML = `
      <span class="source-tab-favicon-placeholder" style="display:flex;">${escapeHtml(firstLetter)}</span>
      <span class="source-tab-title">${escapeHtml(tab.title)}</span>
      <button type="button" class="source-tab-close" title="Close tab">
        <svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
          <line x1="2" y1="2" x2="8" y2="8"/>
          <line x1="8" y1="2" x2="2" y2="8"/>
        </svg>
      </button>
    `;

    button.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      if (target.closest('.source-tab-close')) return;
      void switchChatTab(tab.id);
    });

    button.addEventListener('mousedown', (event) => {
      if (event.button === 1) {
        event.preventDefault();
      }
    });

    button.addEventListener('auxclick', (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      void closeChatTab(tab.id);
    });

    const closeBtn = button.querySelector('.source-tab-close');
    closeBtn?.addEventListener('click', (event) => {
      event.stopPropagation();
      void closeChatTab(tab.id);
    });

    elements.chatTabsContainer.appendChild(button);
  }

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'tab-add-btn';
  addBtn.title = 'New conversation';
  addBtn.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
      <line x1="7" y1="2" x2="7" y2="12"/>
      <line x1="2" y1="7" x2="12" y2="7"/>
    </svg>
  `;
  addBtn.addEventListener('click', () => {
    void createNewChatTab();
  });
  elements.chatTabsContainer.appendChild(addBtn);
}

function renderConversationMessages(messages: Array<{ role: string; content: string; images?: ImageAttachment[]; documents?: DocumentMeta[]; toolCalls?: ToolCall[] }>): void {
  for (const msg of messages) {
    if (msg.role === 'user') {
      const userEl = appendUserMessage(msg.content, false, msg.images, msg.documents);

      // Hydrate activity feed from toolCalls if present
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        renderStaticActivityFeed(msg.toolCalls, userEl);
      }
      continue;
    }
    if (msg.role === 'assistant') {
      const wrapper = document.createElement('div');
      wrapper.className = 'assistant-content';
      wrapper.innerHTML = renderMarkdown(msg.content);
      attachAssistantFeedback(wrapper, msg.content);
      elements.outputEl.appendChild(wrapper);
    }
  }
}

async function switchChatTab(
  conversationId: string,
  options: { persistState?: boolean; restoreScroll?: boolean; clearInput?: boolean } = {}
): Promise<void> {
  if (appState.isStreaming && conversationId !== appState.activeChatTabId) return;

  const { persistState = true, restoreScroll = true, clearInput = true } = options;

  if (appState.activeChatTabId) {
    appState.chatScrollPositions.set(appState.activeChatTabId, elements.outputEl.scrollTop);
  }

  const switchToken = ++appState.chatSwitchToken;
  const conversation = await window.api.loadConversation(conversationId);
  if (!conversation) {
    return;
  }
  if (switchToken !== appState.chatSwitchToken) {
    return;
  }

  appState.currentConversationId = conversationId;
  appState.activeChatTabId = conversationId;
  setChatTabTitle(conversationId, deriveChatTabTitle(conversation as ChatConversation));
  renderChatTabs();

  document.dispatchEvent(new CustomEvent('clawdia:conversation:reset'));
  elements.outputEl.innerHTML = '';
  renderConversationMessages(conversation.messages);
  updateEmptyState();

  if (restoreScroll) {
    const savedPosition = appState.chatScrollPositions.get(conversationId);
    if (typeof savedPosition === 'number') {
      elements.outputEl.scrollTop = savedPosition;
    } else {
      scrollToBottom();
    }
  }
  appState.shouldAutoFollowOutput = isOutputNearBottom();

  if (clearInput) {
    elements.promptEl.value = '';
  }

  await loadConversations();
  if (persistState) {
    void persistChatTabState();
  }
}

async function createNewChatTab(): Promise<void> {
  if (appState.isStreaming) return;
  resetArcadeDismissed();
  resetDashboardCache();
  const conversation = await window.api.newConversation();
  appState.openChatTabs.push({ id: conversation.id, title: DEFAULT_CHAT_TAB_TITLE });
  renderChatTabs();
  await switchChatTab(conversation.id, { persistState: false, restoreScroll: true });
  elements.promptEl.focus();
  void persistChatTabState();
}

async function closeChatTab(conversationId: string): Promise<void> {
  if (appState.isStreaming) return;
  const index = getChatTabIndex(conversationId);
  if (index < 0) return;

  const wasActive = appState.activeChatTabId === conversationId;
  appState.openChatTabs.splice(index, 1);
  appState.chatScrollPositions.delete(conversationId);

  if (appState.openChatTabs.length === 0) {
    appState.currentConversationId = null;
    appState.activeChatTabId = null;
    elements.outputEl.innerHTML = '';
    updateEmptyState();
    await createNewChatTab();
    return;
  }

  if (wasActive) {
    const nextIndex = Math.min(index, appState.openChatTabs.length - 1);
    const nextId = appState.openChatTabs[nextIndex].id;
    await switchChatTab(nextId, { persistState: false, restoreScroll: true });
  } else {
    renderChatTabs();
    await loadConversations();
  }

  void persistChatTabState();
}

async function openConversationInChatTab(conversationId: string): Promise<void> {
  const index = getChatTabIndex(conversationId);
  if (index < 0) {
    const conversation = await window.api.loadConversation(conversationId);
    if (!conversation) return;
    appState.openChatTabs.push({
      id: conversation.id,
      title: deriveChatTabTitle(conversation as ChatConversation),
    });
    renderChatTabs();
  }
  await switchChatTab(conversationId);
}

async function initializeChatTabs(): Promise<void> {
  const [savedState, conversations] = await Promise.all([window.api.getChatTabState(), window.api.listConversations()]);

  const knownConversationIds = new Set(conversations.map((conv: any) => conv.id));
  let tabIds = (savedState?.tabIds || []).filter((id: string) => knownConversationIds.has(id));

  if (tabIds.length === 0) {
    if (conversations.length > 0) {
      tabIds = [conversations[0].id];
    } else {
      const conversation = await window.api.newConversation();
      tabIds = [conversation.id];
    }
  }

  const loaded = await Promise.all(tabIds.map((id: string) => window.api.loadConversation(id)));
  appState.openChatTabs = loaded
    .map((conversation, index) => {
      if (!conversation) return null;
      return {
        id: tabIds[index],
        title: deriveChatTabTitle(conversation as ChatConversation),
      };
    })
    .filter((tab): tab is ChatTab => tab !== null);

  if (appState.openChatTabs.length === 0) {
    const fallback = await window.api.newConversation();
    appState.openChatTabs = [{ id: fallback.id, title: DEFAULT_CHAT_TAB_TITLE }];
  }

  const openTabIds = new Set(appState.openChatTabs.map((tab) => tab.id));
  const preferredActiveId =
    savedState?.activeId && openTabIds.has(savedState.activeId)
      ? savedState.activeId
      : appState.openChatTabs[appState.openChatTabs.length - 1].id;

  renderChatTabs();
  await switchChatTab(preferredActiveId, { persistState: false, restoreScroll: true, clearInput: true });
  await persistChatTabState();
}

export async function ensureChatShellInitialized(): Promise<void> {
  if (appState.hasInitializedChatShell) return;
  await initializeChatTabs();
  appState.hasInitializedChatShell = true;
}

async function sendMessage(): Promise<void> {
  if (appState.isSetupMode) return;
  const content = elements.promptEl.value.trim();
  const hasImages = appState.pendingAttachments.length > 0;
  const hasDocs = appState.pendingDocuments.length > 0;
  const hasAnyAttachments = hasImages || hasDocs;

  if (appState.pendingDocuments.some((d) => d.extractionStatus === 'extracting')) {
    showAttachmentError('Wait for document extraction to finish');
    return;
  }

  if ((!content && !hasAnyAttachments) || appState.isStreaming) return;
  if (content.length > MAX_PROMPT_CHARS) {
    appendError(
      `Message too long (${content.length.toLocaleString()} chars). Max is ${MAX_PROMPT_CHARS.toLocaleString()} chars. Split it into smaller parts.`
    );
    return;
  }

  if (!appState.activeChatTabId) {
    await createNewChatTab();
  }

  if (!appState.currentConversationId) {
    appState.currentConversationId = appState.activeChatTabId;
  }
  if (!appState.currentConversationId) return;

  const images: ImageAttachment[] | undefined = hasImages
    ? appState.pendingAttachments.map((a) => ({
      base64: a.base64,
      mediaType: a.mediaType,
      width: a.width,
      height: a.height,
    }))
    : undefined;

  const documents: DocumentAttachment[] | undefined = hasDocs
    ? appState.pendingDocuments
      .filter((d) => d.extractionStatus === 'done' && d.extractedText)
      .map((d) => ({
        filename: d.filename,
        originalName: d.filename,
        mimeType: d.mimeType,
        sizeBytes: d.sizeBytes,
        extractedText: d.extractedText!,
        pageCount: d.pageCount,
        sheetNames: d.sheetNames,
        truncated: d.truncated,
      }))
    : undefined;

  const documentMetas: DocumentMeta[] | undefined = documents?.map((d) => ({
    filename: d.filename,
    originalName: d.originalName,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    pageCount: d.pageCount,
    sheetNames: d.sheetNames,
    truncated: d.truncated,
  }));

  const userMessageEl = appendUserMessage(content, true, images, documentMetas);
  // Use enhanced activity feed instead of standard one
  startEnhancedActivityFeed(userMessageEl);
  elements.promptEl.value = '';
  elements.promptEl.focus();
  clearPendingAttachments();

  const attachCount = (images?.length || 0) + (documents?.length || 0);
  const displayText = content || (attachCount > 0 ? `[${attachCount} attachment${attachCount > 1 ? 's' : ''}]` : '');
  const activeTitle = getChatTabTitle(appState.currentConversationId);
  if (activeTitle === DEFAULT_CHAT_TAB_TITLE) {
    setChatTabTitle(appState.currentConversationId, displayText);
    renderChatTabs();
    void persistChatTabState();
  }

  setStreaming(true);
  resetActivityPulse();
  beginActivityPulse();
  appState.fullStreamBuffer = '';
  const requestMessageId = crypto.randomUUID();

  let result: { conversationId?: string; error?: string } | undefined;
  try {
    result = await window.api.sendMessage(appState.currentConversationId, content, images, documents, requestMessageId);
  } catch (error: unknown) {
    hideThinking();
    appendError(error instanceof Error ? error.message : 'Failed to send message');
    setStreaming(false);
    return;
  }

  if (result?.error) {
    hideThinking();
    appendError(result.error);
    setStreaming(false);
    return;
  }

  if (result?.conversationId) {
    if (result.conversationId !== appState.currentConversationId) {
      const oldIndex = getChatTabIndex(appState.currentConversationId);
      if (oldIndex >= 0) {
        appState.openChatTabs[oldIndex].id = result.conversationId;
      }
    }
    appState.currentConversationId = result.conversationId;
    appState.activeChatTabId = result.conversationId;
  }

  await refreshChatTabTitle(appState.currentConversationId);
  await loadConversations();
}

function appendUserMessage(content: string, shouldScroll: boolean = true, images?: ImageAttachment[], documents?: DocumentMeta[]): HTMLDivElement {
  hideDashboard();
  hideArcade();
  const wrapper = document.createElement('div');
  wrapper.className = 'user-message';

  if (images && images.length > 0) {
    renderMessageImages(images, wrapper);
  }

  if (documents && documents.length > 0) {
    renderMessageDocuments(documents, wrapper);
  }

  if (content) {
    const textDiv = document.createElement('div');
    textDiv.className = 'user-message-text';
    textDiv.textContent = content;
    wrapper.appendChild(textDiv);
  }

  elements.outputEl.appendChild(wrapper);
  if (shouldScroll) {
    scrollToBottom();
  }
  return wrapper;
}

async function loadConversations(): Promise<void> {
  // No-op now — conversations are loaded in the conversations view
}

function getTimeGroup(dateStr?: string): string {
  if (!dateStr) return 'Earlier';
  const now = new Date();
  const d = new Date(dateStr);
  const diffMs = now.getTime() - d.getTime();
  const diffDays = Math.floor(diffMs / 86_400_000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return 'This Week';
  return 'Earlier';
}

function formatTimeAgo(dateStr?: string): string {
  if (!dateStr) return '';
  const now = new Date();
  const d = new Date(dateStr);
  const diffMs = now.getTime() - d.getTime();
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH}h ago`;
  const diffD = Math.floor(diffH / 24);
  if (diffD < 7) return `${diffD}d ago`;
  return d.toLocaleDateString();
}

/** Render the conversations view panel with time-grouped conversations. */
export async function loadConversationsView(): Promise<void> {
  const conversations = await window.api.listConversations();
  const searchQuery = elements.conversationsSearch.value.trim().toLowerCase();

  let filtered = conversations;
  if (searchQuery) {
    filtered = conversations.filter((c: any) =>
      (c.title || '').toLowerCase().includes(searchQuery)
    );
  }

  elements.conversationsList.innerHTML = '';

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'conv-view-empty';
    empty.textContent = searchQuery ? 'No matching conversations' : 'No conversations yet';
    elements.conversationsList.appendChild(empty);
    return;
  }

  // Group by time
  const groups = new Map<string, typeof filtered>();
  for (const conv of filtered) {
    const group = getTimeGroup((conv as any).updatedAt || (conv as any).createdAt);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(conv);
  }

  const groupOrder = ['Today', 'Yesterday', 'This Week', 'Earlier'];
  for (const groupName of groupOrder) {
    const items = groups.get(groupName);
    if (!items || items.length === 0) continue;

    const groupHeader = document.createElement('div');
    groupHeader.className = 'conv-view-group-header';
    groupHeader.textContent = groupName;
    elements.conversationsList.appendChild(groupHeader);

    for (const conv of items) {
      const row = document.createElement('div');
      row.className = `conv-view-item${conv.id === appState.activeChatTabId ? ' conv-view-item--active' : ''}`;

      const timeAgo = formatTimeAgo((conv as any).updatedAt || (conv as any).createdAt);
      const msgCount = (conv as any).messageCount || '';
      const metaParts = [timeAgo, msgCount ? `${msgCount} messages` : ''].filter(Boolean).join(' \u00B7 ');

      row.innerHTML = `
        <div class="conv-view-item-body">
          <div class="conv-view-item-title">${escapeHtml(conv.title || 'New Chat')}</div>
          <div class="conv-view-item-meta">${metaParts}</div>
        </div>
        <button class="conv-view-item-delete" title="Delete conversation">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="3 6 5 6 21 6"/>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
          </svg>
        </button>
      `;

      // Click to open conversation
      row.addEventListener('click', async (e) => {
        if ((e.target as HTMLElement).closest('.conv-view-item-delete')) return;
        await openConversationInChatTab(conv.id);
        // Switch back to chat view
        const switchEvent = new CustomEvent('clawdia:switch-view', { detail: 'chat' });
        document.dispatchEvent(switchEvent);
      });

      // Delete button — instant, no confirmation
      const deleteBtn = row.querySelector('.conv-view-item-delete');
      if (deleteBtn) {
        deleteBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          // Animate out
          row.classList.add('conv-view-item--deleting');
          row.addEventListener('animationend', async () => {
            await window.api.deleteConversation(conv.id);
            const tabIdx = getChatTabIndex(conv.id);
            if (tabIdx >= 0) {
              await closeChatTab(conv.id);
            }
            void loadConversationsView();
          }, { once: true });
        });
      }

      elements.conversationsList.appendChild(row);
    }
  }
}

/** Load and display the Telegram mobile chat. Shows chat shell with the conversation or empty state. */
export async function loadTelegramView(): Promise<void> {
  await ensureChatShellInitialized();
  const config = await window.api.telegramGetConfig();
  const conversationId = (config as { conversationId?: string | null }).conversationId;

  if (conversationId) {
    await openConversationInChatTab(conversationId);
  } else {
    document.dispatchEvent(new CustomEvent('clawdia:conversation:reset'));
    elements.outputEl.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'telegram-empty-state';
    empty.innerHTML = `
      <div class="telegram-empty-icon">✈</div>
      <h3 class="telegram-empty-title">Telegram Chat</h3>
      <p class="telegram-empty-text">Send a message to your bot on Telegram to start your mobile chat. It will appear here.</p>
    `;
    elements.outputEl.appendChild(empty);
    appState.currentConversationId = null;
    appState.activeChatTabId = null;
    renderChatTabs();
    updateEmptyState();
  }
}

export function resetForSetupMode(): void {
  if (appState.isStreaming) {
    void window.api.stopGeneration();
    hideThinking();
    setStreaming(false);
  }
  closeBrowserMenu();
}
