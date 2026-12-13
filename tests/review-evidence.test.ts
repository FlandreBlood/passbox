import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { captureWorkspaceSnapshot, runVerificationCommands } from '../src/evidence/index.js';
import { EvidenceFirewall, mcpWireSerializedBytes } from '../src/firewall/index.js';
import { withEnvelopeOverhead } from '../src/firewall/budgets.js';
import { ArchiveStore } from '../src/observability/index.js';
import type { RevisionMetadata, RunRecord, TaskRecord } from '../src/types.js';
import { createTempGitRepo } from './helpers/temp-git.js';

function reviewFixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = new ArchiveStore(dir);
  const firewall = new EvidenceFirewall(archive);
  const task_id = 'pb_261213130000_abcdef';
  const task = { task_id, state: 'idle', intent: 'review', current_revision: 1, execution_workspace: '/repo',
    active_thread_id: 'thread_1', runs: [{ run_id: 'run_1', thread_id: 'thread_1', status: 'succeeded' }] } as TaskRecord;
  const report = `rc_${task_id}_r1_report`;
  const total = { findings: 1, coverage: 1, limitations: 1, blockers: 0, counter_evidence: 0 };
  const tree = 'a'.repeat(40);
  const totals = { files_changed: 0, insertions: 0, deletions: 0, net_lines: 0 };
  const meta: RevisionMetadata = {
    task_id, revision: 1, run_id: 'run_1', execution_status: 'succeeded', reported_status: 'completed',
    published_at: new Date().toISOString(), pre_run_tree_oid: tree, final_tree_oid: tree,
    baseline_tree_oid: tree, from_tree_oid: tree, exec_tree_oid: tree,
    delta_totals: totals, delta_files: [], execution_delta_totals: totals,
    guard_signals: { try_catch_added: 0, nullish_or_type_guards_added: 0, fallback_defaults_added: 0,
      early_guard_returns_added: 0, note: 'fixture' },
    verification_status: 'not_run', verification_not_run_reason: 'not_configured', resolved_model: 'test',
    ledger_files: [], ledger_totals: totals, unexpected_files: [], snapshot_notes: [],
    external_drift_files: [], verify_side_effect_files: [], verify_results: [], native_events: [],
    unverified_blockers: [], unverified_counter_evidence: [],
    recall_ids: { report, logs: `rc_${task_id}_r1_logs`, diff: 'diff', ledger_diff: 'ledger', raw_trace: 'trace' },
    runtime: { worker: '0.3.0', server: '0.3.0' },
    handoff: { phase: 'compare', delivery: 'full', revision: 2, source_task_id: 'pb_source', bytes: 10240,
      total, sent: total, report_sha256: 'b'.repeat(64),
      coverage: { assessed: 1, expected: 3, disputed: 1, missing: ['C1', 'L1'], invalid: 0 } },
    review: { findings: [{ claim: 'Duplicate work', evidence: 'queue.ts:15' }], coverage: [{ claim: 'Read queue.ts' }],
      limitations: [{ claim: 'No live replay' }],
      assessments: [{ target: 'F1', verdict: 'contradicted', claim: 'Existing check', evidence: 'queue.ts:7' }] },
  };
  t.mock.method(archive, 'readRevisionMetadata', () => meta);
  const collect = (hard_max_bytes = 32768, sinceRevision = 0, activeRun: RunRecord | null = null) => {
    const text = firewall.formatCollectResponse({ task, activeRun, sinceRevision, waitedMs: 0, budget: { hard_max_bytes } });
    assert.ok(mcpWireSerializedBytes(text) <= hard_max_bytes);
    return JSON.parse(text);
  };
  return { archive, firewall, task, meta, collect, report, dir };
}

