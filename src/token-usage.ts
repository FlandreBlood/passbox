import type { BoardUsageNote, RunRecord, TokenUsageSummary } from './types.js';

const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'] as const;

// Preserve missing counters and distinguish a measured zero from an absent report.
export function readTokenUsage(raw: unknown): TokenUsageSummary | undefined {
  if (!raw || typeof raw !== 'object') return;
  const record = raw as Record<string, unknown>;
  let usage: TokenUsageSummary | undefined;
  for (const field of fields) {
    const value = record[field];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      (usage ??= {})[field] = value;
    }
  }
  return usage;
}

export function sumTokenUsage(values: Iterable<TokenUsageSummary | null | undefined>): TokenUsageSummary | undefined {
  let total: TokenUsageSummary | undefined;
  for (const raw of values) {
    const usage = readTokenUsage(raw);
    if (!usage) continue;
    total ??= {};
    for (const field of fields) {
      const value = usage[field];
      if (value !== undefined) total[field] = (total[field] ?? 0) + value;
    }
  }
  return total;
}

interface RunUsage {
  usage?: TokenUsageSummary;
  usage_snapshot?: TokenUsageSummary;
  usage_note?: BoardUsageNote;
}

// A CLI resume reports the thread's cumulative counters. Keep the last known
// value per field, even across interruptions. A gap spans more than one run.
export function measureRunUsage<T extends Pick<RunRecord, 'thread_id' | 'status'>>(
  runs: readonly T[], snapshotFor: (run: T) => TokenUsageSummary | undefined,
): Map<T, RunUsage> {
  const threads = new Map<string, { counters: TokenUsageSummary; previous?: TokenUsageSummary }>();
  const measured = new Map<T, RunUsage>();
  for (const run of runs) {
    const snapshot = readTokenUsage(snapshotFor(run));
    const id = run.thread_id;
    const thread = id ? threads.get(id) : undefined;
    const counters = thread?.counters ?? {};
    if (id) threads.set(id, { counters, previous: snapshot });
    if (!snapshot) {
      measured.set(run, { usage_note: run.status === 'running' ? 'pending' : 'missing' });
      continue;
    }
    const usage: TokenUsageSummary = {};
    let note: BoardUsageNote | undefined = id ? undefined : 'no_thread';
    for (const field of fields) {
      const current = snapshot[field];
      const last = counters[field];
      if (current === undefined) {
        if (last !== undefined) note ??= 'gap';
        continue;
      }
      if (thread && thread.previous?.[field] === undefined) note ??= 'gap';
      if (last !== undefined && current < last) {
        // A counter restart begins a new segment. Do not subtract into negatives.
        usage[field] = current;
        note = 'counter_reset';
      } else {
        usage[field] = current - (last ?? 0);
      }
      counters[field] = current;
    }
    measured.set(run, { usage, usage_snapshot: snapshot, usage_note: note });
  }
  return measured;
}
