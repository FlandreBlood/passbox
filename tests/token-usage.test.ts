import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { ArchiveStore } from '../src/observability/archive-store.js';
import { readLiveStream, RunTelemetryReader } from '../src/session/live-stream.js';
import { SessionManager } from '../src/session/session-manager.js';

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
});
