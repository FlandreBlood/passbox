import { it } from 'node:test';
import assert from 'node:assert/strict';
import { buildFlowGraph, eventNodeId, runNodeId } from '../ui/flow-graph.js';
import { DEFAULT_UI_PREFS, UI_PREF_VALUES, type BoardRevisionDetail, type BoardTaskItem, type PassboxBoardSnapshot } from '../src/types.js';

function fixture(): PassboxBoardSnapshot {
  const stamp = '2026-01-01T00:00:00Z';
  const exit = { code: 'running' as const, exit_code: null, label_zh: '运行中', label_en: 'Running' };
  const runs: BoardRevisionDetail[] = (['initial', 'resume', 'reset_context'] as const).map((mode, index) => ({
    mode, sequence: index + 1, run_id: 'r' + index, revision: index < 2 ? index + 1 : null,
    started_at: stamp, finished_at: index < 2 ? stamp : null, duration_ms: 0, thread_id: null,
    resolved_model: 'Codex', model_source: 'explicit', reasoning_effort: null, exit_reason: exit, exit_code: null,
    execution_status: index < 2 ? 'succeeded' : 'running', reported_status: index < 2 ? 'completed' : 'missing',
    verification_status: index < 2 ? 'failed' : 'not_run', instruction_excerpt: '', delta_totals: null, ledger_totals: null,
    delta_files: [], unexpected_files: [], external_drift_files: [], verify_side_effect_files: [], verify_results: [],
    unverified_blockers: [], unverified_counter_evidence: [], activities: [], activities_omitted_count: 0,
    native_events: [], usage: null, error_summary: null,
  }));
  const task: BoardTaskItem = {
    task_id: 'pb_first', title: 'Review', objective: 'Review the changes', workspace: '/repo', workspace_name: 'repo',
    workspace_mode: 'worktree', state: 'running', current_revision: 2, created_at: stamp, updated_at: stamp, runs,
    ledger_totals: { files_changed: 3, insertions: 4, deletions: 1, net_lines: 3 },
    coordinator: { agent: 'Antigravity', model: 'Gemini', session_id: null, bridge_state: 'delegated_running',
      last_action: 'steered', last_action_detail: null, last_action_at: stamp, queued_steers_count: 0 },
    executor: { run_id: 'r2', mode: 'reset_context', status: 'running', phase: 'editing', thread_id: null,
      resolved_model: 'Codex', model_source: 'explicit', reasoning_effort: null, started_at: stamp, finished_at: null,
      duration_ms: 0, last_event: null, last_event_at: null, exit_code: null, exit_reason: exit },
  };
  return {
    generated_at: stamp, focus_task_id: null, tasks: [task],
    default_codex_model: { resolved_model: 'Codex', model_source: 'explicit', reasoning_effort: null },
    summary: { total_tasks: 1, running_tasks: 1, idle_tasks: 0, failed_or_interrupted_tasks: 0,
      input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_duration_ms: 0, active_subagents: 1 },
    task_detail: { task_id: task.task_id, title: task.title, objective_full: task.objective, objective_truncated: false,
      contract_summary: {}, selected_run_id: 'r2', rendered_prompt: '', rendered_prompt_truncated: false, runs_prompts: [],
      selected_run_live: { trust: 'untrusted_artifact_data', stderr_tail: '', stderr_truncated: false, omitted_count: 0,
        truncated: false, active_subagents: 1, subagents: [{ id: 'helper', name: 'Reviewer', status: 'running', active: true, updated_at: null }],
        entries: ['command_execution', 'mcp_tool_call', 'web_search', 'file_change', 'verify'].map(kind =>
          ({ kind, key: kind, text: kind, status: 'running', at: null })) } },
  };
}

it('builds a stable run chain, selecting live branches only from the inspected run', () => {
  const board = fixture();
  const original = structuredClone(board);
  const graph = buildFlowGraph(board);
  assert.equal(graph.scope, 'run');
  assert.deepEqual(graph.edges.filter(e => e.label).map(e => e.label), ['Steer', 'Reset']);
  const current = runNodeId('pb_first', 'r2');
  const branches = graph.edges.filter(e => e.from === current);
  assert.equal(branches.length, 6);
  for (const e of branches) {
    assert.ok(e.active);
    assert.ok(graph.edges.some(edge => edge.from === e.to && edge.to === 'firewall'));
  }
  assert.ok(graph.nodes.some(n => n.id === eventNodeId('pb_first', 'r2', 'verify')));
  assert.ok(graph.nodes.some(n => n.kind === 'subagent' && n.label === 'Reviewer'));
  const past = buildFlowGraph(board, { runId: 'r0' });
  assert.ok(!past.nodes.some(n => n.kind === 'subagent' || n.kind === 'verify'));
  assert.deepEqual(past.nodes.find(n => n.kind === 'firewall')?.outcomes, {
    execution_status: 'succeeded', reported_status: 'completed', verification_status: 'failed',
  });
  assert.deepEqual(buildFlowGraph(board), graph);
  assert.deepEqual(board, original);
});

