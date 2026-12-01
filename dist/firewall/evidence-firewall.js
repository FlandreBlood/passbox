import { classifyExitReason, resolveEffectiveCodexModel } from '../adapters/index.js';
import { computeTreeDiff, splitUnifiedDiffByFile } from '../evidence/diff-analyzer.js';
import { redactSensitiveText } from '../observability/redact.js';
import { DEFAULT_BUDGETS, boundActivitySummary, mcpWireSerializedBytes, resolveBudgets, serializeWithinBudget, summarizeQueuedSteers, truncateByBytesAndLines, truncateUtf8ByBytes, utf8ByteLength, } from './budgets.js';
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
            message: truncateUtf8ByBytes(e.message, 240).text,
        })),
    };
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
        const execStatus = targetRun?.status ?? 'succeeded';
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
            run_id: targetRun?.run_id ?? null,
            execution_status: execStatus,
            phase: activeRun?.phase ?? (task.state === 'idle' ? 'idle' : 'running'),
            ...(exitInfo.code !== 'running' && exitInfo.code !== 'normal'
                ? { exit_reason: exitInfo.code, exit_code: exitInfo.exit_code }
                : {}),
            ...(modelName ? { model: truncateUtf8ByBytes(modelName, 36).text } : {}),
            queued_steer: hasQueuedSteer,
            updated_at: task.updated_at,
        };
        return serializeWithinBudget(base, DEFAULT_BUDGETS.statusBytes, () => ({
            task_id: truncateUtf8ByBytes(task.task_id, 48).text,
            state: task.state,
            revision: task.current_revision,
            execution_status: execStatus,
            ...(exitInfo.code !== 'running' && exitInfo.code !== 'normal'
                ? { exit_reason: exitInfo.code }
                : {}),
            queued_steer: hasQueuedSteer,
        }));
    }
    /**
     * Formats fleet-level `passbox_status({})` model-facing text strictly <= 512 UTF-8 bytes.
     */
    formatFleetStatusResponse(board) {
        const latest = board.tasks[0] ?? null;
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
        const focusedId = board.task_detail?.task_id ?? board.focus_task_id;
        const tasks = board.tasks.slice(0, 8);
        const focused = board.tasks.find(t => t.task_id === focusedId);
        if (focused && !tasks.includes(focused))
            tasks[tasks.length - 1] = focused;
        const detail = board.task_detail && { ...board.task_detail, runs_prompts: [...board.task_detail.runs_prompts] };
        if (detail?.selected_run_live)
            detail.selected_run_live = {
                ...detail.selected_run_live, entries: [...detail.selected_run_live.entries],
            };
        const trimmed = { ...board, ...(detail && { task_detail: detail }), board_clamped: true };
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
        // Retain the inspected task and selected instruction ahead of fleet history.
        while (size() > maxBytes) {
            let index = trimmed.tasks.length - 1;
            if (index >= 0 && trimmed.tasks[index].task_id === focusedId)
                index--;
            if (index < 0)
                break;
            trimmed.tasks.splice(index, 1);
        }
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
        if (size() > maxBytes && trimmed.tasks.length) {
            const task = trimmed.tasks[0];
            task.runs = task.runs.filter(r => r.run_id === detail?.selected_run_id);
            if (size() > maxBytes)
                task.runs = [];
            if (size() > maxBytes)
                trimmed.tasks = [];
        }
        if (size() <= maxBytes)
            return trimmed;
        return { board_clamped: true, generated_at: board.generated_at, focus_task_id: null,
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
        const metadata = {
            role: task.role,
            parent_task_id: task.parent_task_id,
            execution_workspace: redactSensitiveText(task.execution_workspace),
            ...summarizeQueuedSteers(task),
        };
        const serializeCollect = (payload, reduce, compactArtifacts) => serializeWithinBudget(payload, budgets.hardMaxBytes, (_actual, cap) => {
            const { queued_steers, ...rest } = payload;
            const queueOmitted = metadata.queued_steers.length > 0;
            const withoutPreviews = queueOmitted ? { ...rest, queued_steers_omitted: true } : payload;
            const fits = (value) => mcpWireSerializedBytes(JSON.stringify(value)) <= cap;
            if (queueOmitted && fits(withoutPreviews))
                return withoutPreviews;
            const reduced = reduce?.(withoutPreviews, cap);
            if (reduced && fits(reduced))
                return reduced;
            return {
                task_id: task.task_id,
                revision: task.current_revision,
                state: task.state,
                unchanged: payload.unchanged,
                execution_status: payload.execution_status,
                reported_status: payload.reported_status,
                verification_status: payload.verification_status,
                queued_steers_count: metadata.queued_steers_count,
                ...(queueOmitted && { queued_steers_omitted: true }),
                ...(compactArtifacts && { artifacts: compactArtifacts }),
                budget_clamped: true,
            };
        });
        // Case 1: No revision has been published yet (first run still running)
        if (task.current_revision === 0) {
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
        const latestMeta = this.archive.readRevisionMetadata(task.task_id, task.current_revision);
        const matchingRun = task.runs.find((r) => r.run_id === latestMeta.run_id) ?? null;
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
        const extraSnapshotNotes = [];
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
                        chunks.push(filteredChunk.trimEnd());
                    }
                }
                rawPreviewSource = chunks.length ? `${chunks.join('\n')}\n` : '';
                deltaFiles = Array.from(aggregatedByPath.values()).sort((a, b) => a.path.localeCompare(b.path));
                deltaTotals = {
                    files_changed: deltaFiles.length,
                    insertions: summedIns,
                    deletions: summedDel,
                    net_lines: summedIns - summedDel,
                };
                extraSnapshotNotes.push(`Git tree diff unavailable for r${effectiveSince}->r${task.current_revision}; fell back to archived per-revision deltas.`);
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
        const observations = this.buildObservationsObject(latestMeta, effectiveSince, deltaTotals, deltaFiles, budgets.summaryBytes, extraSnapshotNotes);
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
                argv: v.argv.slice(0, 8).map(arg => truncateUtf8ByBytes(arg, 256).text),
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
        const isZeroDiff = diffPreviewUsedBytes === 0;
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
                diff_truncated: boundedDiff.truncated || omittedFiles.length > 0,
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
            recall_ids: { logs: combinedRecallIds.logs },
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
    buildObservationsObject(latestMeta, sinceRevision, deltaTotals, deltaFiles, maxBytes, extraSnapshotNotes) {
        const notes = [...latestMeta.snapshot_notes, ...extraSnapshotNotes];
        for (const maxFiles of [20, 10, 5, 3, 1, 0]) {
            const summary = this.summarizeObservations(latestMeta, sinceRevision, deltaTotals, deltaFiles, maxFiles, notes);
            if (utf8ByteLength(JSON.stringify(summary)) <= maxBytes)
                return summary;
        }
        const totals = { truncated: true, ...this.summarizeObservations(latestMeta, sinceRevision, deltaTotals, deltaFiles, 0, [], true) };
        if (utf8ByteLength(JSON.stringify(totals)) <= maxBytes)
            return totals;
        return {
            truncated: true,
            unexpected_files_omitted_count: latestMeta.unexpected_files.length,
            external_drift_files_omitted_count: latestMeta.external_drift_files.length,
            verify_side_effect_files_omitted_count: latestMeta.verify_side_effect_files.length,
        };
    }
    summarizeObservations(latestMeta, sinceRevision, deltaTotals, deltaFiles, maxFiles, notes, totalsOnly = false) {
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
        return {
            ledger_t0_to_current: {
                totals: latestMeta.ledger_totals,
                files: ledgerCompact.items,
                ...(ledgerCompact.omittedCount > 0 ? { files_omitted_count: ledgerCompact.omittedCount } : {}),
            },
            delta_since_revision: {
                from_revision: sinceRevision,
                to_revision: latestMeta.revision,
                totals: deltaTotals,
                files: deltaCompact.items,
                ...(deltaCompact.omittedCount > 0 ? { files_omitted_count: deltaCompact.omittedCount } : {}),
            },
            ...lists,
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
        const scope = cumulative ? 'ledger' : 'delta';
        const perFile = this.archive.readPerFileDiffsMap(taskId, revision, eligiblePaths, scope);
        if (perFile.size === eligiblePaths.length) {
            return `${Array.from(perFile.values()).map((s) => s.trimEnd()).join('\n')}\n`;
        }
        const raw = this.archive.readRevisionDiffText(taskId, revision, cumulative);
        if (!files.some((f) => f.omitted_from_preview)) {
            return raw;
        }
        const parsedByFile = splitUnifiedDiffByFile(raw);
        const chunks = [];
        for (const p of eligiblePaths) {
            const patch = parsedByFile.get(p);
            if (patch)
                chunks.push(patch.trimEnd());
        }
        return chunks.length ? `${chunks.join('\n')}\n` : '';
    }
    /**
     * Paginates an immutable Recall artifact while guaranteeing the final wire-serialized
     * MCP JSON-RPC response never exceeds `limitBytes` (default 8 KiB, up to 32 KiB) and
     * advances `next_cursor` by the exact UTF-8 byte count actually returned.
     */
    formatRecallResponse(recallId, cursor, limitBytes) {
        const pageBudget = Math.max(1024, Math.min(limitBytes ?? DEFAULT_BUDGETS.recallBytes, DEFAULT_BUDGETS.hardMaxBytes));
        let contentBudget = Math.max(128, Math.floor((pageBudget - 420) * 0.7));
        for (let attempt = 0; attempt < 14; attempt++) {
            const slice = this.archive.paginateRecall(recallId, cursor, contentBudget);
            const envelope = {
                trust: 'untrusted_artifact_data',
                ...slice,
            };
            const json = JSON.stringify(envelope);
            if (mcpWireSerializedBytes(json) <= pageBudget) {
                return json;
            }
            if (contentBudget <= 32)
                break;
            contentBudget = Math.max(32, Math.floor(contentBudget * 0.6));
        }
        const minimalSlice = this.archive.paginateRecall(recallId, cursor, 32);
        return serializeWithinBudget({ trust: 'untrusted_artifact_data', ...minimalSlice }, pageBudget, () => ({
            trust: 'untrusted_artifact_data',
            recall_id: minimalSlice.recall_id,
            cursor: minimalSlice.cursor,
            next_cursor: minimalSlice.next_cursor,
            has_more: minimalSlice.has_more,
            content: truncateUtf8ByBytes(minimalSlice.content, 32).text,
        }));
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
