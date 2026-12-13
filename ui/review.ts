import type { BoardRevisionDetail, BoardTaskItem, DiffTotals, InputStatus, ReviewCounts, ReviewHandoff } from '../src/types.js';
import { callTool } from './bridge.js';
import { esc, execStatusBadge, formatDuration, phaseLabel, reportedStatusBadge, verifyStatusBadge } from './format.js';
import { state, t } from './state.js';

export const label = (zh: string, en: string) => state.lang === 'zh' ? zh : en;
export const UI_VERSION = '__PASSBOX_VERSION__';

export function reviewPhase(phase: ReviewHandoff['phase']) {
  return phase === 'independent' ? label('独立查证', 'Independent check') :
    phase === 'compare' ? label('对照复核', 'Comparison') : label('直接复核', 'Direct review');
}

export function reportSummary(counts: ReviewCounts) {
  return [label('发现 ', 'Findings ') + counts.findings, label('反证 ', 'Counterevidence ') + counts.counter_evidence,
    label('限制 ', 'Limitations ') + counts.limitations, label('覆盖 ', 'Coverage ') + counts.coverage,
    label('阻碍 ', 'Blockers ') + counts.blockers].join(' · ');
}

export function purpose(task: BoardTaskItem) {
  if (task.intent === 'review') return label('审查', 'Review');
  if (task.intent === 'investigate') return label('调查', 'Investigate');
  if (task.intent === 'implement') return label('实现', 'Implement');
  return task.role || t('execRole');
}
export function taskSignal(task: BoardTaskItem) {
  const r = task.runs.at(-1);
  if (task.queue_blocked_reason) return { cls: 'warn', text: label('队列已暂停', 'Queue on hold') };
  if (r?.evidence_incomplete) return { cls: 'err', text: label('证据不全', 'Evidence gap') };
  if (r?.inputs?.some(i => i.match === 'changed')) return { cls: 'warn', text: label('上游已变更', 'Input changed') };
  if (r?.inputs?.some(i => i.report_match === 'changed')) return { cls: 'warn', text: label('报告已变化', 'Report changed') };
  if (r?.inputs?.some(i => i.match === 'unknown' || i.report_match === 'unknown')) return { cls: 'warn', text: label('版本待确认', 'Unknown input') };
  if (task.state === 'running') return { cls: 'info', text: phaseLabel(task.executor.phase) };
  if (!r) return { cls: 'neutral', text: '—' };
  if (r.execution_status !== 'succeeded') return execStatusBadge(r.execution_status);
  if (r.verification_status !== 'passed' && r.verification_status !== 'not_run') {
    return { cls: 'err', text: verifyStatusBadge(r.verification_status).text };
  }
  if (r.reported_status !== 'completed') return reportedStatusBadge(r.reported_status);
  const coverage = r.handoff?.coverage;
  if (coverage?.disputed) return { cls: 'warn', text: label('有分歧', 'Disputed') + ' · ' + coverage.disputed };
  if (coverage?.missing.length || coverage?.invalid) return { cls: 'warn', text: label('复核不全', 'Incomplete review') };
  const findings = r.review_counts?.findings ?? r.review?.findings.length;
  if (findings) return { cls: 'warn', text: label('待核实', 'Findings') + ' · ' + findings };
  if (task.needs_attention) return { cls: 'warn', text: t('filterAttention') };
  if (r.verification_status === 'passed') return { cls: 'ok', text: label('验证通过', 'Checks passed') };
  return { cls: 'neutral', text: label('未独立验证', 'No checks') };
}

export function verificationNote(r: BoardRevisionDetail) {
  if (r.verification_status !== 'not_run') return label('命令记录 ', 'Commands ') + (r.verification_command_count ?? r.verify_results.length);
  if (r.execution_status === 'running') return label('本轮仍在执行', 'In progress');
  switch (r.verification_not_run_reason) {
    case 'not_configured': return label('未配置验证命令', 'No commands configured');
    case 'disabled': return label('已禁用验证', 'Checks disabled');
    case 'canceled': return label('已取消', 'Canceled');
    case 'skipped': return label('已跳过', 'Skipped');
    case 'recovery': return label('恢复时未重放命令', 'Not replayed on recovery');
    default: return label('未记录原因', 'Reason unavailable');
  }
}

