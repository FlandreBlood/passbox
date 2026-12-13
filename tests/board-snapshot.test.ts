import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { readCodexSessionRolloutModel } from '../src/adapters/codex-model.js';
import { EvidenceFirewall } from '../src/firewall/evidence-firewall.js';
import { ArchiveStore } from '../src/observability/archive-store.js';
import type { PassboxBoardSnapshot } from '../src/types.js';
import { BoardSnapshotReader } from '../src/session/board-snapshot.js';
import { SessionManager } from '../src/session/session-manager.js';
import { readTaskRecordLocked } from '../src/session/run-finalizer.js';

it('filters the whole fleet before pagination, retaining global counters and hidden dependencies', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-pages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = new ArchiveStore(dir);
  const reader = new BoardSnapshotReader(archive, async id => {
    const task = readTaskRecordLocked(archive, id);
    return { task, activeRun: task.runs[0] };
  });
  // The active task and the scoped attention cases predate the default 20-row page.
  for (let n = 0; n <= 26; n++) {
    const task_id = 'demo_' + n;
    const stamp = new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
    const count = n === 0 ? 0 : n === 26 ? 2 : 1;
    fs.mkdirSync(archive.taskDir(task_id), { recursive: true });
    const runs = Array.from({ length: count || 1 }, (_, i) => {
      const rev = i + 1;
      if (count) {
        fs.mkdirSync(archive.revisionDir(task_id, rev), { recursive: true });
        fs.writeFileSync(archive.revisionMetaFile(task_id, rev), JSON.stringify({
          reported_status: n === 1 ? 'blocked' : 'completed', verification_status: n === 2 ? 'failed' : 'not_run',
          evidence_incomplete: n === 3, usage: { input_tokens: rev },
          final_tree_oid: rev === 1 ? 'old' : 'new', exec_tree_oid: 'old',
          review: n === 4 || n === 6 ? { findings: [{ claim: 'finding' }], coverage: [], limitations: [] } : undefined,
          execution_delta_totals: n === 7 || n === 8 ? { files_changed: 1 } : undefined,
          unexpected_files: n === 9 ? ['surprise.ts'] : [],
          verification_not_run_reason: n === 10 ? 'not_configured' : undefined,
          delta_files: [{ path: 'a.ts', status: 'M', recall_id: 'rc_file' }], recall_ids: { diff: 'rc_diff' },
        }));
      }
      return { run_id: 'run_' + rev, sequence: rev, mode: i ? 'resume' : 'initial', thread_id: 'thread_' + n,
        status: count ? 'succeeded' : 'running', published_revision: count ? rev : null, instruction: 'inspect',
        pre_run_tree_oid: 'old', started_at: stamp, finished_at: count ? stamp : null, timeout_ms: 3000,
        inputs: n === 4 ? [{ relation: 'reviews', task_id: 'demo_26', revision: 1, tree_oid: 'old' }] : [] };
    });
    fs.writeFileSync(archive.taskStateFile(task_id), JSON.stringify({
      task_id, state: count ? 'idle' : 'running', objective: 'Task ' + n, current_revision: count, runs,
      execution_workspace: dir, workspace_mode: 'snapshot', contract: {}, created_at: stamp, updated_at: stamp,
      goal_id: n <= 4 ? 'group' : undefined, role: n === 4 ? 'Reviewer' : undefined,
      intent: n === 7 ? 'investigate' : n === 8 ? 'implement' : undefined,
      queue_blocked_reason: n === 5 ? 'waiting' : undefined,
      caller: { usage: { measurement_id: 'one', source: n < 4 ? 'a' : 'b', tokens: { output_tokens: 7 } } },
    }));
  }
  const initial = await reader.read();
  assert.equal(initial.tasks.length, 20);
  assert.equal(initial.tasks[0].task_id, 'demo_0');
  assert.equal(initial.summary.attention_tasks, 8);
  const attention = await reader.read({ filter: 'attention' });
  assert.deepEqual(attention.tasks.map(task => task.task_id),
    ['demo_9', 'demo_7', 'demo_6', 'demo_5', 'demo_4', 'demo_3', 'demo_2', 'demo_1']);
  assert.equal(initial.summary.failed_or_interrupted_tasks, 0);
  assert.deepEqual(initial.summary.caller_usage, { output_tokens: 14 });
  const first = await reader.read({ filter: 'attention', goalId: 'group', limit: 2 });
  assert.deepEqual(first.page, { filter: 'attention', offset: 0, limit: 2, total: 4, has_more: true });
  assert.deepEqual(first.tasks.map(task => task.task_id), ['demo_4', 'demo_3']);
  assert.equal(first.summary.total_tasks, 27);
  assert.deepEqual(first.goal_summary, { goal_id: 'group', total: 5, running: 1, attention: 4 });
  assert.equal(first.summary.running_tasks, 1);
  assert.equal(first.summary.input_tokens, 27);
  assert.deepEqual(first.summary.caller_usage, initial.summary.caller_usage);
  const review = first.tasks[0].runs[0];
  assert.equal(review.inputs?.[0].match, 'changed');
  assert.equal(review.inputs?.[0].latest_revision, 2);
  assert.equal(review.review?.findings[0].claim, 'finding');
  assert.equal(review.execution_delta_totals?.files_changed, 0);
  assert.equal(review.delta_files[0].recall_id, 'rc_file');
  assert.equal(review.recall_ids?.diff, 'rc_diff');
  assert.equal(review.timeout_ms, 3000);
  const next = await reader.read({ filter: 'attention', goalId: 'group', limit: 2, offset: 2,
    focusTaskId: 'demo_4', includeDetail: true });
  assert.deepEqual(next.tasks.map(task => task.task_id), ['demo_2', 'demo_1']);
  assert.equal(next.page?.has_more, false);
  assert.equal(next.task_detail?.task_id, 'demo_2');
  assert.deepEqual((await reader.read({ query: 'REVIEWER' })).tasks.map(task => task.task_id), ['demo_4']);
  // Simulate a worker starting a subagent after the fleet scan, before the detail is read.
  const activity = t.mock.method(archive, 'readCoordinatorActivity', (id: string) => {
    const event = { type: 'item.completed', item: { type: 'collab_tool_call', tool: 'wait',
      agents_states: { helper: { status: 'running' } } } };
    fs.appendFileSync(archive.runPaths(id, 'run_1').rawTraceFile, JSON.stringify(event) + '\n');
    return null;
  });
  const running = await reader.read({ filter: 'running', includeDetail: true });
  activity.mock.restore();
  assert.equal(running.tasks[0].task_id, 'demo_0');
  assert.equal(running.task_detail?.selected_run_live?.active_subagents, 1);
  assert.equal(running.summary.active_subagents, 1);
  const status = JSON.parse(new EvidenceFirewall(archive).formatFleetStatusResponse(running));
  assert.equal(status.latest_task_id, 'demo_26');
  assert.equal(status.latest_revision, 2);
  assert.equal(status.latest_state, 'idle');
  assert.equal(status.latest_phase, 'completed');
  const old = await reader.read({ focusTaskId: 'demo_1', limit: 1 });
  assert.equal(old.tasks[0].task_id, 'demo_1');
  const changed = readTaskRecordLocked(archive, 'demo_4');
  changed.role = 'author';
  fs.writeFileSync(archive.taskStateFile('demo_4'), JSON.stringify(changed));
  assert.equal((await reader.read({ query: 'reviewer' })).page?.total, 0);
});

