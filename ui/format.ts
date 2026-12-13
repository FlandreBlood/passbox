import { t } from './state.js';
import type { BoardCoordinatorRow, BoardTaskItem, TokenUsageSummary } from '../src/types.js';
import { sumTokenUsage } from '../src/token-usage.js';

export function esc(val: unknown) {
  return String(val ?? '')
    .split('&').join('&amp;')
    .split('<').join('&lt;')
    .split('>').join('&gt;')
    .split('"').join('&quot;')
    .split("'").join('&#39;');
}

export function formatDuration(ms: number | null | undefined) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return h + 'h ' + String(m).padStart(2, '0') + 'm';
  if (m > 0) return m + 'm ' + String(s).padStart(2, '0') + 's';
  return s + 's';
}

export function formatClock(iso: string | null) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return (
    String(d.getHours()).padStart(2, '0') +
    ':' +
    String(d.getMinutes()).padStart(2, '0') +
    ':' +
    String(d.getSeconds()).padStart(2, '0')
  );
}

export function formatCompactNum(n: number | undefined) {
  if (typeof n !== 'number' || Number.isNaN(n)) return '0';
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(n);
}

// Count code points, so supplementary Han characters and emoji stay intact.
// Four Latin letters, digits or spaces approximate one token. CJK and
// punctuation each cost roughly one, and pictographs often span two.
export function estimateTokens(text: string): number {
  let quarters = 0;
  for (const ch of text) {
    if (/[\p{Script=Latin}\p{Number}\s]/u.test(ch)) quarters++;
    else quarters += /\p{Extended_Pictographic}/u.test(ch) ? 8 : 4;
  }
  return Math.ceil(quarters / 4);
}

export function estimatedTokenBadge(text: string) {
  const tokens = estimateTokens(text);
  return '<span class="chip mono token-estimate" title="~' + tokens + ' tok · ' + esc(t('tokEstimated')) + '">' +
    '~' + formatCompactNum(tokens) + ' tok</span>';
}

export function taskUsage(task: BoardTaskItem) {
  return task.usage ?? sumTokenUsage(task.runs.map(run => run.usage));
}

export function formatMeasuredUsage(usage: TokenUsageSummary, compact = true) {
  const fields = [
    ['input_tokens', 'tokIn'], ['cached_input_tokens', 'tokCache'],
    ['output_tokens', 'tokOut'], ['reasoning_output_tokens', 'tokReason'],
  ] as const;
  return fields.flatMap(([field, label]) => {
    const value = usage[field];
    return value == null ? [] : [t(label) + ' ' + (compact ? formatCompactNum(value) : value)];
  }).join(' · ');
}

export function measuredTokenBadge(usage: TokenUsageSummary, description = t('tokMeasured')) {
  return '<span class="chip mono token-measured" title="' +
    esc(description + ' · ' + formatMeasuredUsage(usage, false)) + '">tok · ' +
    esc(formatMeasuredUsage(usage)) + '</span>';
}

export function modelSourceLabel(src: string) {
  if (src === 'explicit') return t('srcExplicit');
  if (src === 'stream_event') return t('srcStream');
  if (src === 'session_rollout') return t('srcRollout');
  if (src === 'codex_config') return t('srcConfig');
  return t('srcDefault');
}

export function bridgeBadgeInfo(coord: BoardCoordinatorRow) {
  const bs = coord.bridge_state;
  if (bs === 'collecting') return { cls: 'info', text: t('bridgeCollecting') };
  if (bs === 'queued_steer') {
    return {
      cls: 'warn',
      text: t('bridgeQueued') + (coord.queued_steers_count ? ' (' + coord.queued_steers_count + ')' : ''),
    };
  }
  if (bs === 'delegated_running') return { cls: 'ok', text: t('bridgeRunning') };
  if (bs === 'canceled') return { cls: 'neutral', text: t('bridgeCanceled') };
  if (bs === 'idle_collected') return { cls: 'neutral', text: t('bridgeCollected') };
  return { cls: 'neutral', text: t('bridgeReady') };
}

