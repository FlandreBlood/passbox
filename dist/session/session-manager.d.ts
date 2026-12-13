import { type BoardSnapshotOptions } from './board-snapshot.js';
import type { CallerMetadata, ModelSource, PassboxBoardSnapshot, ReasoningEffort, RunRecord, TaskContract, TaskRecord } from '../types.js';
import { ArchiveStore } from '../observability/index.js';
export type { BoardCoordinatorRow, BoardExecutorRow, BoardRevisionDetail, BoardTaskDetail, BoardTaskItem, PassboxBoardSnapshot } from '../types.js';
export declare const DEFAULT_COLLECT_WAIT_SECONDS = 600;
export declare function resolveMaxCollectWaitSeconds(): number;
export declare class SessionManager {
    readonly archive: ArchiveStore;
    private readonly lastBornCheckMs;
    private readonly board;
    constructor(archive: ArchiveStore);
    /**
     * Reconciles a task whose detached worker died unexpectedly without publishing its revision,
     * still collecting deterministic post-crash workspace evidence so nothing is lost.
     */
    getAndReconcileTask(taskId: string): Promise<{
        task: TaskRecord;
        activeRun: RunRecord | null;
    }>;
    private recoverRun;
    private ensureWorkspaceAvailableForWrite;
    delegate(params: {
        intent?: unknown;
        goal_id?: unknown;
        inputs?: unknown;
        title?: string;
        role?: unknown;
        parent_task_id?: unknown;
        objective: string;
        workspace: string;
        contract?: TaskContract;
        model?: string | null;
        reasoningEffort?: ReasoningEffort | string | null;
        caller?: CallerMetadata | null;
        timeoutMs?: number;
    }, reserve?: () => void): Promise<{
        task_id: string;
        run_id: string;
        state: 'running';
        revision: 0;
        workspace_mode: 'snapshot' | 'worktree';
        execution_workspace: string;
        role?: string;
        parent_task_id?: string;
        queued_steers: [];
        queued_steers_count: 0;
        model: string | null;
        model_source: ModelSource;
        reasoning_effort: string | null;
    }>;
    /**
     * Event-driven long wait for `passbox_collect`.
     * Transport cancellation (`signal`) resolves immediately without terminating the task!
     */
    waitForCollect(params: {
        taskId: string;
        sinceRevision?: number;
        waitSeconds?: number;
        signal?: AbortSignal;
        onProgress?: (info: {
            phase: string;
            elapsedSeconds: number;
            totalSeconds: number;
            lastEvent: string | null;
        }) => void;
    }): Promise<{
        task: TaskRecord;
        activeRun: RunRecord | null;
        waitedMs: number;
    }>;
    steer(params: {
        inputs?: unknown;
        expected_revision?: number;
        taskId: string;
        instruction: string;
        resetContext?: boolean;
        model?: string | null;
        reasoningEffort?: ReasoningEffort | string | null;
        caller?: CallerMetadata | null;
        timeoutMs?: number;
    }, reserve?: () => void): Promise<Record<string, unknown>>;
    cancel(taskId: string, expectedRunId?: string | null): Promise<Record<string, unknown>>;
    private stopRun;
    getBoardSnapshot(options?: BoardSnapshotOptions): Promise<PassboxBoardSnapshot>;
}
