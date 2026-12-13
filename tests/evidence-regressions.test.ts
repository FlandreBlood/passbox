import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { captureWorkspaceSnapshot, splitUnifiedDiffByFile } from '../src/evidence/index.js';
import { EvidenceFirewall, mcpWireSerializedBytes } from '../src/firewall/index.js';
import { ArchiveStore } from '../src/observability/index.js';
import { finalizeRunAndPublishRevision, readTaskRecordLocked } from '../src/session/run-finalizer.js';
import type { PassboxBoardSnapshot, RunRecord, TaskRecord } from '../src/types.js';
import { createTempGitRepo, execGit } from './helpers/temp-git.js';

function fixture(t: TestContext) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-evidence-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const archive = new ArchiveStore(dataDir);
  return { dataDir, archive, firewall: new EvidenceFirewall(archive) };
}

function taskFixture(t: TestContext) {
  const store = fixture(t);
  const { archive } = store;
  const { repoDir, cleanup } = createTempGitRepo();
  t.after(cleanup);
  execGit(repoDir, ['config', 'core.autocrlf', 'false']);
  execGit(repoDir, ['config', 'diff.noprefix', 'true']);
  const write = (name: string, contents: string) => fs.writeFileSync(path.join(repoDir, name), contents);
  write('notes.md', 'Hello\r\n');
  const baseline = captureWorkspaceSnapshot(repoDir);
  const taskId = 'pb_evidence_test';
  const run: RunRecord = {
    task_id: taskId, run_id: 'run_1', sequence: 1, mode: 'initial', status: 'running', phase: 'executing',
    instruction: 'Check the patch', thread_id: null, resumed_from_thread_id: null, worker_pid: null,
    worker_identity: null, target_pid: null, started_at: baseline.captured_at, finished_at: null,
    pre_run_tree_oid: baseline.tree_oid, cancel_requested_at: null, published_revision: null,
    exit_code: null, error_summary: null,
  };
  const task: TaskRecord = {
    task_id: taskId, goal_id: 'goal_1', intent: 'review', objective: run.instruction,
    requested_workspace: repoDir, execution_workspace: repoDir, repo_root: repoDir,
    workspace_mode: 'snapshot', contract: {}, state: 'running', created_at: baseline.captured_at,
    updated_at: baseline.captured_at, baseline_snapshot: baseline, latest_tree_oid: baseline.tree_oid,
    current_revision: 0, active_run_id: run.run_id, active_thread_id: null, archived_thread_ids: [],
    queued_steer: null, runs: [run],
  };
  fs.mkdirSync(archive.taskDir(taskId));
  async function publish() {
    fs.writeFileSync(archive.taskStateFile(taskId), JSON.stringify(task));
    await finalizeRunAndPublishRevision({
      archive, taskId, runId: run.run_id, executionStatus: 'succeeded', reportedStatus: 'completed',
      blockers: [], counterEvidence: [], nativeEvents: [], exitCode: 0, usage: null, stderrSummary: '',
      review: { findings: [], coverage: [{ claim: 'Read notes.md' }], limitations: [] },
    });
    return readTaskRecordLocked(archive, taskId);
  }
  return { ...store, repoDir, task, run, write, publish };
}

it('replays the file recall byte-for-byte with CRLF, trailing spaces and diff.noprefix enabled', async t => {
  const { firewall, write, publish, repoDir, dataDir } = taskFixture(t);
  write('notes.md', 'Hello  \r\n');
  const task = await publish();
  const collected = JSON.parse(firewall.formatCollectResponse({ task, activeRun: null, waitedMs: 0 }));
  assert.equal(collected.verification_not_run_reason, 'not_configured');
  assert.equal(collected.published_run.review.coverage_count, 1);
  const read = (id: string) => JSON.parse(firewall.formatRecallResponse(id)).content;
  const report = JSON.parse(read(collected.published_run.review.report_recall_id));
  assert.equal(report.verified, false);
  assert.equal(report.review.coverage[0].claim, 'Read notes.md');
  const patch = read(collected.observations.delta_since_revision.files[0].recall_id);
  assert.match(patch, /\+Hello  \r\n$/);
  assert.equal(collected.artifacts.diff_preview, patch);
  assert.equal(read(collected.artifacts.recall_ids.diff), patch);
  const file = path.join(dataDir, 'replay.diff');
  fs.writeFileSync(file, patch);
  write('notes.md', 'Hello\r\n');
  execGit(repoDir, ['apply', '--whitespace=nowarn', file]);
  assert.equal(captureWorkspaceSnapshot(repoDir).tree_oid, task.latest_tree_oid);
});

it('recovers old per-file patches from the immutable parent without modifying existing data', t => {
  const { archive, firewall, dataDir } = fixture(t);
  const taskId = 'pb_legacy';
  const pathA = 'a.md';
  const pathB = 'b.md';
  const a = 'diff --git a/a.md b/a.md\n@@ -0,0 +1 @@\n+'.padEnd(65530, 'a') + '\n';
  const b = 'diff --git a/b.md b/b.md\n@@ -1,2 +1,2 @@\n-x\r\n+' + '中😀'.repeat(300) + '  \r\n \r\n';
  const patches = splitUnifiedDiffByFile(a + b);
  assert.equal(patches.get(pathA), a);
  assert.equal(patches.get(pathB), b);
  // Emulate a pre-fix range artifact whose second header crosses a 64 KiB read boundary.
  const damaged = b.replaceAll('\r', '').trimEnd() + '\n';
  const { fileRecallIds } = archive.ensureRangeDiffRecall({ taskId, fromRevision: 1, toRevision: 3,
    fullPatch: a + b, perFilePatches: new Map([[pathB, damaged]]) });
  const id = fileRecallIds.get(pathB)!;
  const registry = path.join(archive.recallRegistryDir(), `${id}.json`);
  const entry = JSON.parse(fs.readFileSync(registry, 'utf8'));
  delete entry.patch_format;
  const original = JSON.stringify(entry);
  fs.writeFileSync(registry, original);
  let cursor: string | undefined, text = '';
  do {
    const page = JSON.parse(firewall.formatRecallResponse(id, cursor, 1024));
    text += page.content;
    assert.equal(page.total_bytes, Buffer.byteLength(b));
    cursor = page.next_cursor;
  } while (cursor);
  assert.equal(text, b);
  assert.equal(fs.readFileSync(path.join(dataDir, entry.file_path_rel), 'utf8'), damaged);
  assert.equal(fs.readFileSync(registry, 'utf8'), original);
});

