import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureWorkspaceSnapshot } from '../src/evidence/index.js';
import { PassboxToolDispatcher } from '../src/interface/tools.js';
import { writeAtomicJson } from '../src/observability/index.js';
import { RUNTIME_VERSION } from '../src/runtime-version.js';
import { finalizeRunAndPublishRevision, mutateTaskRecord, readTaskRecordLocked } from '../src/session/run-finalizer.js';
import type { TaskRecord } from '../src/types.js';
import { createTempGitRepo } from './helpers/temp-git.js';

function fixture(t: TestContext) {
  const { repoDir, cleanup } = createTempGitRepo();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-admission-'));
  t.after(() => { cleanup(); fs.rmSync(dir, { recursive: true, force: true }); });
  const env = { PASSBOX_CODEX_BIN: fileURLToPath(new URL('./helpers/fake-codex.js', import.meta.url)),
    PASSBOX_FAKE_CODEX_STATE_DIR: path.join(dir, 'mock') };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const dispatcher = new PassboxToolDispatcher(dir);
  const { archive, sessionManager: manager } = dispatcher;
  const taskId = 'pb_test';
  function activeTask() {
    const snap = captureWorkspaceSnapshot(repoDir);
    const now = new Date().toISOString();
    const state: TaskRecord = {
      task_id: taskId, objective: 'fixture', requested_workspace: repoDir, repo_root: repoDir,
      execution_workspace: repoDir, workspace_mode: 'snapshot', contract: {}, state: 'running',
      created_at: now, updated_at: now, baseline_snapshot: snap, latest_tree_oid: snap.tree_oid,
      current_revision: 0, active_run_id: 'run_1', active_thread_id: null, archived_thread_ids: [],
      queued_steer: null, queued_steers: [],
      runs: [{ task_id: taskId, run_id: 'run_1', sequence: 1, mode: 'initial', instruction: 'fixture',
        status: 'running', phase: 'executing', thread_id: null, resumed_from_thread_id: null,
        worker_pid: null, worker_identity: null, target_pid: null, started_at: now,
        finished_at: null, cancel_requested_at: null, pre_run_tree_oid: snap.tree_oid,
        published_revision: null, exit_code: null, error_summary: null }],
    };
    writeAtomicJson(archive.taskStateFile(taskId), state);
  }
  const read = () => readTaskRecordLocked(archive, taskId);
  const change = (fn: (task: TaskRecord) => void) => mutateTaskRecord(archive, taskId, fn);
  return { repoDir, dispatcher, manager, archive, taskId, activeTask, read, change };
}

it('rechecks the queue under lock when a publication blocks the head between read and steer', async t => {
  const { archive, taskId, activeTask, read, manager } = fixture(t);
  activeTask();
  await manager.steer({ taskId, instruction: 'first', expected_revision: 0 });
  await manager.steer({ taskId, instruction: 'second' });
  const before = read().queued_steers;
  const observe = manager.getAndReconcileTask.bind(manager);
  t.mock.method(manager, 'getAndReconcileTask', async () => {
    const stale = await observe(taskId);
    await finalizeRunAndPublishRevision({ archive, taskId, runId: 'run_1', executionStatus: 'succeeded',
      reportedStatus: 'completed', blockers: [], counterEvidence: [], nativeEvents: [], exitCode: 0,
      usage: null, stderrSummary: '' });
    return stale;
  }, { times: 1 });
  await assert.rejects(manager.steer({ taskId, instruction: 'late' }), /passbox_cancel/);
  assert.equal(read().state, 'idle');
  assert.equal(read().queue_blocked_reason, 'input_or_workspace_unconfirmed');
  assert.deepEqual(read().queued_steers, before);
  assert.equal(fs.existsSync(archive.runPaths(taskId, 'run_2').specFile), false);
  await assert.rejects(manager.cancel(taskId, 'run_1'), /active run changed/);
  assert.deepEqual(read().queued_steers, before);
  assert.equal((await manager.cancel(taskId, null)).discarded_steers_count, 2);
  assert.deepEqual(read().queued_steers, []);
});

it('does not acknowledge a steer or restart a writer after cancellation has won the race', async t => {
  const { manager, taskId, activeTask, change, read } = fixture(t);
  activeTask();
  const observe = manager.getAndReconcileTask.bind(manager);
  t.mock.method(manager, 'getAndReconcileTask', async () => {
    const stale = await observe(taskId);
    change(task => { task.runs[0].cancel_requested_at = new Date().toISOString(); });
    return stale;
  }, { times: 1 });
  const steer = { taskId, instruction: 'late' };
  await assert.rejects(manager.steer(steer), /Cancellation already requested/);
  await assert.rejects(manager.steer({ ...steer, resetContext: true }), /Cancellation already requested/);
  assert.deepEqual(read().queued_steers, []);
  assert.equal(read().runs.length, 1);
});

