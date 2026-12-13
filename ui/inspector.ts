import { renderHandoff, renderEvidence, purpose, artifactButton, label, verificationNote, reportSummary, reviewPhase, UI_VERSION } from './review.js';
import type { Assessment, ClaimItem, BoardFileLink, BoardRevisionDetail, BoardTaskDetail, BoardTaskItem, LiveEntry } from '../src/types.js';
import { state, t } from './state.js';
import { agentNodeId, eventNodeId } from './flow-graph.js';
import { esc, formatMeasuredUsage, exitBadgeClass, execStatusBadge, reportedStatusBadge, verifyStatusBadge, modelSourceLabel, modeLabel, phaseLabel, renderLabeledPhaseTrack, formatClock, formatCompactNum, formatDuration, estimatedTokenBadge, measuredTokenBadge } from './format.js';
import { renderMarkdown } from './markdown.js';

function renderFileReference(cssClass: string, display: string, raw: string, link: BoardFileLink | null) {
  if (!link || !link.uri) return '<span class="' + cssClass + '">' + esc(display) + '</span>';
  return '<button type="button" class="' + cssClass + '" data-action="open-file" data-uri="' +
    esc(link.uri) + '" data-uri-line="' + esc(link.uri_with_line) + '" data-raw="' + esc(raw) +
    '">' + esc(display) + '</button>';
}

function renderClaimEvidence(item: ClaimItem & { evidence_link?: BoardFileLink | null }) {
  const text = item.evidence;
  if (!text) return '';
  if (!item.evidence_links?.length) return renderFileReference('claim-ev', text, text, item.evidence_link ?? null);
  let cursor = 0;
  let html = '';
  for (const { start, end, link } of item.evidence_links) {
    if (start < cursor || end <= start || end > text.length) continue;
    const reference = text.slice(start, end);
    html += esc(text.slice(cursor, start)) + renderFileReference('claim-ev', reference, reference, link);
    cursor = end;
  }
  return `<div class="claim-ev">${html}${esc(text.slice(cursor))}</div>`;
}

function renderVerdict(item: Assessment) {
  const verdict = {
    contradicted: label('与证据矛盾', 'Contradicted'), partial: label('部分支持', 'Partial support'),
    insufficient: label('证据不足', 'Insufficient evidence'), supported: label('支持', 'Supported'),
  }[item.verdict];
  return `<span class="chip ${item.verdict === 'supported' ? 'neutral' : 'warn'}">${esc(item.target)} · ${esc(verdict)}</span>`;
}

function renderActivities(taskId: string, run: BoardRevisionDetail, defaultOpen: boolean) {
  const items = run.activities || [];
  const omitted = run.activities_omitted_count || 0;
  if (!items.length && !omitted) return '';
  const kinds = t('activityKinds');
  const statuses = t('activityStatuses');
  const badgeClasses = { started: 'info', completed: 'ok', failed: 'err', declined: 'warn', canceled: 'warn', info: 'neutral' };
  const discKey = taskId + '/' + run.run_id + '/activities';
  const isOpen = state.disclosure.has(discKey) ? state.disclosure.get(discKey) : defaultOpen;
  return '<details' + (isOpen ? ' open' : '') + ' class="detail-section" data-section-id="activities" data-disclosure="' + esc(discKey) + '">' +
    '<summary class="sec-title" style="margin-bottom:0"><span><span class="disclosure-arrow" aria-hidden="true">▸</span> ' + esc(t('secActivities')) + '</span><span class="section-counts">' +
    estimatedTokenBadge(items.map(item => [formatClock(item.at), kinds[item.kind],
      item.kind === 'phase' ? phaseLabel(item.label) : item.label, statuses[item.status]].join(' ')).join('\n')) +
    '<span class="mono chip neutral">' + items.length + '</span></span></summary>' +
    (omitted ? '<div class="activity-omitted">' + esc(t('omittedActivities')(omitted)) + '</div>' : '') +
    '<div class="activity-list" data-activity-run="' + esc(taskId + '/' + run.run_id) + '">' +
    items.map((item) => '<div class="activity-row">' +
      '<time class="mono activity-time" datetime="' + esc(item.at) + '">' + esc(formatClock(item.at)) + '</time>' +
      '<span class="activity-kind">' + esc(kinds[item.kind]) + '</span>' +
      '<span class="activity-label">' + esc(item.kind === 'phase' ? phaseLabel(item.label) : item.label) + '</span>' +
      '<span class="chip ' + esc(badgeClasses[item.status]) + '">' + esc(statuses[item.status]) + '</span></div>'
    ).join('') + '</div></details>';
}

