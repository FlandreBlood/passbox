import type { PassboxBoardSnapshot, RunRecord, TaskRecord, UiPreferences } from '../types.js';
import { ArchiveStore } from '../observability/index.js';
export interface BoardSnapshotOptions {
    focusTaskId?: string;
    includeDetail?: boolean;
    runId?: string;
    limit?: number;
    offset?: number;
    filter?: UiPreferences['filter'];
    goalId?: string;
    query?: string;
}
type LoadedTask = {
    task: TaskRecord;
    activeRun: RunRecord | null;
};
export declare class BoardSnapshotReader {
    private readonly archive;
    private readonly reconcile;
    private readonly states;
    private readonly revisionMetrics;
    private readonly telemetry;
    constructor(archive: ArchiveStore, reconcile: (id: string) => Promise<LoadedTask>);
    private loadTasks;
    private metrics;
    read(options?: BoardSnapshotOptions): Promise<PassboxBoardSnapshot>;
}
export {};
