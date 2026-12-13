export type WorkspaceMode = 'snapshot' | 'worktree';
export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type ModelSource = 'explicit' | 'stream_event' | 'session_rollout' | 'codex_config' | 'codex_cli_default';
export type ExitReasonCode = 'running' | 'normal' | 'windows_console_interrupt' | 'interrupted' | 'canceled' | 'timed_out' | 'spawn_error' | 'turn_failed' | 'incomplete_stream' | 'worker_crashed' | 'non_zero_exit';
export interface ExitReasonInfo {
    code: ExitReasonCode;
    exit_code: number | null;
    signal_hex?: string | null;
    label_zh: string;
    label_en: string;
}
export type TaskIntent = 'implement' | 'review' | 'investigate';
export interface ReviewCounts {
    findings: number;
    counter_evidence: number;
    blockers: number;
    coverage: number;
    limitations: number;
}
export interface Assessment extends ClaimItem {
    target: string;
    verdict: 'supported' | 'contradicted' | 'partial' | 'insufficient';
}
export interface ReviewHandoff {
    phase: 'independent' | 'compare' | 'direct';
    source_task_id: string;
    revision: number;
    report_sha256: string;
    bytes: number;
    total: ReviewCounts;
    sent: ReviewCounts;
    delivery: 'withheld' | 'full' | 'partial';
    attachment?: boolean;
    baseline_revision?: number;
    coverage?: {
        expected: number;
        assessed: number;
        disputed: number;
        missing: string[];
        invalid: number;
    };
}
export interface RunVersions {
    server?: string;
    worker?: string;
}
export interface TaskInput {
    review_phase?: 'independent' | 'compare';
    relation: 'reviews' | 'depends_on';
    task_id: string;
    revision: number;
}
export interface BoundInput extends TaskInput {
    tree_oid: string;
    repo_id: string;
    report_id?: string;
    diff_id?: string;
    baseline_revision?: number;
    report_sha256?: string;
    /** Prompt-only data hydrated from the pinned revision. Never serialized into task or revision inputs. */
    readonly analysis?: {
        execution_status: RevisionMetadata['execution_status'];
        reported_status: ReportedStatus;
        verification_status: VerificationStatus;
        review: ReviewReport;
        blockers: ClaimItem[];
        counter_evidence: ClaimItem[];
    };
}
export interface InputStatus extends TaskInput {
    tree_oid?: string;
    latest_revision?: number;
    latest_tree_oid?: string;
    match: 'same' | 'changed' | 'unknown';
    report_match?: 'same' | 'changed' | 'unknown';
    report_id?: string;
    inferred?: boolean;
}
export interface ReviewReport {
    assessments?: Assessment[];
    findings: ClaimItem[];
    coverage: ClaimItem[];
    limitations: ClaimItem[];
}
export interface CallerMeasurement {
    measurement_id: string;
    source: string;
    tokens: TokenUsageSummary;
}
export interface CallerMetadata {
    usage?: CallerMeasurement;
    agent?: string;
    model?: string;
    session_id?: string;
}
export type CoordinatorActionKind = 'delegated' | 'collecting' | 'collected' | 'steered' | 'queued_steer' | 'canceled';
export interface CoordinatorActivityRecord {
    caller?: CallerMetadata | null;
    last_action: CoordinatorActionKind;
    last_action_at: string;
    last_action_detail?: string | null;
    collecting_since?: string | null;
    collecting_until?: string | null;
    collecting_wait_seconds?: number | null;
}
export interface InvariantSpec {
    claim: string;
    evidence?: string;
}
export interface VerifyCommandSpec {
    argv: string[];
    timeout_seconds?: number;
    cwd_rel?: string;
}
export interface TaskLineage {
    intent?: TaskIntent;
    goal_id?: string;
    role?: string;
    parent_task_id?: string;
}
export interface TaskContract extends TaskLineage {
    workspace_mode?: WorkspaceMode;
    expected_files?: string[];
    invariants?: InvariantSpec[];
    acceptance?: string[];
    verify_commands?: VerifyCommandSpec[];
}
export type ExecutionStatus = 'running' | 'succeeded' | 'failed' | 'canceled' | 'timed_out';
export type ReportedStatus = 'completed' | 'partial' | 'blocked' | 'missing' | 'invalid';
export type VerificationStatus = 'passed' | 'failed' | 'timed_out' | 'error' | 'not_run';
export type TaskLifecycleState = 'running' | 'idle';
export interface ClaimItem {
    evidence_links?: Array<{
        start: number;
        end: number;
        link: BoardFileLink;
    }>;
    truncated?: boolean;
    claim: string;
    evidence?: string | null;
}
export interface ExecutorFinalReport {
    review?: ReviewReport;
    status: 'completed' | 'partial' | 'blocked';
    blockers: ClaimItem[];
    counter_evidence: ClaimItem[];
}
export type OmitReason = 'binary' | 'lockfile' | 'generated' | 'oversized_file';
export interface ChangedFileEntry {
    path: string;
    old_path?: string;
    status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';
    insertions: number;
    deletions: number;
    binary: boolean;
    omitted_from_preview: boolean;
    omit_reason?: OmitReason;
    recall_id?: string;
}
export interface DiffTotals {
    files_changed: number;
    insertions: number;
    deletions: number;
    net_lines: number;
}
export interface GuardSignals {
    try_catch_added: number;
    nullish_or_type_guards_added: number;
    fallback_defaults_added: number;
    early_guard_returns_added: number;
    note: string;
}
export interface VerifyCommandResult {
    index: number;
    argv: string[];
    exit_code: number | null;
    timed_out: boolean;
    spawn_error?: string;
    duration_ms: number;
    output_excerpt: string;
}
export interface SnapshotCapture {
    tree_oid: string;
    head_oid: string | null;
    captured_at: string;
    dirty_entry_count: number | null;
    scope_notes: string[];
}
export interface RecallArtifactKindMap {
    diff: string;
    ledger_diff: string;
    logs: string;
    raw_trace: string;
    report?: string;
    exec_diff?: string;
    execution_diff?: string;
    verify_side_effect_diff?: string;
    range_diff?: string;
}
export interface RecallIndexEntry {
    recall_id: string;
    task_id: string;
    revision: number;
    kind: 'diff' | 'ledger_diff' | 'file_diff' | 'logs' | 'raw_trace' | 'report' | 'diagnostic' | 'exec_diff' | 'execution_diff' | 'verify_side_effect_diff' | 'range_diff';
    file_path_rel: string;
    target_path?: string;
    patch_format?: 'verbatim';
    byte_length: number;
    created_at: string;
}
export interface TokenUsageSummary {
    input_tokens?: number;
    cached_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
}
export interface NativeHarnessEventClaim {
    source: 'native_harness_event';
    message: string;
}
export type RunActivityKind = 'phase' | 'command' | 'tool' | 'file_change' | 'turn' | 'notice';
export type RunActivityStatus = 'started' | 'completed' | 'failed' | 'declined' | 'canceled' | 'info';
export interface RunActivityItem {
    at: string;
    kind: RunActivityKind;
    label: string;
    status: RunActivityStatus;
}
export interface RevisionMetadata {
    runtime?: RunVersions;
    handoff?: ReviewHandoff;
    evidence_incomplete?: boolean;
    inputs?: BoundInput[];
    review?: ReviewReport;
    task_id: string;
    run_id: string;
    revision: number;
    published_at: string;
    from_tree_oid: string;
    pre_run_tree_oid?: string;
    exec_tree_oid: string;
    final_tree_oid: string;
    baseline_tree_oid: string;
    execution_status: Exclude<ExecutionStatus, 'running'>;
    reported_status: ReportedStatus;
    verification_status: VerificationStatus;
    verification_not_run_reason?: 'not_configured' | 'disabled' | 'canceled' | 'skipped' | 'recovery';
    exit_code?: number | null;
    exit_reason?: ExitReasonInfo | null;
    duration_ms?: number | null;
    resolved_model?: string | null;
    model_source?: ModelSource;
    reasoning_effort?: string | null;
    ledger_totals: DiffTotals;
    ledger_files: ChangedFileEntry[];
    delta_totals: DiffTotals;
    delta_files: ChangedFileEntry[];
    exec_delta_totals?: DiffTotals;
    exec_delta_files?: ChangedFileEntry[];
    execution_delta_totals?: DiffTotals;
    execution_delta_files?: ChangedFileEntry[];
    unexpected_files: string[];
    guard_signals: GuardSignals;
    external_drift_files: string[];
    verify_side_effect_files: string[];
    verify_results: VerifyCommandResult[];
    unverified_blockers: ClaimItem[];
    unverified_counter_evidence: ClaimItem[];
    native_events: NativeHarnessEventClaim[];
    snapshot_notes: string[];
    recall_ids: RecallArtifactKindMap;
    activities?: RunActivityItem[];
    activities_omitted_count?: number;
    usage?: TokenUsageSummary | null;
}
export interface ProcessIdentityRecord {
    pid: number;
    born: string;
}
export interface QueuedSteerRecord {
    inputs?: BoundInput[];
    timeout_ms?: number;
    expected_revision?: number;
    instruction: string;
    reset_context: boolean;
    queued_at: string;
    model?: string | null;
    reasoning_effort?: ReasoningEffort | null;
    caller?: CallerMetadata | null;
}
export interface QueuedSteerPreview {
    trust: 'untrusted_artifact_data';
    instruction_preview: string;
    reset_context: boolean;
    truncated: boolean;
}
export interface RunRecord {
    runtime?: RunVersions;
    handoff?: ReviewHandoff;
    inputs?: BoundInput[];
    timeout_ms?: number;
    recovery_reason?: string;
    target_identity?: ProcessIdentityRecord | null;
    run_id: string;
    task_id: string;
    sequence: number;
    mode: 'initial' | 'resume' | 'reset_context';
    instruction: string;
    status: ExecutionStatus;
    phase: string;
    thread_id: string | null;
    resumed_from_thread_id: string | null;
    worker_pid: number | null;
    worker_identity: ProcessIdentityRecord | null;
    target_pid: number | null;
    started_at: string;
    finished_at: string | null;
    cancel_requested_at: string | null;
    pre_run_tree_oid: string;
    published_revision: number | null;
    exit_code: number | null;
    exit_reason?: ExitReasonInfo | null;
    duration_ms?: number | null;
    error_summary: string | null;
    requested_model?: string | null;
    resolved_model?: string | null;
    model_source?: ModelSource;
    reasoning_effort?: string | null;
    last_event?: string | null;
    last_event_at?: string | null;
}
export interface TaskRecord extends TaskLineage {
    caller_measurements?: CallerMeasurement[];
    queue_blocked_reason?: string;
    title?: string;
    task_id: string;
    objective: string;
    requested_workspace: string;
    repo_root: string;
    execution_workspace: string;
    workspace_mode: WorkspaceMode;
    contract: TaskContract;
    state: TaskLifecycleState;
    created_at: string;
    updated_at: string;
    baseline_snapshot: SnapshotCapture;
    latest_tree_oid: string;
    current_revision: number;
    active_run_id: string | null;
    active_thread_id: string | null;
    archived_thread_ids: string[];
    queued_steer: QueuedSteerRecord | null;
    queued_steers?: QueuedSteerRecord[];
    caller?: CallerMetadata | null;
    preferred_model?: string | null;
    preferred_reasoning_effort?: ReasoningEffort | null;
    runs: RunRecord[];
}
export interface BudgetOptions {
    status_bytes?: number;
    summary_bytes?: number;
    preview_bytes?: number;
    preview_lines?: number;
    recall_bytes?: number;
    hard_max_bytes?: number;
}
export interface BoardFileLink {
    uri: string;
    uri_with_line?: string;
    rel_path: string;
    line?: number;
    end_line?: number;
    column?: number;
}
export declare const UI_PREF_VALUES: {
    readonly lang: readonly ["zh", "en"];
    readonly stage_mode: readonly ["tasks", "flow", "inspector"];
    readonly flow_scope: readonly ["auto", "fleet", "run"];
    readonly filter: readonly ["all", "running", "attention"];
};
export type UiPreferences = {
    [K in keyof typeof UI_PREF_VALUES]: typeof UI_PREF_VALUES[K][number];
};
export declare const DEFAULT_UI_PREFS: UiPreferences;
export interface SubagentSummary {
    id: string;
    name?: string;
    role?: string;
    status: string;
    active: boolean;
    tool?: string;
    summary?: string;
    updated_at: string | null;
}
export interface LiveEntry {
    report_counts?: ReviewCounts;
    key: string;
    kind: string;
    usage?: TokenUsageSummary;
    status: 'running' | 'completed' | 'failed' | 'declined' | 'canceled' | 'info';
    at: string | null;
    updated_at?: string;
    duration_ms?: number;
    text: string;
    command?: string;
    exit_code?: number | null;
    aggregated_output?: string;
    arguments?: string;
    result?: string;
    subagents?: SubagentSummary[];
    error?: string;
    files?: Array<{
        path: string;
        file_link: BoardFileLink | null;
    }>;
    report?: ExecutorFinalReport & {
        verified: false;
    };
    truncated?: boolean;
}
export interface LiveStream {
    trust: 'untrusted_artifact_data';
    entries: LiveEntry[];
    subagents: SubagentSummary[];
    active_subagents: number;
    usage?: TokenUsageSummary;
    omitted_count: number;
    truncated: boolean;
    stderr_tail: string;
    stderr_truncated: boolean;
}
export interface BoardCoordinatorRow {
    agent: string;
    model: string | null;
    session_id: string | null;
    bridge_state: 'collecting' | 'queued_steer' | 'delegated_running' | 'canceled' | 'idle_collected' | 'idle_ready';
    last_action: CoordinatorActionKind;
    last_action_detail: string | null;
    last_action_at: string;
    queued_steers_count: number;
}
export interface BoardExecutorRow {
    run_id: string | null;
    mode: RunRecord['mode'] | null;
    status: ExecutionStatus;
    phase: string;
    thread_id: string | null;
    resolved_model: string | null;
    model_source: ModelSource;
    reasoning_effort: string | null;
    started_at: string | null;
    finished_at: string | null;
    duration_ms: number | null;
    last_event: string | null;
    last_event_at: string | null;
    exit_code: number | null;
    exit_reason: ExitReasonInfo;
}
export type BoardUsageNote = 'pending' | 'missing' | 'gap' | 'counter_reset' | 'no_thread';
export interface BoardRevisionDetail {
    runtime?: RunVersions;
    handoff?: ReviewHandoff;
    review_counts?: ReviewCounts;
    failure_code?: 'codex_output_reparse_point' | 'codex_cli_not_found' | 'codex_binary_unavailable';
    preview_truncated?: boolean;
    verification_command_count?: number;
    run_id: string;
    inputs?: InputStatus[];
    timeout_ms?: number;
    recovery_reason?: string;
    evidence_incomplete?: boolean;
    execution_delta_totals?: DiffTotals;
    verification_not_run_reason?: RevisionMetadata['verification_not_run_reason'];
    review?: ReviewReport;
    recall_ids?: RecallArtifactKindMap;
    sequence: number;
    mode: RunRecord['mode'];
    revision: number | null;
    started_at: string;
    finished_at: string | null;
    duration_ms: number | null;
    thread_id: string | null;
    resolved_model: string | null;
    model_source: ModelSource;
    reasoning_effort: string | null;
    execution_status: ExecutionStatus;
    reported_status: ReportedStatus;
    verification_status: VerificationStatus;
    exit_code: number | null;
    exit_reason: ExitReasonInfo;
    instruction_excerpt: string;
    delta_totals: DiffTotals | null;
    ledger_totals: DiffTotals | null;
    delta_files: Array<Pick<ChangedFileEntry, 'path' | 'status' | 'insertions' | 'deletions' | 'recall_id'> & {
        file_link: BoardFileLink | null;
    }>;
    unexpected_files: string[];
    external_drift_files: string[];
    verify_side_effect_files: string[];
    verify_results: VerifyCommandResult[];
    unverified_blockers: Array<ClaimItem & {
        evidence_link: BoardFileLink | null;
    }>;
    unverified_counter_evidence: Array<ClaimItem & {
        evidence_link: BoardFileLink | null;
    }>;
    activities: RunActivityItem[];
    activities_omitted_count: number;
    native_events: NativeHarnessEventClaim[];
    /** Increment since this thread's preceding measurement, not its cumulative snapshot. */
    usage: TokenUsageSummary | null;
    usage_snapshot?: TokenUsageSummary;
    usage_note?: BoardUsageNote;
    error_summary: string | null;
}
export interface BoardTaskDetail {
    task_id: string;
    title: string;
    objective_full: string;
    objective_truncated: boolean;
    contract_summary: Omit<TaskContract, keyof TaskLineage>;
    contract_truncated?: boolean;
    selected_run_id: string | null;
    runs_prompts: Array<Pick<RunRecord, 'run_id' | 'sequence' | 'mode'> & {
        revision?: number | null;
        usage?: TokenUsageSummary;
        usage_note?: BoardUsageNote;
        instruction_full: string;
        instruction_truncated: boolean;
    }>;
    runs_prompts_omitted?: number;
    rendered_prompt: string;
    rendered_prompt_truncated: boolean;
    selected_run_live: LiveStream | null;
}
export interface BoardTaskItem extends TaskLineage {
    needs_attention?: boolean;
    usage_incomplete?: boolean;
    queue_blocked_reason?: string;
    execution_workspace?: string;
    queued_steers?: QueuedSteerPreview[];
    queued_steers_count?: number;
    title: string;
    task_id: string;
    usage?: TokenUsageSummary;
    objective: string;
    workspace: string;
    workspace_name: string;
    workspace_mode: 'snapshot' | 'worktree';
    state: 'running' | 'idle';
    current_revision: number;
    created_at: string;
    updated_at: string;
    coordinator: BoardCoordinatorRow;
    executor: BoardExecutorRow;
    ledger_totals: DiffTotals;
    runs: BoardRevisionDetail[];
}
export interface PassboxBoardSnapshot {
    server_version?: string;
    board_clamped?: boolean;
    goal_summary?: {
        goal_id: string;
        total: number;
        running: number;
        attention: number;
    };
    page?: {
        filter: UiPreferences['filter'];
        offset: number;
        limit: number;
        total: number;
        has_more: boolean;
    };
    prefs?: UiPreferences;
    task_detail?: BoardTaskDetail;
    generated_at: string;
    focus_task_id: string | null;
    default_codex_model: {
        resolved_model: string | null;
        model_source: ModelSource;
        reasoning_effort: string | null;
    };
    summary: TokenUsageSummary & {
        attention_tasks?: number;
        usage_incomplete_runs?: number;
        caller_usage?: TokenUsageSummary;
        latest_task?: Pick<BoardTaskItem, 'task_id' | 'state' | 'current_revision'> & {
            executor: Pick<BoardExecutorRow, 'phase'>;
        };
        total_tasks: number;
        running_tasks: number;
        idle_tasks: number;
        failed_or_interrupted_tasks: number;
        total_duration_ms: number;
        active_subagents: number;
    };
    tasks: BoardTaskItem[];
}