function matchesStreamFilter(entry: LiveEntry, filter: string) {
  if (filter === 'all') return true;
  if (filter === 'command') return entry.kind === 'command_execution' || entry.kind === 'verify';
  if (filter === 'reasoning') return entry.kind === 'reasoning' || entry.kind === 'agent_message';
  if (filter === 'file') return entry.kind === 'file_change';
  if (filter === 'tool') return entry.kind === 'mcp_tool_call' || entry.kind === 'collab_tool_call' || entry.kind === 'web_search';
  if (filter === 'error') return entry.kind === 'error' || entry.status === 'failed' || entry.status === 'declined';
  return true;
}

function renderPromptCard(task: BoardTaskItem, detail: BoardTaskDetail | null, run: BoardRevisionDetail) {
  if (!detail || detail.selected_run_id !== run.run_id) {
    return '<div class="detail-section" data-section-id="prompt">' +
      '<div class="sec-title"><span>' + esc(t('prompt')) + ' ' + estimatedTokenBadge(task.objective) + '</span><small>' + esc(t('waiting')) + '</small></div>' +
      '<div class="prompt-body">' + renderMarkdown(task.objective) + '</div></div>';
  }
  const key = detail.task_id + '/' + run.run_id;
  const attr = esc(key);
  const discKey = key + '/prompt';
  const isOpen = state.disclosure.has(discKey) ? state.disclosure.get(discKey) : true;
  const isExpanded = state.promptExpanded.has(key);
  const envelope = state.envelopes.has(key);
  const prompt = detail.runs_prompts.find(p => p.run_id === run.run_id);
  const cut = (truncated?: boolean) => truncated ? ' <small>… ' + esc(t('truncated')) + '</small>' : '';
  const source = envelope ? detail.rendered_prompt : detail.objective_full;
  const blocks = [{
    label: t(envelope ? 'envelope' : 'objective'), text: source, body: renderMarkdown(source),
    truncated: envelope ? detail.rendered_prompt_truncated : detail.objective_truncated,
  }];
  if (!envelope) {
    const fields = Object.entries(detail.contract_summary || {}).flatMap(([name, value]) => {
      if (value == null) return [];
      const text = (Array.isArray(value) ? value : [value]).map(v => {
        if (typeof v === 'string') return v;
        if ('argv' in v) return JSON.stringify(v.argv) + (v.cwd_rel ? ' · ' + v.cwd_rel : '') +
          (v.timeout_seconds ? ' · ' + v.timeout_seconds + 's' : '');
        return [v.claim, v.evidence].filter(Boolean).join(' · ');
      }).join('\n');
      const label = t('contractKeys')[name as keyof BoardTaskDetail['contract_summary']];
      return text ? [{ label, text }] : [];
    });
    if (fields.length || detail.contract_truncated) {
      blocks.push({ label: t('contract'), text: fields.map(f => f.label + '\n' + f.text).join('\n'),
        body: fields.map(f => '<div>' + esc(f.label) + '<pre>' + esc(f.text) + '</pre></div>').join(''),
        truncated: Boolean(detail.contract_truncated) });
    }
    if (prompt && prompt.mode !== 'initial') {
      blocks.push({ label: t('guidance'), text: prompt.instruction_full,
        body: renderMarkdown(prompt.instruction_full), truncated: prompt.instruction_truncated });
    }
  }
  const cardText = blocks.map(b => b.text).join('\n\n');

  return '<details' + (isOpen ? ' open' : '') + ' class="detail-section" data-section-id="prompt" data-disclosure="' + attr + '/prompt">' +
    '<summary class="prompt-summary">' +
    '<span><span class="disclosure-arrow" aria-hidden="true">▸</span> ' + esc(t('prompt')) + ' <span class="chip mono neutral">' +
    formatCompactNum(cardText.length) + 'c</span> ' + estimatedTokenBadge(cardText) + '</span>' +
    '<span class="prompt-controls">' +
    '<button type="button" class="icon-btn" data-action="toggle-prompt-expand" data-key="' + attr + '">' +
    esc(t(isExpanded ? 'collapseFull' : 'expandFull')) + '</button>' +
    '<button type="button" class="icon-btn" data-action="envelope" data-key="' + attr + '">' +
    esc(t(envelope ? 'objective' : 'envelope')) + '</button>' +
    '<button type="button" class="icon-btn" data-action="copy-prompt" data-key="' + attr + '">' +
    esc(t('copy')) + '</button></span></summary>' +
    '<div class="prompt-body' + (isExpanded ? ' is-expanded' : '') + '" data-scroll="prompt/' + attr + (envelope ? '/raw' : '') + '">' +
    blocks.map(b => '<div><strong>' + esc(b.label) + '</strong> ' + estimatedTokenBadge(b.text) +
      b.body + cut(b.truncated) + '</div>').join('') +
    '</div></details>';
}

