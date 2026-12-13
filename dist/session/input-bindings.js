import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { readJsonWithRetry, redactSensitiveText } from '../observability/index.js';
export const DEFAULT_RUN_MS = 1_800_000;
export function readIdentifier(raw, label) {
    if (typeof raw !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(raw) || redactSensitiveText(raw) !== raw) {
        throw new Error(`${label} requires 1–64 non-sensitive letters, digits, underscores or hyphens.`);
    }
    return raw;
}
export function readIntent(value) {
    if (value === undefined || value === 'implement' || value === 'review' || value === 'investigate')
        return value;
    throw new Error('intent must be implement, review or investigate.');
}
function repoId(repo) {
    const absolute = fs.realpathSync.native(repo);
    return createHash('sha256').update(process.platform === 'win32' ? absolute.toLowerCase() : absolute).digest('hex');
}
// Resolve references against immutable local data. Never accept caller-supplied hashes or artifact paths.
export function bindInputs(archive, raw, intent, repo, taskId, task) {
    const previous = task?.runs.at(-1)?.inputs?.find(r => r.review_phase);
    if (raw === undefined && !previous)
        return [];
    if (!Array.isArray(raw) || raw.length > 12)
        throw new Error('inputs must be an array of up to 12 published revisions.');
    const seen = new Set();
    let review = false;
    const refs = raw.map((value, i) => {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new Error(`Invalid inputs[${i}].`);
        const { task_id, relation, revision, review_phase } = value;
        if (review_phase !== undefined && (relation !== 'reviews' ||
            (review_phase !== 'independent' && review_phase !== 'compare'))) {
            throw new Error('review_phase requires a reviews input and must be independent or compare.');
        }
        readIdentifier(task_id, `inputs[${i}].task_id`);
        if (!Number.isSafeInteger(revision) || revision < 1 || !['reviews', 'depends_on'].includes(relation)) {
            throw new Error(`inputs[${i}] requires a positive revision and relation reviews or depends_on.`);
        }
        if (task_id === taskId || seen.has(task_id))
            throw new Error('Inputs must refer to distinct upstream tasks.');
        seen.add(task_id);
        const upstream = readJsonWithRetry(archive.taskStateFile(task_id));
        if (upstream.task_id !== task_id || revision > upstream.current_revision)
            throw new Error('Input revision is not published.');
        const m = archive.readRevisionMetadata(task_id, revision);
        if (m.task_id !== task_id || m.revision !== revision || m.evidence_incomplete || !/^[a-f0-9]{40,64}$/.test(m.final_tree_oid)) {
            throw new Error(`Cannot establish input tree for ${task_id} r${revision}.`);
        }
        const repo_id = repoId(upstream.repo_root);
        const bound = { relation, task_id, revision, repo_id, tree_oid: m.final_tree_oid,
            report_id: m.recall_ids.report, diff_id: m.recall_ids.ledger_diff };
        if (relation === 'reviews') {
            if (review || intent !== 'review' || repoId(repo) !== repo_id) {
                throw new Error('A review can bind one reviews input from the same repository. Use depends_on for other inputs.');
            }
            review = true;
            const isReport = upstream.intent === 'investigate' || upstream.intent === 'review';
            if (review_phase && !isReport)
                throw new Error('Phased review requires an investigation or review report.');
            if (isReport) {
                const groups = [m.review?.findings, m.review?.coverage, m.review?.limitations];
                if (!['completed', 'partial', 'blocked'].includes(m.reported_status) || !m.review ||
                    !groups.every(items => Array.isArray(items) && items.every(item => typeof item?.claim === 'string' && item.claim.trim() &&
                        (item.evidence == null || typeof item.evidence === 'string'))) || !groups.some(items => items?.length)) {
                    throw new Error(`No reviewable analysis in ${task_id} r${revision} ` +
                        `(execution: ${m.execution_status}, report: ${m.reported_status}). Bind a revision with findings, coverage or limitations.`);
                }
                // Only the direct report belongs in the prompt. Persist the reference and
                // hydrate it again on resume, reset or FIFO dispatch, never a chain of reports.
                const analysis = { execution_status: m.execution_status,
                    reported_status: m.reported_status, verification_status: m.verification_status, review: m.review,
                    blockers: m.unverified_blockers ?? [], counter_evidence: m.unverified_counter_evidence ?? [] };
                bound.report_sha256 = createHash('sha256').update(JSON.stringify(analysis)).digest('hex');
                if (review_phase)
                    bound.review_phase = review_phase;
                Object.defineProperty(bound, 'analysis', { value: analysis, enumerable: false });
            }
        }
        return bound;
    });
    const target = refs.find(r => r.review_phase);
    if (previous && (!target || target.task_id !== previous.task_id || target.revision !== previous.revision ||
        target.tree_oid !== previous.tree_oid || target.report_sha256 !== previous.report_sha256)) {
        throw new Error('A phased review must keep its original source and revision. Start a fresh review for another report.');
    }
    if (target?.review_phase === 'independent' && taskId && previous?.review_phase !== 'independent') {
        throw new Error('An independent assessment needs a new reviewer thread. Delegate a fresh review.');
    }
    if (target?.review_phase === 'compare') {
        if (!task || !previous || !task.current_revision || !task.active_thread_id) {
            throw new Error('Collect an independent assessment before comparing in the same reviewer thread.');
        }
        const rev = previous.baseline_revision ?? task.current_revision;
        const prior = archive.readRevisionMetadata(task.task_id, rev);
        const baseline = task.runs.find(r => r.published_revision === rev);
        if (prior.handoff?.phase !== 'independent' || prior.handoff.delivery !== 'withheld' ||
            prior.handoff.source_task_id !== target.task_id || prior.handoff.revision !== target.revision ||
            prior.handoff.report_sha256 !== target.report_sha256 || baseline?.thread_id !== task.active_thread_id ||
            prior.execution_status !== 'succeeded' || !['completed', 'partial'].includes(prior.reported_status) ||
            !prior.review || !(prior.review.coverage.length || prior.review.findings.length || prior.review.limitations.length) ||
            prior.evidence_incomplete || prior.execution_delta_totals?.files_changed || prior.final_tree_oid !== target.tree_oid) {
            throw new Error('Cannot establish an independent assessment on this pinned report and unchanged tree.');
        }
        target.baseline_revision = rev;
    }
    return refs;
}
export function checkRunInputs(inputs, tree, revision, expected) {
    if (expected !== undefined && expected !== revision)
        throw new Error(`Expected revision ${expected}, found ${revision}.`);
    const target = inputs.find(r => r.relation === 'reviews');
    if (target && target.tree_oid !== tree) {
        throw new Error(`Workspace differs from ${target.task_id} r${target.revision}. Bind the intended revision or delegate a separate worktree.`);
    }
}