function renderInput(i: InputStatus) {
  const task = state.board?.tasks.find(t => t.task_id === i.task_id);
  const version = (rev?: number, tree?: string) => !rev ? '—' :
    `<button class="tree link" data-action="upstream" data-task="${esc(i.task_id)}" data-revision="${rev}" title="${esc(tree)}"><b>r${rev}</b> ${esc(tree?.slice(0, 8) || '—')} ↗</button>`;
  const outcome = i.match === 'changed' ? label('树已变化', 'Tree changed') : i.match === 'same' ? label('同一棵树', 'Same tree') : label('无法确认', 'Unknown');
  const report = i.report_match === 'changed' ? label('报告已变化', 'Report changed') : i.report_match === 'same'
    ? label('绑定报告未变', 'Pinned report unchanged') : label('报告待确认', 'Report unknown');
  return `<div class="input-row"><div><span class="eyebrow">${i.relation === 'reviews' ? label('审查对象', 'Reviews') : label('依赖', 'Depends on')}${i.inferred ? label(' · 历史推断', ' · Inferred') : ''}</span>
    <button class="link" data-action="upstream" data-task="${esc(i.task_id)}" title="${esc(i.task_id)}">${esc(task?.title || i.task_id)} ↗</button></div>
    <div><span class="eyebrow">${label('本轮输入', 'Bound version')}</span>${version(i.revision, i.tree_oid)}</div>
    <div><span class="eyebrow">${label('最新发布', 'Latest published')}</span>${version(i.latest_revision, i.latest_tree_oid)}</div>
    <div class="input-comparison"><span class="chip ${i.match === 'same' ? 'neutral' : 'warn'}">${outcome}</span>
    ${i.report_match ? `<span class="chip ${i.report_match === 'same' ? 'neutral' : 'warn'}">${report}</span>` : ''}
    ${artifactButton(i.report_id, label('上游报告', 'Source report') + ' r' + i.revision)}</div></div>`;
}

function renderDelivery(task: BoardTaskItem, run: BoardRevisionDetail) {
  const h = run.handoff;
  if (!h) {
    const source = run.inputs?.find(ref => ref.relation === 'reviews');
    if (source?.review_phase) return `<div class="eyebrow">${reviewPhase(source.review_phase)} · ${label('未确认提示词是否已发送。', 'Prompt delivery unconfirmed.')}</div>`;
    return source?.report_match ? '<div class="eyebrow">' + label('此轮未记录报告交付方式和逐项复核范围。', 'Report delivery and assessment coverage were not recorded for this run.') + '</div>' : '';
  }
  const baseline = h.baseline_revision;
  const prior = baseline && (task.runs.find(r => r.revision === baseline) ??
    (state.board?.task_detail?.task_id === task.task_id && state.board.task_detail.runs_prompts.find(r => r.revision === baseline)));
  const baselineLink = baseline ? (prior ? `<button type="button" class="link" data-action="select-run" data-task="${esc(task.task_id)}" data-run="${esc(prior.run_id)}">${label('独立查证', 'Independent check')} r${baseline} ↗</button>` :
    label('独立查证', 'Independent check') + ' r' + baseline) : '';
  const rows = ([['findings', 'F', '发现', 'Findings'], ['counter_evidence', 'C', '反证', 'Counterevidence'],
    ['blockers', 'B', '阻碍', 'Blockers'], ['coverage', 'S', '覆盖', 'Coverage'], ['limitations', 'L', '限制', 'Limitations']] as const)
    .filter(([field]) => h.total[field] > 0).map(([field, id, zh, en]) =>
      `<span>${id} ${label(zh, en)} <b>${h.sent[field]} / ${h.total[field]}</b></span>`).join('');
  const withheld = h.delivery === 'withheld';
  const note = withheld ? label('独立轮未在提示词中提供上游报告正文。', 'The independent prompt withheld the source report.') :
    h.delivery === 'partial' ? label('提示词仅含部分材料。请补读上游报告，核对遗漏条目。', 'Partial prompt. Check the source report for omitted items.') :
    label('全部条目已写入提示词，读取情况未知。', 'All items were sent in the prompt. Reading is unconfirmed.');
  const c = h.coverage;
  const missing = c ? c.expected - c.assessed : 0;
  const assessment = c ? `<div class="delivery-row"><b>${label('逐项复核', 'Assessed')} ${c.assessed} / ${c.expected}</b>
    <span class="${c.disputed ? 'chip warn' : ''}">${label('分歧', 'Disputed')} ${c.disputed}</span>
    ${c.invalid ? `<span class="chip warn">${label('无效条目', 'Invalid')} ${c.invalid}</span>` : ''}</div>
    ${missing ? `<div class="preview-note">${label('未覆盖', 'Unassessed')} ${missing} · ${esc(c.missing.join(', '))}${missing > c.missing.length ? '…' : ''}</div>` : ''}` :
    !withheld && run.execution_status !== 'running' ? `<div class="eyebrow">${label('未记录逐项复核范围。', 'No item assessment coverage recorded.')}</div>` : '';
  return `<section class="delivery"><div class="delivery-row"><strong>${reviewPhase(h.phase)}</strong>${baselineLink}
    <span class="eyebrow" title="${esc(h.report_sha256)}">${label('上游报告', 'Source report')} r${h.revision} · ${esc(h.report_sha256.slice(0, 10))}${withheld ? '' : ' · ' + label('随提示词发送 ', 'Sent in prompt ') + h.bytes + ' B'}</span></div>
    <div class="${h.delivery === 'partial' ? 'preview-note' : 'eyebrow'}">${note}</div>
    ${!withheld && rows ? `<div class="delivery-row"><span class="eyebrow">${label('提示词条目 / 上游总数', 'In prompt / total')}</span>${rows}</div>` : ''}
    ${h.attachment ? `<div class="eyebrow">${label('另附上游报告，是否读取未知。', 'Source report attached. Reading was not confirmed.')}</div>` : ''}${assessment}</section>`;
}

