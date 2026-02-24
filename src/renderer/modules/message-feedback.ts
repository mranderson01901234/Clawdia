import { appState } from './state';

type FeedbackVote = 'up' | 'down';

function normalizeMessageText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function setFeedbackSelection(container: HTMLElement, vote: FeedbackVote): void {
  const buttons = container.querySelectorAll<HTMLButtonElement>('.assistant-feedback-btn');
  for (const button of buttons) {
    const selected = button.dataset.vote === vote;
    button.classList.toggle('is-selected', selected);
    button.setAttribute('aria-pressed', selected ? 'true' : 'false');
  }
}

function buildFeedbackButton(vote: FeedbackVote, label: string, title: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'assistant-feedback-btn';
  button.dataset.vote = vote;
  button.setAttribute('aria-label', title);
  button.title = title;
  button.textContent = label;
  return button;
}

const THUMBS_UP_ICON = `
<svg viewBox="0 0 24 24" aria-hidden="true">
  <path d="M9 22H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h4M9 10l3-7a2 2 0 0 1 2 2v5h5.5a2 2 0 0 1 2 2l-1 8a2 2 0 0 1-2 2H9z"/>
</svg>`;

const THUMBS_DOWN_ICON = `
<svg viewBox="0 0 24 24" aria-hidden="true">
  <path d="M15 2h4a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-4m0 0l-3 7a2 2 0 0 1-2-2v-5H4.5a2 2 0 0 1-2-2l1-8a2 2 0 0 1 2-2H15z"/>
</svg>`;

export function attachAssistantFeedback(target: HTMLElement, assistantText: string): void {
  const normalizedText = normalizeMessageText(assistantText);
  if (!normalizedText) return;
  if (target.querySelector('.assistant-feedback')) return;

  const container = document.createElement('div');
  container.className = 'assistant-feedback';

  const upBtn = buildFeedbackButton('up', '', 'Mark response as correct');
  const downBtn = buildFeedbackButton('down', '', 'Mark response as incorrect');
  upBtn.innerHTML = THUMBS_UP_ICON;
  downBtn.innerHTML = THUMBS_DOWN_ICON;

  const submitFeedback = async (vote: FeedbackVote): Promise<void> => {
    setFeedbackSelection(container, vote);
    try {
      await window.api.chatFeedback({
        conversationId: appState.currentConversationId || appState.activeChatTabId || undefined,
        vote,
        assistantText: normalizedText,
        provider: appState.currentSelectedProvider,
        model: appState.currentSelectedModel,
      });
    } catch {
      // Keep optimistic UI selection; feedback is non-blocking.
    }
  };

  upBtn.addEventListener('click', () => {
    void submitFeedback('up');
  });
  downBtn.addEventListener('click', () => {
    void submitFeedback('down');
  });

  container.appendChild(upBtn);
  container.appendChild(downBtn);
  target.appendChild(container);
}
