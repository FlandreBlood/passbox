import path from 'node:path';
import { runGitSync } from './git-snapshot.js';
const LOCKFILE_BASENAMES = new Set([
    'package-lock.json',
    'npm-shrinkwrap.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
    'cargo.lock',
    'poetry.lock',
    'pipfile.lock',
    'uv.lock',
    'composer.lock',
    'gemfile.lock',
    'go.sum',
]);
const GENERATED_PATTERNS = [
    /\.min\.(?:js|mjs|cjs|css)$/i,
    /\.bundle\.(?:js|css)$/i,
    /\.map$/i,
    /\.snap$/i,
    /(?:^|\/)__snapshots__\//i,
];
const SINGLE_FILE_PREVIEW_OMIT_BYTES = 64 * 1024;
export function normalizeRepoRelPath(p) {
    return p.replaceAll('\\', '/').replace(/^\.\/+/, '');
}
function classifyOmitReason(relPath, binary, patchByteLength) {
    if (binary)
        return 'binary';
    const base = path.posix.basename(normalizeRepoRelPath(relPath)).toLowerCase();
    if (LOCKFILE_BASENAMES.has(base))
        return 'lockfile';
    if (GENERATED_PATTERNS.some((re) => re.test(relPath)))
        return 'generated';
    if (patchByteLength > SINGLE_FILE_PREVIEW_OMIT_BYTES)
        return 'oversized_file';
    return undefined;
}
function stripTrailingDiffTab(raw) {
    const noCr = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    return noCr.endsWith('\t') ? noCr.slice(0, -1) : noCr;
}
export function splitUnifiedDiffByFile(fullPatch) {
    const byFile = new Map();
    if (!fullPatch.trim())
        return byFile;
    const lines = fullPatch.split('\n');
    let currentPath = null;
    let pendingDeletedPath = null;
    let inHeader = false;
    let chunkStart = -1;
    let offset = 0;
    // Parse headers separately from the original patch. Whitespace, CRLF and even
    // a final context line consisting of a single space belong to the hunk.
    const flush = (end) => {
        if (currentPath && chunkStart >= 0) {
            const patch = fullPatch.slice(chunkStart, end);
            byFile.set(currentPath, (byFile.get(currentPath) ?? '') + patch);
        }
        currentPath = null;
        pendingDeletedPath = null;
        inHeader = false;
    };
    for (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line.startsWith('diff --git ')) {
            flush(offset);
            chunkStart = offset;
            inHeader = true;
            const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
            if (match) {
                currentPath = normalizeRepoRelPath(match[2]);
            }
        }
        else if (chunkStart >= 0) {
            if (inHeader) {
                if (line.startsWith('@@ ') || line.startsWith('Binary files ')) {
                    inHeader = false;
                }
                else if (line.startsWith('rename to ')) {
                    currentPath = normalizeRepoRelPath(stripTrailingDiffTab(line.slice(10)));
                }
                else if (line.startsWith('copy to ')) {
                    currentPath = normalizeRepoRelPath(stripTrailingDiffTab(line.slice(8)));
                }
                else if (line.startsWith('--- a/')) {
                    pendingDeletedPath = normalizeRepoRelPath(stripTrailingDiffTab(line.slice(6)));
                }
                else if (line === '+++ /dev/null' && pendingDeletedPath) {
                    currentPath = pendingDeletedPath;
                }
                else if (line.startsWith('+++ b/')) {
                    currentPath = normalizeRepoRelPath(stripTrailingDiffTab(line.slice(6)));
                }
            }
        }
        offset += rawLine.length + 1;
    }
    flush(fullPatch.length);
    return byFile;
}
export function analyzeGuardSignals(perFilePatches) {
    let tryCatch = 0;
    let nullishOrType = 0;
    let fallbacks = 0;
    let earlyReturns = 0;
    for (const [filePath, patch] of perFilePatches.entries()) {
        const norm = normalizeRepoRelPath(filePath).toLowerCase();
        // Skip lockfiles, markdown docs, and snapshots
        if (LOCKFILE_BASENAMES.has(path.posix.basename(norm)) || /\.(md|txt|json|ya?ml|lock)$/i.test(norm)) {
            continue;
        }
        for (const rawLine of patch.split('\n')) {
            if (!rawLine.startsWith('+') || rawLine.startsWith('+++'))
                continue;
            const code = rawLine.slice(1);
            if (/\b(?:try\s*\{|except\b)/.test(code))
                tryCatch++;
            if (/\b(?:typeof\s+\w+|instanceof\s+\w+)\b|[!=]==?\s*(?:null|undefined)\b|\bis\s+None\b/.test(code)) {
                nullishOrType++;
            }
            if (/\?\?\s*\S+|\|\|\s*(?:['"`[\{0]|false\b)/.test(code))
                fallbacks++;
            if (/^\s*if\s*\([^)]+\)\s*return\b/.test(code))
                earlyReturns++;
        }
    }
    return {
        try_catch_added: tryCatch,
        nullish_or_type_guards_added: nullishOrType,
        fallback_defaults_added: fallbacks,
        early_guard_returns_added: earlyReturns,
        note: 'Descriptive heuristic counts over added code lines; not automatic proof of defect or over-defensive code.',
    };
}
export function computeUnexpectedFiles(changedPaths, expectedFiles) {
    if (!expectedFiles || expectedFiles.length === 0)
        return [];
    const normalizedExpected = expectedFiles.map((f) => normalizeRepoRelPath(f).replace(/\/+$/, ''));
    return changedPaths.filter((changed) => {
        const norm = normalizeRepoRelPath(changed);
        return !normalizedExpected.some((exp) => norm === exp || norm.startsWith(`${exp}/`));
    });
}
function parseNameStatusZ(raw) {
    const map = new Map();
    if (!raw)
        return map;
    const tokens = raw.split('\0').filter((t) => t.length > 0);
    for (let i = 0; i < tokens.length; i++) {
        const statusToken = tokens[i];
        const code = (statusToken[0] ?? 'M');
        if (code === 'R' || code === 'C') {
            const oldPath = normalizeRepoRelPath(tokens[++i] ?? '');
            const newPath = normalizeRepoRelPath(tokens[++i] ?? '');
            if (newPath)
                map.set(newPath, { status: code, oldPath });
        }
        else {
            const filePath = normalizeRepoRelPath(tokens[++i] ?? '');
            if (filePath)
                map.set(filePath, { status: code });
        }
    }
    return map;
}
function parseNumstatZ(raw) {
    const map = new Map();
    if (!raw)
        return map;
    const tokens = raw.split('\0').filter((t) => t.length > 0);
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        const parts = token.split('\t');
        if (parts.length < 3)
            continue;
        const [insStr, delStr] = parts;
        const inlinePath = parts.slice(2).join('\t');
        const binary = insStr === '-' || delStr === '-';
        const insertions = binary ? 0 : Number(insStr) || 0;
        const deletions = binary ? 0 : Number(delStr) || 0;
        if (inlinePath === '') {
            // Rename/copy with -z puts empty path after tabs, followed by oldPath\0newPath\0
            const oldPath = normalizeRepoRelPath(tokens[++i] ?? '');
            const newPath = normalizeRepoRelPath(tokens[++i] ?? '');
            if (newPath)
                map.set(newPath, { insertions, deletions, binary, oldPath });
        }
        else {
            const filePath = normalizeRepoRelPath(inlinePath);
            map.set(filePath, { insertions, deletions, binary });
        }
    }
    return map;
}
export function computeTreeDiff(repoRoot, fromTreeOid, toTreeOid) {
    if (fromTreeOid === toTreeOid) {
        return {
            files: [],
            totals: { files_changed: 0, insertions: 0, deletions: 0, net_lines: 0 },
            fullPatch: '',
            previewEligiblePatch: '',
            perFilePatches: new Map(),
            guardSignals: analyzeGuardSignals(new Map()),
        };
    }
    const nameStatusRes = runGitSync(repoRoot, [
        'diff-tree',
        '-r',
        '-M',
        '--name-status',
        '-z',
        fromTreeOid,
        toTreeOid,
    ]);
    if (nameStatusRes.status !== 0) {
        throw new Error(`git diff-tree --name-status failed (exit ${nameStatusRes.status}): ${nameStatusRes.stderr.trim() || 'unknown error'}`);
    }
    const numstatRes = runGitSync(repoRoot, [
        'diff-tree',
        '-r',
        '-M',
        '--numstat',
        '-z',
        fromTreeOid,
        toTreeOid,
    ]);
    if (numstatRes.status !== 0) {
        throw new Error(`git diff-tree --numstat failed (exit ${numstatRes.status}): ${numstatRes.stderr.trim() || 'unknown error'}`);
    }
    const patchRes = runGitSync(repoRoot, [
        'diff',
        '-M',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--unified=3',
        fromTreeOid,
        toTreeOid,
    ]);
    if (patchRes.status !== 0) {
        throw new Error(`git diff failed (exit ${patchRes.status}): ${patchRes.stderr.trim() || 'unknown error'}`);
    }
    const statusMap = parseNameStatusZ(nameStatusRes.stdout);
    const numMap = parseNumstatZ(numstatRes.stdout);
    const fullPatch = patchRes.stdout;
    const perFilePatches = splitUnifiedDiffByFile(fullPatch);
    const allPaths = Array.from(new Set([...statusMap.keys(), ...numMap.keys()])).sort();
    const files = [];
    let totalIns = 0;
    let totalDel = 0;
    const previewPatchChunks = [];
    for (const relPath of allPaths) {
        const st = statusMap.get(relPath);
        const nm = numMap.get(relPath);
        const insertions = nm?.insertions ?? 0;
        const deletions = nm?.deletions ?? 0;
        const binary = nm?.binary ?? false;
        totalIns += insertions;
        totalDel += deletions;
        const filePatch = perFilePatches.get(relPath) ?? '';
        const omitReason = classifyOmitReason(relPath, binary, Buffer.byteLength(filePatch, 'utf8'));
        const omitted = Boolean(omitReason);
        if (!omitted && filePatch) {
            previewPatchChunks.push(filePatch);
        }
        const oldPath = st?.oldPath ?? nm?.oldPath;
        files.push({
            path: relPath,
            ...(oldPath ? { old_path: oldPath } : {}),
            status: st?.status ?? 'M',
            insertions,
            deletions,
            binary,
            omitted_from_preview: omitted,
            ...(omitReason ? { omit_reason: omitReason } : {}),
        });
    }
    return {
        files,
        totals: {
            files_changed: files.length,
            insertions: totalIns,
            deletions: totalDel,
            net_lines: totalIns - totalDel,
        },
        fullPatch,
        previewEligiblePatch: previewPatchChunks.join(''),
        perFilePatches,
        guardSignals: analyzeGuardSignals(perFilePatches),
    };
}