it('flags revised or missing upstream reports on an unchanged tree before pagination', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-reports-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = new ArchiveStore(dir);
  const stamp = new Date().toISOString();
  const seed = (task_id: string, coverage: string[], revision?: number) => {
    const runs = coverage.map((claim, i) => {
      const rev = i + 1;
      fs.mkdirSync(archive.revisionDir(task_id, rev), { recursive: true });
      fs.writeFileSync(archive.revisionMetaFile(task_id, rev), JSON.stringify({
        final_tree_oid: 'same', reported_status: 'completed', verification_status: 'not_run',
        review: claim ? { findings: [], coverage: [{ claim }], limitations: [] } : undefined,
      }));
      return { run_id: 'run_' + rev, sequence: rev, status: 'succeeded', published_revision: rev,
        instruction: 'inspect', started_at: stamp, finished_at: stamp, pre_run_tree_oid: 'same',
        inputs: revision ? [{ relation: 'reviews', task_id: 'source', revision, tree_oid: 'same' }] : [] };
    });
    fs.writeFileSync(archive.taskStateFile(task_id), JSON.stringify({
      task_id, state: 'idle', intent: revision ? 'review' : 'investigate', objective: 'Inspect',
      current_revision: runs.length, runs, execution_workspace: dir, contract: {}, created_at: stamp, updated_at: stamp,
    }));
  };
  seed('source', ['', 'first', 'second', 'second']);
  seed('unknown', ['review'], 1);
  seed('changed', ['review'], 2);
  seed('unchanged', ['review'], 3);
  const reader = new BoardSnapshotReader(archive, async () => assert.fail('Unexpected active run'));
  const page = await reader.read({ filter: 'attention' });
  assert.deepEqual(page.tasks.map(row => [row.task_id, row.runs[0].inputs?.[0].report_match]), [
    ['changed', 'changed'], ['unknown', 'unknown'],
  ]);
});