it('allows a corrected request after deterministic validation but never replays a lost queue acknowledgement', async t => {
  const { dispatcher, archive, activeTask, taskId, read } = fixture(t);
  activeTask();
  const request = { task_id: taskId, request_id: 'guide_1', instruction: 'next' };
  for (let n = 0; n < 2; n++) {
    const result = await dispatcher.callTool('passbox_steer', { ...request, reset_context: true, expected_revision: 42 });
    assert.match(result.content[0].text, /Expected revision 42, found 0/);
  }
  assert.equal(fs.existsSync(archive.runPaths(taskId, 'run_1').cancelFlagFile), false);
  t.mock.method(archive, 'writeCoordinatorActivity', () => { throw new Error('lost queue acknowledgement'); }, { times: 1 });
  const steer = () => dispatcher.callTool('passbox_steer', request).then(r => r.content[0].text);
  assert.match(await steer(), /lost queue acknowledgement/);
  assert.match(await steer(), /Unconfirmed request/);
  assert.deepEqual(read().queued_steers?.map(q => q.instruction), ['next']);
});

it('does not retry a reset after it has canceled the active run but lost the acknowledgement', async t => {
  const { dispatcher, archive, activeTask, taskId, read } = fixture(t);
  activeTask();
  const request = { task_id: taskId, request_id: 'reset_1', reset_context: true, instruction: 'new context' };
  const reset = () => dispatcher.callTool('passbox_steer', request).then(r => r.content[0].text);
  t.mock.method(archive, 'writeCoordinatorActivity', () => { throw new Error('interrupted after cancel'); }, { times: 1 });
  assert.match(await reset(), /interrupted after cancel/);
  assert.ok(read().runs[0].cancel_requested_at);
  assert.equal(fs.existsSync(archive.runPaths(taskId, 'run_1').cancelFlagFile), true);
  assert.match(await reset(), /Unconfirmed request/);
  assert.equal(read().runs.length, 1);
});

it('leaves invalid delegate IDs reusable and replays only the accepted launch', async t => {
  const { dispatcher, manager, archive, repoDir } = fixture(t);
  const request = { request_id: 'delegate_1', workspace: repoDir, objective: 'fixture' };
  for (let n = 0; n < 2; n++) {
    const result = await dispatcher.callTool('passbox_delegate', { ...request, intent: 'invalid' });
    assert.match(result.content[0].text, /intent must be/);
  }
  const delegate = async () => JSON.parse((await dispatcher.callTool('passbox_delegate', request)).content[0].text);
  const [a, b] = await Promise.all([delegate(), delegate()]);
  assert.ok(a.task_id);
  assert.equal(a.task_id, b.task_id);
  assert.equal([a, b].filter(r => r.replayed).length, 1);
  const { task } = await manager.waitForCollect({ taskId: a.task_id, waitSeconds: 30 });
  assert.equal(task.runs.length, 1);
  assert.equal(task.runs[0].status, 'succeeded');
  assert.equal(task.runs[0].runtime?.server, RUNTIME_VERSION);
  assert.equal(JSON.parse(fs.readFileSync(archive.runPaths(a.task_id, 'run_1').specFile, 'utf8')).server_version, RUNTIME_VERSION);
});

it('guards staged reviews against early comparisons, stale revisions and destructive resets', async t => {
  const { manager, archive, taskId, activeTask, change, read } = fixture(t);
  activeTask();
  const ref = { relation: 'reviews' as const, task_id: 'pb_source', revision: 1, repo_id: 'repo', tree_oid: 'a'.repeat(40) };
  change(task => { task.runs[0].inputs = [{ ...ref, review_phase: 'independent' }]; });
  const steer = { taskId, instruction: 'next' };
  const compare = { ...steer, inputs: [{ ...ref, review_phase: 'compare' }] };
  await assert.rejects(manager.steer(compare), /cannot be queued/);
  await assert.rejects(manager.steer({ ...steer, resetContext: true }), /new independent review/);
  assert.equal(fs.existsSync(archive.runPaths(taskId, 'run_1').cancelFlagFile), false);
  assert.deepEqual(read().queued_steers, []);
  change(task => { task.state = 'idle'; task.current_revision = 1; task.active_run_id = null; });
  await assert.rejects(manager.steer(compare), /requires expected_revision/);
  await assert.rejects(manager.steer({ ...compare, expected_revision: 0 }), /Expected revision 0, found 1/);
  await assert.rejects(manager.steer({ ...compare, resetContext: true }), /new independent review/);
  change(task => { task.runs[0].inputs![0].review_phase = 'compare'; });
  await assert.rejects(manager.steer({ ...steer, resetContext: true }), /new independent review/);
});
