import { UI_PREF_VALUES, type UiPreferences } from '../src/types.js';
import { callTool, connect, openWorkspaceFileOrCopy, showToast, type ToolResult } from './bridge.js';
import { flushPending, notifyInlineHeight, renderBoard, stage, toggleMotion } from './board.js';
import { state, t } from './state.js';
import { label, openArtifact } from './review.js';
import { submitSteer, toggleComparison } from './steer.js';

let pollTimer: number;
let sequence = 0;
let prefVersion = 0;
let writes = 0;
let saveQueue = Promise.resolve();

function setPrefs(patch: Partial<UiPreferences>) {
  Object.assign(state, patch);
  renderBoard();
  prefVersion++;
  writes++;
  saveQueue = saveQueue.then(async () => {
    const res = await callTool('passbox_ui_prefs', patch);
    if (res.isError) throw new Error('Preferences');
  }).catch(() => showToast(t('prefsFailed'))).finally(() => { writes--; });
  return saveQueue;
}
function schedulePoll() {
  clearTimeout(pollTimer);
  if (state.connected) pollTimer = setTimeout(poll, state.board?.summary.running_tasks ? 1000 : 4500);
}
function detailVisible() {
  return state.displayMode === 'pane' && (!(window.innerWidth < 760) || state.stage_mode !== 'tasks');
}
function hostFocus(id: string) {
  if (state.initialFocusTaskId === id) return;
  state.initialFocusTaskId = state.selectedTaskId = id;
  state.offset = undefined;
  state.inlineFocusedOnly = state.displayMode === 'inline';
  if (state.connected) void poll();
}

function ingest(payload: ToolResult, fromPoll = false, acceptPrefs = false) {
  const board = payload?.structuredContent;
  if (board && Array.isArray(board.tasks)) {
    // Host notifications carry no request ID. After bootstrap, only accept
    // responses from the sequenced poll for the selected task and run.
    if (!fromPoll && state.board) return;
    if (acceptPrefs && board.prefs) Object.assign(state, board.prefs);
    const first = !state.board;
    state.board = board;
    state.syncFailed = false;
    if (first) {
      state.initialFocusTaskId ??= board.focus_task_id;
      state.selectedTaskId ??= state.initialFocusTaskId ?? board.tasks[0]?.task_id ?? null;
    }
    if (fromPoll && state.selectedTaskId && !board.tasks.some(item => item.task_id === state.selectedTaskId)) {
      state.selectedTaskId = null;
      state.selectedNode = '';
    }
    renderBoard(fromPoll);
    if (first && !fromPoll && state.connected && !board.task_detail && detailVisible()) void poll();
  } else if (payload?.content?.[0]?.text) {
    try {
      const taskId = JSON.parse(payload.content[0].text).task_id;
      if (typeof taskId === 'string' && !state.initialFocusTaskId) hostFocus(taskId);
    } catch { /* Text-only results need not contain a task id. */ }
  }
}

async function poll() {
  if (!state.connected) return;
  clearTimeout(pollTimer);
  const current = ++sequence;
  if (document.hidden) { schedulePoll(); return; }
  const version = prefVersion;
  const clean = writes === 0;
  const task = state.selectedTaskId;
  const run = task && state.selectedRunByTask.get(task);
  const detail = detailVisible();
  const args = {
    include_board: true, include_detail: detail, ...(task && { task_id: task }), ...(detail && run && { run_id: run }),
  };
  try {
    let result: ToolResult | null = null;
    try {
      result = await callTool('passbox_ui_snapshot', {
        ...args, ...(state.filter !== 'all' && { filter: state.filter }),
        ...(state.query && { query: state.query }), ...(state.goal && { goal_id: state.goal }),
        ...(state.offset !== undefined && { offset: state.offset }),
      });
    } catch {
      result = null;
    }
    if (current !== sequence) return;
    if ((!result || result.isError) && !state.query && !state.goal && (task || !state.offset)) {
      try {
        result = await callTool('passbox_status', args);
      } catch {
        result = null;
      }
    }
    if (result && !result.isError && current === sequence) {
      // Keep explicit page offsets while the selection is still on that page.
      // If fleet ordering changed, locate the selected task before changing focus.
      if (task && state.offset !== undefined && result.structuredContent?.page &&
          !result.structuredContent.tasks.some(row => row.task_id === task)) {
        state.offset = undefined;
        state.pageTrail = [];
        void poll();
        return;
      }
      const filter = state.filter;
      ingest(result, true, clean && version === prefVersion && !writes);
      if (filter !== state.filter && result.structuredContent?.page && state.filter !== result.structuredContent.page.filter) {
        resetPage();
        void poll();
        return;
      }
      // A restored compact Flow/Inspector tab or a filtered task can require
      // a different detail than the request made before preferences arrived.
      if (state.selectedTaskId && detailVisible() && result.structuredContent &&
          (task !== state.selectedTaskId || !detail) && result.structuredContent.task_detail?.task_id !== state.selectedTaskId) {
        void poll();
      }
    }
    if (current === sequence && (!result || result.isError)) { state.syncFailed = true; renderBoard(); }
  } finally { if (current === sequence) schedulePoll(); }
}