it('diagnoses failed launches per run without inferring usage from a selected model or empty trace', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = new ArchiveStore(dir);
  const task_id = 'demo_launch';
  const stamp = new Date().toISOString();
  fs.mkdirSync(archive.taskDir(task_id), { recursive: true });
  const errors = [
    'Error: Failed to open last message file "C:\\link\\result.json": path contains a reparse point',
    'ENOENT: no such file or directory',
    'Configured Codex binary does not exist or is not executable: C:\\tools\\codex',
    'OpenAI Codex CLI (`codex`) was not found on PATH or standard install locations.',
  ];
  const runs = errors.map((error_summary, i) => {
    const rev = i + 1;
    fs.mkdirSync(archive.revisionDir(task_id, rev), { recursive: true });
    fs.writeFileSync(archive.revisionMetaFile(task_id, rev), JSON.stringify({
      run_id: 'run_' + rev, execution_status: 'failed', reported_status: 'missing', verification_status: 'not_run',
    }));
    return { run_id: 'run_' + rev, sequence: rev, status: 'failed', published_revision: rev, error_summary,
      resolved_model: 'explicit-model', thread_id: null, started_at: stamp, finished_at: stamp, instruction: 'inspect' };
  });
  fs.writeFileSync(archive.taskStateFile(task_id), JSON.stringify({
    task_id, state: 'idle', objective: 'Inspect', current_revision: runs.length, runs,
    execution_workspace: dir, workspace_mode: 'snapshot', contract: {}, created_at: stamp, updated_at: stamp,
  }));
  const reader = new BoardSnapshotReader(archive, async () => assert.fail('Unexpected active run'));
  const board = await reader.read({ focusTaskId: task_id, includeDetail: true, runId: 'run_1' });
  const rows = board.tasks[0].runs;
  assert.deepEqual(rows.map(row => row.failure_code), [
    'codex_output_reparse_point', undefined, 'codex_binary_unavailable', 'codex_cli_not_found',
  ]);
  assert.equal(rows[0].error_summary, errors[0]);
  assert.equal(rows[0].usage, null);
  assert.equal(board.summary.usage_incomplete_runs, errors.length);
  assert.equal(board.summary.input_tokens, undefined);
});