export function actionLabel(act: string) {
  if (act === 'delegated') return t('actDelegated');
  if (act === 'collecting') return t('actCollecting');
  if (act === 'collected') return t('actCollected');
  if (act === 'steered') return t('actSteered');
  if (act === 'queued_steer') return t('actQueuedSteer');
  if (act === 'canceled') return t('actCanceled');
  return act || '';
}

export function phaseLabel(phase: string) {
  if (phase === 'starting') return t('phaseStarting');
  if (phase === 'investigating') return t('phaseInvestigating');
  if (phase === 'editing') return t('phaseEditing');
  if (phase === 'verifying') return t('phaseVerifying');
  if (phase === 'responding') return t('phaseResponding');
  if (phase === 'completed') return t('phaseCompleted');
  if (phase === 'idle') return t('phaseIdle');
  return phase || '';
}

export function renderLabeledPhaseTrack(phase: string, isRunning: boolean) {
  if (!isRunning) return '';
  const order = ['starting', 'investigating', 'editing', 'verifying', 'responding'];
  const idx = order.indexOf(phase);
  const labels: Record<string, string> = t('phaseShort');
  return '<div class="phase-track">' + order.map((p, i) => {
    const st = i < idx ? 'done' : i === idx ? 'current' : '';
    const glyph = i < idx ? '✓' : String(i + 1);
    return '<div class="phase-node ' + st + '">' +
      '<span class="phase-node-dot">' + glyph + '</span>' +
      '<span class="phase-node-text">' + esc(labels[p] || phaseLabel(p)) + '</span></div>';
  }).join('') + '</div>';
}

export function exitBadgeClass(code: string) {
  if (code === 'running') return 'info';
  if (code === 'normal') return 'ok';
  if (code === 'canceled') return 'neutral';
  if (code === 'timed_out' || code === 'incomplete_stream') return 'warn';
  return 'err';
}

export function execStatusBadge(status: string) {
  if (status === 'running') return { cls: 'info', text: t('execRunning') };
  if (status === 'succeeded') return { cls: 'ok', text: t('execSucceeded') };
  if (status === 'canceled') return { cls: 'neutral', text: t('execCanceled') };
  if (status === 'timed_out') return { cls: 'warn', text: t('execTimedOut') };
  return { cls: 'err', text: t('execFailed') };
}

export function reportedStatusBadge(rep: string) {
  if (rep === 'completed') return { cls: 'ok', text: t('repCompleted') };
  if (rep === 'partial') return { cls: 'warn', text: t('repPartial') };
  if (rep === 'blocked') return { cls: 'err', text: t('repBlocked') };
  if (rep === 'invalid') return { cls: 'err', text: t('repInvalid') };
  return { cls: 'neutral', text: t('repMissing') };
}

export function verifyStatusBadge(ver: string) {
  if (ver === 'passed') return { cls: 'ok', text: t('verPassed') };
  if (ver === 'failed') return { cls: 'err', text: t('verFailed') };
  if (ver === 'timed_out') return { cls: 'warn', text: t('verTimedOut') };
  if (ver === 'error') return { cls: 'err', text: t('verError') };
  return { cls: 'neutral', text: t('verNotRun') };
}

export function modeLabel(mode: string) {
  if (mode === 'initial') return t('modeInitial');
  if (mode === 'resume') return t('modeResume');
  if (mode === 'reset_context') return t('modeReset');
  return mode || '';
}

export function isTaskAttention(task: BoardTaskItem) {
  if (task.needs_attention != null) return task.needs_attention;
  if (task.state === 'running') return false;
  const run = task.runs.at(-1);
  if (run && (run.reported_status !== 'completed' || ['failed', 'error'].includes(run.verification_status))) return true;
  const st = task.executor.status;
  return st === 'failed' || st === 'timed_out' || st === 'canceled';
}
