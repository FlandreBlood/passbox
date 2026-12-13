// Offline by default. Supply the original private review task directory only to
// replay the two traces. This mapping is specific to the audited run.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const saved = require('./coverage.json');

function replay(dir) {
    const read = f => fs.readFileSync(dir + '/' + f, 'utf8');
    const task = JSON.parse(read('task.json'));
    const tree = task.runs[0].pre_run_tree_oid;
    assert.equal(tree, '40ace37003f8e07dfb3a4b0832243b12537fc6fd');
    assert.equal(tree, task.runs[1].pre_run_tree_oid);
    const source = new Map();
    const get = f => {
        if (!source.has(f)) {
            assert(/^(?:ARCHITECTURE\.md|(?:ui|src)\/[a-z\/-]+\.ts)$/.test(f));
            source.set(f, execFileSync('git', ['--no-optional-locks', '-C', process.cwd(), 'cat-file', 'blob', tree + ':' + f], { encoding: 'utf8' }).split(/\r?\n/));
        }
        return source.get(f);
    };
    // For grouped nl -ba output, infer path from actual file order, checked against each source line.
    // B1 #12 contains only the first and last portions of output; its middle block was not returned.
    const ordered = {
        '1:12': ['evidence/git-snapshot', 'firewall/budgets'],
        '1:16': ['interface/mcp-server', 'session/session-manager', 'session/run-finalizer', 'evidence/verifier', 'ui/bridge'],
        '1:18': ['session/run-finalizer', 'session/run-worker', 'adapters/codex-adapter'],
        '1:21': ['observability/archive-store', 'session/run-finalizer'],
        '1:23': ['session/run-finalizer', 'session/board-snapshot', 'firewall/evidence-firewall', 'adapters/process-tree'],
        '1:25': ['interface/tools', 'observability/fs-atomic'],
        '2:10': ['interface/requests', 'session/recovery', 'session/session-manager', 'evidence/verifier', 'session/run-finalizer'],
        '2:12': ['ui/review', 'ARCHITECTURE.md', 'session/session-manager', 'firewall/evidence-firewall'],
        '2:14': ['firewall/evidence-firewall', 'session/session-manager', 'session/run-worker', 'session/board-snapshot']
    };
    const expand = f => f === 'ARCHITECTURE.md' ? f : (f.startsWith('ui/') ? '' : 'src/') + f + '.ts';
    const numbered = new Map(), noNumber = new Map(), outputs = [];
    const put = (map, k, v) => { if (!map.has(k))
        map.set(k, new Set()); map.get(k).add(v); };
    for (const i of [1, 2])
        for (const [n, l] of read(`runs/run_${i}/raw_trace.jsonl`).trim().split('\n').entries()) {
            const j = JSON.parse(l);
            const t = j.item;
            if (j.type !== 'item.completed' || t?.type !== 'mcp_tool_call' || !t?.result)
                continue;
            const key = i + ':' + (n + 1);
            const o = t.result.content.map(b => b.text || '').join('\n');
            outputs.push({ key, text: o });
            let fileIndex = 0;
            for (const line of o.split(/\r?\n/)) {
                if (!line.trim() || line.startsWith('==='))
                    continue;
                const numberedLine = line.match(/^\s*(\d+)\t(.*)/), matched = line.match(/^((?:src|ui)[\\/][^:]+):(\d+):(.*)/), single = line.match(/^(\d+):(.*)/);
                let file, lineNumber, body;
                if (numberedLine) {
                    lineNumber = Number(numberedLine[1]);
                    body = numberedLine[2];
                    const files = ordered[key];
                    assert(files);
                    while (fileIndex < files.length && get(expand(files[fileIndex]))[lineNumber - 1]?.trim() !== body.trim())
                        fileIndex++;
                    assert(fileIndex < files.length, `Unexpected nl output at ${key}, line ${lineNumber}`);
                    file = expand(files[fileIndex]);
                }
                else if (matched) {
                    file = matched[1].replaceAll('\\', '/');
                    lineNumber = Number(matched[2]);
                    body = matched[3];
                }
                else if (single) {
                    assert.equal(key, '1:18');
                    file = 'src/observability/archive-store.ts';
                    lineNumber = Number(single[1]);
                    body = single[2];
                }
                else {
                    put(noNumber, line.trim(), key);
                    continue;
                }
                if (!body.trim())
                    continue;
                if (!/^(?:ui|src)\/[a-z\/-]+\.ts$|^ARCHITECTURE\.md$/.test(file))
                    continue;
                assert.equal(get(file)[lineNumber - 1]?.trim(), body.trim(), `source mismatch at ${key} ${file}:${lineNumber}`);
                put(numbered, file + ':' + lineNumber, key);
            }
        }
    const j = JSON.parse(read('runs/run_2/last_message.json'));
    const refs = [];
    for (const t of j.assessments)
        for (const e of t.evidence.split('；')) {
            const [file, ranges] = e.split(':');
            const src = get(file);
            for (const range of ranges.split('、')) {
                const [a, b] = range.split('–').map(Number);
                const rows = [];
                for (let n = a; n <= (b || a); n++) {
                    const text = src[n - 1].trim();
                    if (!text)
                        continue;
                    const direct = [...numbered.get(file + ':' + n) || []];
                    const rawOnly = [...noNumber.get(text) || []];
                    const matched = [...new Set([...direct, ...rawOnly])];
                    const anywhere = outputs.filter(o => o.text.includes(text)).map(o => o.key);
                    rows.push({ n, direct, rawOnly, matched, anywhere });
                }
                const seen = rows.filter(row => row.matched.length).length;
                const any = rows.filter(row => row.anywhere.length).length;
                const comparison = rows.filter(row => row.matched.some(k => k.startsWith('2:'))).length;
                const r = { target: t.target, verdict: t.verdict, file, range, nonBlank: rows.length, seen, comparison, anywhere: any, moreFromUnnumbered: rows.filter(row => !row.direct.length && row.rawOnly.length).length, toolResults: [...new Set(rows.flatMap(x => x.matched))], missing: rows.filter(x => !x.matched.length).map(x => x.n) };
                refs.push(r);
            }
        }
    return { refs, toolResponses: outputs.length };
}

function summarize(refs) {
    const targets = [...new Set(refs.map(r => r.target))];
    for (const r of refs) {
        assert.equal(r.seen, r.nonBlank - r.missing.length);
        assert.ok(r.comparison <= r.seen && r.seen <= r.nonBlank && r.comparison >= 0);
    }
    return {
        references: refs.length,
        fullyReturned: refs.filter(r => r.seen === r.nonBlank).length,
        partiallyReturned: refs.filter(r => r.seen > 0 && r.seen < r.nonBlank).length,
        notReturned: refs.filter(r => !r.seen).length,
        zeroReturned: refs.filter(r => !r.anywhere).map(r => [r.target, r.file, r.range]),
        comparisonWithoutCitedLines: targets.filter(k => !refs.some(r => r.target === k && r.comparison > 0))
    };
}

// The private trace is optional. Offline validation only checks consistency of the export.
const dir = process.argv[2];
const actual = dir ? replay(dir) : saved;
if (dir) {
    assert.equal(actual.toolResponses, saved.summary.toolResponses);
    assert.deepEqual(actual.refs, saved.refs);
}
const result = summarize(actual.refs);
for (const [key, value] of Object.entries(result)) assert.deepEqual(value, saved.summary[key]);
console.log(JSON.stringify({ mode: dir ? 'trace-replay' : 'export-check', ...result }, null, 2));