it('paginates clipped rows without gaps and preserves recall on an oversized focused detail', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-bounded-board-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const firewall = new EvidenceFirewall(new ArchiveStore(dir));
  const all = Array.from({ length: 31 }, (_, i) => ({ task_id: `demo_${i}`, runs: [], objective: 'x'.repeat(32_000) }));
  const read = (offset: number, detail?: object) => {
    const raw = {
      tasks: all.slice(offset, offset + 15), summary: { total_tasks: all.length }, ...detail,
      page: { filter: 'all', offset, total: all.length, limit: 15, has_more: offset + 15 < all.length },
    } as unknown as PassboxBoardSnapshot;
    const original = JSON.stringify(raw);
    const result = firewall.boundBoardStructuredContent(raw) as unknown as PassboxBoardSnapshot;
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 240 * 1024);
    assert.equal(JSON.stringify(raw), original);
    assert.ok(result.tasks.length > 0);
    const page = result.page!;
    assert.equal(page.has_more, page.offset + result.tasks.length < page.total);
    assert.deepEqual(result.tasks.map(task => task.task_id),
      all.slice(page.offset, page.offset + result.tasks.length).map(task => task.task_id));
    return result;
  };
  const ids: string[] = [];
  for (;;) {
    const result = read(ids.length);
    ids.push(...result.tasks.map(task => task.task_id));
    assert.ok(ids.length <= all.length);
    if (!result.page?.has_more) break;
  }
  assert.deepEqual(ids, all.map(task => task.task_id));
  const focus = read(3, { focus_task_id: 'demo_14' });
  assert.ok(focus.tasks.some(task => task.task_id === 'demo_14'));
  const tasks = all.slice(3, 18).map(row => row.task_id !== 'demo_14' ? row : {
    ...row, runs: [{ run_id: 'run_1', delta_files: [], unverified_blockers: [], unverified_counter_evidence: [],
      recall_ids: { report: 'rc_report' }, execution_status: 'succeeded',
      review: { findings: [{ claim: 'x'.repeat(300_000) }], coverage: [], limitations: [] } }],
  });
  const extreme = read(3, { tasks, focus_task_id: 'demo_14', task_detail: {
    task_id: 'demo_14', objective_full: 'objective', rendered_prompt: 'prompt', selected_run_id: 'run_1',
    runs_prompts: [{ run_id: 'run_1', instruction_full: '\0'.repeat(60_000) }],
    selected_run_live: { entries: [{ text: 'x'.repeat(300_000) }], omitted_count: 0 },
  } });
  assert.equal(extreme.page?.offset, 14);
  assert.equal(extreme.tasks[0].runs[0].recall_ids?.report, 'rc_report');
  assert.equal(extreme.tasks[0].runs[0].execution_status, 'succeeded');
  assert.equal(extreme.task_detail?.selected_run_id, 'run_1');
  assert.equal(extreme.summary.total_tasks, all.length);
});

it('retains initial caller measurements through repeated steer and a fresh reader', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-caller-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = new ArchiveStore(dir);
  const taskId = 'demo_caller';
  const stamp = new Date().toISOString();
  const caller = (measurement_id: string, input_tokens: number) =>
    ({ usage: { source: 'host', measurement_id, tokens: { input_tokens } } });
  fs.mkdirSync(archive.taskDir(taskId), { recursive: true });
  fs.writeFileSync(archive.taskStateFile(taskId), JSON.stringify({
    task_id: taskId, state: 'running', active_run_id: 'run_1', caller: caller('initial', 11),
    execution_workspace: dir, objective: 'Review', contract: {}, current_revision: 0,
    created_at: stamp, updated_at: stamp, workspace_mode: 'snapshot',
    runs: [{ run_id: 'run_1', sequence: 1, status: 'running', instruction: 'Review', started_at: stamp }],
  }));
  const reconcile = async (id: string) => {
    const task = readTaskRecordLocked(archive, id);
    return { task, activeRun: task.runs[0] };
  };
  const manager = new SessionManager(archive);
  manager.getAndReconcileTask = reconcile;
  for (const id of ['second', 'third', 'second']) {
    const result = await manager.steer({ taskId, instruction: 'Check results', caller: caller(id, 4) });
    assert.equal(result.action, 'queued');
  }
  assert.equal(readTaskRecordLocked(archive, taskId).caller_measurements?.length, 3);
  const board = await new BoardSnapshotReader(archive, reconcile).read();
  assert.deepEqual(board.summary.caller_usage, { input_tokens: 19 });
  assert.equal(board.summary.input_tokens, undefined);
});

it('reads the latest resumed turn without mixing its settings with an earlier turn', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-model-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const day = path.join(dir, 'sessions', '2026', '11', '25');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, 'rollout-thread1.jsonl');
  const emit = (type: string, payload: object) => fs.appendFileSync(file, JSON.stringify({ type, payload }) + '\n');
  emit('session_meta', { model: 'old', effort: 'low' });
  emit('response_item', { text: 'x'.repeat(1024 * 1024) });
  emit('turn_context', { model: 'new', effort: 'high' });
  emit('event_msg', { model: 'unrelated' });
  assert.deepEqual(readCodexSessionRolloutModel('thread1', dir), { model: 'new', reasoningEffort: 'high' });
  emit('turn_context', { collaboration_mode: { settings: { model: 'latest' } } });
  assert.deepEqual(readCodexSessionRolloutModel('thread1', dir), { model: 'latest', reasoningEffort: null });
});
