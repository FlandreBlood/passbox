import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { captureProcessIdentity } from '../src/adapters/process-tree.js';
import { captureWorkspaceSnapshot } from '../src/evidence/index.js';
import { PassboxToolDispatcher } from '../src/interface/tools.js';
import { writeAtomicJson } from '../src/observability/index.js';
import { saveCheckpoint, withRunLease } from '../src/session/recovery.js';
import { finalizeRunAndPublishRevision, type FinalizeRunEvidenceParams } from '../src/session/run-finalizer.js';
import type { TaskRecord } from '../src/types.js';
import { createTempGitRepo } from './helpers/temp-git.js';

function fixture(t: TestContext) {
  const { repoDir, cleanup } = createTempGitRepo();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-recovery-'));
  t.after(() => { cleanup(); fs.rmSync(dir, { recursive: true, force: true }); });
  const dispatcher = new PassboxToolDispatcher(dir);
  const { archive, sessionManager: manager } = dispatcher;
  const taskId = 'task_test';
  const runId = 'run_1';
  const started = new Date(Date.now() - 30000).toISOString();
  const snap = captureWorkspaceSnapshot(repoDir);
  const counter = path.join(repoDir, 'verification.txt');
  const task: TaskRecord = {
    task_id: taskId, objective: 'recover evidence', requested_workspace: repoDir,
    repo_root: repoDir, execution_workspace: repoDir, workspace_mode: 'snapshot',
    contract: { verify_commands: [{ argv: [process.execPath, '-e',
      `require('fs').appendFileSync('verification.txt', 'ran\\n')`] }] },
    state: 'running', created_at: started, updated_at: started, baseline_snapshot: snap,
    latest_tree_oid: snap.tree_oid, current_revision: 0, active_run_id: runId,
    active_thread_id: null, archived_thread_ids: [], queued_steer: null, queued_steers: [],
    runs: [{ run_id: runId, task_id: taskId, sequence: 1, mode: 'initial', instruction: 'test',
      status: 'running', phase: 'executing', thread_id: null, resumed_from_thread_id: null,
      worker_pid: null, worker_identity: null, target_pid: null, started_at: started,
      finished_at: null, cancel_requested_at: null, pre_run_tree_oid: snap.tree_oid,
      published_revision: null, exit_code: null, error_summary: null }],
  };
  const save = () => writeAtomicJson(archive.taskStateFile(taskId), task);
  save();
  const params: FinalizeRunEvidenceParams = { archive, taskId, runId, executionStatus: 'succeeded',
    reportedStatus: 'completed', blockers: [], counterEvidence: [], nativeEvents: [], exitCode: 0,
    usage: null, stderrSummary: '' };
  const meta = () => archive.readRevisionMetadata(taskId, 1);
  const { runDir } = archive.runPaths(taskId, runId);
  return { dispatcher, archive, manager, taskId, task, params, meta, save, runDir, counter, repoDir };
}

it('concurrent fleet and status recovery never replay verification and publish one revision', async t => {
  const { archive, dispatcher, manager, taskId, meta, runDir, counter } = fixture(t);
  await withRunLease(runDir, async () => {
    assert.equal((await manager.getAndReconcileTask(taskId)).task.state, 'running');
  });
  const results = await Promise.all([
    dispatcher.callTool('passbox_ui_snapshot', { include_detail: false }),
    new PassboxToolDispatcher(archive.dataDir).callTool('passbox_status', { task_id: taskId }),
  ]);
  for (const result of results) assert.ok(!result.isError, result.content[0]?.text);
  assert.equal(fs.existsSync(counter), false);
  assert.equal(meta().verification_status, 'not_run');
  assert.equal(meta().verification_not_run_reason, 'recovery');
  assert.equal((await manager.getAndReconcileTask(taskId)).task.current_revision, 1);
  assert.equal(meta().activities?.filter(a => a.label === 'completed').length, 1);
});

for (const committed of [false, true]) {
  it(`recovers a crash ${committed ? 'after' : 'before'} publishing meta.json without another verification`, async t => {
    const { archive, manager, taskId, params, meta, counter } = fixture(t);
    const publish = archive.publishImmutableRevision.bind(archive);
    const fail = t.mock.method(archive, 'publishImmutableRevision', (input: Parameters<typeof publish>[0]) => {
      if (committed) publish(input);
      throw new Error('simulated publication interruption');
    });
    await assert.rejects(finalizeRunAndPublishRevision(params), /simulated publication interruption/);
    fail.mock.restore();
    const original = committed ? fs.readFileSync(archive.revisionMetaFile(taskId, 1)) : null;
    const recovered = await manager.getAndReconcileTask(taskId);
    assert.equal(recovered.task.state, 'idle');
    assert.equal(recovered.task.runs[0].status, 'succeeded');
    assert.equal(meta().reported_status, 'completed');
    assert.equal(meta().verification_status, 'passed');
    assert.deepEqual(meta().verify_side_effect_files, ['verification.txt']);
    assert.equal(fs.readFileSync(counter, 'utf8'), 'ran\n');
    if (original) assert.deepEqual(fs.readFileSync(archive.revisionMetaFile(taskId, 1)), original);
  });
}