function renderLiveStreamCard(detail: BoardTaskDetail | null, run: BoardRevisionDetail) {
  if (!detail || detail.selected_run_id !== run.run_id) {
    return '<div class="detail-section"><small>' + esc(t('waiting')) + '</small></div>';
  }
  const live = detail.selected_run_live;
  if (!live) return '';
  const key = detail.task_id + '/' + run.run_id;
  const attr = esc(key);
  const cut = (truncated?: boolean) => truncated ? ' <small>… ' + esc(t('truncated')) + '</small>' : '';

  const filters = [
    ['all', t('streamAll')],
    ['command', t('streamCmd')],
    ['reasoning', t('streamReason')],
    ['file', t('streamFile')],
    ['tool', t('streamTool')],
    ['error', t('streamErr')],
  ];
  const filterCounts: Record<string, number> = {};
  for (const [fk] of filters) {
    filterCounts[fk] = fk === 'all' ? live.entries.length : live.entries.filter(e => matchesStreamFilter(e, fk)).length;
  }
  const filterHtml = '<div class="stream-filters">' + filters.map(([fk, label]) => {
    const cnt = filterCounts[fk];
    if (fk !== 'all' && cnt === 0) return '';
    return '<button type="button" class="filter-tab' + (state.streamFilter === fk ? ' active' : '') +
      '" data-action="set-stream-filter" data-stream-filter="' + fk + '">' +
      esc(label) + '<span class="count-num">' + cnt + '</span></button>';
  }).join('') + '</div>';

  const visibleEntries = live.entries.filter(e => matchesStreamFilter(e, state.streamFilter));
  const streamRows = visibleEntries.map(e => {
    const id = esc(key + '/' + e.key);
    const body = ([['args', e.arguments], ['result', e.result], ['output', e.aggregated_output], ['error', e.error]] as const)
      .filter(([, value]) => value).map(([label, value]) =>
        '<details data-disclosure="' + id + '/' + label + '"><summary>' +
        esc(label === 'error' ? t('eventKinds').error : t(label)) + '</summary><pre>' + esc(value) + '</pre></details>').join('');
    const files = (e.files || []).map(f => '<div>' +
      renderFileReference('file-path', f.path, f.path, f.file_link) + '</div>').join('');
    const report = e.report;
    const counts = e.report_counts;
    const claims = report ? ([[t('secBlockers'), report.blockers, counts?.blockers], [t('secCounter'), report.counter_evidence, counts?.counter_evidence]] as const)
      .map(([label, list, total]) => '<div style="margin-top:4px;font-size:11px;font-weight:600">' + esc(label) + ' (' + list.length + (total && total > list.length ? ' / ' + total : '') + ')</div>' +
        list.map(c => '<pre>' + esc([c.claim, c.evidence].filter(Boolean).join(' · ')) + '</pre>').join('')).join('') : '';
    const statusCls = e.status === 'completed' ? 'ok' : e.status === 'failed' ? 'err' :
      e.status === 'running' ? 'info' : (e.status === 'declined' || e.status === 'canceled') ? 'warn' : 'neutral';
    const content = report
      ? '<div><strong>' + esc(t('fwReportTitle') + ' · ' + reportedStatusBadge(report.status).text) + '</strong></div>' +
        (counts ? `<div class="delivery-row">${esc(reportSummary(counts))}<button class="link" data-action="jump-section" data-section="claims">${label('查看审查详情', 'Review details')} ↑</button></div>` : '') + claims
      : e.kind === 'reasoning' || e.kind === 'agent_message'
        ? '<div class="stream-prose">' + esc(e.text) + '</div>'
        : e.kind === 'command_execution' || e.kind === 'verify'
          ? '<pre>$ ' + esc(e.text) + '</pre>'
          : '<div class="stream-prose mono">' + esc(e.kind === 'phase' ? phaseLabel(e.text) : e.text) + '</div>';

    const nodeId = eventNodeId(detail.task_id, run.run_id, e.key);
    const kinds: Record<string, string> = t('eventKinds');
    const selectable = ['command_execution', 'mcp_tool_call', 'web_search', 'file_change', 'verify'].includes(e.kind);
    const kindLabel = esc(kinds[e.kind] || e.kind);
    const message = report ? [report.status, ...report.blockers.concat(report.counter_evidence)
      .map(c => [c.claim, c.evidence].filter(Boolean).join(' · '))].join('\n') : e.text;
    const tokens = e.usage ? measuredTokenBadge(e.usage, t(e.kind === 'turn' && e.status === 'completed' ? 'tokTurnSnapshot' : 'tokMeasured')) : estimatedTokenBadge(
      [message, e.arguments, e.result, e.aggregated_output, e.error, ...(e.files || []).map(f => f.path)]
        .filter(Boolean).join('\n'));
    return '<div data-event="' + esc(nodeId) + '" class="stream-row kind-' + esc(e.kind) + (state.selectedNode === nodeId ? ' selected' : '') + '"><div class="stream-meta"><time class="mono">' +
      esc(formatClock(e.at)) + '</time>' + (selectable ? '<button data-action="inspect-node" data-node="' + esc(nodeId) + '">' + kindLabel + '</button>' : '<b>' + kindLabel + '</b>') + '<span class="chip ' + statusCls + '">' +
      esc(e.status === 'running' ? t('execRunning') : t('activityStatuses')[e.status] || e.status) + '</span>' +
      (e.duration_ms != null ? '<span class="mono">' + esc(formatDuration(e.duration_ms)) + '</span>' : '') +
      (e.exit_code != null ? '<span class="chip mono ' + (e.exit_code === 0 ? 'ok' : 'err') + '">exit=' + esc(e.exit_code) + '</span>' : '') +
      tokens + '</div>' + content + body + files + cut(e.truncated) + '</div>';
  }).join('');

  const agents = (live.subagents ?? []).map(agent => {
    const id = agentNodeId(detail.task_id, run.run_id, agent.id);
    const name = agent.name ?? agent.id;
    const summary = [agent.role, agent.status, agent.tool, agent.summary].filter(Boolean).join(' · ');
    return '<button class="agent-row' + (state.selectedNode === id ? ' selected' : '') + '" data-event="' + esc(id) +
      '" data-action="inspect-node" data-node="' + esc(id) + '"><b>' + esc(name) + '</b> · ' +
      esc(summary) + ' ' + estimatedTokenBadge(name + ' · ' + summary) + '</button>';
  }).join('');
  return '<section class="detail-section" data-section-id="stream"><div class="stream-heading">' +
    '<span style="font-size:11.5px;font-weight:650;color:var(--pb-fg-2)">' + esc(t('stream')) +
    ' <span class="chip mono neutral">' + live.entries.length + '</span></span>' +
    '<button type="button" class="icon-btn" data-action="follow" aria-pressed="' + state.followTail + '">' +
    (state.followTail ? '✓ ' : '') + esc(t('follow')) + '</button></div>' +
    (agents ? '<div class="agent-reports"><b>' + esc(t('agents')) + '</b>' + agents + '</div>' : '') + filterHtml +
    (live.omitted_count ? '<div class="activity-omitted">' + esc(t('omittedActivities')(live.omitted_count)) + '</div>' : cut(live.truncated)) +
    '<div class="stream-list" data-scroll="stream/' + attr + '">' +
    (streamRows || '<div style="padding:10px;color:var(--pb-fg-muted);font-size:11.5px">' + esc(t('streamEmptyFiltered')) + '</div>') +
    (live.stderr_tail ? '<details data-disclosure="' + attr + '/stderr"><summary>stderr' +
      ' ' + estimatedTokenBadge(live.stderr_tail) + cut(live.stderr_truncated) + '</summary><pre>' + esc(live.stderr_tail) + '</pre></details>' : '') +
    '</div></section>';
}