it('keeps the three statuses and assessment coverage tied to one run', t => {
  const { task, meta, firewall, collect, report } = reviewFixture(t);
  const status = firewall.formatStatusResponse(task, null);
  assert.ok(mcpWireSerializedBytes(status) <= 512);
  const s = JSON.parse(status);
  assert.deepEqual([s.execution_status, s.reported_status, s.verification_status], ['succeeded', 'completed', 'not_run']);
  assert.deepEqual([s.handoff_phase, s.findings_count, s.assessed, s.expected, s.disputed], ['compare', 1, 1, 3, 1]);
  const published = collect().published_run;
  assert.deepEqual(published.runtime, meta.runtime);
  assert.deepEqual(published.handoff, meta.handoff);
  assert.equal(published.review.verified, false);
  assert.equal(published.review.truncated, false);
  assert.equal(published.review.report_recall_id, report);
  for (const group of ['findings', 'coverage', 'limitations', 'assessments'] as const) {
    assert.deepEqual(published.review[group], meta.review![group]);
  }
  const active = { ...task.runs[0], run_id: 'run_2', status: 'running' as const, phase: 'verifying' };
  task.state = 'running';
  const live = JSON.parse(firewall.formatStatusResponse(task, active));
  assert.deepEqual([live.phase, live.execution_status, live.reported_status, live.verification_status],
    ['verifying', 'running', 'missing', 'not_run']);
  assert.equal(live.findings_count, undefined);
  assert.equal(live.handoff_phase, undefined);
});

it('only suggests explicit comparison for a successful independent review on the live thread', t => {
  const { task, meta, collect } = reviewFixture(t);
  assert.equal(collect().next_action, undefined);
  meta.handoff!.phase = 'independent';
  meta.handoff!.delivery = 'withheld';
  for (const sinceRevision of [0, 1]) {
    const result = collect(32768, sinceRevision);
    assert.equal(result.next_action, 'passbox_steer');
    assert.equal(result.next_review_phase, 'compare');
    if (sinceRevision) assert.equal(result.published_run.review.findings, undefined);
  }
  task.active_thread_id = 'new_thread';
  assert.equal(collect().next_action, undefined);
  task.active_thread_id = 'thread_1';
  meta.reported_status = 'blocked';
  assert.equal(collect().next_action, undefined);
  meta.reported_status = 'partial';
  meta.execution_delta_totals!.files_changed = 1;
  assert.equal(collect().next_action, undefined);
  meta.execution_delta_totals!.files_changed = 0;
  meta.final_tree_oid = 'c'.repeat(40);
  assert.equal(collect().next_action, undefined);
  meta.final_tree_oid = meta.pre_run_tree_oid!;
  meta.execution_status = 'failed';
  assert.equal(collect().next_action, undefined);
});

it('balances large escaped review sections within the wire cap and preserves the report even at 1 KiB', t => {
  const { meta, task, report, collect } = reviewFixture(t);
  const text = '核对😀"\\\n'.repeat(100);
  meta.review!.findings = Array.from({ length: 45 }, (_, i) => ({ claim: `${i + 1} ${text}`, evidence: 'check.ts:9' }));
  const large = collect().published_run.review;
  assert.equal(large.truncated, true);
  assert.equal(large.findings_count, 45);
  assert.ok(large.findings.length > 0 && large.findings.length < 45);
  assert.ok(large.findings[0].claim.startsWith('1 核对'));
  assert.equal(large.assessments[0].target, 'F1');
  assert.equal(large.coverage.length, 1);
  assert.equal(large.limitations.length, 1);
  task.intent = 'investigate';
  for (const cap of [1024, 1536, 2048, 4096, 8192, 32768]) {
    const full = collect(cap);
    assert.equal(full.artifacts.recall_ids.report, report);
    assert.ok(full.published_run?.review?.truncated || full.review_truncated);
    const unchanged = collect(cap, 1);
    assert.equal(unchanged.recall_ids.report, report);
    assert.equal(unchanged.published_run?.review?.findings, undefined);
  }
});

it('labels summed range fallback even if the notes are omitted under a tight summary cap', t => {
  const { task, meta, dir, firewall, archive } = reviewFixture(t);
  archive.readRevisionMetadata = (_, revision) => revision === 1 ? { ...meta, final_tree_oid: 'd'.repeat(40) } : meta;
  task.execution_workspace = dir;
  task.current_revision = meta.revision = 3;
  meta.snapshot_notes = ['note'.repeat(1500)];
  meta.delta_totals = { ...meta.delta_totals, insertions: 1, net_lines: 1 };
  const text = firewall.formatCollectResponse({ task, activeRun: null, waitedMs: 0, sinceRevision: 1,
    budget: { summary_bytes: 750 } });
  const observations = JSON.parse(text).observations;
  assert.ok(Buffer.byteLength(JSON.stringify(observations)) <= 750);
  assert.equal(observations.snapshot_notes, undefined);
  assert.equal(observations.delta_since_revision.aggregation, 'sum_per_revision');
  assert.equal(observations.delta_since_revision.totals.insertions, 2);
});

