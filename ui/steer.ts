import type { BoardTaskItem } from '../src/types.js';
import { callTool } from './bridge.js';
import { label } from './review.js';
import { esc } from './format.js';
import { state, t } from './state.js';

type Draft = { instruction: string; reset: boolean };
const drafts = new Map<string, Draft>();
const feedback = new Map<string, 'steerSending' | 'steerStarted' | 'steerQueued' | 'steerFailed'>();
let owner: string | null = null;
const instruction = () => document.getElementById('steer-instruction') as HTMLTextAreaElement;
const reset = () => document.getElementById('steer-reset') as HTMLInputElement;
const draft = (): Draft => ({ instruction: instruction().value, reset: reset().checked });
const compare = () => document.getElementById('steer-compare') as HTMLInputElement;
let comparison: { task: string; revision: number; guidance: string } | undefined;

function comparisonSource(task: BoardTaskItem | undefined) {
  const r = task?.runs.at(-1);
  const h = r?.handoff;
  if (!task || task.intent !== 'review' || task.state !== 'idle' || task.queue_blocked_reason || task.queued_steers_count ||
      !r || !r.thread_id || !r.revision || r.revision !== task.current_revision || r.execution_status !== 'succeeded' ||
      !['completed', 'partial'].includes(r.reported_status) || r.evidence_incomplete || r.execution_delta_totals?.files_changed ||
      h?.phase !== 'independent' || h.delivery !== 'withheld' ||
      (state.selectedRunByTask.get(task.task_id) ?? r.run_id) !== r.run_id) return;
  const counts = r.review_counts;
  const hasReport = counts ? counts.findings || counts.coverage || counts.limitations :
    r.review?.findings.length || r.review?.coverage.length || r.review?.limitations.length;
  if (!hasReport) return;
  return h;
}

function clearComparison() {
  if (comparison && instruction().value === comparison.guidance) instruction().value = '';
  comparison = undefined;
  compare().checked = false;
}

export function toggleComparison() {
  const task = state.board?.tasks.find(t => t.task_id === owner);
  if (task && compare().checked && comparisonSource(task)) {
    const guidance = label('请逐项对照上游报告与独立查证结果，给出证据、分歧和未覆盖项。',
      'Compare the source report with the independent check item by item. Cite evidence, disagreements and gaps.');
    comparison = { task: task.task_id, revision: task.current_revision, guidance };
    if (!instruction().value.trim()) instruction().value = guidance;
  } else clearComparison();
  syncSteer(owner);
}

export function releaseSteer() {
  if (owner) {
    clearComparison();
    drafts.set(owner, draft());
  }
  owner = null;
}

export function syncSteer(taskId: string | null) {
  const form = document.getElementById('steer-form');
  if (!form) return;
  if (taskId !== owner) {
    releaseSteer();
    owner = taskId;
    const saved = taskId && drafts.get(taskId);
    instruction().value = saved ? saved.instruction : '';
    reset().checked = saved ? saved.reset : false;
  }
  form.hidden = !owner;
  const task = state.board?.tasks.find(item => item.task_id === owner);
  const source = comparisonSource(task);
  if (comparison && (!source || comparison.task !== owner || comparison.revision !== task?.current_revision)) clearComparison();
  document.getElementById('compare-option')!.hidden = !source;
  document.getElementById('compare-label')!.textContent = source ? label('对照复核上游报告', 'Compare source report') +
    ` r${source.revision} · ` + label('提交将启动新一轮 Codex 调用', 'Submitting starts another Codex run') : '';
  const latest = task?.runs.at(-1);
  const phase = latest?.handoff?.phase ?? latest?.inputs?.find(i => i.relation === 'reviews')?.review_phase;
  reset().disabled = phase === 'independent' || phase === 'compare';
  if (reset().disabled) reset().checked = false;
  const count = task?.queued_steers_count ?? task?.coordinator.queued_steers_count ?? 0;
  const previews = task?.queued_steers ?? [];
  const queue = document.getElementById('steer-queue')!;
  const queueHtml = '<div class="queue-count"><span>' + esc(t('steerQueue')) + '</span><b class="mono">' + count + '</b></div>' +
    (previews.length ? '<ol>' + previews.map(item => '<li><span class="chip">' +
      esc(t(item.reset_context ? 'resetContext' : 'queueReady')) + '</span><span dir="auto">' +
      esc(item.instruction_preview) + (item.truncated ? '…' : '') + '</span></li>').join('') + '</ol>' : '') +
    (count > previews.length ? '<div class="queue-more">' + esc(t('queueMore')) + ' +' + (count - previews.length) + '</div>' : '');
  if (queue.innerHTML !== queueHtml) queue.innerHTML = queueHtml;
  const result = owner && feedback.get(owner);
  const historical = task && state.selectedRunByTask.has(task.task_id) && state.selectedRunByTask.get(task.task_id) !== task.runs.at(-1)?.run_id;
  document.getElementById('steer-feedback')!.textContent = task?.queue_blocked_reason ? label('请先处理暂停的队列', 'Resolve held queue first') :
    result ? t(result) : historical ? label('引导作用于最新工作区，当前查看的是历史轮次', 'Steering applies to the latest workspace') : '';
  const send = document.getElementById('steer-send') as HTMLButtonElement;
  send.textContent = comparison ? label('启动对照复核', 'Start comparison') : t('sendSteer');
  send.disabled = !!task?.queue_blocked_reason || !state.connected || result === 'steerSending' || (phase === 'compare' && task?.state === 'running');
  compare().disabled = result === 'steerSending';
}

export async function submitSteer(refresh: () => Promise<void>) {
  const id = owner;
  const task = state.board?.tasks.find(t => t.task_id === id);
  if (!id || !task || id !== state.selectedTaskId || task.queue_blocked_reason || !state.connected || feedback.get(id) === 'steerSending') return;
  const source = comparison && comparisonSource(task);
  if (comparison && (!source || comparison.task !== id || comparison.revision !== task.current_revision)) {
    feedback.set(id, 'steerFailed');
    syncSteer(id);
    return;
  }
  const submitted = draft();
  if (!submitted.instruction.trim()) { instruction().focus(); return; }
  feedback.set(id, 'steerSending');
  syncSteer(owner);
  try {
    const result = await callTool('passbox_steer', {
      task_id: id, instruction: submitted.instruction.trim(), reset_context: source ? false : submitted.reset,
      ...(source && { expected_revision: task.current_revision, inputs: [{ relation: 'reviews',
        task_id: source.source_task_id, revision: source.revision, review_phase: 'compare' }] }),
    });
    const action = JSON.parse(result.content?.[0]?.text ?? '{}').action;
    if (result.isError || (action !== 'queued' && action !== 'started')) throw new Error('Steer failed');
    feedback.set(id, action === 'queued' ? 'steerQueued' : 'steerStarted');
    const current = owner === id ? draft() : drafts.get(id);
    if (current?.instruction === submitted.instruction && current.reset === submitted.reset) {
      drafts.delete(id);
      if (owner === id) { instruction().value = ''; reset().checked = false; }
    }
    if (source && owner === id) clearComparison();
    if (action === 'started') state.selectedRunByTask.delete(id);
    await refresh();
  } catch {
    feedback.set(id, 'steerFailed');
  } finally { syncSteer(owner); }
}
