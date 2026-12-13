import fs from 'node:fs';
import path from 'node:path';
import { describeInputs } from '../handoffs.js';
import { RUNTIME_VERSION } from '../runtime-version.js';
import { classifyExitReason, resolveEffectiveCodexModel } from '../adapters/index.js';
import { boundActivitySummary, summarizeQueuedSteers, truncateUtf8ByBytes } from '../firewall/budgets.js';
import { codexFailureCode } from '../firewall/evidence-firewall.js';
import { readJsonWithRetry, redactSensitiveText } from '../observability/index.js';
import { redactArgv } from '../observability/redact.js';
import { readTokenUsage, sumTokenUsage, measureRunUsage } from '../token-usage.js';
import { resolveEvidenceFileLink, resolveEvidenceLinks, resolveWorkspaceFileLink } from './board-links.js';
import { displayActivity, readLiveStream, reviewCounts, RunTelemetryReader } from './live-stream.js';
import { readTaskRecordLocked } from './run-finalizer.js';
import { deriveTaskTitle } from './task-title.js';
function runDuration(run, archivedDuration, now = Date.now()) {
    if (!run)
        return null;
    const elapsed = run.duration_ms ?? archivedDuration ??
        ((run.finished_at ? Date.parse(run.finished_at) : run.status === 'running' ? now : NaN) - Date.parse(run.started_at));
    return Number.isFinite(elapsed) ? Math.max(0, elapsed) : null;
}
function extractTailTraceEventSummary(rawTraceFile) {
    try {
        if (!fs.existsSync(rawTraceFile))
            return null;
        const st = fs.statSync(rawTraceFile);
        if (st.size <= 0)
            return null;
        const readLen = Math.min(st.size, 8192);
        const fd = fs.openSync(rawTraceFile, 'r');
        try {
            const buf = Buffer.alloc(readLen);
            fs.readSync(fd, buf, 0, readLen, st.size - readLen);
            const lines = buf
                .toString('utf8')
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter((l) => l.startsWith('{'));
            for (let i = lines.length - 1; i >= 0; i--) {
                try {
                    const ev = JSON.parse(lines[i]);
                    const type = String(ev.type ?? '');
                    if (type === 'turn.completed')
                        return 'turn.completed';
                    if (type === 'turn.failed')
                        return 'turn.failed';
                    if ((type === 'item.started' || type === 'item.completed') && ev.item && typeof ev.item === 'object') {
                        const item = ev.item;
                        const it = String(item.type ?? '');
                        if (it === 'mcp_tool_call') {
                            return `${type === 'item.started' ? 'calling' : 'done'} ${String(item.server ?? 'mcp')}.${String(item.tool ?? 'call')}`;
                        }
                        if (it === 'command_execution') {
                            return `${type === 'item.started' ? 'running cmd' : 'ran cmd'}: ${String(item.command ?? '').replace(/\s+/g, ' ').trim().slice(0, 90)}`;
                        }
                        if (it === 'file_change')
                            return 'file_change';
                        if (it === 'agent_message')
                            return 'agent_message emitted';
                    }
                }
                catch { }
            }
        }
        finally {
            try {
                fs.closeSync(fd);
            }
            catch { }
        }
    }
    catch { }
    return null;
}
function needsAttention(task, meta) {
    if (meta.evidence_incomplete || meta.review?.findings.length || meta.unexpected_files?.length)
        return true;
    const coverage = meta.handoff?.coverage;
    if (coverage?.disputed || coverage?.missing.length || coverage?.invalid ||
        meta.review?.assessments?.some(item => item.verdict !== 'supported'))
        return true;
    const readOnly = task.intent === 'review' || task.intent === 'investigate';
    if (readOnly && meta.execution_delta_totals?.files_changed)
        return true;
    if (meta.reported_status !== 'completed')
        return true;
    if (meta.verification_status === 'not_run') {
        return Boolean(meta.verification_not_run_reason && meta.verification_not_run_reason !== 'not_configured');
    }
    return meta.verification_status !== 'passed';
}
function matchesQuery(task, query) {
    return !query || [task.task_id, task.title, task.objective, task.role, task.intent, task.goal_id,
        task.parent_task_id, task.repo_root, task.execution_workspace, task.caller?.agent, task.caller?.model]
        .some(value => value && redactSensitiveText(value).toLowerCase().includes(query));
}
export class BoardSnapshotReader {
    archive;
    reconcile;
    states = new Map();
    revisionMetrics = new Map();
    telemetry = new RunTelemetryReader();
    constructor(archive, reconcile) {
        this.archive = archive;
        this.reconcile = reconcile;
    }
    // Task files are atomically replaced by the worker. A cached running task
    // still goes through reconciliation on every poll, even if its stamp is stable.
    async loadTasks() {
        const loaded = new Map();
        for (const id of this.archive.listTaskIds()) {
            try {
                const stat = fs.statSync(this.archive.taskStateFile(id), { bigint: true });
                const stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
                const cached = this.states.get(id);
                const task = cached?.stamp === stamp ? cached.task : readTaskRecordLocked(this.archive, id);
                if (cached?.stamp !== stamp)
                    this.states.set(id, { stamp, task });
                loaded.set(id, task.state === 'running' ? await this.reconcile(id) : { task, activeRun: null });
            }
            catch { /* A task can be removed or still be initializing. */ }
        }
        for (const id of this.states.keys()) {
            if (loaded.has(id))
                continue;
            this.states.delete(id);
            for (const key of this.revisionMetrics.keys()) {
                if (key.startsWith(id + '/'))
                    this.revisionMetrics.delete(key);
            }
        }
        return loaded;
    }
    metrics(task, rev, read) {
        const taskId = task.task_id;
        const key = taskId + '/' + rev;
        const cached = this.revisionMetrics.get(key);
        if (cached)
            return cached;
        const meta = read(taskId, rev);
        if (!meta)
            return;
        let usage = readTokenUsage(meta.usage);
        if (!usage) {
            // Older and recovered revisions may only have the native trace.
            const file = path.join(this.archive.revisionDir(taskId, rev), 'raw_trace.jsonl');
            try {
                usage = this.telemetry.read(file).usage;
            }
            catch { /* Measurement unavailable. */ }
        }
        const metrics = { usage, duration_ms: meta.duration_ms, needsAttention: needsAttention(task, meta) };
        this.revisionMetrics.set(key, metrics);
        return metrics;
    }
    async read(options = {}) {
        const byId = await this.loadTasks();
        const lookup = (id) => byId.get(id)?.task;
        const loaded = [...byId.values()].sort((a, b) => Number(b.task.state === 'running') - Number(a.task.state === 'running') ||
            Date.parse(b.task.updated_at) - Date.parse(a.task.updated_at) || a.task.task_id.localeCompare(b.task.task_id));
        const defaultCodex = resolveEffectiveCodexModel({});
        const now = Date.now();
        const totals = { total_duration_ms: 0, active_subagents: 0, attention_tasks: 0,
            running_tasks: 0, failed_or_interrupted_tasks: 0, usage_incomplete_runs: 0 };
        const revisions = new Map();
        const revision = (taskId, rev) => {
            if (!rev)
                return;
            const key = taskId + '/' + rev;
            if (!revisions.has(key)) {
                try {
                    revisions.set(key, this.archive.readRevisionMetadata(taskId, rev));
                }
                catch {
                    revisions.set(key, undefined);
                }
            }
            return revisions.get(key);
        };
        const activeAgents = new Map();
        const attention = new Set();
        const incomplete = new Set();
        const taskUsage = new Map();
        const callerUsage = new Map();
        const measurements = new Map();
        let lastUpdate = -Infinity;
        let latestTask;
        for (const { task, activeRun } of loaded) {
            const id = task.task_id;
            const latest = activeRun ?? task.runs.at(-1);
            // The first visible task is prioritized by activity, not by update time.
            const updated = Date.parse(task.updated_at);
            if (updated > lastUpdate) {
                lastUpdate = updated;
                latestTask = { task_id: id, state: task.state, current_revision: task.current_revision,
                    executor: { phase: latest?.phase ?? (task.state === 'idle' ? 'completed' : 'starting') } };
            }
            for (const caller of [...(task.caller_measurements ?? []), task.caller?.usage]) {
                if (!caller?.measurement_id || !caller.source)
                    continue;
                const key = JSON.stringify([caller.source, caller.measurement_id]);
                if (!callerUsage.has(key))
                    callerUsage.set(key, caller.tokens);
            }
            if (task.state === 'running')
                totals.running_tasks++;
            else if (latest && latest.status !== 'succeeded') {
                totals.failed_or_interrupted_tasks++;
                attention.add(id);
            }
            if (task.queue_blocked_reason || latest?.recovery_reason ||
                (latest && describeInputs(task, latest, lookup, revision).some(input => input.match !== 'same' || (input.report_match !== undefined && input.report_match !== 'same')))) {
                attention.add(id);
            }
            // For global counters, project just the appended telemetry records.
            // Expand a full timeline only for the requested task and run below.
            const live = activeRun && this.telemetry.read(this.archive.runPaths(id, activeRun.run_id).rawTraceFile);
            if (live)
                activeAgents.set(id, live.active_subagents);
            const runs = measureRunUsage(task.runs, run => {
                const metrics = run.published_revision ? this.metrics(task, run.published_revision, revision) : undefined;
                if (run === latest && run.status !== 'running' && (!metrics || metrics.needsAttention))
                    attention.add(id);
                totals.total_duration_ms += runDuration(run, metrics?.duration_ms, now) ?? 0;
                return metrics?.usage ?? (run === activeRun ? live?.usage : undefined);
            });
            measurements.set(id, runs);
            for (const run of runs.values()) {
                if (run.usage_note) {
                    incomplete.add(id);
                    totals.usage_incomplete_runs++;
                }
            }
            const usage = sumTokenUsage([...runs.values()].map(run => run.usage));
            if (usage)
                taskUsage.set(id, usage);
        }
        totals.attention_tasks = attention.size;
        const filter = options.filter ?? 'all';
        const query = options.query?.trim().toLowerCase() ?? '';
        const goal = options.goalId ? loaded.filter(({ task }) => (task.goal_id ?? task.task_id) === options.goalId) : undefined;
        const matches = (goal ?? loaded).filter(({ task }) => (filter === 'all' || (filter === 'running' ? task.state === 'running' : attention.has(task.task_id))) &&
            matchesQuery(task, query));
        const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 20), 50));
        // A direct deep link opens its containing page. An explicit page always wins.
        const focus = matches.findIndex(({ task }) => task.task_id === options.focusTaskId);
        const offset = Math.max(0, Math.floor(options.offset ?? Math.floor(focus / limit) * limit));
        const selected = matches.slice(offset, offset + limit);
        const focusOnPage = focus >= offset && focus < offset + selected.length;
        const detailTaskId = options.includeDetail ? (focusOnPage ? options.focusTaskId : selected[0]?.task.task_id) : null;
        const runId = !options.focusTaskId || focusOnPage ? options.runId : undefined;
        let detail;
        const boardTasks = selected.map(({ task, activeRun }) => {
            const runUsage = measurements.get(task.task_id);
            const coordFile = this.archive.readCoordinatorActivity(task.task_id);
            const caller = coordFile?.caller ?? task.caller ?? null;
            const queue = summarizeQueuedSteers(task);
            const queuedCount = queue.queued_steers_count;
            const isCollectingNow = Boolean(task.state === 'running' &&
                coordFile?.collecting_until &&
                Date.parse(coordFile.collecting_until) > Date.now());
            const latestRun = activeRun ?? task.runs.at(-1) ?? null;
            let bridgeState = 'idle_ready';
            if (task.state === 'running') {
                if (queuedCount > 0)
                    bridgeState = 'queued_steer';
                else if (isCollectingNow)
                    bridgeState = 'collecting';
                else
                    bridgeState = 'delegated_running';
            }
            else if (latestRun?.status === 'canceled') {
                bridgeState = 'canceled';
            }
            else if (coordFile?.last_action === 'collected') {
                bridgeState = 'idle_collected';
            }
            const fallbackAction = task.state === 'running'
                ? 'delegated'
                : latestRun?.status === 'canceled'
                    ? 'canceled'
                    : task.runs.length > 1
                        ? 'steered'
                        : 'delegated';
            const coordinatorRow = {
                agent: caller?.agent || 'Antigravity',
                model: caller?.model || null,
                session_id: caller?.session_id || null,
                bridge_state: bridgeState,
                last_action: coordFile?.last_action ?? fallbackAction,
                last_action_detail: coordFile?.last_action_detail ??
                    (task.current_revision > 0
                        ? `rev-${task.current_revision}`
                        : (latestRun?.run_id ?? null)),
                last_action_at: coordFile?.last_action_at ?? task.updated_at,
                queued_steers_count: queuedCount,
            };
            const resolveRunModel = (run, meta) => {
                if (!run) {
                    return {
                        resolvedModel: defaultCodex.resolvedModel,
                        modelSource: defaultCodex.modelSource,
                        reasoningEffort: defaultCodex.reasoningEffort,
                    };
                }
                // Never reconstruct the model of a historical run using today's defaults.
                if (run.status !== 'running' || run.resolved_model || (run.model_source && run.model_source !== 'codex_cli_default')) {
                    return {
                        resolvedModel: run.resolved_model ?? meta?.resolved_model ?? null,
                        modelSource: run.model_source ?? meta?.model_source ?? 'codex_cli_default',
                        reasoningEffort: run.reasoning_effort ?? meta?.reasoning_effort ?? null,
                    };
                }
                return resolveEffectiveCodexModel({
                    requestedModel: run.requested_model,
                    requestedEffort: run.reasoning_effort,
                    threadId: run.thread_id,
                });
            };
            const resolveRunLastEvent = (run) => {
                if (!run)
                    return null;
                if (run.last_event)
                    return redactSensitiveText(run.last_event).slice(0, 160);
                const rp = this.archive.runPaths(task.task_id, run.run_id);
                const tailEv = extractTailTraceEventSummary(rp.rawTraceFile);
                return tailEv ? redactSensitiveText(tailEv).slice(0, 160) : null;
            };
            const latestMeta = revision(task.task_id, latestRun ? latestRun.published_revision : task.current_revision);
            const execModel = resolveRunModel(latestRun, latestMeta);
            const execExitReason = latestRun?.exit_reason ??
                latestMeta?.exit_reason ??
                classifyExitReason({
                    executionStatus: latestRun?.status ?? 'succeeded',
                    exitCode: latestRun?.exit_code ?? null,
                });
            const executorRow = {
                run_id: latestRun?.run_id ?? null,
                mode: latestRun?.mode ?? null,
                status: latestRun?.status ?? 'succeeded',
                phase: latestRun?.phase ?? (task.state === 'idle' ? 'completed' : 'starting'),
                thread_id: latestRun?.thread_id ?? task.active_thread_id ?? null,
                resolved_model: execModel.resolvedModel,
                model_source: execModel.modelSource,
                reasoning_effort: execModel.reasoningEffort,
                started_at: latestRun?.started_at ?? null,
                finished_at: latestRun?.finished_at ?? null,
                duration_ms: runDuration(latestRun, latestMeta?.duration_ms, now),
                last_event: resolveRunLastEvent(latestRun),
                last_event_at: latestRun?.last_event_at ?? latestRun?.finished_at ?? task.updated_at,
                exit_code: latestRun?.exit_code ?? latestMeta?.exit_code ?? null,
                exit_reason: execExitReason,
            };
            const title = deriveTaskTitle(task.objective, task.title);
            const visibleRuns = task.runs.slice(-12);
            if (task.task_id === detailTaskId) {
                const run = runId ? task.runs.find(r => r.run_id === runId) : latestRun;
                if (!run && runId)
                    throw new Error('Unknown run for this task.');
                if (run && !visibleRuns.includes(run))
                    visibleRuns.unshift(run);
                const paths = run && this.archive.runPaths(task.task_id, run.run_id);
                const prompt = paths && fs.existsSync(paths.specFile)
                    ? readJsonWithRetry(paths.specFile).prompt : '';
                const rendered = truncateUtf8ByBytes(redactSensitiveText(prompt), 24 * 1024);
                const objective = truncateUtf8ByBytes(redactSensitiveText(task.objective), 32 * 1024);
                const contract = task.contract;
                detail = {
                    task_id: task.task_id, title,
                    objective_full: objective.text, objective_truncated: objective.truncated,
                    contract_summary: {
                        workspace_mode: task.workspace_mode,
                        expected_files: contract.expected_files?.map(redactSensitiveText),
                        acceptance: contract.acceptance?.map(redactSensitiveText),
                        invariants: contract.invariants?.map(i => ({
                            claim: redactSensitiveText(i.claim), evidence: i.evidence && redactSensitiveText(i.evidence),
                        })),
                        verify_commands: contract.verify_commands?.map(c => ({
                            argv: redactArgv(c.argv), timeout_seconds: c.timeout_seconds,
                            cwd_rel: c.cwd_rel && redactSensitiveText(c.cwd_rel),
                        })),
                    },
                    selected_run_id: run?.run_id ?? null,
                    rendered_prompt: rendered.text, rendered_prompt_truncated: rendered.truncated,
                    runs_prompts: task.runs.map(run => {
                        const bounded = truncateUtf8ByBytes(redactSensitiveText(run.instruction), 16 * 1024);
                        const measured = runUsage.get(run);
                        return { run_id: run.run_id, sequence: run.sequence, mode: run.mode, revision: run.published_revision,
                            usage: measured?.usage, usage_note: measured?.usage_note,
                            instruction_full: bounded.text, instruction_truncated: bounded.truncated };
                    }),
                    selected_run_live: run ? readLiveStream(this.archive, task.task_id, task.execution_workspace, run, revision(task.task_id, run.published_revision), this.telemetry) : null,
                };
                // A worker may append collaboration events between the fleet scan and the detail read.
                if (activeRun && run?.run_id === activeRun.run_id && detail.selected_run_live) {
                    activeAgents.set(task.task_id, detail.selected_run_live.active_subagents);
                }
            }
            const runDetails = visibleRuns.map((run) => {
                const meta = revision(task.task_id, run.published_revision);
                const measurement = runUsage.get(run);
                const focused = detail?.task_id === task.task_id && detail.selected_run_id === run.run_id;
                let clipped = false;
                const boardClaim = (item) => {
                    const text = redactSensitiveText(item.claim);
                    const source = item.evidence ? redactSensitiveText(item.evidence) : null;
                    const claim = text.slice(0, 600).replace(/[\uD800-\uDBFF]$/, '');
                    const evidence = source?.slice(0, 480).replace(/[\uD800-\uDBFF]$/, '') ?? null;
                    const truncated = item.truncated || claim !== text || evidence !== source;
                    clipped ||= truncated;
                    const link = source === evidence ? resolveEvidenceFileLink(task.execution_workspace, evidence) : null;
                    const spans = focused && source && evidence && !link ? resolveEvidenceLinks(task.execution_workspace, source, evidence.length) : [];
                    return { claim, evidence, evidence_link: link, ...(spans.length && { evidence_links: spans }),
                        ...(truncated && { truncated: true }) };
                };
                const review = meta?.review;
                const blockers = (meta?.unverified_blockers ?? []).slice(0, 20).map(boardClaim);
                const counter = (meta?.unverified_counter_evidence ?? []).slice(0, 20).map(boardClaim);
                const reviewPreview = review && {
                    findings: review.findings.slice(0, 20).map(boardClaim),
                    coverage: review.coverage.slice(0, 20).map(boardClaim),
                    limitations: review.limitations.slice(0, 20).map(boardClaim),
                    assessments: review.assessments?.slice().sort((a, b) => Number(a.verdict === 'supported') - Number(b.verdict === 'supported')).slice(0, 20).map(a => ({ target: a.target, verdict: a.verdict, ...boardClaim(a) })),
                };
                const inputs = describeInputs(task, run, lookup, revision);
                const preRunTree = meta?.pre_run_tree_oid ?? run.pre_run_tree_oid;
                const executionDelta = meta?.execution_delta_totals ?? (!meta?.evidence_incomplete && preRunTree && meta?.exec_tree_oid === preRunTree
                    ? { files_changed: 0, insertions: 0, deletions: 0, net_lines: 0 } : undefined);
                const activitySummary = run.status === 'running'
                    ? boundActivitySummary(this.archive.readRunActivities(task.task_id, run.run_id))
                    : boundActivitySummary(meta?.activities, meta?.activities_omitted_count);
                const rModel = resolveRunModel(run, meta);
                const rExit = run.exit_reason ??
                    meta?.exit_reason ??
                    classifyExitReason({
                        executionStatus: run.status,
                        exitCode: run.exit_code,
                    });
                return {
                    run_id: run.run_id,
                    inputs: inputs.length ? inputs : undefined,
                    timeout_ms: run.timeout_ms,
                    recovery_reason: run.recovery_reason && redactSensitiveText(run.recovery_reason).slice(0, 320),
                    evidence_incomplete: meta?.evidence_incomplete || (run.published_revision && !meta ? true : undefined),
                    execution_delta_totals: executionDelta,
                    verification_not_run_reason: meta?.verification_not_run_reason,
                    verification_command_count: meta?.verify_results?.length,
                    runtime: meta?.runtime ?? run.runtime,
                    handoff: meta?.handoff ?? run.handoff,
                    review_counts: review && reviewCounts(review, meta?.unverified_blockers?.length ?? 0, meta?.unverified_counter_evidence?.length ?? 0),
                    preview_truncated: meta && (clipped || meta.verify_results?.length > 5 || meta.delta_files?.length > 15 ||
                        [meta.external_drift_files, meta.verify_side_effect_files, meta.unexpected_files].some(items => items?.length > 10) ||
                        [meta.unverified_blockers, meta.unverified_counter_evidence, meta.review?.findings, meta.review?.coverage,
                            meta.review?.limitations, meta.review?.assessments].some(items => (items?.length ?? 0) > 20)) || undefined,
                    recall_ids: meta?.recall_ids,
                    review: reviewPreview,
                    sequence: run.sequence,
                    mode: run.mode,
                    revision: run.published_revision,
                    started_at: run.started_at,
                    finished_at: run.finished_at,
                    duration_ms: runDuration(run, meta?.duration_ms, now),
                    thread_id: run.thread_id,
                    resolved_model: rModel.resolvedModel,
                    model_source: rModel.modelSource,
                    reasoning_effort: rModel.reasoningEffort,
                    execution_status: run.status,
                    reported_status: meta?.reported_status ?? 'missing',
                    verification_status: meta?.verification_status ?? 'not_run',
                    exit_code: run.exit_code ?? meta?.exit_code ?? null,
                    exit_reason: rExit,
                    instruction_excerpt: redactSensitiveText(run.instruction).slice(0, 280),
                    delta_totals: meta?.delta_totals ?? null,
                    ledger_totals: meta?.ledger_totals ?? null,
                    delta_files: (meta?.delta_files ?? []).slice(0, 15).map((f) => ({
                        path: redactSensitiveText(f.path),
                        status: f.status,
                        insertions: f.insertions,
                        deletions: f.deletions,
                        recall_id: f.recall_id,
                        file_link: f.status === 'D' ? null : resolveWorkspaceFileLink(task.execution_workspace, f.path),
                    })),
                    unexpected_files: (meta?.unexpected_files ?? []).slice(0, 10).map(redactSensitiveText),
                    external_drift_files: (meta?.external_drift_files ?? []).slice(0, 10).map(redactSensitiveText),
                    verify_side_effect_files: (meta?.verify_side_effect_files ?? []).slice(0, 10).map(redactSensitiveText),
                    verify_results: [...(meta?.verify_results ?? [])].sort((a, b) => Number(a.exit_code === 0 && !a.timed_out) - Number(b.exit_code === 0 && !b.timed_out)).slice(0, 5).map((v) => ({
                        ...v,
                        argv: redactArgv(v.argv),
                        spawn_error: v.spawn_error && redactSensitiveText(v.spawn_error),
                        output_excerpt: redactSensitiveText(v.output_excerpt).slice(0, 320),
                    })),
                    unverified_blockers: blockers,
                    unverified_counter_evidence: counter,
                    activities: activitySummary.activities.map(displayActivity),
                    activities_omitted_count: activitySummary.omitted_count,
                    native_events: (meta?.native_events ?? []).slice(0, 6).map((e) => ({
                        source: e.source,
                        message: redactSensitiveText(e.message).slice(0, 280),
                    })),
                    usage: measurement?.usage ?? null,
                    usage_snapshot: measurement?.usage_snapshot,
                    usage_note: measurement?.usage_note,
                    failure_code: codexFailureCode(run),
                    error_summary: run.error_summary ? redactSensitiveText(run.error_summary).slice(0, 320) : null,
                };
            });
            const latestPublishedMeta = revision(task.task_id, task.current_revision);
            const ledgerTotals = latestPublishedMeta?.ledger_totals ?? {
                files_changed: 0,
                insertions: 0,
                deletions: 0,
                net_lines: 0,
            };
            const executionWorkspace = redactSensitiveText(task.execution_workspace);
            return {
                task_id: task.task_id,
                title,
                role: task.role,
                intent: task.intent,
                goal_id: task.goal_id,
                needs_attention: attention.has(task.task_id),
                queue_blocked_reason: task.queue_blocked_reason && redactSensitiveText(task.queue_blocked_reason).slice(0, 320),
                usage_incomplete: incomplete.has(task.task_id),
                parent_task_id: task.parent_task_id,
                ...queue,
                execution_workspace: executionWorkspace,
                usage: taskUsage.get(task.task_id),
                objective: redactSensitiveText(task.objective).slice(0, 500),
                workspace: executionWorkspace,
                workspace_name: redactSensitiveText(path.basename(task.repo_root || task.execution_workspace) || task.execution_workspace),
                workspace_mode: task.workspace_mode,
                state: task.state,
                current_revision: task.current_revision,
                created_at: task.created_at,
                updated_at: task.updated_at,
                coordinator: coordinatorRow,
                executor: executorRow,
                ledger_totals: ledgerTotals,
                runs: runDetails,
            };
        });
        for (const count of activeAgents.values())
            totals.active_subagents += count;
        return {
            generated_at: new Date().toISOString(),
            server_version: RUNTIME_VERSION,
            ...(goal && options.goalId && { goal_summary: {
                    goal_id: options.goalId, total: goal.length,
                    running: goal.filter(({ task }) => task.state === 'running').length,
                    attention: goal.filter(({ task }) => attention.has(task.task_id)).length,
                } }),
            focus_task_id: focusOnPage ? options.focusTaskId : null,
            page: { filter, offset, limit, total: matches.length, has_more: offset + selected.length < matches.length },
            default_codex_model: {
                resolved_model: defaultCodex.resolvedModel,
                model_source: defaultCodex.modelSource,
                reasoning_effort: defaultCodex.reasoningEffort,
            },
            summary: {
                ...totals,
                ...sumTokenUsage(taskUsage.values()),
                total_tasks: loaded.length,
                idle_tasks: loaded.length - totals.running_tasks,
                caller_usage: sumTokenUsage(callerUsage.values()),
                latest_task: latestTask,
            },
            tasks: boardTasks,
            ...(detail && { task_detail: detail }),
        };
    }
}
