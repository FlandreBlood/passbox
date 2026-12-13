import type { BoardTaskItem, UiPreferences } from '../src/types.js';
import { notify } from './bridge.js';
import { renderTaskCard } from './fleet.js';
import { buildFlowGraph, runNodeId } from './flow-graph.js';
import { FlowStage } from './flow-stage.js';
import { esc, formatCompactNum, formatDuration, isTaskAttention } from './format.js';
import { label, UI_VERSION } from './review.js';
import { renderInspector } from './inspector.js';
import { I18N } from './i18n.js';
import { state, t } from './state.js';
import { releaseSteer, syncSteer } from './steer.js';

export let stage: FlowStage | undefined;
let mounted = '';
let language = '';
let lastHeight = 0;
let pendingPoll = false;
let flushTimer: number | undefined;
let motionPaused = false;
const markup = new Map<string, string>();
const cards = new Map<string, HTMLElement>();

function region(id: string, html: string) {
  if (markup.get(id) === html) return;
  document.getElementById(id)!.innerHTML = html;
  markup.set(id, html);
}
function mount(root: HTMLElement) {
  if (mounted === state.displayMode) return;
  releaseSteer();
  stage?.dispose();
  stage = undefined;
  const template = document.getElementById(state.displayMode + '-template') as HTMLTemplateElement;
  root.replaceChildren(template.content.cloneNode(true));
  mounted = state.displayMode;
  language = '';
  lastHeight = 0;
  markup.clear();
  cards.clear();
  if (mounted === 'pane') stage = new FlowStage(document.querySelector<SVGSVGElement>('#flow-canvas')!);
}

export function notifyInlineHeight() {
  if (state.displayMode !== 'inline' || !state.connected) return;
  const root = document.getElementById('root')!;
  const height = Math.min(state.inlineMaxHeight, Math.max(220, Math.ceil(Math.max(root.scrollHeight,
    root.getBoundingClientRect?.().height || 0) + 12)));
  if (height !== lastHeight) { lastHeight = height; notify('ui/notifications/size-changed', { height }); }
}
function controls<K extends keyof UiPreferences>(key: K, values: readonly UiPreferences[K][], labels: string[], selected = state[key]) {
  return values.map((v, i) => '<button type="button" class="seg-btn' + (selected === v ? ' active' : '') +
    '" aria-pressed="' + (selected === v) + '" data-action="set-' + key + '" data-' + key + '="' + v + '">' +
    esc(labels[i]) + '</button>').join('');
}

function renderFleet(tasks: BoardTaskItem[], empty: string) {
  const list = document.getElementById('task-list')!;
  const keep = new Set(tasks.map(task => task.task_id));
  for (const [id, el] of cards) {
    if (!keep.has(id)) { el.remove(); cards.delete(id); markup.delete('card/' + id); }
  }
  tasks.forEach((task, index) => {
    const id = 'card/' + task.task_id;
    let el = cards.get(task.task_id);
    if (!el) { el = document.createElement('div'); cards.set(task.task_id, el); }
    const before = list.children.item(index);
    if (before !== el) list.insertBefore(el, before);
    const html = renderTaskCard(task);
    if (markup.get(id) !== html) { el.innerHTML = html; markup.set(id, html); }
  });
  const queryKey = JSON.stringify([state.filter, state.query, state.goal, state.board?.page?.offset]);
  if (list.dataset.page !== queryKey) {
    list.dataset.page = queryKey;
    list.scrollTop = 0;
  }
  region('fleet-empty', tasks.length ? '' : '<div class="empty-box">' + esc(empty) + '</div>');
}

export function toggleMotion() {
  motionPaused = !motionPaused;
  document.body.classList.toggle('motion-paused', motionPaused);
  renderBoard();
}

