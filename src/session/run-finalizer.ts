import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type {
  CallerMetadata,
  ExecutionStatus,
  ExitReasonInfo,
  ModelSource,
  NativeHarnessEventClaim,
  ProcessIdentityRecord,
  ReasoningEffort,
  ReportedStatus,
  RevisionMetadata,
  RunActivityItem,
  RunRecord,
  TaskContract,
  TaskRecord,
  TokenUsageSummary,
} from '../types.js';
import {
  captureWorkspaceSnapshot,
  computeTreeDiff,
  computeUnexpectedFiles,
  runVerificationCommands,
} from '../evidence/index.js';
import {
  buildInitialDelegationPrompt,
  buildResumeSteerPrompt,
  captureProcessIdentity,
  classifyExitReason,
  resolveEffectiveCodexModel,
} from '../adapters/index.js';
import {
  ArchiveStore,
  readJsonWithRetry,
  withDirectoryLock,
  writeAtomicJson,
} from '../observability/index.js';
import { boundActivitySummary } from '../firewall/budgets.js';
import { bindInputs, checkRunInputs, DEFAULT_RUN_MS } from './input-bindings.js';
import { readCheckpoint, saveCheckpoint, targetStillRunning } from './recovery.js';
import { RUNTIME_VERSION } from '../runtime-version.js';
import { summarizeAssessment } from '../handoffs.js';
import { redactSensitiveText } from '../observability/redact.js';

export interface WorkerRunSpec {
  server_version?: string;
  intent?: TaskRecord['intent'];
  data_dir: string;
  task_id: string;
  run_id: string;
  execution_workspace: string;
  prompt: string;
  resume_thread_id: string | null;
  model?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  timeout_ms: number;
}

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKER_ENTRYPOINT_PATH = path.join(SELF_DIR, 'run-worker.js');

