// 在项目根目录先运行 npm test，再运行 node --test audits/v0.3.0/review-checks.mjs。
// 仅使用合成任务、临时 Git 仓库和仓库内的模拟 Codex。退出时清理临时数据。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
const load = name => import(pathToFileURL(path.resolve(name)).href);
const { createTempGitRepo } = await load('dist-test/tests/helpers/temp-git.js');
const { PassboxToolDispatcher } = await load('dist/interface/tools.js');
const { BoardSnapshotReader } = await load('dist/session/board-snapshot.js');
const { withRunLease } = await load('dist/session/recovery.js');
const { parseExecutorReportText } = await load('dist/adapters/codex-schema.js');
const { summarizeAssessment } = await load('dist/handoffs.js');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-review-regression-'));
const tmp = createTempGitRepo();
const cli = path.join(base, 'fixture.mjs');
const source = fs.readFileSync('dist-test/tests/helpers/fake-codex.js', 'utf8');
// 仅变更模拟 CLI 的一次 thread.started 回执。每次启动依然只产生一个线程事件。
const fixture = source.replace("emit({ type: 'thread.started', thread_id: threadId });", "emit({ type: 'thread.started', thread_id: step.fixtureThread || threadId });");
assert.notEqual(fixture, source);
fs.writeFileSync(cli, fixture);
Object.assign(process.env, { PASSBOX_CODEX_BIN: cli, PASSBOX_FAKE_CODEX_STATE_DIR: base, PASSBOX_DATA_DIR: path.join(base, 'data') });
const dispatch = new PassboxToolDispatcher(process.env.PASSBOX_DATA_DIR);
const archive = dispatch.archive;
const board = new BoardSnapshotReader(archive, async () => { throw Error('expected idle fixture'); });
after(() => { tmp.cleanup(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); });
const row = claim => ({ claim, evidence: 'src-app.ts:1' });
const answer = target => ({ ...row('reviewed A'), target, verdict: 'supported' });
const report = { status: 'completed', coverage: [row('read src')], limitations: [], findings: [], blockers: [], counter_evidence: [] };
const blind = { report: { ...report, findings: [row('independent finding B')] } };
const cmp = { report: { ...report, assessments: [answer('F1')] } };
const a = { report: { ...report, findings: [row('finding A')] } };
fs.writeFileSync(path.join(base, 'scenario.json'), JSON.stringify({ steps: [a, blind, cmp, blind, { ...cmp, fixtureThread: 'different_reviewer' }] }));

async function call(tool, args) {
    const out = await dispatch.callTool('passbox_' + tool, args);
    if (out.isError)
        throw Error(out.content[0].text);
    return JSON.parse(out.content[0].text);
}
const common = { workspace: tmp.repoDir, objective: 'Inspect the source tree' };
const collect = (task_id, since_revision = 0) => call('collect', { task_id, since_revision, wait_seconds: 40 });
const task = await call('delegate', { ...common, intent: 'investigate' });
assert.equal((await collect(task.task_id)).execution_status, 'succeeded');
const ref = { relation: 'reviews', task_id: task.task_id, revision: 1 };

async function stages() {
    const { task_id } = await call('delegate', { ...common, intent: 'review', inputs: [{ ...ref, review_phase: 'independent' }], contract: { workspace_mode: 'worktree' } });
    const one = (await collect(task_id)).published_run;
    const attention = async () => (await board.read({ filter: 'attention' })).tasks.some(t => t.task_id === task_id);
    const before = await attention();
    await call('steer', { task_id, instruction: 'Compare A with your own findings', expected_revision: 1, inputs: [{ ...ref, review_phase: 'compare' }] });
    const two = (await collect(task_id, 1)).published_run;
    const t = JSON.parse(fs.readFileSync(archive.taskStateFile(task_id)));
    return { one, two, before, after: await attention(), same: t.runs[0].thread_id === t.runs[1].thread_id };
}
const ok = await stages(), changed = await stages();

test('正常对照沿用同一线程，独立阶段无上游正文，对照完整交付', () => {
    assert.equal(ok.same, true);
    assert.equal(ok.one.handoff.bytes, 0);
    assert.equal(ok.two.handoff.delivery, 'full');
    assert.equal(ok.two.handoff.coverage.assessed, 1);
});

test('独立轮新增 B 没有处置记录时，需关注列表中应仍能找到它（人审建议）', () => {
    assert.equal(ok.before, true);
    assert.equal(ok.one.review.findings_count, 1);
    assert.equal(ok.two.review.findings_count, 0);
    assert.equal(ok.after, true, 'B1 有独立问题，B2 仅回答上游 F1，任务从需关注消失');
});

test('实际返回线程与请求续接线程不同，不应无提示计作完整对照', () => {
    assert.equal(changed.same, false);
    const r = changed.two;
    assert.ok(r.execution_status !== 'succeeded' || r.evidence_incomplete || r.handoff?.coverage?.assessed !== 1 || r.handoff?.thread_match === false, '线程已改变，仍以 succeeded 和 1/1 发布');
});

