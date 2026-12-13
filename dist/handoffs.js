import { isDeepStrictEqual } from 'node:util';
/** Structural accounting only. A cited claim is still unverified. Ambiguous duplicates never close a gap. */
export function summarizeAssessment(ref, items = []) {
    if (!ref || ref.phase !== 'compare')
        return ref;
    const counts = { F: ref.total.findings, C: ref.total.counter_evidence, B: ref.total.blockers };
    const byId = new Map();
    let invalid = 0;
    for (const item of items) {
        const group = item.target[0];
        if (!/^[FCB][1-9]\d*$/.test(item.target) || Number(item.target.slice(1)) > counts[group]) {
            invalid++;
            continue;
        }
        if (byId.has(item.target) || (!item.evidence?.trim() && item.verdict !== 'insufficient')) {
            invalid++;
            byId.set(item.target, null);
        }
        else
            byId.set(item.target, item);
    }
    const coverage = { expected: counts.F + counts.C + counts.B, assessed: 0, disputed: 0, missing: [], invalid };
    for (const [group, n] of Object.entries(counts)) {
        for (let i = 1; i <= n; i++) {
            const key = group + i;
            const answer = byId.get(key);
            if (!answer) {
                if (coverage.missing.length < 40)
                    coverage.missing.push(key);
                continue;
            }
            coverage.assessed++;
            if (answer.verdict !== 'supported')
                coverage.disputed++;
        }
    }
    return { ...ref, coverage };
}
// Two investigations can produce different conclusions for an identical Git tree.
function reportContent(meta) {
    const review = meta.review;
    if (!review || meta.reported_status === 'missing' || meta.reported_status === 'invalid' ||
        !(review.findings.length || review.coverage.length || review.limitations.length))
        return undefined;
    return { status: meta.reported_status, review, blockers: meta.unverified_blockers,
        counter_evidence: meta.unverified_counter_evidence };
}
/** Compare the tree consumed by a run to the latest *published* upstream revision.
 * Never infer approval or coverage from a tree match. Legacy records are best-effort. */
export function describeInputs(task, run, lookup, readMeta) {
    let refs = (run.inputs ?? []).map(({ relation, task_id, revision, tree_oid, review_phase }) => ({ relation, task_id, revision, tree_oid, ...(review_phase && { review_phase }), match: 'unknown' }));
    if (!refs.length && task.parent_task_id && (task.intent === 'review' || (!task.intent && /^review(er)?$/i.test(task.role ?? '')))) {
        const id = task.parent_task_id;
        // Historic role labels identify candidates, never a guaranteed dependency.
        const unknown = { relation: 'reviews', task_id: id, revision: 0, inferred: true, match: 'unknown' };
        try {
            const parent = lookup(id);
            if (!parent || parent.repo_root !== task.repo_root || !run.pre_run_tree_oid || !Number.isFinite(Date.parse(run.started_at)))
                return [unknown];
            for (let i = parent.current_revision; i > 0; i--) {
                const m = readMeta(id, i);
                if (!m || m.evidence_incomplete || !Number.isFinite(Date.parse(m.published_at)) || Date.parse(m.published_at) > Date.parse(run.started_at))
                    continue;
                if (m.final_tree_oid === run.pre_run_tree_oid) {
                    unknown.revision = i;
                    unknown.tree_oid = m.final_tree_oid;
                    break;
                }
            }
        }
        catch { /* Upstream may no longer be available. */ }
        refs = [unknown];
    }
    for (const ref of refs) {
        try {
            const upstream = lookup(ref.task_id);
            if (!upstream?.current_revision)
                continue;
            const analysis = ref.relation === 'reviews' && (upstream.intent === 'investigate' || upstream.intent === 'review');
            if (analysis)
                ref.report_match = 'unknown';
            ref.latest_revision = upstream.current_revision;
            const last = readMeta(ref.task_id, upstream.current_revision);
            if (!last?.final_tree_oid || last.evidence_incomplete)
                continue;
            ref.latest_tree_oid = last.final_tree_oid;
            if (!ref.tree_oid || !ref.revision || ref.revision > upstream.current_revision)
                continue;
            const original = readMeta(ref.task_id, ref.revision);
            if (!original || original.evidence_incomplete || original.final_tree_oid !== ref.tree_oid)
                continue;
            if (ref.relation === 'reviews' && run.pre_run_tree_oid !== ref.tree_oid)
                continue;
            ref.match = ref.tree_oid === last.final_tree_oid ? 'same' : 'changed';
            // Matching a legacy workspace alone cannot identify which report was reviewed.
            if (analysis && !ref.inferred) {
                const bound = reportContent(original);
                const current = reportContent(last);
                if (bound && original.recall_ids?.report)
                    ref.report_id = original.recall_ids.report;
                if (bound && current)
                    ref.report_match = isDeepStrictEqual(bound, current) ? 'same' : 'changed';
            }
        }
        catch { /* A missing archive does not invalidate unrelated inputs. */ }
    }
    return refs;
}
