import { classifyExitReason, resolveEffectiveCodexModel } from '../adapters/index.js';
import { computeTreeDiff, splitUnifiedDiffByFile } from '../evidence/diff-analyzer.js';
import { readJsonWithRetry } from '../observability/fs-atomic.js';
import { describeInputs } from '../handoffs.js';
import { redactArgv, redactSensitiveText } from '../observability/redact.js';
import { DEFAULT_BUDGETS, boundActivitySummary, mcpWireSerializedBytes, resolveBudgets, serializeWithinBudget, summarizeQueuedSteers, truncateByBytesAndLines, truncateUtf8ByBytes, utf8ByteLength, } from './budgets.js';
// Only match this run's own stderr or worker exception. A missing thread, a
// generic ENOENT, or a model's message about PATH does not identify a cause.
export function codexFailureCode(run) {
    if (run?.status !== 'failed' || !run.error_summary)
        return;
    const message = run.error_summary.trim();
    if (/^Error: Failed to open last message file "[^"\r\n]+": path contains a reparse point$/m.test(message)) {
        return 'codex_output_reparse_point';
    }
    if (message.startsWith('OpenAI Codex CLI (`codex`) was not found on PATH or standard install locations.')) {
        return 'codex_cli_not_found';
    }
    if (message.startsWith('Configured Codex binary does not exist or is not executable: ')) {
        return 'codex_binary_unavailable';
    }
}
function compactFileList(files, maxItems) {
    if (files.length <= maxItems) {
        return { items: files, omittedCount: 0 };
    }
    return {
        items: files.slice(0, maxItems),
        omittedCount: files.length - maxItems,
    };
}
function packClaimList(items, listBudgetBytes, maxItems, maxClaimBytes, maxEvidenceBytes) {
    const packed = [];
    let usedBytes = 2; // "[]"
    let truncated = items.length > maxItems;
    const limitCount = Math.min(items.length, maxItems);
    for (let i = 0; i < limitCount; i++) {
        const remaining = listBudgetBytes - usedBytes - (packed.length > 0 ? 1 : 0);
        if (remaining < 120) {
            truncated = true;
            break;
        }
        const raw = items[i];
        const fullCandidate = { claim: raw.claim, evidence: raw.evidence ?? null };
        const fullEntryBytes = utf8ByteLength(JSON.stringify(fullCandidate)) + (packed.length > 0 ? 1 : 0);
        const fullClaimOk = utf8ByteLength(raw.claim) <= maxClaimBytes;
        const fullEvOk = !raw.evidence || utf8ByteLength(raw.evidence) <= maxEvidenceBytes;
        let candidate;
        let entryBytes;
        if (fullClaimOk && fullEvOk && usedBytes + fullEntryBytes <= listBudgetBytes) {
            candidate = fullCandidate;
            entryBytes = fullEntryBytes;
        }
        else {
            const overhead = 36;
            const claimCap = Math.min(maxClaimBytes, Math.max(80, remaining - overhead - (raw.evidence ? 40 : 0)));
            const claimRes = truncateUtf8ByBytes(raw.claim, claimCap);
            let evidenceVal = null;
            if (raw.evidence) {
                const afterClaimEst = remaining - overhead - utf8ByteLength(claimRes.text);
                if (afterClaimEst >= 24) {
                    const evCap = Math.min(maxEvidenceBytes, afterClaimEst);
                    const evRes = truncateUtf8ByBytes(raw.evidence, evCap);
                    evidenceVal = evRes.text;
                    if (evRes.truncated)
                        truncated = true;
                }
                else {
                    truncated = true;
                }
            }
            if (claimRes.truncated)
                truncated = true;
            candidate = { claim: claimRes.text, evidence: evidenceVal };
            entryBytes = utf8ByteLength(JSON.stringify(candidate)) + (packed.length > 0 ? 1 : 0);
            if (usedBytes + entryBytes > listBudgetBytes && packed.length > 0) {
                truncated = true;
                break;
            }
        }
        packed.push(candidate);
        usedBytes += entryBytes;
    }
    return { packed, usedBytes, truncated };
}
function buildBoundedClaims(params) {
    const { latestMeta, claimsBudgetBytes, maxItemsPerList, maxClaimBytes, maxEvidenceBytes } = params;
    const rawBlockers = latestMeta.unverified_blockers;
    const rawCounter = latestMeta.unverified_counter_evidence;
    const rawBlockersBytes = utf8ByteLength(JSON.stringify(rawBlockers));
    const rawCounterBytes = utf8ByteLength(JSON.stringify(rawCounter));
    let blockersBudget = 0;
    let counterBudget = 0;
    if (rawBlockers.length === 0) {
        counterBudget = claimsBudgetBytes;
    }
    else if (rawCounter.length === 0) {
        blockersBudget = claimsBudgetBytes;
    }
    else {
        const floorEach = Math.floor(claimsBudgetBytes * 0.3);
        const totalRaw = Math.max(1, rawBlockersBytes + rawCounterBytes);
        const propB = Math.floor((claimsBudgetBytes * rawBlockersBytes) / totalRaw);
        blockersBudget = Math.max(floorEach, Math.min(claimsBudgetBytes - floorEach, propB));
        counterBudget = claimsBudgetBytes - blockersBudget;
        if (rawBlockersBytes < blockersBudget) {
            counterBudget += blockersBudget - rawBlockersBytes;
            blockersBudget = rawBlockersBytes;
        }
        else if (rawCounterBytes < counterBudget) {
            blockersBudget += counterBudget - rawCounterBytes;
            counterBudget = rawCounterBytes;
        }
    }
    const packedBlockers = packClaimList(rawBlockers, blockersBudget, maxItemsPerList, maxClaimBytes, maxEvidenceBytes);
    const leftoverFromBlockers = Math.max(0, blockersBudget - packedBlockers.usedBytes);
    const packedCounter = packClaimList(rawCounter, counterBudget + leftoverFromBlockers, maxItemsPerList, maxClaimBytes, maxEvidenceBytes);
    const truncated = packedBlockers.truncated || packedCounter.truncated;
    return {
        source: 'executor_model_self_report',
        verified: false,
        blockers: packedBlockers.packed,
        counter_evidence: packedCounter.packed,
        claims_truncated: truncated,
        ...(truncated
            ? {
                blockers_total: rawBlockers.length,
                counter_evidence_total: rawCounter.length,
                ...(latestMeta.recall_ids.report
                    ? { report_recall_id: latestMeta.recall_ids.report }
                    : {}),
            }
            : {}),
        native_events: latestMeta.native_events.slice(0, 5).map((e) => ({
            source: e.source,
            // Native events may duplicate stderr, even clipped halfway through a path.
            message: truncateUtf8ByBytes(e.message
                .replace(/(Failed to open last message file )"[^"\r\n]*"?/g, '$1"[path]"')
                .replace(/(Configured Codex binary does not exist or is not executable: )[^\r\n]+/g, '$1[path]'), 240).text,
        })),
    };
}
function wireBytes(value) {
    return mcpWireSerializedBytes(JSON.stringify(value));
}
/** Measure the escaped JSON inside the MCP text, including the rest of collect.
 * Keep each group a prefix so F1, F2, ... still identify the archived rows. */
