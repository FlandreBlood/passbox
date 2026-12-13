import { label, purpose, reviewPhase, taskSignal } from './review.js';
import type { BoardTaskItem } from '../src/types.js';
import { state, t } from './state.js';
import { esc, bridgeBadgeInfo, formatClock, formatCompactNum, formatDuration, isTaskAttention, measuredTokenBadge, taskUsage } from './format.js';

export function renderTaskCard(task: BoardTaskItem, inline = false) {
  const isRunning = task.state === 'running';
  const isAttn = isTaskAttention(task);
  const selected = state.selectedTaskId === task.task_id;
  const usage = taskUsage(task);

  const dotCls = isRunning ? 'dot pulse' : isAttn ? 'dot warn' : task.runs.at(-1)?.verification_status === 'passed' ? 'dot ok' : 'dot';
  const cardCls =
    'task-card' +
    (isRunning ? ' is-running' : isAttn ? ' is-attention' : '') +
    (selected && !inline ? ' selected' : '') + (inline ? ' mini-run inline-task' : '');

  const signal = taskSignal(task);
  if (!inline) {
    const run = task.runs.at(-1);
    const revision = run?.revision ? 'r' + run.revision : isRunning ? '#' + run?.sequence : '—';
    const location = [task.workspace_name, task.goal_id].filter(Boolean).join(' / ');
    const context = run?.inputs?.find(i => i.relation === 'reviews') ?? run?.inputs?.[0];
    const total = usage?.input_tokens != null && usage.output_tokens != null ? formatCompactNum(usage.input_tokens + usage.output_tokens) : '—';
    const detail = context ? (run?.handoff ? reviewPhase(run.handoff.phase) + ' ' : context.relation === 'reviews' ? label('审查 ', 'Reviews ') : label('依赖 ', 'Input ')) +
      (context.revision ? 'r' + context.revision : '?') + (context.latest_revision && context.latest_revision !== context.revision ? ' → r' + context.latest_revision : '') :
      (isRunning ? task.executor.last_event : task.executor.resolved_model);
    return '<article tabindex="0" aria-current="' + selected + '" data-action="select-task" data-task="' + esc(task.task_id) + '" class="' + cardCls +
      '" data-task-card="' + esc(task.task_id) + '"><div class="card-label"><b>' + esc(purpose(task)) + '</b><span class="mono">' + esc(revision) +
      '</span><span class="chip ' + signal.cls + '">' + (isRunning ? '<span class="dot pulse"></span>' : '') + esc(signal.text) + '</span></div>' +
      '<div class="card-title" title="' + esc(task.title || task.objective) + '">' + esc(task.title || task.objective) + '</div>' +
      '<div class="card-meta"><span>' + esc(location) + '</span><span>' + esc(detail) + '</span></div>' +
      '<div class="card-tools"><button type="button" class="chip mono clickable" data-action="copy-id" data-copy="' + esc(task.task_id) + '">' + esc(task.task_id) + '</button>' +
      '<span class="mono">' + esc(formatDuration(task.executor.duration_ms)) + ' · ' + total + ' tok' + (task.usage_incomplete ? '*' : '') + '</span>' +
      (usage ? '<span class="sr-only">' + measuredTokenBadge(usage) + '</span>' : '') + '</div></article>';
  }
  const lt = task.ledger_totals || { files_changed: 0, insertions: 0, deletions: 0 };
  const diffHtml =
    lt.files_changed > 0 || lt.insertions > 0 || lt.deletions > 0
      ? '<span class="diff-stat"><span class="ins">+' +
        lt.insertions +
        '</span><span class="del">-' +
        lt.deletions +
        '</span></span>'
      : '<span class="chip neutral">' + esc(t('readOnlyZeroDiff')) + '</span>';

  const coord = task.coordinator;
  const bridge = bridgeBadgeInfo(coord);
  const coordModelHtml = coord.model
    ? '<span class="model-label" title="' + esc(coord.agent + ' · ' + coord.model) + '">' + esc(coord.model) + '</span>'
    : '<span class="model-label unrecorded">' + esc(coord.agent) + ' · ' + esc(t('modelUnrecorded')) + '</span>';

  const exec = task.executor;
  const codexModelText =
    (exec.resolved_model || t('cliDefault')) +
    (exec.reasoning_effort ? ' · ' + exec.reasoning_effort : '');
  const execBadgeCls = signal.cls;
  const execBadgeText = signal.text;

  const liveMs =
    isRunning && exec.started_at
      ? Math.max(0, Date.now() - Date.parse(exec.started_at))
      : exec.duration_ms;

  return (
    '<article class="' + cardCls +
    '" data-task-card="' +
    esc(task.task_id) +
    '">' +
    '<div class="card-head">' +
    '<div class="head-left">' +
    '<div class="head-dot-wrap"><span class="' + dotCls + '"></span></div>' +
    '<div class="task-objective" title="' + esc(task.title || task.objective) + '">' +
    esc(task.title || task.objective) +
    '</div></div>' +
    '<div class="head-right">' +
    diffHtml + (task.role ? '<span class="role-tag task-role" title="' + esc(task.role) + '">' + esc(task.role) + '</span>' : '') +
    '</div></div>' +
    '<div class="agent-lanes">' +
    '<div class="agent-row">' +
    '<div class="role-cell">' +
    '<span class="role-tag coord">' + esc(t('coordRole')) + '</span>' +
    coordModelHtml +
    '</div>' +
    '<div class="status-cell"><span class="chip ' + bridge.cls + '">' + esc(bridge.text) + '</span></div>' +
    '<div class="right-cell"><span class="timer">' + esc(formatClock(coord.last_action_at)) + '</span></div>' +
    '</div>' +
    '<div class="agent-row">' +
    '<div class="role-cell">' +
    '<span class="role-tag exec">↓ ' + esc(t('execRole')) + '</span>' +
    '<span class="model-label mono" title="' + esc(codexModelText) + '">' + esc(codexModelText) + '</span>' +
    '</div>' +
    '<div class="status-cell"><span class="chip ' + execBadgeCls + '">' + esc(execBadgeText) + '</span></div>' +
    '<div class="right-cell"><span class="timer' + (isRunning ? ' live' : '') + '" data-live-started="' +
    esc(isRunning && exec.started_at ? exec.started_at : '') + '">' + esc(formatDuration(liveMs)) + '</span></div>' +
    '</div>' +
    '</div>' +
    (isRunning && exec.last_event
      ? '<div class="card-ticker" title="' + esc(exec.last_event) + '">▸ ' + esc(exec.last_event) + '</div>'
      : '') +
    '<div class="card-foot">' +
    '<span class="card-foot-meta"><span title="' + esc(task.execution_workspace || task.workspace) + '">' + esc(task.workspace_name) + '</span><span>·</span><span>' +
    esc(task.workspace_mode === 'worktree' ? t('wsWorktree') : t('wsSnapshot')) + '</span><span>·</span><span class="mono">rev-' +
    esc(task.current_revision) + '</span></span>' +
    (task.parent_task_id ? '<span class="mono lineage-ref" title="' + esc(t('parentTask')) + '">↳ ' + esc(task.parent_task_id) + '</span>' : '') +
    (usage ? measuredTokenBadge(usage) : '<span class="mono" title="' + esc(t('tokUnavailable')) + '">— tok</span>') +
    '<button type="button" class="chip mono clickable" data-action="copy-id" data-copy="' + esc(task.task_id) + '">' + esc(task.task_id) + '</button>' +
    '</div>' +
    '</article>'
  );
}