export function renderBoard(fromPoll = false) {
  if (state.displayMode === 'pending') return;
  if (fromPoll && (state.pointerDown || Date.now() - state.lastUserScrollMs < 1500 || window.getSelection?.()?.isCollapsed === false)) {
    pendingPoll = true;
    flushTimer ??= setTimeout(() => { flushTimer = undefined; flushPending(); }, 600);
    return;
  }
  pendingPoll = false;
  const root = document.getElementById('root')!;
  const windowY = window.scrollY || 0;
  for (const el of document.querySelectorAll<HTMLDetailsElement>('[data-disclosure]')) state.disclosure.set(el.dataset.disclosure!, el.open);
  for (const el of document.querySelectorAll<HTMLElement>('[data-scroll], [data-activity-run]')) {
    state.scroll.set(el.dataset.scroll ?? el.dataset.activityRun!, el.scrollTop);
  }
  mount(root);
  if (language !== state.lang) {
    document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
    for (const el of root.querySelectorAll<HTMLElement>('[data-label]')) el.textContent = String(t(el.dataset.label as keyof typeof I18N.zh));
    const input = document.getElementById('steer-instruction') as HTMLTextAreaElement | null;
    if (input) input.placeholder = t('instruction');
    const search = document.getElementById('fleet-query') as HTMLInputElement | null;
    if (search) {
      search.placeholder = label('搜索任务、目标或仓库', 'Search tasks, goals or repos');
      search.setAttribute('aria-label', search.placeholder);
      search.value = state.query;
    }
    language = state.lang;
  }
  const board = state.board;
  const summary = board?.summary;
  const all = board?.tasks ?? [];
  const running = (summary?.running_tasks ?? 0) > 0;
  const versions = board && board.server_version !== UI_VERSION ? '<span class="chip warn">' +
    (board.server_version ? label('前后端版本不同 · 服务端 ', 'UI mismatch · server ') + esc(board.server_version) : label('服务端版本未知', 'Unknown server version')) + '</span>' : '';
  const sync = (state.syncFailed ? label('同步失败 · 显示上次数据', 'Offline · stale data') : '<span class="dot ' + (running ? 'pulse' : 'ok') + '"></span>' + esc(t(running ? 'liveSync' : 'idleSync'))) + versions;
  const focus = mounted === 'inline' && state.inlineFocusedOnly ? all.find(task => task.task_id === state.initialFocusTaskId) : null;
  const tasks = focus ? [focus] : all.filter(task => state.filter === 'running' ? task.state === 'running' :
    state.filter === 'attention' ? isTaskAttention(task) : true);
  const selected = state.selectedTaskId ? tasks.find(task => task.task_id === state.selectedTaskId) : tasks[0];
  if (selected) state.selectedTaskId = selected.task_id;
  const empty = state.goal || state.query || state.filter !== 'all' ? label('没有符合条件的任务', 'No matching tasks') : t(board ? 'emptyTitle' : 'loadingTitle');
  region('view-actions', (mounted === 'inline' && all.length > 1 ? '<button class="icon-btn" data-action="toggle-focus-scope">' +
    esc(t(state.inlineFocusedOnly ? 'showAllTasks' : 'focusSingleTask')) + '</button>' : '') +
    '<button class="icon-btn" data-action="refresh">↻ ' + esc(t('refresh')) + '</button><div class="seg-group">' +
    controls('lang', ['zh', 'en'], ['中文', 'EN']) + '</div>');
  if (mounted === 'inline') {
    region('inline-status', sync);
    region('mini-pipeline', tasks.slice(0, 3).map(task => renderTaskCard(task, true)).join('') || esc(empty));
    notifyInlineHeight();
    return;
  }

  region('sync-state', sync);
  region('default-model', esc(t('defaultModelPrefix') + ' ' + (board?.default_codex_model.resolved_model ?? t('cliDefault')) +
    (board?.default_codex_model.reasoning_effort ? ' · ' + board.default_codex_model.reasoning_effort : '')));
  const attention = summary?.attention_tasks ?? all.filter(isTaskAttention).length;
  const tokens = (n?: number) => n == null ? '—' : formatCompactNum(n);
  const metrics = [
    [t('filterRunning'), summary?.running_tasks ?? 0], [t('filterAttention'), attention],
    [t('agents'), summary?.active_subagents ?? 0], [t('elapsed'), formatDuration(summary?.total_duration_ms)],
    ['Codex ' + t('tokIn') + ' / ' + t('tokOut'), tokens(summary?.input_tokens) + ' / ' + tokens(summary?.output_tokens)],
    [label('主代理输入 / 输出', 'Caller in / out'), tokens(summary?.caller_usage?.input_tokens) + ' / ' + tokens(summary?.caller_usage?.output_tokens)],
  ];
  region('global-metrics', metrics.map(([label, value]) => '<span>' + esc(label) + ' <b>' + esc(value) + '</b></span>').join('') +
    (summary?.usage_incomplete_runs ? '<span class="chip warn">' + summary.usage_incomplete_runs + label(' 轮计量不完整', ' usage gaps') + '</span>' : ''));
  region('pane-tabs', controls('stage_mode', ['tasks', 'inspector', 'flow'], [t('tasks'), t('inspector'), t('flow')],
    window.innerWidth >= 760 && state.stage_mode === 'tasks' ? 'inspector' : state.stage_mode));
  const page = board?.page;
  region('fleet-count', String(page?.total ?? tasks.length));
  const scope = board?.goal_summary;
  region('fleet-goal', state.goal ? '<button class="chip info" data-action="goal">' + esc(state.goal) + ' ×</button>' +
    (scope?.goal_id === state.goal ? '<div class="eyebrow">' + scope.total + label(' 项任务', ' tasks') + ' · ' +
      t('filterRunning') + ' ' + scope.running + ' · ' + t('filterAttention') + ' ' + scope.attention + '</div>' : '') : '');
  region('fleet-filters', controls('filter', ['all', 'running', 'attention'], [t('filterAll'), t('filterRunning'), t('filterAttention')]));
  region('fleet-pager', page && (page.offset || page.has_more) ?
    '<button class="icon-btn" data-action="page" data-direction="prev"' + (!page.offset ? ' disabled' : '') + '>← ' + label('上一页', 'Prev') + '</button>' +
    '<span>' + (tasks.length ? page.offset + 1 + '–' + (page.offset + tasks.length) : '—') + ' / ' + page.total + '</span>' +
    '<button class="icon-btn" data-action="page" data-direction="next"' + (!page.has_more || !tasks.length ? ' disabled' : '') + '>' + label('下一页', 'Next') + ' →</button>' : '');
  const workbench = document.getElementById('workbench')!;
  workbench.className = 'workbench' + (state.stage_mode === 'inspector' ? ' show-detail' : '');
  workbench.dataset.tab = state.stage_mode;
  renderFleet(tasks, empty);
  const runId = selected && (state.selectedRunByTask.get(selected.task_id) ?? selected.runs.at(-1)?.run_id);
  const graph = buildFlowGraph(board, { tasks, taskId: state.selectedTaskId, runId, scope: state.flow_scope, selectedNode: state.selectedNode });
  workbench.dataset.scope = graph.scope;
  const defaultNode = selected ? graph.scope === 'fleet' ? 'task/' + selected.task_id : runNodeId(selected.task_id, runId ?? '') : '';
  stage!.update(graph, graph.nodes.some(n => n.id === state.selectedNode) ? state.selectedNode : defaultNode);
  region('scope-controls', controls('flow_scope', ['run', 'fleet'], [t('run'), t('fleet')], graph.scope));
  const caption = selected ? [t('run'), selected.title, selected.task_id].join(' · ') : '';
  region('flow-caption', esc(graph.scope === 'fleet' ? [page && (page.has_more || page.offset) ? label('仅显示本页', 'Current page') : t('fleet'), caption].filter(Boolean).join(' · ') : caption));
  region('camera-controls', ([
    ['zoom-out', '−', t('zoomOut')], ['zoom-in', '+', t('zoomIn')], ['fit', t('fit'), t('fit')],
    ['motion', motionPaused ? '▷' : 'Ⅱ', t(motionPaused ? 'playMotion' : 'pauseMotion')],
  ]).map(([action, label, title]) => '<button type="button" class="icon-btn" data-action="' + action + '" title="' +
    esc(title) + '" aria-label="' + esc(title) + '">' + esc(label) + '</button>').join(''));
  region('flow-empty', graph.nodes.length ? '' : esc(empty));
  document.getElementById('inspector-scroll')!.dataset.scroll = 'inspector/' + (state.selectedTaskId ?? '');
  const parts = selected ? renderInspector(selected) : { head: '<div class="inspector-empty">' + esc(empty) + '</div>', hero: '', prompt: '', stream: '', findings: '', activities: '' };
  for (const [key, html] of Object.entries(parts)) region('inspector-' + key, html);
  syncSteer(selected?.task_id ?? null);

  state.restoringScroll = true;
  for (const el of document.querySelectorAll<HTMLDetailsElement>('[data-disclosure]')) {
    const open = state.disclosure.get(el.dataset.disclosure!);
    if (open !== undefined && el.open !== open) el.open = open;
  }
  for (const el of document.querySelectorAll<HTMLElement>('[data-scroll], [data-activity-run]')) {
    const key = el.dataset.scroll ?? el.dataset.activityRun!;
    const top = state.followTail && key.startsWith('stream/') ? el.scrollHeight : state.scroll.get(key) ?? 0;
    if (el.scrollTop !== top) el.scrollTop = top;
  }
  if (window.scrollY !== windowY) window.scrollTo?.(0, windowY);
  requestAnimationFrame(() => { state.restoringScroll = false; });
}

export function flushPending() { if (pendingPoll) renderBoard(true); }
