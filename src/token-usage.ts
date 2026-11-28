import type { TokenUsageSummary } from './types.js';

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
