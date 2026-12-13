import type { BudgetOptions, QueuedSteerPreview, RunActivityItem, TaskRecord } from '../types.js';
export interface ResolvedBudgets {
    statusBytes: number;
    summaryBytes: number;
    previewBytes: number;
    previewLines: number;
    recallBytes: number;
    hardMaxBytes: number;
}
export declare const DEFAULT_BUDGETS: ResolvedBudgets;
export declare function resolveBudgets(opts?: BudgetOptions): ResolvedBudgets;
export declare function summarizeQueuedSteers(task: Pick<TaskRecord, 'queued_steers' | 'queued_steer'>): {
    queued_steers_count: number;
    queued_steers: QueuedSteerPreview[];
};
export declare function utf8ByteLength(text: string): number;
/** Minimum allowance around `content[0].text` for short IDs and direct calls. */
export declare const MCP_ENVELOPE_OVERHEAD_BYTES = 128;
/** Concurrent requests may use different escaped IDs and transport framing. */
export declare function withEnvelopeOverhead<T>(bytes: number, fn: () => T): T;
export declare function mcpWireSerializedBytes(innerText: string): number;
export declare function truncateUtf8ByBytes(input: string, maxBytes: number): {
    text: string;
    truncated: boolean;
};
export declare function sanitizeActivityItem(input: unknown): RunActivityItem | null;
export declare function boundActivitySummary(items?: readonly unknown[], previouslyOmitted?: number, maxBytes?: number): {
    activities: RunActivityItem[];
    omitted_count: number;
};
export declare function truncateByBytesAndLines(input: string, maxBytes: number, maxLines: number): {
    text: string;
    truncated: boolean;
    totalLines: number;
    keptLines: number;
};
/**
 * Guarantees that the final wire-serialized MCP JSON-RPC response never exceeds
 * `Math.min(maxBytes, 32 KiB)`.
 */
export declare function serializeWithinBudget(payload: Record<string, unknown>, maxBytes: number, fallbackBuilder: (actualBytes: number, capBytes: number) => Record<string, unknown>): string;
