import type { BoardUsageNote, RunRecord, TokenUsageSummary } from './types.js';
export declare function readTokenUsage(raw: unknown): TokenUsageSummary | undefined;
export declare function sumTokenUsage(values: Iterable<TokenUsageSummary | null | undefined>): TokenUsageSummary | undefined;
interface RunUsage {
    usage?: TokenUsageSummary;
    usage_snapshot?: TokenUsageSummary;
    usage_note?: BoardUsageNote;
}
export declare function measureRunUsage<T extends Pick<RunRecord, 'thread_id' | 'status'>>(runs: readonly T[], snapshotFor: (run: T) => TokenUsageSummary | undefined): Map<T, RunUsage>;
export {};