it('isolates concurrent request envelopes while sizing collect, status and UTF-8 recall', async t => {
  const { archive, firewall, task, collect, report } = reviewFixture(t);
  const original = '中😀"\\'.repeat(150);
  const id = archive.archiveDiagnosticError(null, original);
  const results = await Promise.all([32, 215, 480].map(overhead => withEnvelopeOverhead(overhead, async () => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(mcpWireSerializedBytes(''), Math.max(overhead, 128) + 2);
    assert.equal(collect(1024).artifacts.recall_ids.report, report);
    if (overhead <= 215) {
      const status = firewall.formatStatusResponse(task, null);
      assert.ok(mcpWireSerializedBytes(status) <= 512);
      assert.equal(JSON.parse(status).reported_status, 'completed');
    }
    let cursor: string | undefined;
    let text = '';
    let count = 0;
    do {
      const raw = firewall.formatRecallResponse(id, cursor, 1024);
      assert.ok(mcpWireSerializedBytes(raw) <= 1024);
      const page = JSON.parse(raw);
      assert.ok(page.content.length > 0);
      text += page.content;
      cursor = page.next_cursor;
      count++;
    } while (cursor && count < 80);
    assert.equal(text, original);
    return count;
  })));
  assert.ok(results[2] > results[0]);
  assert.equal(mcpWireSerializedBytes(''), 130);
});

it('returns a complete recall in one page if its escaped wire form fits', t => {
  const { archive, firewall } = reviewFixture(t);
  const original = '中'.repeat(2200);
  const id = archive.archiveDiagnosticError(null, original);
  const raw = firewall.formatRecallResponse(id);
  assert.ok(mcpWireSerializedBytes(raw) <= 8192);
  assert.equal(JSON.parse(raw).content, original);
  assert.equal(JSON.parse(raw).has_more, false);
});

it('redacts verification argv before emitting any log headers, events or results while executing the real arguments', async t => {
  const { dir } = reviewFixture(t);
  const fake = 'fixture with spaces';
  const argv = [process.execPath, '-e', 'process.exit(process.argv[2].length === 19 ? 0 : 1)', '--', '--token', fake];
  const events: string[][] = [];
  for (const logFilePath of [undefined, path.join(dir, 'verify.log')]) {
    const result = await runVerificationCommands(dir, [{ argv }, { argv, cwd_rel: '../outside' }, { argv: ['', '--password=' + fake] }],
      { logFilePath, onCommandEvent: args => events.push(args) });
    assert.equal(result.results[0].exit_code, 0);
    assert.equal(result.status, 'error');
    const log = logFilePath ? fs.readFileSync(logFilePath, 'utf8') : result.combinedLog;
    assert.equal(log.match(/\[REDACTED\]/g)?.length, 3);
    assert.doesNotMatch(JSON.stringify({ result, log, events }), /fixture with spaces/);
  }
  assert.equal(events.length, 12);
  assert.equal(argv.at(-1), fake);
});

it('keeps the captured tree but reports unknown dirty count on failed git status', t => {
  const { repoDir, cleanup } = createTempGitRepo();
  t.after(cleanup);
  const before = captureWorkspaceSnapshot(repoDir);
  const spawn = childProcess.spawnSync;
  const mock = t.mock.method(childProcess, 'spawnSync', (cmd: string, args: string[], options: childProcess.SpawnSyncOptions) => {
    if (!args.includes('status')) return spawn(cmd, args, options);
    assert.equal(options.env?.GIT_OPTIONAL_LOCKS, '0');
    return { status: 128, stdout: ' M incomplete\n', stderr: 'fixture failure' };
  });
  syncBuiltinESMExports();
  try {
    const snapshot = captureWorkspaceSnapshot(repoDir);
    assert.equal(snapshot.tree_oid, before.tree_oid);
    assert.equal(snapshot.dirty_entry_count, null);
    assert.match(snapshot.scope_notes.join(' '), /status failed \(exit 128\)/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
