import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ArchiveStore } from '../src/observability/index.js';
import { buildCodexExecArgs } from '../src/adapters/index.js';
import { describeInputs } from '../src/handoffs.js';
import type { RevisionMetadata, TaskRecord } from '../src/types.js';

it('resolves nested host and data links before constructing Codex output paths without moving history', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-links-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const host = path.join(temp, 'host');
  const data = path.join(temp, '迁移后的数据 root');
  const link = path.join(temp, '.gemini', 'antigravity');
  const alias = path.join(link, 'plugin_data', 'passbox');
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  fs.mkdirSync(path.dirname(link));
  fs.mkdirSync(path.join(host, 'plugin_data'), { recursive: true });
  fs.mkdirSync(data);
  fs.symlinkSync(host, link, kind);
  fs.symlinkSync(data, path.join(host, 'plugin_data', 'passbox'), kind);
  const prior = new ArchiveStore(data);
  const original = prior.runPaths('pb_old', 'run_1');
  fs.writeFileSync(original.lastMessageFile, 'prior result');
  const plugin = new ArchiveStore(alias);
  assert.equal(plugin.dataDir, fs.realpathSync.native(data));
  assert.equal(plugin.globalLockDir(), prior.globalLockDir());
  assert.equal(fs.readFileSync(plugin.runPaths('pb_old', 'run_1').lastMessageFile, 'utf8'), 'prior result');
  const paths = plugin.runPaths('pb_new', 'run_1');
  for (const resumeThreadId of [null, 'thread_demo']) {
    const argv = buildCodexExecArgs({ ...paths, resumeThreadId });
    for (const key of ['-o', '--output-schema']) {
      const out = argv[argv.indexOf(key) + 1];
      assert.equal(path.dirname(out), fs.realpathSync.native(paths.runDir));
    }
  }
  fs.writeFileSync(paths.lastMessageFile, 'new result');
  assert.equal(fs.readFileSync(path.join(alias, 'tasks', 'pb_new', 'runs', 'run_1', 'last_message.json'), 'utf8'), 'new result');
  assert.equal(fs.readFileSync(original.lastMessageFile, 'utf8'), 'prior result');
});

it('keeps an analysis report change distinct from edits to the reviewed Git tree', () => {
  const tree = 'a'.repeat(40);
  const upstream = { intent: 'investigate', task_id: 'pb_source', current_revision: 2 } as TaskRecord;
  const task = { intent: 'review' } as TaskRecord;
  const report = (claim: string): Partial<RevisionMetadata> => ({ final_tree_oid: tree, reported_status: 'completed',
    recall_ids: { report: 'rc_pinned', diff: 'diff', ledger_diff: 'ledger', logs: 'logs', raw_trace: 'raw' }, review: { findings: [{ claim }], coverage: [], limitations: [] },
  });
  const compare = (latest: Partial<RevisionMetadata>) => describeInputs(task, {
    pre_run_tree_oid: tree, started_at: '', inputs: [{ task_id: upstream.task_id, revision: 1,
      tree_oid: tree, repo_id: 'local', relation: 'reviews' }],
  }, () => upstream, (_, r) => (r === 1 ? report('Original') : latest) as RevisionMetadata)[0];
  const different = compare(report('New conclusion'));
  assert.equal(different.match, 'same');
  assert.equal(different.report_match, 'changed');
  assert.equal(different.report_id, 'rc_pinned');
  assert.equal(compare(report('Original')).report_match, 'same');
  assert.equal(compare({ ...report('Original'), reported_status: 'missing' }).report_match, 'unknown');
});