it('keeps oversized fleet pages contiguous even when the selected task is at the end', t => {
  const { firewall } = fixture(t);
  const tasks = Array.from({ length: 20 }, (_, i) => ({ task_id: `task_${i}`, runs: [], objective: 'x'.repeat(20000) }));
  const board = {
    tasks, focus_task_id: 'task_19', page: { offset: 20, limit: 20, total: 40, has_more: false },
  } as unknown as PassboxBoardSnapshot;
  const clamped = firewall.boundBoardStructuredContent(board) as unknown as PassboxBoardSnapshot;
  const page = clamped.page!;
  assert.ok(Buffer.byteLength(JSON.stringify(clamped)) <= 240 * 1024);
  assert.ok(clamped.tasks.length > 0 && clamped.tasks.length < tasks.length);
  assert.equal(clamped.tasks.at(-1)?.task_id, 'task_19');
  assert.deepEqual(clamped.tasks, tasks.slice(page.offset - 20));
  assert.equal(page.has_more, false);
  assert.equal(board.page?.offset, 20);
});

it('uses one bounded read window for a quoted multibyte page and validates its cursor', t => {
  const { archive, firewall } = fixture(t);
  const original = '中😀"\\'.repeat(16000);
  const id = archive.archiveDiagnosticError(null, original);
  const reads = t.mock.method(fs, 'readFileSync');
  const pages = t.mock.method(archive, 'paginateRecall');
  const wire = firewall.formatRecallResponse(id, 'offset:0', 1024);
  const page = JSON.parse(wire);
  assert.ok(mcpWireSerializedBytes(wire) <= 1024);
  assert.equal(pages.mock.callCount(), 1);
  assert.ok(reads.mock.calls.every(call => !String(call.arguments[0]).endsWith(`${id}.log`)));
  assert.ok(original.startsWith(page.content));
  assert.equal(page.next_cursor, `offset:${Buffer.byteLength(page.content)}`);
  assert.throws(() => archive.paginateRecall(id, 'offset:1'), /UTF-8 boundary/);
});

it('separates active and published runs and isolates pre-run drift from execution and verification', async t => {
  const { task, run, write, publish, repoDir, firewall } = taskFixture(t);
  const previous = process.env.PASSBOX_DISABLE_VERIFY_COMMANDS;
  delete process.env.PASSBOX_DISABLE_VERIFY_COMMANDS;
  t.after(() => {
    if (previous === undefined) delete process.env.PASSBOX_DISABLE_VERIFY_COMMANDS;
    else process.env.PASSBOX_DISABLE_VERIFY_COMMANDS = previous;
  });
  task.contract.verify_commands = [{ argv: [process.execPath, '-e', 'require("fs").writeFileSync("check.txt", "ok")'] }];
  write('user.md', 'external');
  run.pre_run_tree_oid = captureWorkspaceSnapshot(repoDir).tree_oid;
  write('notes.md', 'changed\n');
  const published = await publish();
  const activeRun = { ...run, run_id: 'run_2', sequence: 2 };
  published.state = 'running';
  published.active_run_id = activeRun.run_id;
  published.runs.push(activeRun);
  const collect = (sinceRevision: number) => JSON.parse(firewall.formatCollectResponse({
    task: published, activeRun, sinceRevision, waitedMs: 0, budget: { summary_bytes: 6400 },
  }));
  const full = collect(0);
  assert.equal(full.goal_id, 'goal_1');
  assert.equal(full.intent, 'review');
  assert.deepEqual(full.observations.external_drift_files, ['user.md']);
  assert.deepEqual(full.observations.verify_side_effect_files, ['check.txt']);
  assert.equal(full.observations.exec_delta_before_verify.totals.files_changed, 2);
  assert.equal(full.observations.execution_delta.totals.files_changed, 1);
  assert.equal(full.observations.execution_delta.files[0].path, 'notes.md');
  const diff = JSON.parse(firewall.formatRecallResponse(full.artifacts.recall_ids.execution_diff));
  assert.equal(diff.kind, 'execution_diff');
  assert.match(diff.content, /notes\.md/);
  assert.doesNotMatch(diff.content, /user\.md|check\.txt/);
  const unchanged = collect(1);
  assert.equal(unchanged.active_run.run_id, 'run_2');
  assert.equal(unchanged.active_run.execution_status, 'running');
  assert.equal(unchanged.published_run.run_id, 'run_1');
  assert.equal(unchanged.published_run.verification_status, 'passed');
  const { findings, coverage, limitations, truncated, ...summary } = full.published_run.review;
  assert.deepEqual({ findings, coverage, limitations, truncated }, {
    findings: [], coverage: [{ claim: 'Read notes.md' }], limitations: [], truncated: false,
  });
  assert.deepEqual(unchanged.published_run, { ...full.published_run, review: { ...summary, truncated: true } });
});
