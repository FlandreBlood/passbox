import fs from 'node:fs';
import path from 'node:path';
import type { RunRecord, SnapshotCapture } from '../types.js';
import type { runVerificationCommands } from '../evidence/index.js';
import { isProcessIdentityAlive } from '../adapters/index.js';
import { readJsonWithRetry, redactSensitiveText, writeAtomicJson } from '../observability/index.js';
import { StateLockTimeout, withDirectoryLockAsync } from '../observability/fs-atomic.js';
import { redactArgv } from '../observability/redact.js';
import type { FinalizeRunEvidenceParams } from './run-finalizer.js';

// One worker or one reconciler owns the run. Never wait behind a long-running CLI
// from a status request. The short task.json lock remains available to cancel/steer.
export async function withRunLease(runDir: string, work: () => Promise<void>): Promise<void> {
  let acquired = false;
  try {
    await withDirectoryLockAsync(path.join(runDir, 'writer.lock'), async () => {
      acquired = true;
      await work();
    }, 50);
  } catch (error) {
    if (acquired || !(error instanceof StateLockTimeout)) throw error;
  }
}

export function targetStillRunning(run: RunRecord): boolean {
  if (!run.target_pid) return false;
  const identity = run.target_identity?.pid === run.target_pid
    ? run.target_identity : { pid: run.target_pid, born: 'unknown' };
  return isProcessIdentityAlive(identity, true);
}

type Outcome = Awaited<ReturnType<typeof runVerificationCommands>>;
interface FinalizationCheckpoint {
  execution: Pick<FinalizeRunEvidenceParams,
    'executionStatus' | 'exitCode' | 'exitReason' | 'durationMs' | 'usage' | 'resolvedModel' |
    'modelSource' | 'reasoningEffort' | 'nativeEvents' | 'reportedStatus' | 'blockers' | 'counterEvidence' | 'review'>;
  snapshot: SnapshotCapture;
  verification?: Outcome;
  finalSnapshot?: SnapshotCapture;
}

// Persist before the first external verification command, then atomically replace
// only after the complete result exists. Absence of a result is never permission to retry.
export function saveCheckpoint(runDir: string, params: FinalizeRunEvidenceParams,
  snapshot: SnapshotCapture, outcome?: Outcome, finalSnapshot?: SnapshotCapture): void {
  const { executionStatus, exitCode, exitReason, durationMs, usage, resolvedModel, modelSource,
    reasoningEffort, nativeEvents, reportedStatus, blockers, counterEvidence, review } = params;
  const checkpoint: FinalizationCheckpoint = {
    execution: { executionStatus, exitCode, exitReason, durationMs, usage, resolvedModel, modelSource,
      reasoningEffort, reportedStatus, blockers, counterEvidence, review,
      nativeEvents: nativeEvents.map(e => ({ ...e, message: redactSensitiveText(e.message) })) },
    snapshot, finalSnapshot,
    verification: outcome && {
      ...outcome,
      results: outcome.results.map(result => ({ ...result, argv: redactArgv(result.argv) })),
    },
  };
  writeAtomicJson(path.join(runDir, 'finalization.json'), checkpoint);
}

export function readCheckpoint(runDir: string): FinalizationCheckpoint | undefined {
  const file = path.join(runDir, 'finalization.json');
  if (!fs.existsSync(file)) return undefined;
  const saved = readJsonWithRetry<FinalizationCheckpoint>(file);
  if (!saved?.snapshot?.tree_oid || !Array.isArray(saved.execution?.nativeEvents) ||
      !Array.isArray(saved.execution?.blockers) || !Array.isArray(saved.execution?.counterEvidence) ||
      (saved.verification && !Array.isArray(saved.verification.results))) {
    throw new Error('Invalid finalization checkpoint.');
  }
  return saved;
}
