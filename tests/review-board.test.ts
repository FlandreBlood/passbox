import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import vm from 'node:vm';
import { ArchiveStore } from '../src/observability/index.js';
import { BoardSnapshotReader } from '../src/session/board-snapshot.js';
import { resolveEvidenceLinks } from '../src/session/board-links.js';
import { RUNTIME_VERSION } from '../src/runtime-version.js';
import { BoardDom } from './helpers/board-dom.js';

function reviewArchive(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passbox-review-board-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = new ArchiveStore(dir);
  const stamp = new Date().toISOString();
  const counts = { findings: 2, blockers: 0, coverage: 1, limitations: 1, counter_evidence: 1 };
  const none = { findings: 0, blockers: 0, coverage: 0, limitations: 0, counter_evidence: 0 };
  fs.writeFileSync(path.join(dir, 'sample.ts'), 'a\nb\nc\n');
  const review = {
    findings: [{ claim: 'First', evidence: 'sample.ts:1；sample.ts:2-3' }, { claim: 'Second', evidence: 'x'.repeat(500) }],
    coverage: [{ claim: 'Inspected' }], limitations: [{ claim: 'Unknown' }],
  };
  for (const task_id of ['source', 'independent', 'compare'] as const) {
    const phase = task_id === 'source' ? undefined : task_id;
    const inputs = phase ? [{ task_id: 'source', revision: 1, relation: 'reviews', review_phase: phase, tree_oid: 'tree' }] : [];
    const handoff = phase && { phase, revision: 1, source_task_id: 'source', total: counts,
      report_sha256: 'a'.repeat(64), bytes: 0, sent: none, delivery: 'withheld',
      ...(phase === 'compare' && { bytes: 123, delivery: 'partial', attachment: true, sent: { ...counts, findings: 1 },
        coverage: { expected: 3, assessed: 2, disputed: 1, invalid: 0, missing: ['C1'] } }),
    };
    const run = { run_id: 'run_1', sequence: 1, published_revision: 1, started_at: stamp, finished_at: stamp,
      mode: 'initial', status: 'succeeded', phase: 'completed', instruction: 'check', thread_id: 'thread', exit_code: 0,
      pre_run_tree_oid: 'tree', inputs, handoff };
    fs.mkdirSync(archive.revisionDir(task_id, 1), { recursive: true });
    fs.writeFileSync(archive.taskStateFile(task_id), JSON.stringify({
      task_id, runs: [run], current_revision: 1, title: task_id, objective: task_id, intent: phase ? 'review' : 'investigate',
      repo_root: dir, created_at: stamp, updated_at: stamp, state: 'idle', workspace_mode: 'snapshot', execution_workspace: dir, contract: {},
    }));
    const messages = ['Under-development features enabled: test', '`old` is deprecated.', 'Command failed'];
    fs.writeFileSync(archive.revisionMetaFile(task_id, 1), JSON.stringify({
      run_id: run.run_id, final_tree_oid: 'tree', exec_tree_oid: 'tree', execution_status: 'succeeded',
      reported_status: 'completed', verification_status: 'not_run', handoff,
      runtime: phase && { server: '0.2.1', worker: RUNTIME_VERSION }, recall_ids: { report: 'rc_' + task_id },
      unverified_counter_evidence: [{ claim: 'Counter' }],
      review: { ...review, assessments: phase === 'compare' ? [
        { target: 'F1', claim: 'Agree', verdict: 'supported', evidence: 'sample.ts:1' },
        { target: 'F2', claim: 'Disagree <unsafe>', verdict: 'contradicted', evidence: 'sample.ts:2' },
      ] : undefined },
      activities: messages.map(label => ({ kind: 'notice', status: 'failed', label: 'notice: ' + label, at: stamp })),
    }));
    const items = [...messages.map(message => ({ type: 'error', message })), {
      type: 'agent_message', text: JSON.stringify({ status: 'completed', blockers: [], counter_evidence: [{ claim: 'Counter' }], ...review }),
    }];
    fs.writeFileSync(archive.runPaths(task_id, run.run_id).rawTraceFile, items.map(item => JSON.stringify({ type: 'item.completed', item })).join('\n'));
  }
  return { dir, reader: new BoardSnapshotReader(archive, async () => assert.fail('No active tasks')) };
}