export function normalizeWorkspaceComparisonKey(workspacePath: string): string {
  let resolved = path.resolve(workspacePath);
  try { resolved = fs.realpathSync.native(resolved); } catch { /* A removed worktree may no longer exist. */ }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function readTaskRecordLocked(archive: ArchiveStore, taskId: string): TaskRecord {
  const stateFile = archive.taskStateFile(taskId);
  if (!fs.existsSync(stateFile)) {
    throw new Error(`Unknown task_id: "${taskId}".`);
  }
  return readJsonWithRetry<TaskRecord>(stateFile);
}

// Queue admission and delivery can see the same measurement. Preserve the
// previous caller-only format on the first update to an older task.
export function mergeTaskCaller(task: TaskRecord, caller: CallerMetadata): void {
  for (const measurement of [task.caller?.usage, caller.usage]) {
    if (!measurement) continue;
    const records = task.caller_measurements ??= [];
    if (!records.some(m => m.source === measurement.source && m.measurement_id === measurement.measurement_id)) {
      records.push(measurement);
    }
  }
  task.caller = { ...task.caller, ...caller };
}

export function mutateTaskRecord<T>(
  archive: ArchiveStore,
  taskId: string,
  mutator: (task: TaskRecord) => T
): T {
  return withDirectoryLock(archive.taskLockDir(taskId), () => {
    const task = readTaskRecordLocked(archive, taskId);
    const out = mutator(task);
    task.updated_at = new Date().toISOString();
    writeAtomicJson(archive.taskStateFile(taskId), task);
    return out;
  });
}

export function registerTarget(archive: ArchiveStore, taskId: string, runId: string, pid: number | null): void {
  // Record the PID before the slower process lookup, so a crash during lookup
  // leaves a conservative writer reservation, never a falsely free workspace.
  mutateTaskRecord(archive, taskId, task => {
    const run = task.runs.find(r => r.run_id === runId);
    if (!run || task.active_run_id !== runId) throw new Error(`Stale worker for ${taskId}/${runId}.`);
    run.target_pid = pid;
    run.target_identity = null;
  });
  if (pid) {
    const identity = captureProcessIdentity(pid);
    mutateTaskRecord(archive, taskId, task => {
      const run = task.runs.find(r => r.run_id === runId);
      if (run?.target_pid === pid) run.target_identity = identity;
    });
  }
}

function quoteWinCreateProcessArg(value: string): string {
  if (!value) return '""';
  if (!/[\s"]/g.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

const WIN32_HEADLESS_SPAWN_PS = `
$app = $env:PASSBOX_WIN_SPAWN_APP
$cmdLine = $env:PASSBOX_WIN_SPAWN_CMDLINE
$cwd = $env:PASSBOX_WIN_SPAWN_CWD
Remove-Item Env:PASSBOX_WIN_SPAWN_APP -ErrorAction SilentlyContinue
Remove-Item Env:PASSBOX_WIN_SPAWN_CMDLINE -ErrorAction SilentlyContinue
Remove-Item Env:PASSBOX_WIN_SPAWN_CWD -ErrorAction SilentlyContinue
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PassboxWinHeadlessSpawner {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess; public IntPtr hThread;
    public int dwProcessId; public int dwThreadId;
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(
    string app, string cmd, IntPtr pa, IntPtr ta, bool inherit,
    uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  public static int Launch(string app, string cmdLine, string cwd) {
    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(si);
    PROCESS_INFORMATION pi;
    // DETACHED_PROCESS (0x8) | CREATE_NEW_PROCESS_GROUP (0x200) | CREATE_BREAKAWAY_FROM_JOB (0x01000000) | CREATE_NO_WINDOW (0x08000000)
    uint flagsBreakaway = 0x09000208;
    uint flagsFallback = 0x08000208;
    bool ok = CreateProcessW(app, cmdLine, IntPtr.Zero, IntPtr.Zero, false, flagsBreakaway, IntPtr.Zero, cwd, ref si, out pi);
    if (!ok) {
      ok = CreateProcessW(app, cmdLine, IntPtr.Zero, IntPtr.Zero, false, flagsFallback, IntPtr.Zero, cwd, ref si, out pi);
    }
    if (!ok) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return pi.dwProcessId;
  }
}
'@
$pidOut = [PassboxWinHeadlessSpawner]::Launch($app, $cmdLine, $cwd)
$born = 'unknown'
try {
  $proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
  if ($proc -and $proc.StartTime) { $born = $proc.StartTime.ToUniversalTime().ToString('o') }
} catch {}
Write-Output "$pidOut|$born"
`;

/**
 * Spawns the background run worker so it BOTH survives parent MCP exit AND never pops up
 * a blank console window on Windows 11.
 *
 * On Windows, Node.js/libuv maps `detached: true` to `CREATE_NEW_CONSOLE`, triggering Windows
 * Terminal (DefTerm) to pop up an empty window (closing which kills `codex` with `0xC000013A`),
 * whereas `detached: false` attaches the child to libuv's `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
 * job handle so it dies if the parent exits. Calling Win32 `CreateProcessW` directly with
 * `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW`
 * (`0x09000208`) breaks away from libuv's job AND suppresses console creation at the kernel level.
 */
export function spawnDetachedRunWorker(spec: WorkerRunSpec): {
  pid: number | null;
  identity: ProcessIdentityRecord | null;
} {
  const workerArgs = [WORKER_ENTRYPOINT_PATH, spec.data_dir, spec.task_id, spec.run_id];

  if (process.platform === 'win32') {
    const cmdLine = [process.execPath, ...workerArgs].map(quoteWinCreateProcessArg).join(' ');
    try {
      const res = spawnSync(
        'powershell',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WIN32_HEADLESS_SPAWN_PS],
        {
          cwd: spec.execution_workspace,
          env: {
            ...process.env,
            PASSBOX_WIN_SPAWN_APP: process.execPath,
            PASSBOX_WIN_SPAWN_CMDLINE: cmdLine,
            PASSBOX_WIN_SPAWN_CWD: spec.execution_workspace,
          },
          encoding: 'utf8',
          timeout: 8000,
          windowsHide: true,
        }
      );
      if (res.status === 0 && res.stdout) {
        const line = res.stdout.trim().split(/\r?\n/).pop()?.trim() ?? '';
        const [pidStr, bornStr] = line.split('|');
        const pid = Number(pidStr);
        if (Number.isInteger(pid) && pid > 1) {
          return {
            pid,
            identity: { pid, born: bornStr?.trim() || 'unknown' },
          };
        }
      }
    } catch {}
  }

  const child = spawn(process.execPath, workerArgs, {
    cwd: spec.execution_workspace,
    env: process.env,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  child.unref();
  const pid = child.pid ?? null;
  const identity =
    process.platform === 'win32'
      ? pid
        ? { pid, born: 'unknown' }
        : null
      : captureProcessIdentity(pid);
  return { pid, identity };
}

export interface FinalizeRunEvidenceParams {
  review?: RevisionMetadata['review'];
  verificationSkipReason?: 'recovery' | 'skipped';
  archive: ArchiveStore;
  taskId: string;
  runId: string;
  executionStatus: Exclude<ExecutionStatus, 'running'>;
  reportedStatus: ReportedStatus;
  blockers: RevisionMetadata['unverified_blockers'];
  counterEvidence: RevisionMetadata['unverified_counter_evidence'];
  nativeEvents: NativeHarnessEventClaim[];
  exitCode: number | null;
  exitReason?: ExitReasonInfo;
  durationMs?: number;
  resolvedModel?: string | null;
  modelSource?: ModelSource;
  reasoningEffort?: string | null;
  lastEvent?: string | null;
  usage: TokenUsageSummary | null;
  stderrSummary: string;
  skipVerification?: boolean;
  signal?: AbortSignal;
}

/**
 * Collects post-execution Git snapshot, runs independent `verify_commands` (unless canceled),
 * distinguishes execution diff from verification side-effects and pre-run external drift,
 * publishes an immutable revision in M6, and either dispatches any queued steer or transitions idle.
 */
export async function finalizeRunAndPublishRevision(
  params: FinalizeRunEvidenceParams
): Promise<{ publishedRevision: number; spawnedQueuedRunSpec: WorkerRunSpec | null }> {
  const { archive, taskId, runId } = params;
  const taskSnapshot = readTaskRecordLocked(archive, taskId);
  const runSnapshot = taskSnapshot.runs.find((r) => r.run_id === runId);
  if (!runSnapshot) {
    throw new Error(`Run "${runId}" missing on task "${taskId}".`);
  }
  if (runSnapshot.published_revision !== null) {
    return { publishedRevision: runSnapshot.published_revision, spawnedQueuedRunSpec: null };
  }

  if (taskSnapshot.active_run_id !== runId) throw new Error(`Stale worker for ${taskId}/${runId}.`);
  // meta.json commits the revision. A crash before the task pointer was written must
  // never replay verification or replace the evidence already exposed by recall IDs.
  if (fs.existsSync(archive.revisionMetaFile(taskId, taskSnapshot.current_revision + 1))) {
    return commitRevision(params);
  }
  const runPaths = archive.runPaths(taskId, runId);
  const workspace = taskSnapshot.execution_workspace;
  if (targetStillRunning(runSnapshot)) throw new Error(`Writer still active for ${taskId}/${runId}.`);
  const evidenceErrors = new Set<string>();
  let checkpoint: ReturnType<typeof readCheckpoint>;
  try {
    checkpoint = readCheckpoint(runPaths.runDir);
    if (checkpoint) {
      params = { ...params, ...checkpoint.execution, skipVerification: true, verificationSkipReason: 'recovery' };
    }
  } catch {
    evidenceErrors.add('Incomplete workspace evidence: cannot read the finalization checkpoint.');
    params = { ...params, skipVerification: true, verificationSkipReason: 'recovery' };
  }
  const effectiveNativeEvents = [...params.nativeEvents];
  const recordEvidenceError = (error: unknown) => {
    const detail = redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 300);
    evidenceErrors.add(`Incomplete workspace evidence: ${detail}`);
  };
  function snapshotOrFallback(fallbackOid: string) {
    try { return captureWorkspaceSnapshot(workspace); }
    catch (error) {
      recordEvidenceError(error);
      return { ...taskSnapshot.baseline_snapshot, tree_oid: fallbackOid, scope_notes: [] };
    }
  }
  function diff(from: string, to: string) {
    try { return computeTreeDiff(workspace, from, to); }
    catch (error) {
      recordEvidenceError(error);
      // The compatibility counters are placeholders. evidence_incomplete, the
      // diagnostic and an absent execution delta distinguish them from a clean run.
      return computeTreeDiff(workspace, to, to);
    }
  }

  const isCancelRequested = (): boolean =>
    Boolean(params.signal?.aborted || fs.existsSync(runPaths.cancelFlagFile));

  let effectiveExecutionStatus: Exclude<ExecutionStatus, 'running'> =
    isCancelRequested() ? 'canceled' : params.executionStatus;

  // 1. Capture post-Codex execution snapshot
  const execSnap = checkpoint?.snapshot ?? snapshotOrFallback(runSnapshot.pre_run_tree_oid);

  // 2. Run independent verify_commands if configured, enabled, and not canceled
  const hasVerifyCommands = Boolean(taskSnapshot.contract.verify_commands?.length);
  const verifyDisabled =
    process.env.PASSBOX_DISABLE_VERIFY_COMMANDS === '1' ||
    process.env.PASSBOX_DISABLE_VERIFY_COMMANDS?.toLowerCase() === 'true';

  if (
    verifyDisabled &&
    hasVerifyCommands &&
    !params.skipVerification &&
    effectiveExecutionStatus !== 'canceled'
  ) {
    effectiveNativeEvents.push({
      source: 'native_harness_event',
      message: 'verify_commands disabled by PASSBOX_DISABLE_VERIFY_COMMANDS.',
    });
  }

  const shouldVerify =
    !evidenceErrors.size &&
    !params.skipVerification &&
    !verifyDisabled &&
    effectiveExecutionStatus !== 'canceled' &&
    !isCancelRequested() &&
    hasVerifyCommands;

  let verifyOutcome: Awaited<ReturnType<typeof runVerificationCommands>> = checkpoint?.verification ??
    { status: 'not_run', results: [], combinedLog: '', aborted: false, truncated: false };
  if (hasVerifyCommands && !checkpoint?.verification && params.verificationSkipReason === 'recovery') {
    effectiveNativeEvents.push({ source: 'native_harness_event',
      message: 'No complete verification result survived. Recovery did not execute verify_commands.' });
  }

  const recordActivity = (kind: RunActivityItem['kind'], label: string, status: RunActivityItem['status']) =>
    archive.appendRunActivity(taskId, runId, { at: new Date().toISOString(), kind, label, status });

  if (shouldVerify) {
    saveCheckpoint(runPaths.runDir, params, execSnap);
    recordActivity('phase', 'verifying', 'started');
    mutateTaskRecord(archive, taskId, (t) => {
      const r = t.runs.find((x) => x.run_id === runId);
      if (r && r.status === 'running') {
        r.phase = 'verifying';
        r.target_pid = null;
        r.last_event = 'running independent verify_commands';
        r.last_event_at = new Date().toISOString();
      }
    });

    verifyOutcome = await runVerificationCommands(
      workspace,
      taskSnapshot.contract.verify_commands,
      {
        signal: params.signal,
        logFilePath: runPaths.verifyLogFile,
        onCommandEvent(argv, index, status) {
          const [executable, ...args] = argv;
          const displayArgv = [path.isAbsolute(executable) ? path.basename(executable) : executable, ...args];
          const label = displayArgv.map((arg) => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' ');
          recordActivity('command', 'verify[' + index + ']: ' + label, status);
        },
        onChildSpawned(pid) {
          registerTarget(archive, taskId, runId, pid);
        },
      }
    );

    if (verifyOutcome.aborted || isCancelRequested()) {
      effectiveExecutionStatus = 'canceled';
      verifyOutcome.status = 'not_run';
      effectiveNativeEvents.push({
        source: 'native_harness_event',
        message: 'Verification canceled before completion.',
      });
    }
  }

  // A checkpoint also covers an interrupted verification, whose partial writes
  // must be kept separate from Codex changes even when its result is unknown.
  const finalSnap = checkpoint?.finalSnapshot ??
    (shouldVerify || checkpoint ? snapshotOrFallback(execSnap.tree_oid) : execSnap);
  if (!checkpoint && !evidenceErrors.size && params.verificationSkipReason !== 'recovery') {
    saveCheckpoint(runPaths.runDir, { ...params, executionStatus: effectiveExecutionStatus },
      execSnap, verifyOutcome, finalSnap);
  }
  const ledgerDiff = diff(taskSnapshot.baseline_snapshot.tree_oid, finalSnap.tree_oid);
  const deltaDiff = taskSnapshot.baseline_snapshot.tree_oid === taskSnapshot.latest_tree_oid
    ? ledgerDiff
    : diff(taskSnapshot.latest_tree_oid, finalSnap.tree_oid);
  const execDeltaDiff =
    execSnap.tree_oid !== finalSnap.tree_oid
      ? diff(taskSnapshot.latest_tree_oid, execSnap.tree_oid)
      : null;
  const driftDiff =
    taskSnapshot.latest_tree_oid !== runSnapshot.pre_run_tree_oid
      ? diff(taskSnapshot.latest_tree_oid, runSnapshot.pre_run_tree_oid)
      : null;
  const verifySideDiff =
    execSnap.tree_oid !== finalSnap.tree_oid
      ? diff(execSnap.tree_oid, finalSnap.tree_oid)
      : null;

  // The legacy exec_delta includes changes between runs. Keep that interval
  // intact and expose the actual pre-run -> post-execution interval separately.
  const executionDelta = driftDiff
    ? diff(runSnapshot.pre_run_tree_oid, execSnap.tree_oid)
    : execDeltaDiff ?? deltaDiff;
  for (const message of evidenceErrors) effectiveNativeEvents.unshift({ source: 'native_harness_event', message });
  let verificationNotRunReason: RevisionMetadata['verification_not_run_reason'];
  if (verifyOutcome.status === 'not_run') {
    if (!hasVerifyCommands) verificationNotRunReason = 'not_configured';
    else if (effectiveExecutionStatus === 'canceled' || verifyOutcome.aborted) verificationNotRunReason = 'canceled';
    else if (params.skipVerification) verificationNotRunReason = params.verificationSkipReason ?? 'skipped';
    else if (verifyDisabled) verificationNotRunReason = 'disabled';
    else verificationNotRunReason = 'skipped';
  }

  const unexpectedFiles = computeUnexpectedFiles(
    ledgerDiff.files.map((f) => f.path),
    taskSnapshot.contract.expected_files
  );

  const combinedLogs = [
    params.stderrSummary ? `=== codex stderr excerpt ===\n${params.stderrSummary}` : '',
    verifyOutcome.combinedLog,
  ]
    .filter(Boolean)
    .join('\n\n');

  const finishedIso = new Date().toISOString();
  const computedDurationMs =
    params.durationMs ??
    Math.max(0, Date.parse(finishedIso) - Date.parse(runSnapshot.started_at));
  const effectiveExitReason: ExitReasonInfo =
    effectiveExecutionStatus === 'canceled'
      ? classifyExitReason({ executionStatus: 'canceled', exitCode: params.exitCode })
      : (params.exitReason ??
        classifyExitReason({
          executionStatus: effectiveExecutionStatus,
          exitCode: params.exitCode,
        }));

  return commitRevision(params, (task, run, nextRev) => {
    const effectiveModel =
      params.resolvedModel !== undefined ? params.resolvedModel : (run.resolved_model ?? null);
    const effectiveSource =
      params.modelSource ?? run.model_source ?? (run.requested_model ? 'explicit' : 'codex_cli_default');
    const effectiveEffort =
      params.reasoningEffort !== undefined ? params.reasoningEffort : (run.reasoning_effort ?? null);

    const terminalStatus = effectiveExecutionStatus === 'succeeded' ? 'completed'
      : effectiveExecutionStatus === 'canceled' ? 'canceled' : 'failed';
    recordActivity('phase', 'completed', terminalStatus);
    const summary = boundActivitySummary(archive.readRunActivities(taskId, runId));

    return archive.publishImmutableRevision({
      taskId,
      runId,
      revision: nextRev,
      ledgerPatch: ledgerDiff.fullPatch,
      deltaPatch: deltaDiff.fullPatch,
      ledgerPerFilePatches: ledgerDiff.perFilePatches,
      deltaPerFilePatches: deltaDiff.perFilePatches,
      ...(execDeltaDiff ? { execDeltaPatch: execDeltaDiff.fullPatch } : {}),
      ...(!evidenceErrors.size && { executionPatch: executionDelta.fullPatch }),
      ...(verifySideDiff ? { verifySideEffectPatch: verifySideDiff.fullPatch } : {}),
      verifyLogs: combinedLogs,
      ...(fs.existsSync(runPaths.verifyLogFile)
        ? { verifyLogSourceFile: runPaths.verifyLogFile }
        : {}),
      rawTraceSourceFile: runPaths.rawTraceFile,
      metadataWithoutRecall: {
        runtime: run.runtime,
        handoff: summarizeAssessment(run.handoff, params.review?.assessments),
        ...(run.inputs?.length ? { inputs: run.inputs } : {}),
        ...(params.review ? { review: params.review } : {}),
        task_id: taskId,
        run_id: runId,
        revision: nextRev,
        published_at: finishedIso,
        from_tree_oid: task.latest_tree_oid,
        pre_run_tree_oid: runSnapshot.pre_run_tree_oid,
        exec_tree_oid: execSnap.tree_oid,
        final_tree_oid: finalSnap.tree_oid,
        baseline_tree_oid: task.baseline_snapshot.tree_oid,
        execution_status: effectiveExecutionStatus,
        reported_status: params.reportedStatus,
        verification_status: verifyOutcome.status,
        ...(verificationNotRunReason && { verification_not_run_reason: verificationNotRunReason }),
        exit_code: params.exitCode,
        exit_reason: effectiveExitReason,
        duration_ms: computedDurationMs,
        resolved_model: effectiveModel,
        model_source: effectiveSource,
        reasoning_effort: effectiveEffort,
        ledger_totals: ledgerDiff.totals,
        ledger_files: ledgerDiff.files,
        delta_totals: deltaDiff.totals,
        delta_files: deltaDiff.files,
        ...(evidenceErrors.size ? { evidence_incomplete: true } : {
          execution_delta_totals: executionDelta.totals,
          execution_delta_files: executionDelta.files,
        }),
        ...(execDeltaDiff
          ? {
              exec_delta_totals: execDeltaDiff.totals,
              exec_delta_files: execDeltaDiff.files,
            }
          : {}),
        unexpected_files: unexpectedFiles,
        guard_signals: deltaDiff.guardSignals,
        external_drift_files: driftDiff ? driftDiff.files.map((f) => f.path) : [],
        verify_side_effect_files: verifySideDiff ? verifySideDiff.files.map((f) => f.path) : [],
        verify_results: verifyOutcome.results,
        unverified_blockers: params.blockers,
        unverified_counter_evidence: params.counterEvidence,
        native_events: effectiveNativeEvents,
        snapshot_notes: [...evidenceErrors, ...finalSnap.scope_notes],
        usage: params.usage,
        activities: summary.activities,
        activities_omitted_count: summary.omitted_count,
      },
    });
  });
}

function commitRevision(
  params: FinalizeRunEvidenceParams,
  publish?: (task: TaskRecord, run: RunRecord, nextRev: number) => RevisionMetadata
): { publishedRevision: number; spawnedQueuedRunSpec: WorkerRunSpec | null } {
  const { archive, taskId, runId } = params;
  let spawnedQueuedRunSpec: WorkerRunSpec | null = null;
  let publishedRevision = 0;
  mutateTaskRecord(archive, taskId, (task) => {
    const run = task.runs.find((r) => r.run_id === runId);
    if (!run) throw new Error(`Missing run ${taskId}/${runId}.`);
    if (run.published_revision !== null) {
      publishedRevision = run.published_revision;
      return;
    }
    if (task.active_run_id !== runId) throw new Error(`Stale worker for ${taskId}/${runId}.`);
    const nextRev = task.current_revision + 1;
    const exists = fs.existsSync(archive.revisionMetaFile(taskId, nextRev));
    const published = exists || !publish
      ? archive.readRevisionMetadata(taskId, nextRev)
      : publish(task, run, nextRev);
    if (published.task_id !== taskId || published.run_id !== runId || published.revision !== nextRev) {
      throw new Error(`Revision ${nextRev} does not belong to ${taskId}/${runId}.`);
    }
    publishedRevision = nextRev;
    const effectiveExecutionStatus = published.execution_status;
    run.status = effectiveExecutionStatus;
    if (published.handoff) run.handoff = published.handoff;
    run.phase = 'completed';
    run.finished_at = published.published_at;
    run.published_revision = nextRev;
    run.exit_code = published.exit_code ?? null;
    run.exit_reason = published.exit_reason;
    run.duration_ms = published.duration_ms;
    run.resolved_model = published.resolved_model;
    run.model_source = published.model_source;
    run.reasoning_effort = published.reasoning_effort;
    run.target_pid = null;
    run.target_identity = null;
    delete run.recovery_reason;
    if (params.lastEvent) {
      run.last_event = params.lastEvent;
      run.last_event_at = published.published_at;
    }
    run.error_summary = params.stderrSummary || null;

    task.current_revision = nextRev;
    task.latest_tree_oid = published.final_tree_oid;

    // Check FIFO steer queue if execution was not explicitly canceled
    const queue = Array.isArray(task.queued_steers)
      ? [...task.queued_steers]
      : task.queued_steer
        ? [task.queued_steer]
        : [];

    if (queue.length > 0 && effectiveExecutionStatus !== 'canceled' && !run.cancel_requested_at) {
      const queued = queue[0];
      let inputs: NonNullable<RunRecord['inputs']>;
      let startTree: string;
      try {
        if (published.evidence_incomplete) throw new Error('Incomplete evidence.');
        inputs = bindInputs(archive, queued.inputs ?? run.inputs, task.intent, task.repo_root, taskId, task);
        startTree = captureWorkspaceSnapshot(task.execution_workspace).tree_oid;
        checkRunInputs(inputs, startTree, nextRev, queued.expected_revision);
      } catch {
        task.queue_blocked_reason = 'input_or_workspace_unconfirmed';
        task.active_run_id = null;
        task.state = 'idle';
        return;
      }
      queue.shift();
      const timeout_ms = queued.timeout_ms ?? run.timeout_ms ?? DEFAULT_RUN_MS;
      task.queued_steers = queue;
      task.queued_steer = queue[0] ?? null;

      if (queued.caller) mergeTaskCaller(task, queued.caller);
      if (queued.model) {
        task.preferred_model = queued.model;
      }
      if (queued.reasoning_effort) {
        task.preferred_reasoning_effort = queued.reasoning_effort;
      }

      let resumeThreadId: string | null = task.active_thread_id;
      let mode: RunRecord['mode'] = 'resume';
      if (queued.reset_context) {
        if (task.active_thread_id) {
          task.archived_thread_ids.push(task.active_thread_id);
        }
        task.active_thread_id = null;
        resumeThreadId = null;
        mode = 'reset_context';
      } else if (!resumeThreadId) {
        mode = 'reset_context';
      }

      const nextSeq = task.runs.length + 1;
      const nextRunId = `run_${nextSeq}`;
      const nextModel = queued.model ?? task.preferred_model ?? null;
      const nextEffort = queued.reasoning_effort ?? task.preferred_reasoning_effort ?? null;
      const previewModel = resolveEffectiveCodexModel({
        requestedModel: nextModel,
        requestedEffort: nextEffort,
        threadId: resumeThreadId,
      });

      const prompt = buildFollowUpRunPrompt({
        objective: task.objective,
        contract: task.contract,
        instruction: queued.instruction,
        resumeThreadId,
        role: task.role,
        parent_task_id: task.parent_task_id,
        intent: task.intent, goal_id: task.goal_id, inputs,
        changedFilesFromBaseline: published.ledger_files.map((f) => f.path),
      });

      const nextRunPaths = archive.runPaths(taskId, nextRunId);
      const spec: WorkerRunSpec = {
        server_version: RUNTIME_VERSION,
        data_dir: archive.dataDir,
        task_id: taskId,
        run_id: nextRunId,
        execution_workspace: task.execution_workspace,
        prompt,
        resume_thread_id: resumeThreadId,
        model: nextModel,
        reasoning_effort: nextEffort,
        timeout_ms, intent: task.intent,
      };
      writeAtomicJson(nextRunPaths.specFile, spec);

      const nextRun: RunRecord = {
        runtime: { server: RUNTIME_VERSION },
        run_id: nextRunId,
        task_id: taskId,
        sequence: nextSeq,
        mode,
        instruction: queued.instruction,
        status: 'running',
        phase: 'starting',
        thread_id: resumeThreadId,
        resumed_from_thread_id: resumeThreadId,
        worker_pid: null,
        worker_identity: null,
        target_pid: null,
        started_at: new Date().toISOString(),
        finished_at: null,
        cancel_requested_at: null,
        pre_run_tree_oid: startTree,
        inputs, timeout_ms,
        published_revision: null,
        exit_code: null,
        exit_reason: null,
        duration_ms: null,
        error_summary: null,
        requested_model: nextModel,
        resolved_model: previewModel.resolvedModel,
        model_source: previewModel.modelSource,
        reasoning_effort: previewModel.reasoningEffort,
        last_event: 'queued steer dispatched',
        last_event_at: new Date().toISOString(),
      };
      task.runs.push(nextRun);
      task.active_run_id = nextRunId;
      task.state = 'running';
      spawnedQueuedRunSpec = spec;
    } else {
      task.queued_steers = [];
      task.queued_steer = null;
      task.active_run_id = null;
      task.state = 'idle';
    }
  });

  if (spawnedQueuedRunSpec) {
    const specToLaunch: WorkerRunSpec = spawnedQueuedRunSpec;
    const spawned = spawnDetachedRunWorker(specToLaunch);
    mutateTaskRecord(archive, taskId, (task) => {
      const r = task.runs.find((x) => x.run_id === specToLaunch.run_id);
      if (r && r.worker_pid === null) {
        r.worker_pid = spawned.pid;
        r.worker_identity = spawned.identity;
      }
    });
  }

  return { publishedRevision, spawnedQueuedRunSpec };
}

export function buildFollowUpRunPrompt(params: {
  intent?: TaskRecord['intent'];
  goal_id?: string;
  inputs?: RunRecord['inputs'];
  objective: string;
  contract: TaskContract;
  instruction: string;
  resumeThreadId: string | null;
  changedFilesFromBaseline: string[];
  role?: TaskRecord['role'];
  parent_task_id?: TaskRecord['parent_task_id'];
}): string {
  if (params.resumeThreadId) {
    return buildResumeSteerPrompt(params.instruction, params);
  }
  return buildInitialDelegationPrompt({
    objective: params.objective,
    contract: params.contract,
    role: params.role,
    parent_task_id: params.parent_task_id,
    resetInstruction: params.instruction,
    intent: params.intent, goal_id: params.goal_id, inputs: params.inputs,
    existingChangedFiles: params.changedFilesFromBaseline,
  });
}
