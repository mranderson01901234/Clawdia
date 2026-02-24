import { elements } from './state';

type Overview = {
  mode: 'off' | 'shadow' | 'live';
  specs: Array<any>;
  recentTraces: Array<any>;
  candidates: Array<any>;
  savings?: {
    totalSavedFreshTokens: number;
    totalSavedMs: number;
    totalExecutorRuns: number;
  };
};

let loadedOnce = false;
let currentOverview: Overview | null = null;
let lastActionMessage = '';

function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function modeButton(mode: 'off' | 'shadow' | 'live', current: string): string {
  const active = mode === current ? ' executor-mode-btn--active' : '';
  return `<button class="executor-mode-btn${active}" data-executor-mode="${mode}" type="button">${mode}</button>`;
}

function render(overview: Overview): void {
  const builtInCount = overview.specs.filter((s) => s.source === 'built-in').length;
  const manualCount = overview.specs.filter((s) => s.source === 'manual').length;
  const autoCount = overview.specs.filter((s) => s.source === 'auto').length;
  const enabledCount = overview.specs.filter((s) => s.enabled).length;

  const specsHtml = overview.specs.map((spec) => {
    const steps = (spec.steps || []).map((step: any) => step.toolName).join(' -> ');
    const sourceTag = spec.source || 'unknown';
    const disableDelete = sourceTag === 'built-in' ? ' disabled' : '';
    const checked = spec.enabled ? ' checked' : '';
    const runtime = spec.runtime || {};
    const runtimeMeta = runtime.runs
      ? `runs=${runtime.runs} | success=${(Number(runtime.successRate || 0) * 100).toFixed(1)}% | saved_tokens=${Number(runtime.totalSavedFreshTokens || 0)} | saved_time=${Math.round(Number(runtime.totalSavedMs || 0) / 1000)}s`
      : '';
    return `
      <div class="executor-card">
        <div class="executor-card-head">
          <div>
            <div class="executor-name">${escapeHtml(spec.name)}</div>
            <div class="executor-meta">id=${escapeHtml(spec.id)} | source=${escapeHtml(sourceTag)} | priority=${escapeHtml(spec.priority)}</div>
            ${runtimeMeta ? `<div class="executor-meta">${escapeHtml(runtimeMeta)}</div>` : ''}
          </div>
          <div class="executor-card-actions">
            <label class="executor-toggle">
              <input type="checkbox" data-spec-toggle="${escapeHtml(spec.id)}"${checked}>
              <span>enabled</span>
            </label>
            <button type="button" class="executor-danger-btn" data-spec-delete="${escapeHtml(spec.id)}"${disableDelete}>Delete</button>
          </div>
        </div>
        <div class="executor-steps">${escapeHtml(steps || '(no steps)')}</div>
      </div>
    `;
  }).join('');

  const candidatesHtml = overview.candidates.map((candidate: any) => {
    const promoteLabel = candidate.canPromote ? 'Promote' : 'Force Promote';
    const sequence = Array.isArray(candidate.traceSequence) ? candidate.traceSequence.join(' -> ') : '';
    const domains = Array.isArray(candidate.traceDomains) && candidate.traceDomains.length > 0
      ? candidate.traceDomains.join(', ')
      : (candidate.traceDomain || '');
    const promoteKeys = Array.isArray(candidate.keys) && candidate.keys.length > 0
      ? candidate.keys.join(',')
      : candidate.key;
    return `
      <div class="executor-candidate">
        <div class="executor-candidate-main">
          <div class="executor-candidate-key">${escapeHtml(candidate.label || candidate.key)}</div>
          <div class="executor-meta">
            archetype=${escapeHtml(candidate.traceArchetype)} |
            class=${escapeHtml(candidate.traceToolClass)} |
            runs=${escapeHtml(candidate.runs)} |
            success=${escapeHtml((Number(candidate.successRate || 0) * 100).toFixed(1))}% |
            avg_fresh_in=${escapeHtml(candidate.avgFreshInputTokens)}
          </div>
          ${domains ? `<div class="executor-meta">targets=${escapeHtml(domains)}</div>` : ''}
          <div class="executor-meta">${escapeHtml(sequence)}</div>
        </div>
        <button type="button" class="executor-secondary-btn" data-candidate-promote="${escapeHtml(promoteKeys)}" data-candidate-force="${candidate.canPromote ? '0' : '1'}">${promoteLabel}</button>
      </div>
    `;
  }).join('');

  const tracesHtml = overview.recentTraces.slice(0, 20).map((trace: any) => {
    const seq = (trace.steps || []).map((s: any) => s.name).join(' -> ');
    return `
      <div class="executor-trace">
        <div class="executor-meta">${escapeHtml(new Date(trace.ts).toLocaleString())} | ${escapeHtml(trace.provider)}:${escapeHtml(trace.model)}</div>
        <div class="executor-trace-msg">${escapeHtml(trace.userMessage)}</div>
        <div class="executor-meta">${escapeHtml(trace.archetype)} / ${escapeHtml(trace.toolClass)} | executor=${escapeHtml(trace.executorId || '-') } | fresh=${escapeHtml(trace.tokens?.inputFresh || 0)} cached=${escapeHtml(trace.tokens?.inputCached || 0)} out=${escapeHtml(trace.tokens?.output || 0)}</div>
        <div class="executor-steps">${escapeHtml(seq)}</div>
      </div>
    `;
  }).join('');

  elements.executorsBody.innerHTML = `
    ${lastActionMessage ? `<div class="executor-action-msg">${escapeHtml(lastActionMessage)}</div>` : ''}
    <div class="executors-summary-grid">
      <div class="executor-stat"><span>Total</span><strong>${overview.specs.length}</strong></div>
      <div class="executor-stat"><span>Enabled</span><strong>${enabledCount}</strong></div>
      <div class="executor-stat"><span>Built-in</span><strong>${builtInCount}</strong></div>
      <div class="executor-stat"><span>Manual</span><strong>${manualCount}</strong></div>
      <div class="executor-stat"><span>Auto</span><strong>${autoCount}</strong></div>
      <div class="executor-stat"><span>Runs</span><strong>${Number(overview.savings?.totalExecutorRuns || 0)}</strong></div>
      <div class="executor-stat"><span>Saved Tokens</span><strong>${Number(overview.savings?.totalSavedFreshTokens || 0)}</strong></div>
      <div class="executor-stat"><span>Saved Time</span><strong>${Math.round(Number(overview.savings?.totalSavedMs || 0) / 1000)}s</strong></div>
    </div>

    <section class="executor-section">
      <h3>Mode</h3>
      <div class="executor-mode-row">
        ${modeButton('off', overview.mode)}
        ${modeButton('shadow', overview.mode)}
        ${modeButton('live', overview.mode)}
      </div>
      <div class="executor-mode-help">Use <code>shadow</code> to match executors without executing them.</div>
    </section>

    <section class="executor-section">
      <div class="executor-section-head">
        <h3>Manual Builder</h3>
        <button id="executor-build-now-btn" type="button" class="executor-secondary-btn">Run Auto Build</button>
      </div>
      <div class="executor-form-grid">
        <input id="executor-name" class="view-search-input" placeholder="Executor name (e.g. Mail Quick Read)" />
        <input id="executor-include-regex" class="view-search-input" placeholder="Include regex (e.g. \\\\b(gmail|email|inbox)\\\\b)" />
        <select id="executor-archetype" class="view-search-input">
          <option value="page-read">page-read</option>
          <option value="media-extract">media-extract</option>
          <option value="search">search</option>
          <option value="api-only">api-only</option>
          <option value="unknown">unknown</option>
        </select>
        <select id="executor-tool-class" class="view-search-input">
          <option value="browser">browser</option>
          <option value="local">local</option>
          <option value="all">all</option>
        </select>
        <textarea id="executor-steps-json" class="executor-json-input" spellcheck="false">[
  {"toolName":"browser_navigate","inputTemplate":{"url":"{{target_url}}"}},
  {"toolName":"browser_read_page","inputTemplate":{}}
]</textarea>
        <button id="executor-save-manual-btn" type="button" class="view-new-btn">Save Manual Executor</button>
      </div>
    </section>

    <section class="executor-section">
      <h3>Specs</h3>
      <div class="executor-list">${specsHtml || '<div class="conv-view-empty">No executors yet.</div>'}</div>
    </section>

    <section class="executor-section">
      <h3>Candidates</h3>
      <div class="executor-list">${candidatesHtml || '<div class="conv-view-empty">No candidates yet.</div>'}</div>
    </section>

    <section class="executor-section">
      <h3>Recent Traces</h3>
      <div class="executor-list">${tracesHtml || '<div class="conv-view-empty">No traces yet.</div>'}</div>
    </section>
  `;
}

