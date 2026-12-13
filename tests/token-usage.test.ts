import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { ArchiveStore } from '../src/observability/archive-store.js';
import { readLiveStream, RunTelemetryReader } from '../src/session/live-stream.js';
import { SessionManager } from '../src/session/session-manager.js';
import { measureRunUsage, sumTokenUsage } from '../src/token-usage.js';
import type { ExecutionStatus, TokenUsageSummary } from '../src/types.js';

it('keeps native measurements on their events and the latest valid cumulative turn on the run', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = new ArchiveStore(dir);
  const run = { run_id: 'run_1', started_at: '2026-01-01T00:00:00Z', finished_at: null, published_revision: null };
  const trace = archive.runPaths('pb_usage', run.run_id).rawTraceFile;
  const reader = new RunTelemetryReader();
  const read = () => readLiveStream(archive, 'pb_usage', dir, run, undefined, reader);
  const emit = (event: object) => fs.appendFileSync(trace, JSON.stringify(event) + '\n');

  const first = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 };
  emit({ type: 'turn.completed', usage: first });
  const single = read();
  assert.deepEqual(single.entries[0].usage, first);
  assert.deepEqual(single.usage, first);

  emit({ type: 'item.started', item: { id: 'cmd', type: 'command_execution', usage: { output_tokens: 3 } } });
  emit({ type: 'item.completed', item: { id: 'cmd', exit_code: 0 } });
  emit({ type: 'item.completed', item: { id: 'search', type: 'web_search' }, usage: { input_tokens: 90 } });
  const latest = { input_tokens: 260, cached_input_tokens: 40, output_tokens: 70, reasoning_output_tokens: 10 };
  emit({ type: 'turn.completed', usage: latest });
  emit({ type: 'turn.completed', usage: { input_tokens: -1, output_tokens: 'invalid' } });
  const live = read();
  assert.deepEqual(live.entries.filter(e => e.kind === 'turn').map(e => e.usage), [first, latest, undefined]);
  assert.deepEqual(live.entries.find(e => e.key === 'item:cmd')?.usage, { output_tokens: 3 });
  assert.deepEqual(live.entries.find(e => e.key === 'item:search')?.usage, { input_tokens: 90 });
  assert.deepEqual(live.usage, latest);

  // Move both valid measurements outside the timeline window, then poll again.
  emit({ type: 'padding', text: 'x'.repeat(2 * 1024 * 1024) });
  emit({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } });
  const clipped = read();
  assert.ok(clipped.truncated);
  assert.ok(clipped.entries.every(e => !e.usage));
  assert.deepEqual(clipped.usage, latest);
  emit({ type: 'turn.completed', usage: {} });
  assert.deepEqual(read().usage, latest);
});

it('keeps measured historical runs in task totals and prompt summaries beyond the 12 visible run details', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-history-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = new ArchiveStore(dir);
  const id = 'pb_usage_history';
  const stamp = '2026-01-01T00:00:00Z';
  const runs = Array.from({ length: 13 }, (_, i) => {
    const sequence = i + 1;
    const revisionDir = archive.revisionDir(id, sequence);
    fs.mkdirSync(revisionDir, { recursive: true });
    fs.writeFileSync(archive.revisionMetaFile(id, sequence), JSON.stringify({
      usage: i === 0 ? null : { input_tokens: 1, output_tokens: 0 },
    }));
    if (i === 0) fs.writeFileSync(path.join(revisionDir, 'raw_trace.jsonl'),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500 } }) + '\n');
    return { run_id: 'run_' + sequence, sequence, mode: i ? 'resume' : 'initial', status: 'succeeded', published_revision: sequence,
      instruction: 'review', started_at: stamp, finished_at: stamp, resolved_model: 'fixture', last_event: 'turn.completed' };
  });
  fs.writeFileSync(archive.taskStateFile(id), JSON.stringify({
    task_id: id, state: 'idle', objective: 'Review task', execution_workspace: dir, workspace_mode: 'snapshot',
    contract: {}, current_revision: runs.length, created_at: stamp, updated_at: stamp, runs,
  }));
  const board = await new SessionManager(archive).getBoardSnapshot({ focusTaskId: id, includeDetail: true });
  assert.equal(board.tasks[0].runs.length, 12);
  assert.equal(board.tasks[0].runs[0].run_id, 'run_2');
  assert.deepEqual(board.tasks[0].usage, { input_tokens: 512, output_tokens: 0 });
  assert.equal(board.summary.input_tokens, 512);
  assert.deepEqual(board.task_detail?.runs_prompts[0].usage, { input_tokens: 500 });
  assert.deepEqual(board.task_detail?.selected_run_live?.usage, { input_tokens: 1, output_tokens: 0 });
  assert.equal(board.tasks[0].runs[0].usage_note, 'no_thread');
  assert.equal(board.summary.usage_incomplete_runs, 13);
  assert.equal(board.summary.reasoning_output_tokens, undefined);
});