function resetPage() {
  ++sequence;
  state.offset = undefined;
  state.pageTrail = [];
  state.selectedTaskId = null;
  state.inlineFocusedOnly = false;
  state.selectedNode = '';
  state.lastUserScrollMs = 0;
  const master = document.querySelector<HTMLElement>('.master');
  if (master) master.scrollTop = 0;
}

let searchTimer: number;
document.addEventListener('input', ev => {
  const input = ev.target as HTMLInputElement;
  if (input.id !== 'fleet-query') return;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = input.value.trim();
    resetPage();
    void poll();
  }, 220);
});

document.addEventListener('change', ev => {
  if ((ev.target as HTMLElement)?.id === 'steer-compare') toggleComparison();
});

document.addEventListener('submit', ev => {
  if ((ev.target as HTMLElement)?.id !== 'steer-form') return;
  ev.preventDefault();
  return submitSteer(poll);
});

document.addEventListener('click', async ev => {
  const button = (ev.target as Element)?.closest?.('[data-action]');
  if (!button) return;
  const attr = (name: string) => button.getAttribute('data-' + name) || '';
  const action = attr('action');
  const id = attr('task');
  const key = attr('key');
  ev.stopPropagation();
  if (action.startsWith('set-')) {
    const field = action.slice(4) as keyof UiPreferences;
    if (Object.hasOwn(UI_PREF_VALUES, field)) {
      const value = attr(field);
      if (!(UI_PREF_VALUES[field] as readonly string[]).includes(value)) return;
      state.selectedNode = '';
      if (field === 'filter') resetPage();
      const saved = setPrefs({ [field]: value });
      if (field === 'filter') state.selectedTaskId = null;
      if (field === 'filter' || field === 'stage_mode') await poll();
      await saved;
      return;
    }
  }
  switch (action) {
    case 'artifact': return openArtifact(attr('ref'), attr('title'), attr('cursor') || undefined);
    case 'close-artifact': return (document.getElementById('artifact') as HTMLDialogElement).close();
    case 'page': {
      const page = state.board?.page;
      if (!page) return;
      if (attr('direction') === 'next') {
        state.pageTrail.push(page.offset);
        state.offset = page.offset + state.board!.tasks.length;
      } else state.offset = state.pageTrail.pop() ?? Math.max(0, page.offset - page.limit);
      state.selectedTaskId = null;
      state.selectedNode = '';
      state.lastUserScrollMs = 0;
      const master = document.querySelector<HTMLElement>('.master');
      if (master) master.scrollTop = 0;
      return poll();
    }
    case 'upstream':
    case 'goal': {
      const focus = id || (action === 'goal' ? state.selectedTaskId : null);
      resetPage();
      state.goal = attr('goal');
      state.query = '';
      clearTimeout(searchTimer);
      (document.getElementById('fleet-query') as HTMLInputElement).value = '';
      if (state.filter !== 'all') void setPrefs({ filter: 'all' });
      state.selectedTaskId = focus;
      if (id) state.selectedRunByTask.delete(id);
      const refresh = poll();
      const request = sequence;
      await refresh;
      if (request !== sequence) return;
      if (id && !state.board?.tasks.some(item => item.task_id === id)) showToast(label('找不到上游任务', 'Input task unavailable'));
      const revision = Number(attr('revision'));
      if (id && revision && state.board?.task_detail?.task_id === id) {
        const run = state.board.task_detail.runs_prompts.find(r => r.revision === revision) ??
          state.board.tasks.find(task => task.task_id === id)?.runs.find(r => r.revision === revision);
        if (!run) showToast(label('找不到指定修订，请核对当前版本。', 'Revision unavailable. Check the displayed version.'));
        else {
          state.selectedRunByTask.set(id, run.run_id);
          await poll();
        }
      }
      return;
    }
    case 'set-stream-filter':
      state.streamFilter = attr('stream-filter') || 'all';
      break;
    case 'toggle-focus-scope':
      if (!state.inlineFocusedOnly) state.initialFocusTaskId = state.selectedTaskId;
      state.inlineFocusedOnly = !state.inlineFocusedOnly;
      renderBoard();
      return poll();
    case 'refresh':
      state.lastUserScrollMs = 0;
      return poll();
    case 'fit': return stage?.fit();
    case 'zoom-in': return stage?.zoom(1.25);
    case 'zoom-out': return stage?.zoom(.8);
    case 'motion': return toggleMotion();
    case 'inspect-node':
      state.selectedNode = attr('node');
      if (state.flow_scope !== 'run') await setPrefs({ flow_scope: 'run' });
      break;
    case 'flow-node': {
      const node = stage?.node(attr('node'));
      if (!node) return;
      state.selectedNode = node.id;
      if (node.taskId) state.selectedTaskId = node.taskId;
      if (node.runId && node.taskId) state.selectedRunByTask.set(node.taskId, node.runId);
      else if (node.taskId) state.selectedRunByTask.delete(node.taskId);
      state.streamFilter = 'all';
      void setPrefs({ stage_mode: 'inspector' });
      await poll();
      if (state.selectedNode !== node.id) return;
      const el = Array.from(document.querySelectorAll<HTMLElement>('[data-event]')).find(el => el.dataset.event === node.id);
      (el ?? document.getElementById(node.kind === 'firewall' ? 'inspector-hero' : 'inspector-head'))?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    case 'select-task':
      state.selectedTaskId = id;
      state.selectedNode = '';
      void setPrefs({ stage_mode: 'inspector' });
      return poll();
    case 'back': return setPrefs({ stage_mode: 'tasks' });
    case 'select-run':
      state.selectedTaskId = id;
      state.selectedNode = '';
      state.selectedRunByTask.set(id, attr('run'));
      renderBoard();
      return poll();
    case 'jump-section': {
      const section = document.querySelector<HTMLDetailsElement>('[data-section-id="' + attr('section') + '"]');
      if (section?.tagName === 'DETAILS') section.open = true;
      section?.scrollIntoView({ block: 'start' });
      return;
    }
    case 'follow': state.followTail = !state.followTail; break;
    case 'envelope':
    case 'toggle-prompt-expand': {
      ev.preventDefault?.();
      const set = action === 'envelope' ? state.envelopes : state.promptExpanded;
      if (set.has(key)) set.delete(key); else set.add(key);
      const card = document.getElementById('inspector-prompt')?.querySelector<HTMLDetailsElement>('[data-disclosure]');
      if (card) card.open = true;
      break;
    }
    case 'open-file': return openWorkspaceFileOrCopy(attr('uri'), attr('uri-line'), attr('raw'));
    case 'copy-id':
    case 'copy-prompt': {
      ev.preventDefault?.();
      const detail = state.board?.task_detail;
      const text = action === 'copy-id' ? attr('copy') : state.envelopes.has(key) ? detail?.rendered_prompt : detail?.objective_full;
      if (text) {
        try { await navigator.clipboard.writeText(text); showToast(t('copied')); } catch { showToast(t('fileOpenFailed')); }
      }
      return;
    }
    case 'cancel-task':
      if (!id || state.cancelingTasks.has(id)) return;
      const guard = id + '/' + attr('target');
      if (state.confirmCancelTask !== guard) {
        state.confirmCancelTask = guard;
        setTimeout(() => { if (state.confirmCancelTask === guard) { state.confirmCancelTask = null; renderBoard(); } }, 3500);
        break;
      }
      state.confirmCancelTask = null;
      state.cancelingTasks.add(id);
      renderBoard();
      try {
        const result = await callTool('passbox_cancel', { task_id: id, expected_run_id: attr('target') || null });
        if (result.isError) throw Error();
        const data = JSON.parse(result.content?.[0]?.text || '{}');
        if (data.pending || data.confirmed_exited === false) showToast(label('已请求停止，等待进程退出', 'Stop requested. Waiting for exit.'));
        await poll();
      } catch { showToast(label('取消未确认，请刷新状态', 'Cancellation unconfirmed. Refresh status.')); }
      finally { state.cancelingTasks.delete(id); renderBoard(); }
      return;
    default: return;
  }
  renderBoard();
});

window.addEventListener('pointerdown', () => { state.pointerDown = true; });
const endPointer = () => { state.pointerDown = false; flushPending(); };
window.addEventListener('pointerup', endPointer);
window.addEventListener('pointercancel', endPointer);
let wide = window.innerWidth >= 760;
window.addEventListener('resize', () => {
  if (wide !== (window.innerWidth >= 760)) {
    wide = !wide;
    renderBoard();
  }
  if (state.selectedTaskId && !state.board?.task_detail && detailVisible()) void poll();
});
document.addEventListener('scroll', ev => {
  if (state.restoringScroll) return;
  const el = ev.target as HTMLElement;
  const key = el?.dataset?.scroll ?? el?.dataset?.activityRun;
  if (key) {
    state.scroll.set(key, el.scrollTop);
    if (key.startsWith('stream/') && el.scrollHeight - el.scrollTop - el.clientHeight > 24) state.followTail = false;
  }
  state.lastUserScrollMs = Date.now();
}, true);
document.addEventListener('toggle', notifyInlineHeight, true);
document.addEventListener('keydown', ev => {
  const el = ev.target as HTMLElement;
  if (['Enter', ' '].includes(ev.key) && ['select-task', 'flow-node'].includes(el.dataset?.action ?? '')) {
    ev.preventDefault();
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }
});
if (!document.documentElement.hasAttribute('data-theme') && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
  document.documentElement.setAttribute('data-theme', 'dark');
}
if (typeof ResizeObserver === 'function') new ResizeObserver(notifyInlineHeight).observe(document.getElementById('root')!);
void connect(ingest, () => { renderBoard(); void poll(); }, hostFocus).then(ready => {
  if (ready) { renderBoard(); void poll(); }
});