async function refresh(): Promise<void> {
  const overview = await window.api.executorsGetOverview();
  currentOverview = overview;
  render(overview);
  wireHandlers();
}

function wireHandlers(): void {
  elements.executorsBody.querySelectorAll<HTMLElement>('[data-executor-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.executorMode as 'off' | 'shadow' | 'live';
      void window.api.executorsSetMode(mode).then(() => refresh()).catch(() => {});
    });
  });

  elements.executorsBody.querySelectorAll<HTMLInputElement>('[data-spec-toggle]').forEach((toggle) => {
    toggle.addEventListener('change', () => {
      const id = toggle.dataset.specToggle || '';
      void window.api.executorsSetSpecEnabled(id, toggle.checked).then(() => refresh()).catch(() => {});
    });
  });

  elements.executorsBody.querySelectorAll<HTMLButtonElement>('[data-spec-delete]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.specDelete || '';
      void window.api.executorsDeleteSpec(id).then(() => refresh()).catch(() => {});
    });
  });

  elements.executorsBody.querySelectorAll<HTMLButtonElement>('[data-candidate-promote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rawKeys = btn.dataset.candidatePromote || '';
      const force = btn.dataset.candidateForce !== '0';
      const keys = rawKeys.split(',').map((k) => k.trim()).filter(Boolean);
      if (keys.length === 0) {
        lastActionMessage = 'Candidate has no promotable key.';
        void refresh();
        return;
      }
      void window.api.executorsBuildNow({ keys, force })
        .then((result: any) => {
          const promotedCount = Array.isArray(result?.promoted) ? result.promoted.length : 0;
          lastActionMessage = promotedCount > 0
            ? `Promotion completed: ${promotedCount} executor(s) updated/created.`
            : 'No executor was promoted (likely already represented by an existing spec).';
          return refresh();
        })
        .catch((err: any) => {
          lastActionMessage = `Promotion failed: ${err?.message || String(err)}`;
          return refresh();
        });
    });
  });

  const buildNowBtn = elements.executorsBody.querySelector<HTMLButtonElement>('#executor-build-now-btn');
  buildNowBtn?.addEventListener('click', () => {
    void window.api.executorsBuildNow({ force: false })
      .then((result: any) => {
        const promotedCount = Array.isArray(result?.promoted) ? result.promoted.length : 0;
        const checked = Number(result?.checked || 0);
        lastActionMessage = `Auto build checked ${checked} candidate(s), promoted ${promotedCount}.`;
        return refresh();
      })
      .catch((err: any) => {
        lastActionMessage = `Auto build failed: ${err?.message || String(err)}`;
        return refresh();
      });
  });

  const saveManualBtn = elements.executorsBody.querySelector<HTMLButtonElement>('#executor-save-manual-btn');
  saveManualBtn?.addEventListener('click', () => {
    const nameEl = elements.executorsBody.querySelector<HTMLInputElement>('#executor-name');
    const includeRegexEl = elements.executorsBody.querySelector<HTMLInputElement>('#executor-include-regex');
    const archetypeEl = elements.executorsBody.querySelector<HTMLSelectElement>('#executor-archetype');
    const toolClassEl = elements.executorsBody.querySelector<HTMLSelectElement>('#executor-tool-class');
    const stepsJsonEl = elements.executorsBody.querySelector<HTMLTextAreaElement>('#executor-steps-json');
    if (!nameEl || !includeRegexEl || !archetypeEl || !toolClassEl || !stepsJsonEl) return;

    let steps: Array<{ toolName: string; inputTemplate: Record<string, unknown> }> = [];
    try {
      const parsed = JSON.parse(stepsJsonEl.value);
      if (Array.isArray(parsed)) {
        steps = parsed as Array<{ toolName: string; inputTemplate: Record<string, unknown> }>;
      }
    } catch {
      stepsJsonEl.focus();
      return;
    }

    const payload = {
      name: nameEl.value.trim() || 'Manual Executor',
      enabled: true,
      priority: 90,
      matcher: {
        archetypes: [archetypeEl.value],
        toolClass: toolClassEl.value === 'all' ? undefined : toolClassEl.value,
        includeRegex: includeRegexEl.value.trim() || undefined,
      },
      steps,
      postProcess: {
        summarizeWithLlm: true,
        maxTokens: 900,
      },
    };

    void window.api.executorsUpsertSpec(payload).then(() => refresh()).catch(() => {});
  });
}

export function initExecutorsView(): void {
  if (loadedOnce) return;
  loadedOnce = true;
}

export async function loadExecutorsView(): Promise<void> {
  try {
    if (typeof (window.api as any).executorsGetOverview !== 'function') {
      throw new Error('executorsGetOverview API is unavailable (preload/main not updated yet)');
    }
    await refresh();
  } catch (err: any) {
    const message = err?.message || String(err) || 'unknown error';
    elements.executorsBody.innerHTML =
      `<div class="conv-view-empty">Failed to load executor registry.<br><small>${escapeHtml(message)}</small></div>`;
  }
}
