import { callTool } from './bridge.js';
import { esc } from './format.js';
import { state, t } from './state.js';

type Draft = { instruction: string; reset: boolean };
const drafts = new Map<string, Draft>();
const feedback = new Map<string, 'steerSending' | 'steerStarted' | 'steerQueued' | 'steerFailed'>();
let owner: string | null = null;
const instruction = () => document.getElementById('steer-instruction') as HTMLTextAreaElement;
const reset = () => document.getElementById('steer-reset') as HTMLInputElement;
const draft = (): Draft => ({ instruction: instruction().value, reset: reset().checked });

export function releaseSteer() {
  if (owner) drafts.set(owner, draft());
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
  document.getElementById('steer-feedback')!.textContent = result ? t(result) : '';
  (document.getElementById('steer-send') as HTMLButtonElement).disabled = !state.connected || result === 'steerSending';
}

export async function submitSteer(refresh: () => Promise<void>) {
  const id = owner;
  if (!id || !state.connected || feedback.get(id) === 'steerSending') return;
  const submitted = draft();
  if (!submitted.instruction.trim()) { instruction().focus(); return; }
  feedback.set(id, 'steerSending');
  syncSteer(owner);
  try {
    const result = await callTool('passbox_steer', {
      task_id: id, instruction: submitted.instruction.trim(), reset_context: submitted.reset,
    });
    const action = JSON.parse(result.content?.[0]?.text ?? '{}').action;
    if (result.isError || (action !== 'queued' && action !== 'started')) throw new Error('Steer failed');
    feedback.set(id, action === 'queued' ? 'steerQueued' : 'steerStarted');
    const current = owner === id ? draft() : drafts.get(id);
    if (current?.instruction === submitted.instruction && current.reset === submitted.reset) {
      drafts.delete(id);
      if (owner === id) { instruction().value = ''; reset().checked = false; }
    }
    if (action === 'started') state.selectedRunByTask.delete(id);
    await refresh();
  } catch {
    feedback.set(id, 'steerFailed');
  } finally { syncSteer(owner); }
}