export function renderHandoff(task: BoardTaskItem, r: BoardRevisionDetail) {
  const messages = [];
  const runtime = r.runtime;
  if (runtime?.server && runtime.worker && runtime.server !== runtime.worker) {
    messages.push(label('本轮服务端与执行进程版本不同', 'Run server and worker versions differ') + ` · ${runtime.server} / ${runtime.worker}`);
  }
  if (task.queue_blocked_reason) messages.push(label('引导暂停。请检查输入版本，清空队列后重新提交。', 'Queue paused. Check inputs, clear the queue and resubmit. ') + task.queue_blocked_reason);
  if (r.recovery_reason || r.evidence_incomplete) messages.push([r.evidence_incomplete && label('归档证据不完整', 'Incomplete evidence'), r.recovery_reason].filter(Boolean).join(' · '));
  if (r.execution_status === 'failed' && r.failure_code) {
    if (r.failure_code === 'codex_output_reparse_point') {
      messages.push(label('Codex 已启动，但输出路径含 Windows 重解析点（如目录链接），无法打开结果文件。',
        'Codex started but could not open the result file. Its path contains a Windows reparse point, such as a directory link.'));
    } else if (r.failure_code === 'codex_cli_not_found') {
      messages.push(label('在 PATH 和常用安装目录中找不到 Codex CLI。', 'Codex CLI was not found on PATH or in standard installation locations.'));
    } else if (r.failure_code === 'codex_binary_unavailable') {
      messages.push(label('指定的 Codex 程序不存在或无法执行。', 'The configured Codex binary is missing or not executable.'));
    }
    if (!r.thread_id && !r.usage_snapshot && !r.usage) {
      messages.push(label('本轮未记录模型会话或用量。', 'No model session or usage was recorded for this run.'));
    }
  }
  if (r.error_summary && r.execution_status !== 'succeeded') messages.push(r.error_summary);
  if (r.inputs?.some(i => i.match === 'changed' && i.relation === 'reviews')) messages.push(label('审查后上游代码已变化。请核对新改动是否需要复审。', 'Upstream changed. Check whether the new changes need review.'));
  if (r.inputs?.some(i => i.report_match === 'changed')) messages.push(label('上游分析报告已更新。本轮审查只针对绑定时的报告。', 'The upstream report changed. This review covers the pinned report only.'));
  if (r.inputs?.some(i => i.report_match === 'unknown')) messages.push(label('无法确认上游报告内容是否一致。', 'Could not compare upstream reports.'));
  if (r.inputs?.some(i => i.match === 'unknown') || (!r.inputs?.length && task.intent === 'review')) messages.push(label('无法确认本轮对应的上游版本。', 'The upstream version is unconfirmed.'));
  if (task.intent && task.intent !== 'implement' && r.execution_delta_totals?.files_changed) messages.push(label('只读任务执行期间检测到文件变化，需检查来源。', 'Files changed during a read-only task. Check their origin.'));
  if (r.execution_status === 'running' && r.timeout_ms) {
    const left = r.timeout_ms - (Date.now() - Date.parse(r.started_at));
    if (left < Math.min(120000, r.timeout_ms / 5)) messages.push(label('接近本轮时限，剩余 ', 'Time limit approaching · ') + formatDuration(left));
  }
  const criteria = state.board?.task_detail?.task_id === task.task_id && state.board.task_detail.contract_summary?.acceptance;
  const acceptance = criteria && criteria.length ? '<details class="meta criteria" data-disclosure="' + esc(task.task_id) + '/acceptance"><summary>▸ ' +
    label('验收条件', 'Acceptance criteria') + ' · ' + criteria.length + '<span>' + label('由审查人核对', 'For human review') + '</span></summary><ol>' +
    criteria.map(item => '<li>' + esc(item) + '</li>').join('') + '</ol></details>' : '';
  return (messages.length ? `<div class="notice">${messages.map(m => `<div>${esc(m)}</div>`).join('')}</div>` : '') +
    (r.inputs?.length ? `<section class="bindings">${r.inputs.map(renderInput).join('')}</section>` : '') + renderDelivery(task, r) + acceptance;
}

