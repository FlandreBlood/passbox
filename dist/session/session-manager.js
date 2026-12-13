import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { RUNTIME_VERSION } from '../runtime-version.js';
import { bindInputs, checkRunInputs, DEFAULT_RUN_MS, readIdentifier, readIntent } from './input-bindings.js';
import { deriveTaskTitle } from './task-title.js';
import { BoardSnapshotReader } from './board-snapshot.js';
import { truncateUtf8ByBytes } from '../firewall/budgets.js';
import { buildInitialDelegationPrompt, classifyExitReason, isProcessIdentityAlive, readAndParseExecutorReport, resolveEffectiveCodexModel, sanitizeCallerMetadata, validateModelIdentifier, validateReasoningEffort, } from '../adapters/index.js';
import { captureWorkspaceSnapshot, computeTreeDiff, prepareManagedWorktree, resolveGitWorkspaceRoot, } from '../evidence/index.js';
import { readJsonWithRetry, redactSensitiveText, withDirectoryLockAsync, writeAtomicJson, writeAtomicText, } from '../observability/index.js';
import { buildFollowUpRunPrompt, finalizeRunAndPublishRevision, mergeTaskCaller, mutateTaskRecord, normalizeWorkspaceComparisonKey, readTaskRecordLocked, spawnDetachedRunWorker, } from './run-finalizer.js';
import { targetStillRunning, withRunLease } from './recovery.js';
import { terminateRecordedProcess } from '../adapters/process-tree.js';
function makeTaskId() {
    const stamp = new Date()
        .toISOString()
        .replace(/[-:TZ.]/g, '')
        .slice(2, 14);
    return `pb_${stamp}_${randomUUID().replace(/-/g, '').slice(0, 6)}`;
}
function readTaskLineage(roleInput, parentInput) {
    if (roleInput !== undefined && typeof roleInput !== 'string')
        throw new Error('role must be a string.');
    if (parentInput !== undefined && typeof parentInput !== 'string')
        throw new Error('parent_task_id must be a string.');
    const role = roleInput && truncateUtf8ByBytes(redactSensitiveText(roleInput).replace(/[\s\p{Cc}]+/gu, ' ').trim(), 64).text.trimEnd();
    const parentTaskId = parentInput?.trim();
    if (parentTaskId && redactSensitiveText(parentTaskId) !== parentTaskId) {
        throw new Error('parent_task_id must not contain credentials.');
    }
    if (parentTaskId && !/^[a-zA-Z0-9_-]{1,64}$/.test(parentTaskId)) {
        throw new Error('parent_task_id must be a task ID of up to 64 letters, digits, underscores or hyphens.');
    }
    return { ...(role && { role }), ...(parentTaskId && { parent_task_id: parentTaskId }) };
}
function validateTaskContract(raw) {
    if (!raw)
        return {};
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('`contract` must be an object when provided.');
    }
    const mode = raw.workspace_mode ?? 'snapshot';
    if (mode !== 'snapshot' && mode !== 'worktree') {
        throw new Error('`contract.workspace_mode` must be "snapshot" or "worktree".');
    }
    if (raw.expected_files !== undefined) {
        if (!Array.isArray(raw.expected_files) ||
            raw.expected_files.some((f) => typeof f !== 'string' || !f.trim())) {
            throw new Error('`contract.expected_files` must be an array of non-empty file path strings.');
        }
    }
    if (raw.invariants !== undefined) {
        if (!Array.isArray(raw.invariants) ||
            raw.invariants.some((inv) => !inv ||
                typeof inv !== 'object' ||
                typeof inv.claim !== 'string' ||
                !inv.claim.trim())) {
            throw new Error('`contract.invariants` must be an array of `{ claim, evidence? }` objects.');
        }
    }
    if (raw.acceptance !== undefined) {
        if (!Array.isArray(raw.acceptance) ||
            raw.acceptance.some((a) => typeof a !== 'string' || !a.trim())) {
            throw new Error('`contract.acceptance` must be an array of non-empty strings.');
        }
    }
    if (raw.verify_commands !== undefined) {
        if (!Array.isArray(raw.verify_commands)) {
            throw new Error('`contract.verify_commands` must be an array of `{ argv, timeout_seconds? }`.');
        }
        for (let i = 0; i < raw.verify_commands.length; i++) {
            const cmd = raw.verify_commands[i];
            if (!cmd ||
                typeof cmd !== 'object' ||
                !Array.isArray(cmd.argv) ||
                cmd.argv.length === 0 ||
                cmd.argv.some((arg) => typeof arg !== 'string') ||
                !cmd.argv[0]?.trim()) {
                throw new Error(`contract.verify_commands[${i}].argv must be a non-empty string[] array.`);
            }
        }
    }
    return {
        workspace_mode: mode,
        ...(raw.expected_files ? { expected_files: raw.expected_files } : {}),
        ...(raw.invariants ? { invariants: raw.invariants } : {}),
        ...(raw.acceptance ? { acceptance: raw.acceptance } : {}),
        ...(raw.verify_commands ? { verify_commands: raw.verify_commands } : {}),
    };
}
export const DEFAULT_COLLECT_WAIT_SECONDS = 600;
export function resolveMaxCollectWaitSeconds() {
    const raw = process.env.PASSBOX_MAX_COLLECT_WAIT_SECONDS;
    if (raw !== undefined && raw.trim() !== '') {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
            return Math.max(60, Math.min(Math.floor(parsed), 1800));
        }
    }
    return 1800;
}
export class SessionManager {
    archive;
    lastBornCheckMs = new Map();
    board;
    constructor(archive) {
        this.archive = archive;
        this.board = new BoardSnapshotReader(archive, id => this.getAndReconcileTask(id));
    }
    /**
     * Reconciles a task whose detached worker died unexpectedly without publishing its revision,
     * still collecting deterministic post-crash workspace evidence so nothing is lost.
     */
    async getAndReconcileTask(taskId) {
        if (!/^[A-Za-z0-9_-]{4,80}$/.test(taskId)) {
            throw new Error(`Invalid task_id format: "${taskId}".`);
        }
        const task = readTaskRecordLocked(this.archive, taskId);
        if (task.state !== 'running') {
            this.lastBornCheckMs.delete(taskId);
            return { task, activeRun: null };
        }
        const activeRun = task.runs.find((r) => r.run_id === task.active_run_id) ?? null;
        if (!activeRun) {
            this.lastBornCheckMs.delete(taskId);
            throw new Error(`Cannot confirm workspace ownership: missing active run for ${taskId}.`);
        }
        // Give newly spawned workers a startup window (8000ms) while spawnDetachedRunWorker registers worker_pid
        const ageMs = Date.now() - Date.parse(activeRun.started_at);
        if (activeRun.worker_pid === null && ageMs < 8000) {
            return { task, activeRun };
        }
        const nowMs = Date.now();
        const idleSinceUpdateMs = nowMs - Date.parse(task.updated_at);
        const verifyBorn = idleSinceUpdateMs > 10000 && nowMs - (this.lastBornCheckMs.get(taskId) ?? 0) >= 15000;
        if (verifyBorn) {
            this.lastBornCheckMs.set(taskId, nowMs);
        }
        const alive = activeRun.worker_identity !== null
            ? isProcessIdentityAlive(activeRun.worker_identity, verifyBorn)
            : activeRun.worker_pid !== null &&
                isProcessIdentityAlive({ pid: activeRun.worker_pid, born: 'unknown' }, false);
        if (alive) {
            return { task, activeRun };
        }
        const { runDir } = this.archive.runPaths(taskId, activeRun.run_id);
        await withRunLease(runDir, () => this.recoverRun(taskId, activeRun.run_id));
        const latest = readTaskRecordLocked(this.archive, taskId);
        return { task: latest, activeRun: latest.runs.find(r => r.run_id === latest.active_run_id) ?? null };
    }
    async recoverRun(taskId, runId) {
        // Re-read under the lease: a worker or another MCP server may have just committed.
        const task = readTaskRecordLocked(this.archive, taskId);
        const refreshedRun = task.runs.find(r => r.run_id === runId);
        if (task.active_run_id !== runId || !refreshedRun || refreshedRun.published_revision !== null)
            return;
        if (refreshedRun.worker_pid && isProcessIdentityAlive(refreshedRun.worker_identity ??
            { pid: refreshedRun.worker_pid, born: 'unknown' }, true))
            return;
        if (targetStillRunning(refreshedRun)) {
            if (!refreshedRun.recovery_reason) {
                mutateTaskRecord(this.archive, taskId, current => {
                    const run = current.runs.find(r => r.run_id === runId);
                    if (!run || current.active_run_id !== runId)
                        return;
                    run.phase = 'awaiting_target_exit';
                    run.recovery_reason = 'Worker exited. Waiting for the writer to exit before releasing the workspace.';
                    run.last_event = run.recovery_reason;
                    run.last_event_at = new Date().toISOString();
                });
            }
            return;
        }
        const runPaths = this.archive.runPaths(taskId, runId);
        const parsedReport = readAndParseExecutorReport(runPaths.lastMessageFile, null);
        let stderrSummary = '';
        if (fs.existsSync(runPaths.stderrFile)) {
            try {
                stderrSummary = fs.readFileSync(runPaths.stderrFile, 'utf8').slice(-600);
            }
            catch { }
        }
        const wasCanceled = Boolean(refreshedRun.cancel_requested_at || fs.existsSync(runPaths.cancelFlagFile));
        const recStatus = wasCanceled ? 'canceled' : 'failed';
        await finalizeRunAndPublishRevision({
            archive: this.archive,
            taskId,
            runId: refreshedRun.run_id,
            executionStatus: recStatus,
            reportedStatus: parsedReport.reportedStatus,
            review: parsedReport.report?.review,
            blockers: parsedReport.report?.blockers ?? [],
            counterEvidence: parsedReport.report?.counter_evidence ?? [],
            nativeEvents: [
                {
                    source: 'native_harness_event',
                    message: wasCanceled
                        ? 'Execution terminated on cancellation.'
                        : 'Worker process exited unexpectedly; recovered workspace evidence.',
                },
            ],
            exitCode: null,
            exitReason: classifyExitReason({
                executionStatus: recStatus,
                exitCode: null,
                workerCrashed: !wasCanceled,
            }),
            usage: null,
            stderrSummary,
            skipVerification: true,
            verificationSkipReason: 'recovery',
        });
    }
    async ensureWorkspaceAvailableForWrite(executionWorkspace, excludeTaskId) {
        const targetKey = normalizeWorkspaceComparisonKey(executionWorkspace);
        const taskDirs = this.archive.listTaskIds();
        for (const otherId of taskDirs) {
            if (otherId === excludeTaskId)
                continue;
            const stateFile = this.archive.taskStateFile(otherId);
            if (!fs.existsSync(stateFile))
                continue;
            const other = readJsonWithRetry(stateFile);
            if (other.state !== 'running')
                continue;
            if (normalizeWorkspaceComparisonKey(other.execution_workspace) !== targetKey)
                continue;
            const { task: reconciled } = await this.getAndReconcileTask(otherId);
            if (reconciled.state === 'running') {
                throw new Error(`Workspace "${executionWorkspace}" already has an active running task ("${otherId}"). ` +
                    `Collect, steer, or cancel "${otherId}", or set contract.workspace_mode="worktree".`);
            }
        }
    }
    async delegate(params, reserve) {
        if (!params.objective || typeof params.objective !== 'string' || !params.objective.trim()) {
            throw new Error('`objective` is required and must be a non-empty string.');
        }
        const contract = validateTaskContract(params.contract);
        const intent = readIntent(params.intent);
        const lineage = {
            ...(intent && { intent }),
            ...(params.goal_id !== undefined && { goal_id: readIdentifier(params.goal_id, 'goal_id') }),
            ...readTaskLineage(params.contract?.role, params.contract?.parent_task_id),
            ...readTaskLineage(params.role, params.parent_task_id),
        };
        const repoRoot = resolveGitWorkspaceRoot(params.workspace);
        const inputs = bindInputs(this.archive, params.inputs, intent, repoRoot);
        const timeout_ms = params.timeoutMs ?? DEFAULT_RUN_MS;
        const requestedModel = validateModelIdentifier(params.model);
        const requestedEffort = validateReasoningEffort(params.reasoningEffort);
        const caller = sanitizeCallerMetadata(params.caller);
        const workspaceMode = contract.workspace_mode ?? 'snapshot';
        const previewModel = resolveEffectiveCodexModel({
            requestedModel,
            requestedEffort,
        });
        const taskId = makeTaskId();
        const runId = 'run_1';
        const prompt = buildInitialDelegationPrompt({
            objective: params.objective,
            contract,
            inputs,
            ...lineage,
        });
        const { executionWorkspace, spec } = await withDirectoryLockAsync(this.archive.globalLockDir(), async () => {
            if (workspaceMode === 'snapshot') {
                await this.ensureWorkspaceAvailableForWrite(repoRoot);
            }
            let baselineSnapshot = captureWorkspaceSnapshot(repoRoot);
            const pinned = inputs.find(ref => ref.relation === 'reviews');
            if (pinned && workspaceMode === 'worktree') {
                baselineSnapshot = { ...baselineSnapshot, tree_oid: pinned.tree_oid,
                    scope_notes: [`Review input ${pinned.task_id} r${pinned.revision}`] };
            }
            checkRunInputs(inputs, baselineSnapshot.tree_oid, 0);
            // An interrupted worktree creation is also an uncertain external effect.
            reserve?.();
            const execWs = workspaceMode === 'worktree'
                ? prepareManagedWorktree(repoRoot, taskId, this.archive.worktreesRootDir(), baselineSnapshot)
                : repoRoot;
            if (pinned && workspaceMode === 'worktree') {
                const actual = captureWorkspaceSnapshot(execWs);
                checkRunInputs(inputs, actual.tree_oid, 0);
                baselineSnapshot = actual;
            }
            const runPaths = this.archive.runPaths(taskId, runId);
            const runSpec = {
                server_version: RUNTIME_VERSION,
                intent,
                data_dir: this.archive.dataDir,
                task_id: taskId,
                run_id: runId,
                execution_workspace: execWs,
                prompt,
                resume_thread_id: null,
                model: requestedModel,
                reasoning_effort: requestedEffort,
                timeout_ms,
            };
            writeAtomicJson(runPaths.specFile, runSpec);
            const now = new Date().toISOString();
            const initialRun = {
                runtime: { server: RUNTIME_VERSION },
                inputs, timeout_ms,
                run_id: runId,
                task_id: taskId,
                sequence: 1,
                mode: 'initial',
                instruction: params.objective.trim(),
                status: 'running',
                phase: 'starting',
                thread_id: null,
                resumed_from_thread_id: null,
                worker_pid: null,
                worker_identity: null,
                target_pid: null,
                started_at: now,
                finished_at: null,
                cancel_requested_at: null,
                pre_run_tree_oid: baselineSnapshot.tree_oid,
                published_revision: null,
                exit_code: null,
                exit_reason: null,
                duration_ms: null,
                error_summary: null,
                requested_model: requestedModel,
                resolved_model: previewModel.resolvedModel,
                model_source: previewModel.modelSource,
                reasoning_effort: previewModel.reasoningEffort,
                last_event: 'launching codex exec',
                last_event_at: now,
            };
            const taskRecord = {
                ...lineage,
                task_id: taskId,
                title: deriveTaskTitle(params.objective, params.title),
                objective: params.objective.trim(),
                requested_workspace: params.workspace,
                repo_root: repoRoot,
                execution_workspace: execWs,
                workspace_mode: workspaceMode,
                contract,
                state: 'running',
                created_at: now,
                updated_at: now,
                baseline_snapshot: baselineSnapshot,
                latest_tree_oid: baselineSnapshot.tree_oid,
                current_revision: 0,
                active_run_id: runId,
                active_thread_id: null,
                archived_thread_ids: [],
                queued_steer: null,
                queued_steers: [],
                caller,
                caller_measurements: caller?.usage ? [caller.usage] : undefined,
                preferred_model: requestedModel,
                preferred_reasoning_effort: requestedEffort,
                runs: [initialRun],
            };
            writeAtomicJson(this.archive.taskStateFile(taskId), taskRecord);
            this.archive.writeCoordinatorActivity(taskId, {
                caller,
                last_action: 'delegated',
                last_action_at: now,
                last_action_detail: `${runId} (initial)`,
            });
            return { executionWorkspace: execWs, spec: runSpec };
        });
        const spawned = spawnDetachedRunWorker(spec);
        mutateTaskRecord(this.archive, taskId, (task) => {
            const r = task.runs.find((x) => x.run_id === runId);
            if (r && r.worker_pid === null) {
                r.worker_pid = spawned.pid;
                r.worker_identity = spawned.identity;
            }
        });
        return {
            task_id: taskId,
            run_id: runId,
            state: 'running',
            revision: 0,
            workspace_mode: workspaceMode,
            execution_workspace: redactSensitiveText(executionWorkspace),
            ...lineage,
            queued_steers: [],
            queued_steers_count: 0,
            model: previewModel.resolvedModel,
            model_source: previewModel.modelSource,
            reasoning_effort: previewModel.reasoningEffort,
        };
    }
    /**
     * Event-driven long wait for `passbox_collect`.
     * Transport cancellation (`signal`) resolves immediately without terminating the task!
     */
    async waitForCollect(params) {
        const started = Date.now();
        let { task, activeRun } = await this.getAndReconcileTask(params.taskId);
        const waitSec = Math.max(0, Math.min(params.waitSeconds ?? DEFAULT_COLLECT_WAIT_SECONDS, resolveMaxCollectWaitSeconds()));
        const hasUnseenRevision = task.current_revision > 0 &&
            (params.sinceRevision === undefined || params.sinceRevision < task.current_revision);
        // Return immediately if task is idle, wait_seconds is 0, or caller already has a newer revision to read
        if (task.state === 'idle' || waitSec === 0 || hasUnseenRevision) {
            if (task.current_revision > 0) {
                this.archive.writeCoordinatorActivity(params.taskId, {
                    last_action: 'collected',
                    last_action_detail: `rev-${task.current_revision}`,
                    collecting_since: null,
                    collecting_until: null,
                    collecting_wait_seconds: null,
                });
            }
            return { task, activeRun, waitedMs: Date.now() - started };
        }
        const initialRevision = task.current_revision;
        const deadline = started + waitSec * 1000;
        const taskDir = this.archive.taskDir(params.taskId);
        this.archive.writeCoordinatorActivity(params.taskId, {
            last_action: 'collecting',
            last_action_at: new Date(started).toISOString(),
            last_action_detail: `${activeRun?.run_id ?? 'active'} (${waitSec}s)`,
            collecting_since: new Date(started).toISOString(),
            collecting_until: new Date(deadline).toISOString(),
            collecting_wait_seconds: waitSec,
        });
        await new Promise((resolve) => {
            let settled = false;
            let watcher = null;
            let pollTimer = null;
            let progressTimer = null;
            let deadlineTimer = null;
            let checking = false;
            let lastReportedPhase = activeRun?.phase ?? 'running';
            let lastProgressAt = started;
            const emitProgress = () => {
                if (!params.onProgress || settled)
                    return;
                try {
                    params.onProgress({
                        phase: activeRun?.phase ?? 'running',
                        elapsedSeconds: Math.max(0, Math.floor((Date.now() - started) / 1000)),
                        totalSeconds: Math.ceil(waitSec),
                        lastEvent: activeRun?.last_event ?? null,
                    });
                }
                catch { }
            };
            const finish = () => {
                if (settled)
                    return;
                settled = true;
                if (watcher) {
                    try {
                        watcher.close();
                    }
                    catch { }
                }
                if (pollTimer)
                    clearInterval(pollTimer);
                if (progressTimer)
                    clearInterval(progressTimer);
                if (deadlineTimer)
                    clearTimeout(deadlineTimer);
                params.signal?.removeEventListener('abort', finish);
                resolve();
            };
            const checkProgress = async () => {
                if (settled || checking)
                    return;
                checking = true;
                try {
                    const next = await this.getAndReconcileTask(params.taskId);
                    task = next.task;
                    activeRun = next.activeRun;
                    if (task.current_revision > initialRevision || task.state === 'idle') {
                        finish();
                    }
                    else if (Date.now() >= deadline) {
                        finish();
                    }
                    else if (params.onProgress) {
                        const now = Date.now();
                        const currentPhase = activeRun?.phase ?? 'running';
                        if (currentPhase !== lastReportedPhase && now - lastProgressAt >= 1000) {
                            lastReportedPhase = currentPhase;
                            lastProgressAt = now;
                            emitProgress();
                        }
                    }
                }
                catch {
                    finish();
                }
                finally {
                    checking = false;
                }
            };
            try {
                watcher = fs.watch(taskDir, () => {
                    void checkProgress();
                });
                watcher.on('error', () => { });
            }
            catch { }
            pollTimer = setInterval(() => {
                void checkProgress();
            }, 500);
            if (params.onProgress) {
                progressTimer = setInterval(() => {
                    const now = Date.now();
                    if (now - lastProgressAt >= 5000) {
                        lastProgressAt = now;
                        lastReportedPhase = activeRun?.phase ?? lastReportedPhase;
                        emitProgress();
                    }
                }, 15000);
            }
            deadlineTimer = setTimeout(finish, Math.max(10, deadline - Date.now()));
            params.signal?.addEventListener('abort', finish, { once: true });
            if (params.signal?.aborted)
                finish();
        });
        const latest = await this.getAndReconcileTask(params.taskId);
        this.archive.writeCoordinatorActivity(params.taskId, {
            last_action: latest.task.state === 'idle' ? 'collected' : 'collecting',
            last_action_detail: latest.task.state === 'idle'
                ? `rev-${latest.task.current_revision}`
                : `unchanged (rev-${latest.task.current_revision})`,
            collecting_since: null,
            collecting_until: null,
            collecting_wait_seconds: null,
        });
        return {
            task: latest.task,
            activeRun: latest.activeRun,
            waitedMs: Date.now() - started,
        };
    }
    async steer(params, reserve) {
        if (!params.instruction ||
            typeof params.instruction !== 'string' ||
            !params.instruction.trim()) {
            throw new Error('`instruction` is required and must be a non-empty string.');
        }
        if (params.resetContext !== undefined && typeof params.resetContext !== 'boolean') {
            throw new Error('reset_context must be a boolean.');
        }
        const resetContext = params.resetContext === true;
        const requestedModel = validateModelIdentifier(params.model);
        const requestedEffort = validateReasoningEffort(params.reasoningEffort);
        const caller = sanitizeCallerMetadata(params.caller);
        const { task, activeRun } = await this.getAndReconcileTask(params.taskId);
        const comparing = Array.isArray(params.inputs) && params.inputs.some(input => input?.review_phase === 'compare');
        let stoppedRunId = null;
        let baseRevision = params.expected_revision;
        // Use the locked state for both queue admission and immediate launches. A
        // publication or cancellation can intervene after getAndReconcileTask().
        const assertCanSteer = (t) => {
            const latest = t.runs.at(-1);
            if (t.queue_blocked_reason || (t.state === 'idle' && (t.queued_steers?.length || t.queued_steer))) {
                throw new Error('Pending guidance needs review. Use passbox_cancel to discard the blocked queue before reissuing it.');
            }
            if (t.state === 'running' && (!t.active_run_id || latest?.run_id !== t.active_run_id)) {
                throw new Error(`Cannot confirm active writer for ${t.task_id}.`);
            }
            const canceling = (run) => run && (run.cancel_requested_at ||
                fs.existsSync(this.archive.runPaths(t.task_id, run.run_id).cancelFlagFile));
            if ((t.state === 'running' && canceling(latest)) ||
                (!resetContext && activeRun && activeRun.run_id !== t.active_run_id &&
                    canceling(t.runs.find(r => r.run_id === activeRun.run_id)))) {
                throw new Error('Cancellation already requested. Refresh the task before submitting new guidance.');
            }
            const previousPhase = latest?.inputs?.find(ref => ref.relation === 'reviews')?.review_phase;
            if (resetContext && (previousPhase || comparing)) {
                throw new Error('reset_context cannot replace a staged review. Start a new independent review task.');
            }
            if ((comparing || (params.inputs === undefined && previousPhase === 'compare')) && t.state === 'running') {
                throw new Error('Collect the independent review before starting a comparison. Comparisons cannot be queued.');
            }
            if (comparing && previousPhase === 'independent' && params.expected_revision === undefined) {
                throw new Error('A comparison requires expected_revision for the completed independent review.');
            }
            if (baseRevision !== undefined && (t.state === 'idle' || resetContext || comparing) && baseRevision !== t.current_revision) {
                throw new Error(`Expected revision ${baseRevision}, found ${t.current_revision}.`);
            }
        };
        const prepare = (t) => {
            assertCanSteer(t);
            const latest = t.runs.at(-1);
            const inputs = bindInputs(this.archive, params.inputs ?? latest?.inputs, t.intent, t.repo_root, t.task_id, t);
            return { inputs, timeout_ms: params.timeoutMs ?? latest?.timeout_ms ?? DEFAULT_RUN_MS };
        };
        const enqueue = (t) => {
            if (resetContext) {
                throw new Error(`Cannot start reset_context run for "${t.task_id}": active run "${t.active_run_id}" is running.`);
            }
            const { inputs, timeout_ms } = prepare(t);
            const queue = t.queued_steers ?? (t.queued_steer ? [t.queued_steer] : []);
            reserve?.();
            if (caller)
                mergeTaskCaller(t, caller);
            queue.push({
                instruction: params.instruction.trim(), reset_context: false, queued_at: new Date().toISOString(),
                inputs, timeout_ms, expected_revision: params.expected_revision,
                ...(requestedModel ? { model: requestedModel } : {}),
                ...(requestedEffort ? { reasoning_effort: requestedEffort } : {}),
                ...(caller ? { caller } : {}),
            });
            t.queued_steers = queue;
            t.queued_steer = queue[0];
            return { action: 'queued', active_run_id: t.active_run_id, queue_position: queue.length };
        };
        const queuedResponse = (queued) => {
            this.archive.writeCoordinatorActivity(params.taskId, {
                ...(caller ? { caller } : {}),
                last_action: 'queued_steer',
                last_action_detail: `queue #${queued.queue_position}`,
            });
            return {
                task_id: params.taskId, ...queued, queued_count: queued.queue_position,
                delivery: 'queued_for_next_run', realtime_steer: 'unsupported_in_cli_mode',
            };
        };
        assertCanSteer(task);
        if (activeRun && !resetContext) {
            const queued = mutateTaskRecord(this.archive, params.taskId, t => {
                if (t.state === 'running')
                    return enqueue(t);
                assertCanSteer(t);
                return null;
            });
            if (queued)
                return queuedResponse(queued);
        }
        if (activeRun && resetContext) {
            stoppedRunId = activeRun.run_id;
            await this.stopRun(params.taskId, stoppedRunId, t => {
                prepare(t);
                reserve?.();
            });
            const afterCancel = await this.getAndReconcileTask(params.taskId);
            if (afterCancel.task.state !== 'idle' || afterCancel.activeRun !== null) {
                throw new Error(`Cannot start reset_context run for "${params.taskId}": previous run "${stoppedRunId}" is still active.`);
            }
            // Our cancellation publishes one revision. Never replace a subsequent writer.
            baseRevision = afterCancel.task.runs.find(r => r.run_id === stoppedRunId)?.published_revision ?? afterCancel.task.current_revision;
        }
        const decision = await withDirectoryLockAsync(this.archive.globalLockDir(), async () => {
            // A snapshot delegate can target the execution directory of an idle managed worktree.
            await this.ensureWorkspaceAvailableForWrite(task.execution_workspace, params.taskId);
            const preRunSnap = captureWorkspaceSnapshot(task.execution_workspace);
            let ledgerSoFar;
            try {
                ledgerSoFar = computeTreeDiff(task.execution_workspace, task.baseline_snapshot.tree_oid, preRunSnap.tree_oid);
            }
            catch (err) {
                throw new Error('Cannot compare this workspace with its baseline. Check Git objects or start a new task.', { cause: err });
            }
            return mutateTaskRecord(this.archive, params.taskId, t => {
                if (t.state === 'running')
                    return enqueue(t);
                const { inputs, timeout_ms } = prepare(t);
                checkRunInputs(inputs, preRunSnap.tree_oid, t.current_revision, baseRevision);
                if (caller)
                    mergeTaskCaller(t, caller);
                if (requestedModel)
                    t.preferred_model = requestedModel;
                if (requestedEffort)
                    t.preferred_reasoning_effort = requestedEffort;
                let launchedMode;
                let resumeThreadId = t.active_thread_id;
                let runMode = 'resume';
                if (resetContext) {
                    if (t.active_thread_id) {
                        t.archived_thread_ids.push(t.active_thread_id);
                    }
                    t.active_thread_id = null;
                    resumeThreadId = null;
                    runMode = 'reset_context';
                    launchedMode = 'reset_context';
                }
                else if (!resumeThreadId) {
                    runMode = 'reset_context';
                    launchedMode = 'fresh_thread_no_prior_session';
                }
                else {
                    launchedMode = 'resume';
                }
                const nextSeq = t.runs.length + 1;
                const launchedRunId = `run_${nextSeq}`;
                const effectiveReqModel = requestedModel ?? t.preferred_model ?? null;
                const effectiveReqEffort = requestedEffort ?? t.preferred_reasoning_effort ?? null;
                const previewModel = resolveEffectiveCodexModel({
                    requestedModel: effectiveReqModel,
                    requestedEffort: effectiveReqEffort,
                    threadId: resumeThreadId,
                });
                const prompt = buildFollowUpRunPrompt({
                    objective: t.objective,
                    contract: t.contract,
                    instruction: params.instruction.trim(),
                    resumeThreadId,
                    role: t.role,
                    parent_task_id: t.parent_task_id,
                    inputs, intent: t.intent, goal_id: t.goal_id,
                    changedFilesFromBaseline: ledgerSoFar.files.map((f) => f.path),
                });
                const runPaths = this.archive.runPaths(params.taskId, launchedRunId);
                const spec = {
                    server_version: RUNTIME_VERSION,
                    data_dir: this.archive.dataDir,
                    task_id: params.taskId,
                    run_id: launchedRunId,
                    execution_workspace: t.execution_workspace,
                    prompt,
                    resume_thread_id: resumeThreadId,
                    model: effectiveReqModel,
                    reasoning_effort: effectiveReqEffort,
                    timeout_ms, intent: t.intent,
                };
                reserve?.();
                writeAtomicJson(runPaths.specFile, spec);
                const now = new Date().toISOString();
                const newRun = {
                    runtime: { server: RUNTIME_VERSION },
                    inputs, timeout_ms,
                    run_id: launchedRunId,
                    task_id: params.taskId,
                    sequence: nextSeq,
                    mode: runMode,
                    instruction: params.instruction.trim(),
                    status: 'running',
                    phase: 'starting',
                    thread_id: resumeThreadId,
                    resumed_from_thread_id: resumeThreadId,
                    worker_pid: null,
                    worker_identity: null,
                    target_pid: null,
                    started_at: now,
                    finished_at: null,
                    cancel_requested_at: null,
                    pre_run_tree_oid: preRunSnap.tree_oid,
                    published_revision: null,
                    exit_code: null,
                    exit_reason: null,
                    duration_ms: null,
                    error_summary: null,
                    requested_model: effectiveReqModel,
                    resolved_model: previewModel.resolvedModel,
                    model_source: previewModel.modelSource,
                    reasoning_effort: previewModel.reasoningEffort,
                    last_event: resumeThreadId ? 'resuming codex thread' : 'launching clean codex thread',
                    last_event_at: now,
                };
                t.runs.push(newRun);
                t.active_run_id = launchedRunId;
                t.state = 'running';
                return { action: 'started', spec, launchedMode, previewModel };
            });
        });
        if (decision.action === 'queued')
            return queuedResponse(decision);
        const { spec, launchedMode, previewModel } = decision;
        const spawned = spawnDetachedRunWorker(spec);
        mutateTaskRecord(this.archive, params.taskId, t => {
            const r = t.runs.find(x => x.run_id === spec.run_id);
            if (r && r.worker_pid === null) {
                r.worker_pid = spawned.pid;
                r.worker_identity = spawned.identity;
            }
        });
        this.archive.writeCoordinatorActivity(params.taskId, {
            ...(caller ? { caller } : {}),
            last_action: 'steered',
            last_action_detail: `${spec.run_id} (${launchedMode})`,
        });
        return {
            task_id: params.taskId,
            action: 'started',
            delivery: stoppedRunId ? 'executed_after_stopping_prior_run' : 'started_immediately',
            mode: launchedMode,
            run_id: spec.run_id,
            ...(spec.resume_thread_id ? { thread_id: spec.resume_thread_id } : {}),
            ...(stoppedRunId ? { stopped_prior_run_id: stoppedRunId } : {}),
            model: previewModel.resolvedModel,
            model_source: previewModel.modelSource,
            reasoning_effort: previewModel.reasoningEffort,
        };
    }
    async cancel(taskId, expectedRunId) {
        return this.stopRun(taskId, expectedRunId);
    }
    async stopRun(taskId, expectedRunId, beforeCancel) {
        if (!/^[A-Za-z0-9_-]{4,80}$/.test(taskId))
            throw new Error(`Invalid task_id format: "${taskId}".`);
        // Fence the current run and clear its queue *before* crash reconciliation can
        // dispatch another writer. Transport cancellation never calls this method.
        const initial = mutateTaskRecord(this.archive, taskId, task => {
            const run = task.runs.find(r => r.run_id === task.active_run_id);
            if (expectedRunId !== undefined && expectedRunId !== task.active_run_id) {
                throw new Error('The active run changed. Refresh the task before canceling.');
            }
            if (task.state === 'running' && !run)
                throw new Error(`Cannot confirm active writer for ${taskId}.`);
            beforeCancel?.(task);
            const discarded = task.queued_steers?.length ?? (task.queued_steer ? 1 : 0);
            task.queued_steer = null;
            task.queued_steers = [];
            delete task.queue_blocked_reason;
            if (run && task.state === 'running') {
                run.cancel_requested_at ??= new Date().toISOString();
                writeAtomicText(this.archive.runPaths(taskId, run.run_id).cancelFlagFile, `${run.cancel_requested_at}\n`);
                return { activeRun: run, task, discarded };
            }
            return { activeRun: null, task, discarded };
        });
        const discarded = initial.discarded ? { discarded_steers_count: initial.discarded } : {};
        if (!initial.activeRun) {
            return {
                task_id: taskId,
                canceled: false,
                ...discarded,
                already_idle: true,
                confirmed_exited: true,
                state: 'idle',
                revision: initial.task.current_revision,
            };
        }
        const runToCancel = initial.activeRun;
        this.archive.writeCoordinatorActivity(taskId, {
            last_action: 'canceled',
            last_action_detail: runToCancel.run_id,
            collecting_since: null,
            collecting_until: null,
            collecting_wait_seconds: null,
        });
        const buildCancelResult = (finalTask) => {
            const targetRun = finalTask.runs.find((r) => r.run_id === runToCancel.run_id);
            const wasCanceled = targetRun?.status === 'canceled';
            return {
                task_id: taskId,
                canceled: wasCanceled,
                ...discarded,
                ...(wasCanceled
                    ? {}
                    : {
                        ...(targetRun?.status === 'running'
                            ? { pending: true, recovery_reason: targetRun.recovery_reason ?? 'Waiting for writer exit.' }
                            : { completed_before_cancel: true }),
                        execution_status: targetRun?.status ?? 'unknown',
                    }),
                confirmed_exited: finalTask.state === 'idle',
                canceled_run_id: runToCancel.run_id,
                state: finalTask.state,
                revision: finalTask.current_revision,
            };
        };
        // Wait up to 10s for run-worker to capture evidence and publish the canceled revision cleanly
        const waitDeadline = Date.now() + 10000;
        while (Date.now() < waitDeadline) {
            const check = await this.getAndReconcileTask(taskId);
            if (check.task.state === 'idle' || check.activeRun?.run_id !== runToCancel.run_id) {
                return buildCancelResult(check.task);
            }
            if (check.activeRun.phase === 'awaiting_target_exit') {
                const sent = await terminateRecordedProcess(check.activeRun.target_pid, check.activeRun.target_identity);
                if (!sent)
                    return buildCancelResult(check.task);
            }
            await new Promise((r) => setTimeout(r, 120));
        }
        // Hard kill worker if still stuck past grace period, then reconcile evidence synchronously
        const latestBeforeKill = readTaskRecordLocked(this.archive, taskId);
        const stuckRun = latestBeforeKill.runs.find((r) => r.run_id === runToCancel.run_id);
        if (stuckRun && latestBeforeKill.active_run_id === stuckRun.run_id) {
            await terminateRecordedProcess(stuckRun.target_pid, stuckRun.target_identity);
            await terminateRecordedProcess(stuckRun.worker_pid, stuckRun.worker_identity);
        }
        const finalCheck = await this.getAndReconcileTask(taskId);
        return buildCancelResult(finalCheck.task);
    }
    getBoardSnapshot(options) {
        return this.board.read(options);
    }
}