it('keeps the default and persisted auto scopes on the selected task when browsing history', () => {
  const board = fixture();
  const first = board.tasks[0];
  board.tasks.push({ ...first, task_id: 'pb_second', title: 'Earlier task' });
  board.summary.total_tasks++;
  assert.equal(DEFAULT_UI_PREFS.flow_scope, 'run');
  assert.ok(UI_PREF_VALUES.flow_scope.includes('auto'));
  for (const scope of [undefined, 'auto', 'run'] as const) {
    for (const task of board.tasks) {
      const graph = buildFlowGraph(board, { scope, taskId: task.task_id });
      assert.equal(graph.scope, 'run');
      assert.equal(graph.taskId, task.task_id);
      assert.ok(graph.nodes.every(node => node.taskId === task.task_id));
      assert.ok(graph.nodes.some(node => node.id === runNodeId(task.task_id, 'r2')));
      // The detail snapshot still belongs to pb_first while the second task is loading.
      assert.equal(graph.nodes.some(node => node.kind === 'subagent'), task === first);
    }
  }
  board.focus_task_id = 'pb_second';
  assert.equal(buildFlowGraph(board).taskId, 'pb_second');
});

it('fans tasks out only in the explicit fleet scope, including filtered pages', () => {
  const board = fixture();
  board.tasks.push({ ...board.tasks[0], task_id: 'pb_second', workspace_mode: 'snapshot', state: 'idle' });
  board.summary.total_tasks++;
  const fleet = buildFlowGraph(board, { scope: 'fleet' });
  assert.equal(fleet.scope, 'fleet');
  assert.equal(fleet.nodes.filter(n => n.kind === 'coordinator').length, 1);
  assert.equal(fleet.edges.length, 4);
  assert.ok(fleet.edges.filter(e => e.from === 'task/pb_first' || e.to === 'task/pb_first').every(e => e.active));
  const node = fleet.nodes.find(n => n.taskId === 'pb_first' && n.kind === 'worktree')!;
  assert.match(node.detail, /worktree · editing · 3 files/);
  assert.ok(node.outcomes?.reported_status);
  assert.ok(fleet.nodes.some(n => n.id === 'task/pb_second'));
  const page = buildFlowGraph(board, { scope: 'fleet', tasks: [board.tasks[1]] });
  assert.ok(page.nodes.some(n => n.id === 'task/pb_second'));
  assert.ok(!page.nodes.some(n => n.id === 'task/pb_first'));
  assert.deepEqual(buildFlowGraph(null).nodes, []);
});

it('puts recorded usage on the matching run and fleet task nodes', () => {
  const board = fixture();
  const first = board.tasks[0];
  const firstUsage = { input_tokens: 80, cached_input_tokens: 20, output_tokens: 24, reasoning_output_tokens: 8 };
  const latestUsage = { input_tokens: 42, output_tokens: 6 };
  const historicalUsage = { input_tokens: 12, output_tokens: 3 };
  board.task_detail!.runs_prompts.push({ run_id: 'archived', sequence: 0, mode: 'initial',
    instruction_full: '', instruction_truncated: false, usage: historicalUsage });
  first.runs[0].usage = firstUsage;
  first.runs[2].usage = latestUsage;
  const graph = buildFlowGraph(board);
  assert.deepEqual(graph.nodes.find(n => n.id === runNodeId(first.task_id, 'archived'))?.usage, historicalUsage);
  assert.deepEqual(graph.nodes.find(n => n.id === runNodeId(first.task_id, 'r0'))?.usage, firstUsage);
  assert.equal(graph.nodes.find(n => n.id === runNodeId(first.task_id, 'r1'))?.usage, undefined);
  assert.deepEqual(graph.nodes.find(n => n.id === runNodeId(first.task_id, 'r2'))?.usage, latestUsage);
  const fleet = buildFlowGraph(board, { scope: 'fleet' });
  assert.deepEqual(fleet.nodes.find(n => n.id === 'task/' + first.task_id)?.usage,
    { input_tokens: 122, cached_input_tokens: 20, output_tokens: 30, reasoning_output_tokens: 8 });
  first.usage = { input_tokens: 134, cached_input_tokens: 20, output_tokens: 33, reasoning_output_tokens: 8 };
  assert.deepEqual(buildFlowGraph(board, { scope: 'fleet' }).nodes.find(n => n.id === 'task/' + first.task_id)?.usage, first.usage);
});