export function renderInspector(task: BoardTaskItem) {
  const isRunning = task.state === 'running';
  const target = isRunning ? task.executor.run_id : null;
  const isConfirmingCancel = state.confirmCancelTask === task.task_id + '/' + (target || '');
  const isCanceling = state.cancelingTasks.has(task.task_id);
  const cancelBtnHtml = isRunning || task.queue_blocked_reason
    ? '<button type="button" class="danger-btn" data-action="cancel-task" data-task="' +
      esc(task.task_id) + '" data-target="' + esc(target) + '">' +
      esc(isCanceling ? t('canceling') : isConfirmingCancel ? t('cancelConfirm') : !isRunning ? label('清空队列', 'Clear queue') : t('cancelBtn')) +
      '</button>'
    : '';

  let revTabsHtml = '';
  let jumpBarHtml = '';
  const coord = task.coordinator;
  const exec = task.executor;
  let run: BoardRevisionDetail | undefined;
  let usage = task.usage;
  let duration = exec.duration_ms;
  const parts = { head: '', hero: '', prompt: '', stream: '', findings: '', activities: '' };
  if (Array.isArray(task.runs) && task.runs.length > 0) {
    const selectedRunId =
      state.selectedRunByTask.get(task.task_id) || task.runs[task.runs.length - 1].run_id;
    const activeDetail = task.runs.find((r) => r.run_id === selectedRunId);
    if (!activeDetail) {
      parts.head = `<div class="inspector-empty">${esc(t('waiting'))}</div>`;
      return parts;
    }

    const detail = state.board?.task_detail?.task_id === task.task_id ? state.board.task_detail : null;
    const rounds = detail?.runs_prompts.length
      ? detail.runs_prompts.map(p => task.runs.find(r => r.run_id === p.run_id) || p)
      : task.runs;
    revTabsHtml = '<div class="rev-selector">' + rounds.map((r) => {
      const rActive = r.run_id === activeDetail.run_id;
      const status = 'execution_status' in r ? r.execution_status : null;
      const rDot = status === 'running' ? 'pulse' : status === 'succeeded' ? 'ok' : !status || status === 'canceled' ? '' : 'err';
      const rTitle = 'revision' in r && r.revision != null ? 'rev-' + r.revision + ' · ' + r.run_id : r.run_id;
      return '<button type="button" class="rev-pill' + (rActive ? ' active' : '') +
         '" aria-pressed="' + rActive + '" title="' + esc(rTitle) + '" data-action="select-run" data-task="' + esc(task.task_id) + '" data-run="' + esc(r.run_id) + '">' +
        '<span class="dot ' + rDot + '"></span>' +
        '<span class="mono">' + esc('revision' in r && r.revision ? 'r' + r.revision : '#' + r.sequence) + '</span>' +
        '<span style="opacity:0.75">(' + esc('handoff' in r && r.handoff ? reviewPhase(r.handoff.phase) : modeLabel(r.mode)) + ')</span></button>';
    }).join('') + '</div>';

    const exB = execStatusBadge(activeDetail.execution_status);
    const rpB = reportedStatusBadge(activeDetail.reported_status);
    const vrB = verifyStatusBadge(activeDetail.verification_status);
    const rExitText = state.lang === 'zh' ? activeDetail.exit_reason.label_zh : activeDetail.exit_reason.label_en;
    const rExitCls = exitBadgeClass(activeDetail.exit_reason.code);
    const rRoundDur = activeDetail.execution_status === 'running' && activeDetail.started_at
      ? Math.max(0, Date.now() - Date.parse(activeDetail.started_at))
      : activeDetail.duration_ms;

    run = activeDetail;
    duration = rRoundDur;
    usage = run.usage ?? undefined;
    const counts = run.review_counts ?? (run.review && {
      findings: run.review.findings.length, coverage: run.review.coverage.length, limitations: run.review.limitations.length,
      blockers: run.unverified_blockers.length, counter_evidence: run.unverified_counter_evidence.length,
    });
    const heroHtml = '<div class="hero-band">' +
      renderLabeledPhaseTrack(activeDetail.execution_status === 'running' ? task.executor.phase : 'completed', activeDetail.execution_status === 'running') +
      '<div class="firewall-grid">' +
      '<div class="fw-box tone-' + exB.cls + '">' +
      '<div class="fw-label"><span>' + esc(t('fwExecTitle')) + '</span><span class="mono">' + esc(formatDuration(rRoundDur)) + '</span></div>' +
      '<div class="fw-value"><span class="chip ' + exB.cls + '">' + esc(exB.text) + '</span>' +
      '<span class="chip ' + rExitCls + '">' + esc(rExitText) + '</span></div>' +
      '<div class="fw-sub">' + (activeDetail.execution_status === 'running' && run.timeout_ms ?
        label('剩余 ', 'Remaining ') + formatDuration(run.timeout_ms - (rRoundDur ?? 0)) :
        label('退出码 ', 'Exit code ') + esc(activeDetail.exit_code ?? '—')) + '</div></div>' +
      '<div class="fw-box tone-' + rpB.cls + '">' +
      '<div class="fw-label"><span>' + esc(t('fwReportTitle')) + '</span></div>' +
      '<div class="fw-value"><span class="chip ' + rpB.cls + '">' + esc(rpB.text) + '</span></div>' +
      '<div class="fw-sub">' + (counts ? esc(reportSummary(counts)) :
        ['missing', 'invalid'].includes(run.reported_status) ? label('无可用报告', 'Report unavailable') :
        label('阻碍 ', 'Blockers ') + run.unverified_blockers.length + label(' · 反证 ', ' · Counterevidence ') + run.unverified_counter_evidence.length) + '</div></div>' +
      '<div class="fw-box tone-' + vrB.cls + '">' +
      '<div class="fw-label"><span>' + esc(t('fwVerifyTitle')) + '</span></div>' +
      '<div class="fw-value"><span class="chip ' + vrB.cls + '">' + esc(vrB.text) + '</span></div>' +
      '<div class="fw-sub">' + verificationNote(activeDetail) + '</div></div>' +
      '</div>' +
      '</div>';

    const renderClaimsSection = (title: string, items: (ClaimItem | Assessment)[], kindCls: string, prefix = '#', total?: number) => {
      if (!Array.isArray(items) || items.length === 0) return '';
      const rows = items.map((it, idx) =>
        '<div class="claim-item ' + kindCls + '">' +
        '<div class="claim-head">' + ('verdict' in it ? renderVerdict(it) : '<span class="claim-idx">' + prefix + (idx + 1) + '</span>') +
        '<div>' + esc(it.claim) + '</div></div>' + renderClaimEvidence(it) +
        (it.truncated ? `<small class="preview-note">${esc(t('truncated'))} · ${label('请查看原始报告', 'See original report')}</small>` : '') +
        '</div>'
      ).join('');
      return '<div class="detail-section" data-section-id="claims">' +
        '<div class="sec-title"><span>' + esc(title) + '</span><span class="section-counts">' +
        estimatedTokenBadge(items.map(it => [it.claim, it.evidence].filter(Boolean).join('\n')).join('\n')) +
        '<span class="chip mono neutral">' + items.length + (total && total > items.length ? ' / ' + total : '') + '</span></span></div>' +
        '<div class="claim-list">' + rows + '</div></div>';
    };

    const dt = activeDetail.delta_totals;
    const filesHtml = Array.isArray(activeDetail.delta_files) && activeDetail.delta_files.length > 0
      ? '<div class="detail-section" data-section-id="files">' +
        '<div class="sec-title"><span>' + esc(t('secFiles')) + (dt && dt.files_changed > activeDetail.delta_files.length ? ' · ' + activeDetail.delta_files.length + '/' + dt.files_changed : '') + '</span>' +
        '<span class="section-counts">' + estimatedTokenBadge(activeDetail.delta_files.map(f =>
          '[' + f.status + '] ' + f.path + ' +' + f.insertions + ' -' + f.deletions).join('\n')) + '<span class="diff-stat">' +
        (dt ? '<span class="ins">+' + dt.insertions + '</span><span class="del">-' + dt.deletions + '</span> · ' : '') +
        '<span class="mono">' + activeDetail.delta_files.length + '</span></span></span></div>' +
        '<div class="file-grid">' +
        activeDetail.delta_files.map((f) => {
          const totalLines = Math.max(1, (f.insertions || 0) + (f.deletions || 0));
          const insPct = Math.round(((f.insertions || 0) / totalLines) * 100);
          const delPct = 100 - insPct;
          return '<div class="file-row">' +
            renderFileReference('file-path', '[' + f.status + '] ' + f.path, f.path, f.file_link) +
            '<span class="diff-bar" aria-hidden="true">' +
            '<span class="diff-bar-ins" style="width:' + insPct + '%"></span>' +
            '<span class="diff-bar-del" style="width:' + delPct + '%"></span></span>' +
            '<span class="diff-stat"><span class="ins">+' + f.insertions + '</span><span class="del">-' + f.deletions + '</span></span>' + artifactButton(f.recall_id, f.path, 'Diff') + '</div>';
        }).join('') +
        '</div></div>'
      : '';

    const verifyCmdsHtml = Array.isArray(activeDetail.verify_results) && activeDetail.verify_results.length > 0
      ? '<div class="detail-section" data-section-id="verify">' +
        '<div class="sec-title"><span>' + esc(t('secVerifyCmds')) + '</span>' + estimatedTokenBadge(
          activeDetail.verify_results.map(v => [v.argv.join(' '), 'exit=' + v.exit_code, formatDuration(v.duration_ms), v.output_excerpt].join('\n')).join('\n')) + '</div>' +
        '<div class="claim-list">' +
        activeDetail.verify_results.map((v) =>
          '<div class="claim-item ' + (v.exit_code === 0 && !v.timed_out ? 'is-counter' : 'is-blocker') + '">' +
          '<div class="mono" style="display:flex;justify-content:space-between;gap:8px;align-items:center">' +
          '<span>$ ' + esc((v.argv || []).join(' ')) + '</span>' +
          '<span class="chip ' + (v.exit_code === 0 && !v.timed_out ? 'ok' : 'err') + '">exit=' +
          esc(v.exit_code ?? 'null') + ' (' + formatDuration(v.duration_ms) + ')</span></div>' +
          (v.output_excerpt ? '<pre>' + esc(v.output_excerpt) + '</pre>' : '') +
          '</div>'
        ).join('') +
        '</div></div>'
      : '';

    const eventsHtml = Array.isArray(activeDetail.native_events) && activeDetail.native_events.length > 0
      ? '<div class="detail-section" data-section-id="events">' +
        '<div class="sec-title"><span>' + esc(t('secEvents')) + '</span>' +
        estimatedTokenBadge(activeDetail.native_events.map(ev => ev.message).join('\n')) + '</div>' +
        '<div class="claim-list">' +
        activeDetail.native_events.map((ev) =>
          '<div class="claim-item mono" style="font-size:11px;color:var(--pb-fg-2)">' + esc(ev.message) + '</div>'
        ).join('') +
        '</div></div>'
      : '';

    const review = run.review;
    const reviewHtml = review ? [
      renderClaimsSection(label('逐项查证结论 · 模型自报', 'Item assessments · unverified'), review.assessments ?? [], 'assessments'),
      renderClaimsSection(label('审查发现 · 待核实', 'Reported findings · unverified'), review.findings, 'is-blocker', 'F', counts?.findings),
      renderClaimsSection(label('已检查范围 · 模型自报', 'Reported coverage'), review.coverage, 'is-counter', 'S', counts?.coverage),
      renderClaimsSection(label('未覆盖与限制 · 模型自报', 'Reported limitations'), review.limitations, 'is-blocker', 'L', counts?.limitations),
    ].join('') || '<div class="detail-section">' + label('报告没有列出发现、覆盖范围或限制。', 'No findings, coverage or limitations reported.') + '</div>' : '';
    const blockersHtml = renderClaimsSection(t('secBlockers'), activeDetail.unverified_blockers, 'is-blocker', 'B', counts?.blockers);
    const counterHtml = renderClaimsSection(t('secCounter'), activeDetail.unverified_counter_evidence, 'is-counter', 'C', counts?.counter_evidence);
    const streamHtml = renderLiveStreamCard(detail, activeDetail);
    const promptHtml = renderPromptCard(task, detail, activeDetail);
    const activitiesDefaultOpen = activeDetail.execution_status === 'running' &&
      (!detail?.selected_run_live || detail.selected_run_live.entries.length === 0);
    const activitiesHtml = renderActivities(task.task_id, activeDetail, activitiesDefaultOpen);

    const jumpItems = [
      ['claims', t('jumpClaims'), Boolean(reviewHtml || blockersHtml || counterHtml)],
      ['evidence', label('证据', 'Evidence'), Boolean(run.revision)],
      ['verify', label('验证', 'Checks'), Boolean(verifyCmdsHtml)],
      ['files', t('jumpFiles'), Boolean(filesHtml)],
      ['steer', t('steer'), true],
      ['prompt', t('jumpPrompt'), Boolean(promptHtml)],
      ['stream', t('jumpStream'), Boolean(streamHtml)],
      ['activities', t('jumpActivities'), Boolean(activitiesHtml)],
    ].filter((x) => x[2]);
    if (jumpItems.length > 1) {
      jumpBarHtml = '<div class="jump-bar">' + jumpItems.map(([sec, label]) =>
        '<button type="button" class="filter-tab" data-action="jump-section" data-section="' + sec + '">' + esc(label) + '</button>'
      ).join('') + '</div>';
    }

    parts.hero = renderHandoff(task, run) + heroHtml;
    parts.prompt = promptHtml;
    parts.stream = streamHtml;
    parts.findings = reviewHtml + blockersHtml + counterHtml + renderEvidence(task, run) + verifyCmdsHtml + filesHtml;
    parts.activities = activitiesHtml + eventsHtml;
  }

  const executorModel = run ? run.resolved_model : exec.resolved_model;
  const effort = run ? run.reasoning_effort : exec.reasoning_effort;
  const input = usage?.input_tokens;
  const cached = usage?.cached_input_tokens;
  const hitRate = input && cached != null ? Math.round(cached / input * 100) + '%' : '—';
  const rows = [
    [t('taskRole'), task.role || '—'],
    [t('parentTask'), task.parent_task_id || '—'],
    [t('coordRole') + ' → ' + t('execRole'),
      coord.agent + ' · ' + (coord.model || t('modelUnrecorded')) + ' → ' + (executorModel || t('cliDefault')) +
      (effort ? ' · ' + effort : '')],
    [t('modelSource'), modelSourceLabel(run?.model_source ?? exec.model_source)],
    [t('executionWorkspace'), task.execution_workspace || task.workspace],
    [t('workspaceMode'), t(task.workspace_mode === 'worktree' ? 'wsWorktree' : 'wsSnapshot')],
    [t('revision'), run?.revision === null ? t('unpublishedRun') : 'rev-' + (run?.revision ?? task.current_revision)],
    [t('runDuration'), formatDuration(duration) + label(' · 仅统计执行用时，不含宿主确认', ' · Execution only, excluding host confirmation')],
    [label('前端 / 当前服务端', 'UI / current server'), UI_VERSION + ' / ' + (state.board?.server_version ?? label('未知', 'Unknown'))],
    [label('本轮服务端 / 执行进程', 'Run server / worker'), [run?.runtime?.server, run?.runtime?.worker].map(v => v ?? label('未知', 'Unknown')).join(' / ')],
    [label('轮次', 'Run'), run?.run_id || '—'],
    [label('原生线程', 'Native thread'), run?.thread_id || '—'],
    [label('执行时限', 'Run limit'), formatDuration(run?.timeout_ms)],
    [t('tokensLabel'), usage ? formatMeasuredUsage(usage, false) : '—' + (run?.usage_note ? ' · ' + run.usage_note : '')],
    [t('cacheRate'), hitRate],
    ...(run?.usage_note ? [[label('计量说明', 'Usage note'), {
      no_thread: label('缺少线程 ID', 'Thread ID missing'), counter_reset: label('计数器重置', 'Counter reset'),
      missing: label('未记录', 'No reading'), gap: label('读数跨越多轮', 'Reading spans multiple runs'), pending: label('等待上报', 'Awaiting data'),
    }[run.usage_note]]] : []),
  ];
  parts.head = '<div class="inspector-head">' +
    '<div class="inspector-head-top"><div style="min-width:0;flex:1">' +
    '<button type="button" class="icon-btn back-button" data-action="back">' + esc(t('back')) + '</button>' +
    '<div class="task-context"><span>' + esc(task.workspace_name) + '</span> / ' + esc(purpose(task)) +
    (task.intent && task.role ? ' · ' + esc(task.role) : '') +
    (task.goal_id ? ' / <button class="link" data-action="goal" data-goal="' + esc(task.goal_id) + '">' + esc(task.goal_id) + '</button>' : '') + '</div>' +
    '<h2>' + esc(task.title || task.objective) + '</h2>' +
    '<button type="button" class="chip mono clickable" data-action="copy-id" data-copy="' + esc(task.task_id) + '">' + esc(task.task_id) + '</button>' +
    '<span class="route">' + esc(coord.model || coord.agent) + ' → ' + esc(executorModel || t('cliDefault')) + ' · ' + esc(t(task.workspace_mode === 'worktree' ? 'wsWorktree' : 'wsSnapshot')) + '</span>' +
    '</div>' + cancelBtnHtml + '</div>' +
    '<div class="run-rail">' + revTabsHtml + jumpBarHtml + '</div>' +
    '</div>';
  parts.hero += '<details class="meta" data-disclosure="' + esc(task.task_id + '/' + run?.run_id + '/meta') + '"><summary>▸ ' +
    label('执行环境与用量', 'Environment & usage') + '<span>' + esc((usage ? formatMeasuredUsage(usage) : '—') + (run?.usage_note ? label(' · 计量不完整', ' · Incomplete usage') : '')) + '</span></summary><dl class="metadata-inspector">' + rows.map(([label, value]) =>
    '<div><dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd></div>').join('') + '</dl></details>';
  return parts;
}
