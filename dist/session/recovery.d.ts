import type { RunRecord, SnapshotCapture } from '../types.js';
import type { runVerificationCommands } from '../evidence/index.js';
import type { FinalizeRunEvidenceParams } from './run-finalizer.js';
export declare function withRunLease(runDir: string, work: () => Promise<void>): Promise<void>;
export declare function targetStillRunning(run: RunRecord): boolean;
type Outcome = Awaited<ReturnType<typeof runVerificationCommands>>;
interface FinalizationCheckpoint {
    execution: Pick<FinalizeRunEvidenceParams, 'executionStatus' | 'exitCode' | 'exitReason' | 'durationMs' | 'usage' | 'resolvedModel' | 'modelSource' | 'reasoningEffort' | 'nativeEvents' | 'reportedStatus' | 'blockers' | 'counterEvidence' | 'review'>;
    snapshot: SnapshotCapture;
    verification?: Outcome;
    finalSnapshot?: SnapshotCapture;
}
export declare function saveCheckpoint(runDir: string, params: FinalizeRunEvidenceParams, snapshot: SnapshotCapture, outcome?: Outcome, finalSnapshot?: SnapshotCapture): void;
export declare function readCheckpoint(runDir: string): FinalizationCheckpoint | undefined;
export {};