it('preserves partial verification writes without claiming success or rerunning an interrupted command', async t => {
  const { manager, task, taskId, params, runDir, counter, meta } = fixture(t);
  saveCheckpoint(runDir, params, task.baseline_snapshot);
  fs.writeFileSync(counter, 'partial');
  await manager.getAndReconcileTask(taskId);
  assert.equal(meta().verification_status, 'not_run');
  assert.equal(meta().verification_not_run_reason, 'recovery');
  assert.deepEqual(meta().verify_side_effect_files, ['verification.txt']);
  assert.equal(fs.readFileSync(counter, 'utf8'), 'partial');
});

it('retains the workspace for an orphan writer and never kills an unidentified PID', async t => {
  const { manager, task, taskId, repoDir, save, meta } = fixture(t);
  const child = spawn(process.execPath, ['-e', `
    process.stdin.once('data', () => {require('fs').writeFileSync('late.txt','late'); process.exit(0)});
    setTimeout(() => process.exit(2), 15000);`], { cwd: repoDir, windowsHide: true });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) child.kill(); await exit; });
  task.runs[0].target_pid = child.pid!;
  save();
  const result = await manager.cancel(taskId);
  assert.equal(result.confirmed_exited, false);
  assert.equal(result.pending, true);
  assert.equal(result.state, 'running');
  assert.equal(child.exitCode, null);
  child.stdin.end('write');
  await exit;
  assert.equal((await manager.getAndReconcileTask(taskId)).task.state, 'idle');
  assert.equal(meta().execution_status, 'canceled');
  assert.ok(meta().delta_files.some(file => file.path === 'late.txt'));
});

it('cancels a surviving target only after matching its process identity', async t => {
  const { manager, task, taskId, repoDir, save, meta } = fixture(t);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: repoDir, windowsHide: true });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) child.kill(); await exit; });
  const identity = captureProcessIdentity(child.pid);
  if (!identity || identity.born === 'unknown') return t.skip('Process creation time unavailable');
  task.runs[0].target_pid = child.pid!;
  task.runs[0].target_identity = identity;
  save();
  const result = await manager.cancel(taskId);
  assert.equal(result.canceled, true);
  assert.equal(result.confirmed_exited, true);
  await exit;
  assert.equal(meta().execution_status, 'canceled');
});

it('recovers a damaged checkpoint as incomplete evidence without replay', async t => {
  const { manager, taskId, runDir, counter, meta } = fixture(t);
  fs.writeFileSync(path.join(runDir, 'finalization.json'), '{');
  assert.equal((await manager.getAndReconcileTask(taskId)).task.state, 'idle');
  assert.equal(meta().evidence_incomplete, true);
  assert.equal(meta().verification_not_run_reason, 'recovery');
  assert.equal(fs.existsSync(counter), false);
});

it('blocks a worktree follow-up while a snapshot task owns its execution directory', async t => {
  const { archive, manager, task, taskId, save } = fixture(t);
  const other = structuredClone(task);
  other.task_id = other.runs[0].task_id = 'task_other';
  other.runs[0].worker_pid = process.pid;
  writeAtomicJson(archive.taskStateFile(other.task_id), other);
  task.state = 'idle';
  task.workspace_mode = 'worktree';
  task.active_run_id = null;
  task.runs[0].status = 'succeeded';
  save();
  const previous = process.env.PASSBOX_CODEX_BIN;
  process.env.PASSBOX_CODEX_BIN = path.join(archive.dataDir, 'no-real-cli');
  try {
    await assert.rejects(manager.steer({ taskId, instruction: 'continue' }), /already has an active running task/);
  } finally {
    if (previous === undefined) delete process.env.PASSBOX_CODEX_BIN;
    else process.env.PASSBOX_CODEX_BIN = previous;
  }
});

it('publishes a diagnostic instead of blocking the workspace when a prior tree is missing', async t => {
  const { manager, task, taskId, save, meta, counter } = fixture(t);
  task.latest_tree_oid = 'a'.repeat(40);
  save();
  assert.equal((await manager.getAndReconcileTask(taskId)).task.state, 'idle');
  assert.equal(meta().evidence_incomplete, true);
  assert.match(meta().snapshot_notes[0], /Incomplete workspace evidence/);
  assert.equal(meta().execution_delta_totals, undefined);
  assert.equal(fs.existsSync(counter), false);
});