test('错误编号 S1 不应连同 F1 一起静默丢失（人审建议）', () => {
    const build = target => {
        const parsed = parseExecutorReportText(JSON.stringify({
            ...report, assessments: [answer('F1'), answer(target)]
        }));
        const input = { phase: 'compare', total: { findings: 2, counter_evidence: 0, blockers: 0 } };
        return summarizeAssessment(input, parsed.report?.review?.assessments).coverage;
    };
    const control = build('F99');
    assert.equal(control.assessed, 1);
    assert.equal(control.invalid, 1);
    assert.deepEqual(build('S1'), control);
});

test('发布被打断时，只有写入修订元数据后才能读到对应的报告', async () => {
    const taskId = task.task_id, revision = 2;
    const meta = archive.readRevisionMetadata(taskId, 1);
    const publish = () => archive.publishImmutableRevision({
        taskId, revision, ledgerPatch: '', deltaPatch: '', perFilePatches: new Map(), verifyLogs: '',
        metadataWithoutRecall: { ...meta, revision, run_id: 'run_2' }
    });
    const original = archive.registerRecallEntry;
    archive.registerRecallEntry = function (e) {
        original.call(this, e);
        if (e.kind === 'report') throw Error('stop before commit');
    };
    try {
        assert.throws(publish, /stop before commit/);
    }
    finally {
        archive.registerRecallEntry = original;
    }
    assert.equal(fs.existsSync(archive.revisionMetaFile(taskId, revision)), false);
    const recall = () => dispatch.callTool('passbox_recall', { recall_id: `rc_${taskId}_r2_report` });
    const prior = await recall();
    publish();
    const done = await recall();
    assert.ok(!done.isError);
    assert.ok(prior.isError, 'meta.json 不存在，passbox_recall 已经返回成功');
});

test('Windows 在移除 owner 标记后中断，下一轮应能拿回空锁目录', { skip: process.platform !== 'win32' }, async () => {
    const dir = path.join(base, 'empty-lock-test');
    fs.mkdirSync(dir);
    let n = 0;
    const acquire = () => withRunLease(dir, async () => { n++; });
    await acquire();
    assert.equal(n, 1);
    fs.mkdirSync(path.join(dir, 'writer.lock'));
    for (let i = 0; i < 3 && n === 1; i++)
        await acquire();
    assert.equal(n, 2, '正常运行一次，残留空目录后三次均未进入回调');
});

test('退出与首个快照之间崩溃时，恢复结果应明确标记不完整的差异归因', async () => {
    // 仅在临时副本注入中断。断点位于 CLI 成功退出并清空 PID 之后。
    const { setTimeout: delay } = await import('node:timers/promises');
    const dist = path.join(base, 'dist'), marker = path.join(base, 'before-crash.json');
    fs.cpSync(path.resolve('dist'), dist, { recursive: true, filter: file => path.basename(file) !== 'plugin-bundle' });
    fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({ type: 'module' }));
    const worker = path.join(dist, 'session', 'run-worker.js');
    const js = fs.readFileSync(worker, 'utf8'), point = 'registerTarget(archive, taskId, runId, null);';
    assert.equal(js.split(point).length, 2, '编译后的注入位置有变更，须更新用例');
    fs.writeFileSync(worker, js.replace(point, point + `\nfs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({code:adapterResult.exitCode,status:adapterResult.executionStatus}));process.exit(91);`));
    const { PassboxToolDispatcher: Probe } = await load(path.join(dist, 'interface/tools.js'));
    const dir = path.join(base, 'crash-test');
    process.env.PASSBOX_DATA_DIR = dir;
    const probe = new Probe(dir);
    const invoke = async (name, p) => {
        const result = await probe.callTool('passbox_' + name, p);
        if (result.isError) throw Error(result.content[0].text);
        return JSON.parse(result.content[0].text);
    };
    const { task_id } = await invoke('delegate', { ...common, intent: 'investigate' });
    for (let i = 0; i < 200 && !fs.existsSync(marker); i++)
        await delay(80);
    assert.deepEqual(JSON.parse(fs.readFileSync(marker)), { code: 0, status: 'succeeded' });
    const workerId = JSON.parse(fs.readFileSync(probe.archive.taskStateFile(task_id))).runs[0].worker_pid;
    let gone = false;
    for (let i = 0; i < 80 && !gone; i++) {
        try {
            process.kill(workerId, 0);
            await delay(40);
        }
        catch (err) {
            if (err.code !== 'ESRCH')
                throw err;
            gone = true;
        }
    }
    assert.ok(gone, '必须确认执行进程已退出');
    fs.writeFileSync(path.join(tmp.repoDir, 'external.txt'), 'Edited after exit');
    await invoke('collect', { task_id, wait_seconds: 20 });
    const m = probe.archive.readRevisionMetadata(task_id, 1);
    console.log('退出前 succeeded 0，恢复', m.execution_status, m.exit_code, '外部文件', m.delta_files.map(f => f.path), '执行差异数', m.execution_delta_totals?.files_changed, '不完整标记', m.evidence_incomplete === true);
    assert.ok(m.evidence_incomplete || !m.execution_delta_totals?.files_changed, '事后写入的文件计入执行差异，未标证据不完整');
});