it('keeps source positions clickable and marks missing material without treating CLI notices as failures', async t => {
  const { dir, reader } = reviewArchive(t);
  const board = await reader.read({ focusTaskId: 'compare', includeDetail: true });
  const run = board.tasks.find(row => row.task_id === 'compare')!.runs[0];
  assert.equal(board.server_version, RUNTIME_VERSION);
  assert.equal(run.runtime?.server, '0.2.1');
  assert.equal(run.handoff?.coverage?.disputed, 1);
  assert.equal(run.review?.assessments?.[0].verdict, 'contradicted');
  const [first, second] = run.review!.findings;
  assert.deepEqual(first.evidence_links?.map(v => [first.evidence!.slice(v.start, v.end), v.link.line]), [['sample.ts:1', 1], ['sample.ts:2-3', 2]]);
  assert.ok(second.truncated && run.preview_truncated);
  assert.deepEqual(resolveEvidenceLinks(dir, 'sample.ts:123', 12), []);
  assert.deepEqual(resolveEvidenceLinks(dir, '../sample.ts:1 https://host/sample.ts:2', 100), []);
  const live = board.task_detail!.selected_run_live!.entries;
  assert.deepEqual(live.slice(0, 3).map(e => e.status), ['info', 'info', 'failed']);
  assert.deepEqual(run.activities.map(e => e.status), ['info', 'info', 'failed']);
  assert.equal(live.at(-1)?.report_counts?.findings, 2);
  assert.equal(run.review_counts?.counter_evidence, 1);
});

it('retains the requested focus across late host snapshots and starts comparison only on explicit submit', async t => {
  const { reader } = reviewArchive(t);
  const read = (focusTaskId: string) => reader.read({ focusTaskId, includeDetail: true });
  const independent = await read('independent');
  const compare = await read('compare');
  const html = fs.readFileSync(new URL('../../assets/board.html', import.meta.url), 'utf8');
  const dom = new BoardDom(html);
  const handlers: Record<string, (event: any) => unknown> = {};
  const on = (key: string, listener: (event: any) => unknown) => { handlers[key] = listener; };
  const dispatch = (data: object) => handlers.message({ data: { jsonrpc: '2.0', ...data } });
  const calls: any[] = [];
  const replies = new Map<number, (data: object) => void>();
  const postMessage = (msg: any) => {
    const reply = (result: object) => queueMicrotask(() => dispatch({ id: msg.id, result }));
    if (msg.method === 'ui/initialize') {
      dispatch({ method: 'ui/notifications/tool-input', params: { arguments: { task_id: 'independent' } } });
      reply({ hostContext: { theme: 'light' } });
    } else if (msg.method === 'tools/call') {
      calls.push(msg.params);
      if (msg.params.name === 'passbox_ui_snapshot') replies.set(msg.id, reply);
      else if (msg.params.name === 'passbox_steer') reply({ content: [{ text: '{"action":"started"}' }] });
      else reply({});
    }
  };
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const click = (action: string, task?: string) => handlers.click({ stopPropagation() {}, target: { closest: () => ({
    getAttribute: (name: string) => name === 'data-action' ? action : name === 'data-task' ? task : null,
  }) } });
  vm.runInNewContext(html.split('<script>')[1].split('</script>')[0], {
    window: { parent: { postMessage }, innerWidth: 1024, addEventListener: on },
    document: { ...dom.api(), body: { classList: { toggle() {} } }, addEventListener: on,
      documentElement: { hasAttribute: () => true, setAttribute() {}, style: { setProperty() {} } } },
    requestAnimationFrame: (fn: () => void) => fn(), setTimeout: () => 1, clearTimeout() {},
  });
  await tick();
  assert.equal(calls[0].arguments.task_id, 'independent');
  const first = [...replies.values()][0];
  void click('refresh');
  [...replies.values()].at(-1)!({ structuredContent: independent });
  await tick();
  first({ structuredContent: compare });
  dispatch({ method: 'ui/notifications/tool-result', params: { structuredContent: compare } });
  await tick();
  const el = (id: string) => dom.getElementById(id)!;
  assert.match(el('inspector-hero').textContent, /独立查证/);
  assert.match(el('inspector-hero').textContent, /执行进程版本不同/);
  assert.equal(el('compare-option').hidden, false);
  el('steer-compare').checked = true;
  handlers.change({ target: el('steer-compare') });
  assert.equal(calls.some(p => p.name === 'passbox_steer'), false);
  const sent = handlers.submit({ target: el('steer-form'), preventDefault() {} });
  await tick();
  const request = calls.find(p => p.name === 'passbox_steer').arguments;
  assert.equal(request.expected_revision, 1);
  assert.equal(request.inputs[0].review_phase, 'compare');
  assert.equal(request.inputs[0].task_id, 'source');
  assert.equal(request.reset_context, false);
  [...replies.values()].at(-1)!({ structuredContent: independent });
  await sent;
  const selected = click('select-task', 'compare');
  [...replies.values()].at(-1)!({ structuredContent: compare });
  await selected;
  assert.equal(el('compare-option').hidden, true);
  assert.match(el('inspector-hero').textContent, /对照复核/);
  assert.match(el('inspector-hero').textContent, /未覆盖 1 · C1/);
  assert.match(el('inspector-findings').innerHTML, /Disagree &lt;unsafe&gt;/);
  assert.match(el('inspector-findings').innerHTML, /data-action="open-file"/);
  assert.match(el('inspector-stream').textContent, /发现 2 · 反证 1 · 限制 1/);
});