export function artifactButton(id: string | undefined, title: string, caption = title) {
  return id ? `<button type="button" class="artifact-btn" data-action="artifact" data-ref="${esc(id)}" data-title="${esc(title)}">${esc(caption)}</button>` : '';
}

export function renderEvidence(task: BoardTaskItem, r: BoardRevisionDetail) {
  if (!r.revision) return '';
  const refs = r.recall_ids;
  const aggregate = (total?: DiffTotals | null) => total && !r.evidence_incomplete ?
    `<b>${total.files_changed}</b> ${label('文件', 'files')} <span class="ins">+${total.insertions}</span> <span class="del">−${total.deletions}</span>` : '—';
  const paths = (title: string, list: string[]) => list.length ? `<details data-disclosure="${esc(task.task_id + '/' + r.run_id + '/' + title)}"><summary>${title} · ${list.length}${list.length >= 10 ? '+' : ''}</summary><pre>${esc(list.join('\n'))}</pre></details>` : '';
  return `<section class="detail-section changes" data-section-id="evidence">
    <div class="sec-title">${label('改动与证据', 'Changes & evidence')}<span class="eyebrow">${label('按 Git 树比较 · 执行期间的变化可能来自其他写入者', 'Git tree deltas · may include concurrent writers')}</span></div>
    ${r.preview_truncated || state.board?.board_clamped ? '<p class="preview-note">' + label('看板仅展示部分记录，请打开归档核对完整证据。', 'Partial preview. Open the archive for full evidence.') + '</p>' : ''}
    <div class="change-line"><span>${label('执行期间', 'During execution')} ${aggregate(r.execution_delta_totals)} ${artifactButton(refs?.execution_diff, label('执行期间差异', 'Execution diff'), 'Diff')}</span>
    <span>${label('本轮归档', 'Revision')} ${aggregate(r.delta_totals)} ${artifactButton(refs?.diff, label('本轮差异', 'Revision diff'), 'Diff')}</span>
    <span>${label('累计', 'Cumulative')} ${aggregate(r.ledger_totals)} ${artifactButton(refs?.ledger_diff, label('累计差异', 'Ledger diff'), 'Diff')}</span></div>
    ${paths(label('执行前外部漂移', 'Pre-run drift'), r.external_drift_files)}${paths(label('验证副作用', 'Verification side effects'), r.verify_side_effect_files)}${paths(label('预期范围外', 'Outside scope'), r.unexpected_files)}
    <div class="evidence-links">${artifactButton(refs?.verify_side_effect_diff, label('验证差异', 'Verification diff'))}${artifactButton(refs?.report, label('原始报告', 'Report'))}${artifactButton(refs?.logs, label('验证日志', 'Verification logs'))}${artifactButton(refs?.raw_trace, label('运行轨迹', 'Trace'))}</div></section>`;
}

let request = 0;
export async function openArtifact(id: string, title: string, cursor?: string) {
  const seq = ++request;
  const dialog = document.getElementById('artifact') as HTMLDialogElement;
  const body = document.getElementById('artifact-body')!;
  const footer = document.getElementById('artifact-pages')!;
  const source = document.getElementById('artifact-source')!;
  document.getElementById('artifact-title')!.textContent = title;
  source.textContent = label('未受信任的归档数据', 'Untrusted archive data') + ' · ' + id;
  body.textContent = t('loadingTitle');
  footer.textContent = '';
  if (!dialog.open) dialog.showModal();
  try {
    const res = await callTool('passbox_recall', { recall_id: id, limit: 32768, ...(cursor && { cursor }) });
    if (request !== seq || !dialog.open) return;
    const page = JSON.parse(res.content?.[0]?.text ?? '{}');
    if (res.isError || page.recall_id !== id || typeof page.content !== 'string') throw Error();
    let text: string = page.content;
    if (!cursor && !page.has_more && text.startsWith('{')) {
      try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* plain text */ }
    }
    body.innerHTML = text.split('\n').map(line => `<span class="${line.startsWith('+') ? 'ins' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : ''}">${esc(line)}</span>`).join('\n') || label('无内容', 'Empty');
    body.scrollTop = body.scrollLeft = 0;
    const nav = (at: string, caption: string) => `<button class="icon-btn" data-action="artifact" data-ref="${esc(id)}" data-title="${esc(title)}" data-cursor="${esc(at)}">${caption}</button>`;
    const start = Number((cursor || 'offset:0').slice(7));
    footer.innerHTML = (cursor ? nav('', label('首页', 'First')) : '') + `<span>${start}–${start + Number(page.returned_bytes)} / ${Number(page.total_bytes)} B</span>` +
      (page.has_more && page.next_cursor ? nav(page.next_cursor, label('下一页 →', 'Next →')) : '');
  } catch {
    if (request === seq) body.textContent = label('读取失败，请检查归档或重试。', 'Could not read this artifact. Check the archive and retry.');
  }
}