it('accounts for thread resumes, counter restarts and missing fields without inventing zeros', () => {
  const run = (thread_id: string, snapshot?: TokenUsageSummary, status: ExecutionStatus = 'succeeded') =>
    ({ thread_id, status, snapshot });
  const runs = [
    run('a', { input_tokens: 100, output_tokens: 20 }),
    run('a', { input_tokens: 130, output_tokens: 25 }),
    run('a', undefined, 'timed_out'),
    run('a', { input_tokens: 140, output_tokens: 25 }),
    run('b', { input_tokens: 12, output_tokens: 4 }),
    run('b', { input_tokens: 3, output_tokens: 5 }),
    run('b', { input_tokens: 10 }),
    run('b', { input_tokens: 10, output_tokens: 8 }),
    run('b', undefined, 'running'),
  ];
  const amounts = [...measureRunUsage(runs, r => r.snapshot).values()];
  assert.deepEqual(amounts.map(r => r.usage_note), [
    undefined, undefined, 'missing', 'gap', undefined, 'counter_reset', 'gap', 'gap', 'pending',
  ]);
  assert.deepEqual(amounts[1].usage, { input_tokens: 30, output_tokens: 5 });
  assert.deepEqual(amounts[3].usage, { input_tokens: 10, output_tokens: 0 });
  assert.deepEqual(amounts[5].usage, { input_tokens: 3, output_tokens: 1 });
  assert.deepEqual(amounts[7].usage, { input_tokens: 0, output_tokens: 3 });
  assert.deepEqual(sumTokenUsage(amounts.map(r => r.usage)), { input_tokens: 162, output_tokens: 33 });
});

it('keeps native cumulative snapshots separate from per-run increments across thread rotation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-usage-increments-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = new ArchiveStore(dir);
  const task_id = 'pb_usage_resume';
  const stamp = '2026-01-01T00:00:00Z';
  const runs = [80, 120, 120, 45].map((input_tokens, index) => {
    const sequence = index + 1;
    fs.mkdirSync(archive.revisionDir(task_id, sequence), { recursive: true });
    fs.writeFileSync(archive.revisionMetaFile(task_id, sequence), JSON.stringify({
      usage: { input_tokens }, reported_status: 'completed', verification_status: 'not_run',
    }));
    return { sequence, run_id: 'run_' + sequence, thread_id: index < 3 ? 'a' : 'b',
      mode: index === 0 ? 'initial' : index < 3 ? 'resume' : 'reset_context', instruction: 'continue',
      started_at: stamp, finished_at: stamp, status: 'succeeded', published_revision: sequence };
  });
  fs.writeFileSync(archive.taskStateFile(task_id), JSON.stringify({
    task_id, state: 'idle', objective: 'Review task', execution_workspace: dir, workspace_mode: 'snapshot',
    contract: {}, current_revision: runs.length, created_at: stamp, updated_at: stamp, runs,
  }));
  const board = await new SessionManager(archive).getBoardSnapshot({ includeDetail: true, runId: 'run_2' });
  assert.equal(board.summary.input_tokens, 165);
  assert.equal(board.summary.usage_incomplete_runs, 0);
  assert.deepEqual(board.tasks[0].usage, { input_tokens: 165 });
  assert.deepEqual(board.tasks[0].runs.map(run => run.usage?.input_tokens), [80, 40, 0, 45]);
  assert.equal(board.tasks[0].runs[1].usage_snapshot?.input_tokens, 120);
  assert.equal(board.task_detail?.runs_prompts[1].usage?.input_tokens, 40);
  assert.equal(board.task_detail?.selected_run_live?.usage?.input_tokens, 120);
});