function boundedReview(review, summary, room) {
    if (room <= 0)
        return summary;
    const ceiling = wireBytes(summary) + room;
    const full = { ...review, ...summary, truncated: false };
    if (wireBytes(full) <= ceiling)
        return full;
    const groups = ['findings', 'coverage', 'limitations'];
    if (review.assessments)
        groups.unshift('assessments');
    const rows = Object.fromEntries(groups.map(key => [key, []]));
    const preview = { ...summary, ...rows, truncated: true };
    let available = ceiling - wireBytes(preview);
    if (available < 0)
        return summary;
    // The row contributes its escaped bytes, without the outer string's quotes
    // or another MCP envelope. Reserve a share for each populated group first.
    const rowCost = (item) => utf8ByteLength(JSON.stringify(JSON.stringify(item))) - 2;
    let firstRowsLeft = groups.filter(key => review[key]?.length).length;
    for (let i = 0; available > 0; i++) {
        let added = false;
        for (const key of groups) {
            const item = review[key]?.[i];
            if (!item || rows[key].length !== i)
                continue;
            const limit = i === 0 ? Math.floor(available / firstRowsLeft) : available - 1;
            if (i === 0)
                firstRowsLeft--;
            let row = item;
            let cost = rowCost(row);
            for (let cap = Math.min(1024, limit); cost > limit && cap >= 64; cap = Math.floor(cap / 2)) {
                row = { ...item, truncated: true, claim: truncateUtf8ByBytes(item.claim, Math.floor(cap * 0.6)).text,
                    evidence: item.evidence && truncateUtf8ByBytes(item.evidence, Math.floor(cap * 0.3)).text };
                cost = rowCost(row);
            }
            if (cost > limit)
                continue;
            rows[key].push(row);
            available -= cost + Number(i > 0);
            added = true;
        }
        if (!added)
            break;
    }
    return preview;
}
export class EvidenceFirewall {
    archive;
    constructor(archive) {
        this.archive = archive;
    }
    /**
     * Formats `passbox_status` response strictly <= 512 UTF-8 bytes.
     */
    formatStatusResponse(task, activeRun) {
        const hasQueuedSteer = Boolean(task.queued_steer || task.queued_steers?.length);
        const targetRun = activeRun ?? task.runs.at(-1) ?? null;
        // Never pair the running worker with a previous revision's verdicts.
        let published;
        if (!activeRun && task.current_revision > 0) {
            try {
                const meta = this.archive.readRevisionMetadata(task.task_id, task.current_revision);
                if (!targetRun || targetRun.run_id === meta.run_id)
                    published = meta;
            }
            catch { /* Keep lifecycle state available when the archive is missing. */ }
        }
        const execStatus = targetRun?.status ?? published?.execution_status ?? 'running';
        const handoff = published?.handoff ?? targetRun?.handoff;
        const failure_code = codexFailureCode(targetRun);
        const exitInfo = targetRun?.exit_reason ??
            classifyExitReason({
                executionStatus: execStatus,
                exitCode: targetRun?.exit_code ?? null,
            });
        const modelName = targetRun?.resolved_model ?? task.preferred_model ?? null;
        const base = {
            task_id: task.task_id,
            state: task.state,
            revision: task.current_revision,
            execution_status: execStatus,
            reported_status: published?.reported_status ?? 'missing',
            verification_status: published?.verification_status ?? 'not_run',
            failure_code,
            findings_count: published?.review?.findings.length,
            queued_steer: hasQueuedSteer,
            ...(published?.evidence_incomplete || (!activeRun && task.current_revision && !published)
                ? { evidence_incomplete: true } : {}),
        };
        const add = (fields) => {
            if (wireBytes({ ...base, ...fields }) <= DEFAULT_BUDGETS.statusBytes)
                Object.assign(base, fields);
        };
        if (activeRun)
            add({ phase: activeRun.phase });
        if (handoff)
            add({ handoff_phase: handoff.phase });
        if (handoff?.coverage) {
            const { expected, assessed, disputed, invalid } = handoff.coverage;
            add({ assessed, expected, disputed, ...(invalid && { invalid }) });
        }
        if (exitInfo.code !== 'running' && exitInfo.code !== 'normal') {
            add({ exit_reason: exitInfo.code });
            add({ exit_code: exitInfo.exit_code });
        }
        if (task.queue_blocked_reason)
            add({ queue_blocked_reason: task.queue_blocked_reason });
        add({ run_id: targetRun?.run_id ?? published?.run_id ?? null });
        if (!activeRun)
            add({ phase: task.state });
        if (modelName)
            add({ model: truncateUtf8ByBytes(modelName, 36).text });
        add({ updated_at: task.updated_at });
        return serializeWithinBudget(base, DEFAULT_BUDGETS.statusBytes, () => ({
            task_id: truncateUtf8ByBytes(task.task_id, 48).text,
            revision: task.current_revision,
            execution_status: execStatus,
            reported_status: base.reported_status,
            verification_status: base.verification_status,
            findings_count: base.findings_count,
            failure_code,
        }));
    }
    /**
     * Formats fleet-level `passbox_status({})` model-facing text strictly <= 512 UTF-8 bytes.
     */
    formatFleetStatusResponse(board) {
        const latest = board.summary.latest_task ?? board.tasks[0] ?? null;
        const payload = {
            total_tasks: board.summary.total_tasks,
            running_tasks: board.summary.running_tasks,
            idle_tasks: board.summary.idle_tasks,
            failed_tasks: board.summary.failed_or_interrupted_tasks,
            ...(board.default_codex_model.resolved_model
                ? { default_model: truncateUtf8ByBytes(board.default_codex_model.resolved_model, 40).text }
                : {}),
            ...(latest
                ? {
                    latest_task_id: truncateUtf8ByBytes(latest.task_id, 48).text,
                    latest_state: latest.state,
                    latest_revision: latest.current_revision,
                    latest_phase: latest.executor.phase,
                }
                : {}),
        };
        return serializeWithinBudget(payload, DEFAULT_BUDGETS.statusBytes, () => ({
            total_tasks: board.summary.total_tasks,
            running_tasks: board.summary.running_tasks,
            idle_tasks: board.summary.idle_tasks,
        }));
    }
    /**
     * Bounds MCP App `structuredContent` safely below 240 KiB (well within Antigravity's 1 MiB trajectory cap).
     */
    boundBoardStructuredContent(board) {
        const maxBytes = 240 * 1024;
        const direct = JSON.stringify(board);
        if (utf8ByteLength(direct) <= maxBytes) {
            return board;
        }
        // Keep a contiguous window around the inspected row. Without a selection,
        // preserve the first row so that offset + returned count always progresses.
        const focusedId = board.task_detail?.task_id ?? board.focus_task_id ?? board.tasks[0]?.task_id;
        const detail = board.task_detail && { ...board.task_detail, runs_prompts: [...board.task_detail.runs_prompts] };
        if (detail?.selected_run_live)
            detail.selected_run_live = {
                ...detail.selected_run_live, entries: [...detail.selected_run_live.entries],
            };
        // Other rows retain their latest statuses, input pins and findings.
        const tasks = board.tasks.map(t => t.task_id === focusedId ? t : {
            ...t,
            runs: t.runs.slice(-1).map(r => ({
                ...r, delta_files: [], verify_results: [], unverified_blockers: [],
                unverified_counter_evidence: [], native_events: [], activities: [],
                activities_omitted_count: (r.activities_omitted_count ?? 0) + (r.activities?.length ?? 0),
            })),
        });
        const trimmed = { ...board, tasks, ...(detail && { task_detail: detail }), board_clamped: true };
        const size = () => utf8ByteLength(JSON.stringify(trimmed));
        let excess = size() - maxBytes;
        if (excess > 0 && detail) {
            const prompt = truncateUtf8ByBytes(detail.rendered_prompt, utf8ByteLength(detail.rendered_prompt) - excess);
            detail.rendered_prompt = prompt.text;
            detail.rendered_prompt_truncated ||= prompt.truncated;
            excess = size() - maxBytes;
            const live = detail.selected_run_live;
            if (live && excess > 0) {
                let count = 0;
                while (count < live.entries.length - 1 && excess > 0) {
                    excess -= utf8ByteLength(JSON.stringify(live.entries[count++])) + 1;
                }
                live.entries.splice(0, count);
                live.omitted_count += count;
                live.truncated ||= count > 0;
            }
        }
        if (size() <= maxBytes)
            return trimmed;
        trimmed.tasks = tasks.map((t) => ({
            ...t,
            runs: t.runs.filter((r, i) => i >= t.runs.length - 4 ||
                (t.task_id === focusedId && r.run_id === detail?.selected_run_id)).map((r) => {
                const summary = boundActivitySummary(r.activities, r.activities_omitted_count, 512);
                return {
                    ...r,
                    delta_files: r.delta_files.slice(0, 6),
                    unverified_blockers: r.unverified_blockers.slice(0, 6),
                    unverified_counter_evidence: r.unverified_counter_evidence.slice(0, 6),
                    activities: summary.activities,
                    activities_omitted_count: summary.omitted_count,
                };
            }),
        }));
        // Remove only edges, counting each row once. Keep a little space for the
        // offset and has_more fields changing width on the wire.
        let offset = board.page?.offset ?? 0;
        let remainingBytes = size();
        while (trimmed.tasks.length > 1 && remainingBytes > maxBytes - 16) {
            const shift = trimmed.tasks.at(-1)?.task_id === focusedId;
            const removed = shift ? trimmed.tasks.shift() : trimmed.tasks.pop();
            if (shift)
                offset++;
            remainingBytes -= utf8ByteLength(JSON.stringify(removed)) + 1;
        }
        if (board.page)
            trimmed.page = {
                ...board.page, offset, has_more: offset + trimmed.tasks.length < board.page.total,
            };
        if (detail && size() > maxBytes) {
            for (const [i, p] of detail.runs_prompts.entries()) {
                if (p.run_id !== detail.selected_run_id && p.instruction_full) {
                    detail.runs_prompts[i] = { ...p, instruction_full: '', instruction_truncated: true };
                }
            }
            if (size() > maxBytes) {
                const selected = detail.runs_prompts.filter(p => p.run_id === detail.selected_run_id);
                detail.runs_prompts_omitted = detail.runs_prompts.length - selected.length;
                detail.runs_prompts = selected;
            }
            if (size() > maxBytes && detail.contract_summary) {
                detail.contract_summary = { workspace_mode: detail.contract_summary.workspace_mode };
                detail.contract_truncated = true;
            }
        }
        // JSON escaping can expand even individually byte-bounded control characters.
        if (detail && size() > maxBytes) {
            detail.objective_full = truncateUtf8ByBytes(detail.objective_full, 8192).text;
            detail.objective_truncated = true;
        }
        if (detail && size() > maxBytes) {
            // A single escaped event or instruction can itself exceed the entire page.
            detail.runs_prompts = detail.runs_prompts.map(p => {
                const text = truncateUtf8ByBytes(p.instruction_full, 4096);
                return { ...p, instruction_full: text.text, instruction_truncated: p.instruction_truncated || text.truncated };
            });
            if (size() > maxBytes && detail.selected_run_live)
                detail.selected_run_live = null;
        }
        if (size() > maxBytes && trimmed.tasks.length) {
            const task = trimmed.tasks[0];
            task.runs = task.runs.filter((r, i) => i === task.runs.length - 1 || r.run_id === detail?.selected_run_id);
            if (size() > maxBytes) {
                // Keep the published statuses and recall IDs for on-demand evidence.
                task.runs = task.runs.map(r => ({
                    ...r, review: undefined, delta_files: [], verify_results: [], unverified_blockers: [],
                    unverified_counter_evidence: [], unexpected_files: [], external_drift_files: [],
                    verify_side_effect_files: [], native_events: [],
                }));
            }
            if (size() > maxBytes) {
                task.objective = truncateUtf8ByBytes(task.objective ?? '', 512).text;
                task.title = truncateUtf8ByBytes(task.title ?? '', 256).text;
                task.workspace = task.execution_workspace = '';
                task.workspace_name = '';
            }
            if (size() > maxBytes)
                delete trimmed.task_detail;
            if (size() > maxBytes)
                task.runs = [];
        }
        if (size() <= maxBytes)
            return trimmed;
        return { board_clamped: true, generated_at: board.generated_at, focus_task_id: null,
            ...(board.page && { page: { ...board.page, offset, has_more: false } }),
            default_codex_model: { resolved_model: null, model_source: 'codex_cli_default', reasoning_effort: null },
            summary: board.summary, ...(board.prefs && { prefs: board.prefs }), tasks: [] };
    }
    /**
     * Formats `passbox_collect` response separating execution_status, reported_status,
     * verification_status, exit_reason, model metadata, deterministic observations,
     * untrusted artifacts, and unverified_claims.
     */
    formatCollectResponse(params) {
        const { task, activeRun, sinceRevision, budget, waitedMs } = params;
        const budgets = resolveBudgets(budget);
        const published = task.current_revision > 0
            ? this.archive.readRevisionMetadata(task.task_id, task.current_revision) : null;
        const matchingRun = task.runs.find(r => r.run_id === published?.run_id);
        const failureCode = published?.execution_status === 'failed' ? codexFailureCode(matchingRun) : undefined;
        const inputStatus = (run) => {
            const inputs = describeInputs(task, run, id => readJsonWithRetry(this.archive.taskStateFile(id)), (id, revision) => this.archive.readRevisionMetadata(id, revision));
            return inputs.length ? { inputs } : {};
        };
        const reason = !published ? 'pending' : published.verification_status === 'not_run'
            ? published.verification_not_run_reason ?? 'unknown' : undefined;
        const evidenceFlags = {
            ...(reason && { verification_not_run_reason: reason }),
            ...(published?.evidence_incomplete && { evidence_incomplete: true }),
        };
        const review = published?.review;
        const handoff = published?.handoff ?? matchingRun?.handoff;
        const reportId = published?.recall_ids.report;
        const reviewSummary = review && {
            verified: false,
            findings_count: review.findings.length,
            coverage_count: review.coverage.length,
            limitations_count: review.limitations.length,
            assessments_count: review.assessments?.length,
            report_recall_id: reportId,
            truncated: Boolean(review.findings.length || review.coverage.length || review.limitations.length || review.assessments?.length),
        };
        const nextAction = !activeRun && task.state === 'idle' && !task.queue_blocked_reason &&
            handoff?.phase === 'independent' && handoff.delivery === 'withheld' &&
            published?.execution_status === 'succeeded' && ['completed', 'partial'].includes(published.reported_status) &&
            !published.evidence_incomplete && !published.execution_delta_totals?.files_changed &&
            published.pre_run_tree_oid && published.pre_run_tree_oid === published.final_tree_oid &&
            review && (review.findings.length || review.coverage.length || review.limitations.length) &&
            task.active_thread_id && matchingRun?.thread_id === task.active_thread_id
            ? { next_action: 'passbox_steer', next_review_phase: 'compare' } : {};
        const runGroups = {
            active_run: activeRun ? {
                run_id: activeRun.run_id, phase: activeRun.phase, execution_status: activeRun.status,
                runtime: activeRun.runtime, handoff: activeRun.handoff,
                ...inputStatus(activeRun),
            } : null,
            published_run: published ? {
                run_id: published.run_id,
                revision: published.revision,
                execution_status: published.execution_status,
                reported_status: published.reported_status,
                verification_status: published.verification_status,
                failure_code: failureCode,
                ...evidenceFlags,
                ...inputStatus({
                    inputs: published.inputs ?? matchingRun?.inputs,
                    pre_run_tree_oid: published.pre_run_tree_oid ?? matchingRun?.pre_run_tree_oid ?? '',
                    started_at: matchingRun?.started_at ?? '',
                }),
                runtime: published.runtime ?? matchingRun?.runtime,
                handoff,
                review: reviewSummary,
            } : null,
        };
        const metadata = {
            ...runGroups,
            ...nextAction,
            failure_code: activeRun ? undefined : failureCode,
            ...evidenceFlags,
            goal_id: task.goal_id,
            intent: task.intent,
            queue_blocked_reason: task.queue_blocked_reason,
            role: task.role,
            parent_task_id: task.parent_task_id,
            execution_workspace: redactSensitiveText(task.execution_workspace),
            ...summarizeQueuedSteers(task),
        };
        const withReview = (payload) => {
            if (!review || !reviewSummary || payload.unchanged !== false ||
                !payload.published_run || typeof payload.published_run !== 'object')
                return payload;
            const room = budgets.hardMaxBytes - wireBytes(payload);
            if (room <= 0)
                return payload;
            return { ...payload, published_run: {
                    ...payload.published_run, review: boundedReview(review, reviewSummary, room),
                } };
        };
        const serializeCollect = (payload, reduce, compactArtifacts) => serializeWithinBudget(withReview(payload), budgets.hardMaxBytes, (_actual, cap) => {
            const { queued_steers, ...rest } = payload;
            const queueOmitted = metadata.queued_steers.length > 0;
            const withoutPreviews = queueOmitted ? { ...rest, queued_steers_omitted: true } : payload;
            const fits = (value) => wireBytes(value) <= cap;
            if (queueOmitted && fits(withoutPreviews))
                return withReview(withoutPreviews);
            const reduced = reduce?.(withoutPreviews, cap);
            if (reduced && fits(reduced))
                return withReview(reduced);
            const compact = {
                task_id: task.task_id,
                revision: task.current_revision,
                state: task.state,
                unchanged: payload.unchanged,
                failure_code: metadata.failure_code,
                ...evidenceFlags,
                queue_blocked_reason: task.queue_blocked_reason,
                execution_status: payload.execution_status,
                reported_status: payload.reported_status,
                verification_status: payload.verification_status,
                queued_steers_count: metadata.queued_steers_count,
                ...(queueOmitted && { queued_steers_omitted: true }),
                ...(compactArtifacts && { artifacts: compactArtifacts }),
                ...(reportId && !compactArtifacts && { recall_ids: { report: reportId } }),
                ...nextAction,
                budget_clamped: true,
            };
            const grouped = { ...compact, ...runGroups, goal_id: task.goal_id, intent: task.intent };
            if (fits(grouped))
                return withReview(grouped);
            if (reportId && (review || handoff)) {
                // Preserve the complete report pointer even when the input list or
                // missing-target list alone would exhaust the smallest response.
                const coverage = handoff?.coverage;
                const tiny = {
                    ...compact,
                    active_run_id: activeRun?.run_id ?? null,
                    published_run: {
                        run_id: published?.run_id,
                        review: reviewSummary,
                        handoff: handoff && {
                            phase: handoff.phase, delivery: handoff.delivery,
                            coverage: coverage && {
                                expected: coverage.expected, assessed: coverage.assessed, disputed: coverage.disputed,
                                invalid: coverage.invalid, missing_count: coverage.expected - coverage.assessed,
                            },
                        },
                    },
                };
                if (fits(tiny))
                    return withReview(tiny);
                const essentials = { ...compact, review_truncated: Boolean(review), handoff_phase: handoff?.phase,
                    findings_count: review?.findings.length };
                if (fits(essentials))
                    return essentials;
                const recall_ids = { report: reportId };
                const critical = {
                    task_id: task.task_id, revision: task.current_revision, unchanged: payload.unchanged,
                    execution_status: payload.execution_status, reported_status: payload.reported_status,
                    verification_status: payload.verification_status, budget_clamped: true, review_truncated: true,
                    ...(compactArtifacts ? { artifacts: { recall_ids } } : { recall_ids }),
                };
                return fits(critical) ? critical : { truncated: true, recall_ids };
            }
            const identifiers = { ...compact, active_run_id: activeRun?.run_id ?? null, published_run_id: published?.run_id ?? null };
            if (fits(identifiers))
                return identifiers;
            return compact;
        });
        // Case 1: No revision has been published yet (first run still running)
        if (!published) {
            const modelInfo = resolveEffectiveCodexModel({
                requestedModel: activeRun?.requested_model ?? task.preferred_model,
                requestedEffort: activeRun?.reasoning_effort ?? task.preferred_reasoning_effort,
                threadId: activeRun?.thread_id ?? task.active_thread_id,
            });
            const payload = {
                ...metadata,
                task_id: task.task_id,
                state: task.state,
                revision: 0,
                active_run_id: activeRun?.run_id ?? null,
                phase: activeRun?.phase ?? 'running',
                ...(activeRun?.last_event ? { last_event: activeRun.last_event } : {}),
                model: activeRun?.resolved_model ?? modelInfo.resolvedModel,
                model_source: activeRun?.model_source ?? modelInfo.modelSource,
                ...(activeRun?.reasoning_effort ?? modelInfo.reasoningEffort
                    ? { reasoning_effort: activeRun?.reasoning_effort ?? modelInfo.reasoningEffort }
                    : {}),
                waited_ms: waitedMs,
                execution_status: activeRun?.status ?? 'running',
                reported_status: 'missing',
                verification_status: 'not_run',
                unchanged: sinceRevision === 0,
                note: 'Initial run is still in progress; call passbox_collect again to wait for revision 1.',
            };
            return serializeCollect(payload);
        }
        const latestMeta = published;
        const exitCode = latestMeta.exit_code ?? matchingRun?.exit_code ?? null;
        const exitReason = latestMeta.exit_reason ??
            matchingRun?.exit_reason ??
            classifyExitReason({
                executionStatus: latestMeta.execution_status,
                exitCode,
            });
        const durationMs = latestMeta.duration_ms ??
            matchingRun?.duration_ms ??
            (matchingRun?.finished_at
                ? Math.max(0, Date.parse(matchingRun.finished_at) - Date.parse(matchingRun.started_at))
                : null);
        const resolvedModelInfo = latestMeta.resolved_model !== undefined || latestMeta.model_source !== undefined
            ? {
                resolvedModel: latestMeta.resolved_model ?? null,
                modelSource: latestMeta.model_source ?? 'codex_cli_default',
                reasoningEffort: latestMeta.reasoning_effort ?? null,
            }
            : resolveEffectiveCodexModel({
                requestedModel: matchingRun?.requested_model,
                requestedEffort: matchingRun?.reasoning_effort,
                threadId: matchingRun?.thread_id,
            });
        // Case 2: Caller already holds current_revision -> return compact unchanged response
        if (sinceRevision !== undefined && sinceRevision >= task.current_revision) {
            const unchangedPayload = {
                ...metadata,
                unchanged: true,
                task_id: task.task_id,
                state: task.state,
                revision: task.current_revision,
                since_revision: sinceRevision,
                active_run_id: activeRun?.run_id ?? null,
                ...(activeRun
                    ? {
                        active_run_phase: activeRun.phase,
                        ...(activeRun.last_event ? { active_run_last_event: activeRun.last_event } : {}),
                    }
                    : {}),
                waited_ms: waitedMs,
                execution_status: activeRun ? 'running' : latestMeta.execution_status,
                latest_published_execution_status: latestMeta.execution_status,
                exit_code: exitCode,
                exit_reason: exitReason,
                reported_status: latestMeta.reported_status,
                verification_status: latestMeta.verification_status,
                model: activeRun?.resolved_model ?? resolvedModelInfo.resolvedModel,
                model_source: activeRun?.model_source ?? resolvedModelInfo.modelSource,
                recall_ids: latestMeta.recall_ids,
            };
            return serializeCollect(unchangedPayload);
        }
        // Case 3: Compute requested incremental view (sinceRevision -> current_revision)
        const effectiveSince = sinceRevision !== undefined && sinceRevision > 0 ? sinceRevision : 0;
        let deltaFiles = latestMeta.ledger_files;
        let deltaTotals = latestMeta.ledger_totals;
        let rawPreviewSource = '';
        const extraRecallIds = {};
        let summedRevisions = false;
        if (effectiveSince === 0) {
            deltaFiles = latestMeta.ledger_files;
            deltaTotals = latestMeta.ledger_totals;
            rawPreviewSource = this.buildFilteredPreviewPatch(task.task_id, task.current_revision, latestMeta.ledger_files, true);
        }
        else if (effectiveSince === task.current_revision - 1) {
            deltaFiles = latestMeta.delta_files;
            deltaTotals = latestMeta.delta_totals;
            rawPreviewSource = this.buildFilteredPreviewPatch(task.task_id, task.current_revision, latestMeta.delta_files, false);
        }
        else {
            // Multi-revision jump (e.g., r1 -> r3)
            const sinceMeta = this.archive.readRevisionMetadata(task.task_id, effectiveSince);
            try {
                const rangeDiff = computeTreeDiff(task.execution_workspace, sinceMeta.final_tree_oid, latestMeta.final_tree_oid);
                const rangeRecall = this.archive.ensureRangeDiffRecall({
                    taskId: task.task_id,
                    fromRevision: effectiveSince,
                    toRevision: task.current_revision,
                    fullPatch: rangeDiff.fullPatch,
                    perFilePatches: rangeDiff.perFilePatches,
                });
                extraRecallIds.range_diff = rangeRecall.rangeDiffRecallId;
                deltaFiles = rangeDiff.files.map((f) => {
                    const fileRecallId = rangeRecall.fileRecallIds.get(f.path);
                    return fileRecallId ? { ...f, recall_id: fileRecallId } : f;
                });
                deltaTotals = rangeDiff.totals;
                rawPreviewSource = rangeDiff.previewEligiblePatch;
            }
            catch {
                const chunks = [];
                const aggregatedByPath = new Map();
                let summedIns = 0;
                let summedDel = 0;
                for (let r = effectiveSince + 1; r <= task.current_revision; r++) {
                    const rMeta = this.archive.readRevisionMetadata(task.task_id, r);
                    summedIns += rMeta.delta_totals.insertions;
                    summedDel += rMeta.delta_totals.deletions;
                    for (const f of rMeta.delta_files) {
                        aggregatedByPath.set(f.path, f);
                    }
                    const filteredChunk = this.buildFilteredPreviewPatch(task.task_id, r, rMeta.delta_files, false);
                    if (filteredChunk.trim()) {
                        chunks.push(filteredChunk);
                    }
                }
                rawPreviewSource = chunks.join('');
                deltaFiles = Array.from(aggregatedByPath.values()).sort((a, b) => a.path.localeCompare(b.path));
                deltaTotals = {
                    files_changed: deltaFiles.length,
                    insertions: summedIns,
                    deletions: summedDel,
                    net_lines: summedIns - summedDel,
                };
                summedRevisions = true;
            }
        }
        const omittedFiles = deltaFiles
            .filter((f) => f.omitted_from_preview)
            .map((f) => ({
            path: f.path,
            status: f.status,
            insertions: f.insertions,
            deletions: f.deletions,
            omit_reason: f.omit_reason,
            recall_id: f.recall_id ?? extraRecallIds.range_diff ?? latestMeta.recall_ids.diff,
        }));
        const observations = this.buildObservationsObject(latestMeta, effectiveSince, deltaTotals, deltaFiles, budgets.summaryBytes, summedRevisions);
        const { verify_results: verifyResults } = latestMeta;
        const unsuccessful = (v) => v.exit_code !== 0 || v.timed_out;
        const verifyCandidates = [...verifyResults].sort((a, b) => Number(unsuccessful(b)) - Number(unsuccessful(a)));
        const verifySummaries = [];
        const verificationCounts = (shown) => shown < verifyResults.length ? {
            verify_commands_total: verifyResults.length,
            verify_commands_omitted_count: verifyResults.length - shown,
        } : {};
        const previewSize = (diff, commands = verifySummaries) => utf8ByteLength(JSON.stringify({
            diff_preview: diff, verify_commands: commands, ...verificationCounts(commands.length),
        }));
        let diffLineBudget = budgets.previewLines;
        for (const v of verifyCandidates) {
            if (verifySummaries.length === 5)
                break;
            const output = truncateByBytesAndLines(v.output_excerpt, 600, Math.min(16, diffLineBudget));
            const summary = {
                index: v.index,
                argv: redactArgv(v.argv).slice(0, 8).map(arg => truncateUtf8ByBytes(arg, 256).text),
                exit_code: v.exit_code,
                timed_out: v.timed_out,
                duration_ms: v.duration_ms,
                output_excerpt: output.text,
            };
            if (previewSize('', [...verifySummaries, summary]) <= budgets.previewBytes / 2) {
                verifySummaries.push(summary);
                diffLineBudget -= output.keptLines;
                continue;
            }
            const compact = {
                ...summary,
                argv: summary.argv.slice(0, 1).map(arg => truncateUtf8ByBytes(arg, 48).text),
                output_excerpt: '',
            };
            // Allow the first failed check to use the preview budget when its summary cannot fit in half.
            const compactLimit = !verifySummaries.length && unsuccessful(v) ? budgets.previewBytes : budgets.previewBytes / 2;
            if (previewSize('', [...verifySummaries, compact]) <= compactLimit)
                verifySummaries.push(compact);
        }
        verifySummaries.sort((a, b) => a.index - b.index);
        let diffByteBudget = budgets.previewBytes - previewSize('');
        let boundedDiff = truncateByBytesAndLines(rawPreviewSource, diffByteBudget, diffLineBudget);
        // JSON escaping can expand the preview beyond its raw UTF-8 length.
        while (previewSize(boundedDiff.text) > budgets.previewBytes && diffByteBudget > 0) {
            diffByteBudget = Math.floor(diffByteBudget * 0.75);
            boundedDiff = truncateByBytesAndLines(rawPreviewSource, diffByteBudget, diffLineBudget);
        }
        const diffPreviewUsedBytes = utf8ByteLength(boundedDiff.text);
        const isZeroDiff = !latestMeta.evidence_incomplete && diffPreviewUsedBytes === 0;
        const claimsBudgetBytes = isZeroDiff
            ? Math.min(Math.max(budgets.previewBytes, 14 * 1024), Math.floor(budgets.hardMaxBytes * 0.55))
            : Math.max(3072, Math.min(8192, budgets.previewBytes - diffPreviewUsedBytes + 3072));
        const unverifiedClaims = buildBoundedClaims({
            latestMeta,
            claimsBudgetBytes,
            maxItemsPerList: isZeroDiff ? 40 : 20,
            maxClaimBytes: isZeroDiff ? 2048 : 1024,
            maxEvidenceBytes: isZeroDiff ? 512 : 384,
        });
        const combinedRecallIds = {
            ...latestMeta.recall_ids,
            ...extraRecallIds,
        };
        const fullPayload = {
            unchanged: false,
            task_id: task.task_id,
            run_id: latestMeta.run_id,
            state: task.state,
            ...(activeRun ? { active_run_id: activeRun.run_id, active_run_phase: activeRun.phase } : {}),
            workspace_mode: task.workspace_mode,
            ...metadata,
            revision: task.current_revision,
            since_revision: effectiveSince,
            waited_ms: waitedMs,
            duration_ms: durationMs,
            model: resolvedModelInfo.resolvedModel,
            model_source: resolvedModelInfo.modelSource,
            ...(resolvedModelInfo.reasoningEffort
                ? { reasoning_effort: resolvedModelInfo.reasoningEffort }
                : {}),
            execution_status: latestMeta.execution_status,
            exit_code: exitCode,
            exit_reason: exitReason,
            reported_status: latestMeta.reported_status,
            verification_status: latestMeta.verification_status,
            observations,
            artifacts: {
                trust: 'untrusted_artifact_data',
                diff_preview: boundedDiff.text,
                diff_truncated: Boolean(latestMeta.evidence_incomplete) || boundedDiff.truncated || omittedFiles.length > 0,
                diff_lines_shown: boundedDiff.keptLines,
                diff_lines_total: boundedDiff.totalLines,
                omitted_files: omittedFiles.slice(0, 20),
                omitted_files_total: omittedFiles.length,
                verify_commands: verifySummaries,
                ...verificationCounts(verifySummaries.length),
                recall_ids: combinedRecallIds,
            },
            unverified_claims: unverifiedClaims,
        };
        // Enforce global hard ceiling (32 KiB wire-serialized default)
        const compactArtifacts = {
            trust: 'untrusted_artifact_data',
            diff_truncated: true,
            ...verificationCounts(0),
            recall_ids: { report: combinedRecallIds.report,
                ...((verifyResults.length || !review) && { logs: combinedRecallIds.logs }) },
        };
        return serializeCollect(fullPayload, (payload, cap) => {
            const tighterDiff = truncateByBytesAndLines(boundedDiff.text, Math.floor(cap * 0.25), Math.min(budgets.previewLines, 60));
            const tighterClaims = buildBoundedClaims({
                latestMeta,
                claimsBudgetBytes: Math.max(1024, Math.floor(cap * 0.2)),
                maxItemsPerList: 10,
                maxClaimBytes: 240,
                maxEvidenceBytes: 160,
            });
            return {
                ...payload,
                budget_clamped: true,
                artifacts: {
                    ...compactArtifacts,
                    diff_preview: tighterDiff.text,
                    omitted_files_total: omittedFiles.length,
                    recall_ids: combinedRecallIds,
                },
                unverified_claims: tighterClaims,
            };
        }, compactArtifacts);
    }
    buildObservationsObject(latestMeta, sinceRevision, deltaTotals, deltaFiles, maxBytes, summedRevisions) {
        const notes = summedRevisions ? [
            `Git tree diff unavailable for r${sinceRevision}->r${latestMeta.revision}. Passbox fell back to archived per-revision deltas. Counts include reverted changes.`,
            ...latestMeta.snapshot_notes,
        ] : latestMeta.snapshot_notes;
        if (latestMeta.evidence_incomplete) {
            // Missing snapshots are not evidence of a zero-file change.
            const partial = { evidence_incomplete: true, truncated: true, snapshot_notes: notes.slice(0, 4) };
            if (utf8ByteLength(JSON.stringify(partial)) <= maxBytes)
                return partial;
            return { evidence_incomplete: true, truncated: true };
        }
        for (const maxFiles of [20, 10, 5, 3, 1, 0]) {
            const summary = this.summarizeObservations(latestMeta, sinceRevision, deltaTotals, deltaFiles, maxFiles, notes, summedRevisions);
            if (utf8ByteLength(JSON.stringify(summary)) <= maxBytes)
                return summary;
        }
        const totals = { truncated: true, ...this.summarizeObservations(latestMeta, sinceRevision, deltaTotals, deltaFiles, 0, [], summedRevisions, true) };
        if (utf8ByteLength(JSON.stringify(totals)) <= maxBytes)
            return totals;
        return {
            truncated: true,
            unexpected_files_omitted_count: latestMeta.unexpected_files.length,
            external_drift_files_omitted_count: latestMeta.external_drift_files.length,
            verify_side_effect_files_omitted_count: latestMeta.verify_side_effect_files.length,
        };
    }
    summarizeObservations(latestMeta, sinceRevision, deltaTotals, deltaFiles, maxFiles, notes, summedRevisions, totalsOnly = false) {
        const lists = Object.fromEntries(['unexpected_files', 'external_drift_files', 'verify_side_effect_files']
            .flatMap(key => {
            const { items, omittedCount } = compactFileList(latestMeta[key], maxFiles);
            const kept = [];
            if (!totalsOnly && (key === 'unexpected_files' || items.length || omittedCount))
                kept.push([key, items]);
            if (omittedCount)
                kept.push([key + '_omitted_count', omittedCount]);
            return kept;
        }));
        const ledgerCompact = compactFileList(latestMeta.ledger_files, maxFiles);
        const deltaCompact = compactFileList(deltaFiles, maxFiles);
        const execution = compactFileList(latestMeta.execution_delta_files ?? [], maxFiles);
        return {
            ledger_t0_to_current: {
                totals: latestMeta.ledger_totals,
                files: ledgerCompact.items,
                ...(ledgerCompact.omittedCount > 0 ? { files_omitted_count: ledgerCompact.omittedCount } : {}),
            },
            delta_since_revision: {
                from_revision: sinceRevision,
                to_revision: latestMeta.revision,
                ...(summedRevisions && { aggregation: 'sum_per_revision' }),
                totals: deltaTotals,
                files: deltaCompact.items,
                ...(deltaCompact.omittedCount > 0 ? { files_omitted_count: deltaCompact.omittedCount } : {}),
            },
            ...lists,
            ...(latestMeta.execution_delta_totals && { execution_delta: {
                    totals: latestMeta.execution_delta_totals,
                    files: execution.items.map(({ path, status, insertions, deletions }) => ({ path, status, insertions, deletions })),
                    ...(execution.omittedCount ? { files_omitted_count: execution.omittedCount } : {}),
                } }),
            ...(totalsOnly ? {} : {
                guard_signals: latestMeta.guard_signals,
                ...(latestMeta.verify_side_effect_files.length > 0 && latestMeta.exec_delta_totals
                    ? {
                        exec_delta_before_verify: {
                            totals: latestMeta.exec_delta_totals,
                            files: compactFileList(latestMeta.exec_delta_files ?? [], maxFiles).items,
                        },
                    }
                    : {}),
                ...(notes.length > 0 ? { snapshot_notes: notes.slice(0, 4) } : {}),
            }),
        };
    }
    buildFilteredPreviewPatch(taskId, revision, files, cumulative) {
        const eligiblePaths = files.filter((f) => !f.omitted_from_preview).map((f) => f.path);
        if (eligiblePaths.length === 0)
            return '';
        // Prefer the canonical patch on legacy revisions: per-file copies used to
        // lose trailing spaces and CRs. Never normalize a hunk while joining files.
        const scope = cumulative ? 'ledger' : 'delta';
        const perFile = this.archive.readPerFileDiffsMap(taskId, revision, eligiblePaths, scope);
        if (perFile.size === eligiblePaths.length)
            return Array.from(perFile.values()).join('');
        const raw = this.archive.readRevisionDiffText(taskId, revision, cumulative);
        if (eligiblePaths.length === files.length)
            return raw;
        const parsedByFile = splitUnifiedDiffByFile(raw);
        return eligiblePaths.map(p => parsedByFile.get(p) ?? '').join('');
    }
    /**
     * Paginates an immutable Recall artifact while guaranteeing the final wire-serialized
     * MCP JSON-RPC response never exceeds `limitBytes` (default 8 KiB, up to 32 KiB) and
     * advances `next_cursor` by the exact UTF-8 byte count actually returned.
     */
    formatRecallResponse(recallId, cursor, limitBytes) {
        const pageBudget = Math.max(1024, Math.min(limitBytes ?? DEFAULT_BUDGETS.recallBytes, DEFAULT_BUDGETS.hardMaxBytes));
        const slice = this.archive.paginateRecall(recallId, cursor, pageBudget);
        const page = { trust: 'untrusted_artifact_data', ...slice, target_path_omitted: undefined };
        const full = JSON.stringify(page);
        if (mcpWireSerializedBytes(full) <= pageBudget)
            return full;
        if (page.target_path && wireBytes({ ...page, content: '' }) > pageBudget - 128) {
            delete page.target_path;
            page.target_path_omitted = true;
            if (wireBytes(page) <= pageBudget)
                return JSON.stringify(page);
        }
        // Search the one window already read. Measure escaping of the actual page,
        // including its cursor, and never split a UTF-8 sequence.
        const start = Number(slice.cursor.slice('offset:'.length));
        const bytes = Buffer.from(slice.content);
        let low = 1;
        let high = bytes.length - 1;
        let best;
        while (low <= high) {
            const mid = Math.floor((low + high) / 2);
            let end = mid;
            while (end && (bytes[end] & 0xc0) === 0x80)
                end--;
            const json = JSON.stringify({ ...page, content: bytes.toString('utf8', 0, end), returned_bytes: end,
                has_more: true, next_cursor: `offset:${start + end}` });
            if (mcpWireSerializedBytes(json) <= pageBudget) {
                if (end)
                    best = json;
                low = mid + 1;
            }
            else {
                high = end - 1;
            }
        }
        if (!best)
            throw new Error('Recall metadata exceeds page budget. Increase limit.');
        return best;
    }
    /**
     * Formats simple control responses (`delegate`, `steer`, `cancel`) within budget.
     */
    formatControlResponse(payload, maxBytes = 4096) {
        return serializeWithinBudget(payload, maxBytes, () => ({
            ...payload,
            truncated: true,
        }));
    }
    /**
     * Formats any tool/validation/runtime error within budget while archiving full diagnostic text.
     */
    formatErrorResponse(taskId, error, maxBytes = 2048) {
        const rawMsg = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
        const cleanSummary = redactSensitiveText(error instanceof Error ? error.message : String(error));
        let diagnosticRecallId;
        if (utf8ByteLength(rawMsg) > 400) {
            try {
                diagnosticRecallId = this.archive.archiveDiagnosticError(taskId, rawMsg);
            }
            catch { }
        }
        const errPayload = {
            error: true,
            ...(taskId ? { task_id: taskId } : {}),
            message: truncateUtf8ByBytes(cleanSummary, Math.max(120, maxBytes - 220)).text,
            ...(diagnosticRecallId ? { diagnostic_recall_id: diagnosticRecallId } : {}),
        };
        const text = serializeWithinBudget(errPayload, maxBytes, () => ({
            error: true,
            ...(taskId ? { task_id: truncateUtf8ByBytes(taskId, 48).text } : {}),
            message: truncateUtf8ByBytes(cleanSummary, 160).text,
            ...(diagnosticRecallId ? { diagnostic_recall_id: diagnosticRecallId } : {}),
        }));
        return { text, isError: true };
    }
}
