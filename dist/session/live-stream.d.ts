import type { ArchiveStore } from '../observability/archive-store.js';
import type { RevisionMetadata, RunRecord, SubagentSummary, TokenUsageSummary } from '../types.js';
export type { LiveEntry, LiveStream } from '../types.js';
import type { LiveStream } from '../types.js';
export declare class RunTelemetryReader {
    private cursors;
    read(file: string): {
        subagents: SubagentSummary[];
        count: number;
        active_subagents: number;
        usage: TokenUsageSummary | undefined;
    };
    private observe;
}
export declare function readLiveStream(archive: ArchiveStore, taskId: string, workspace: string, run: Pick<RunRecord, 'run_id' | 'published_revision' | 'started_at' | 'finished_at'>, meta?: RevisionMetadata, telemetry?: RunTelemetryReader): LiveStream;
