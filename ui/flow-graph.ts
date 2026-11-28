import type { BoardRevisionDetail, BoardTaskItem, LiveEntry, PassboxBoardSnapshot, TokenUsageSummary, UiPreferences } from '../src/types.js';
import { taskUsage } from './format.js';

export type FlowScope = Exclude<UiPreferences['flow_scope'], 'auto'>;
type Outcomes = Pick<BoardRevisionDetail, 'execution_status' | 'reported_status' | 'verification_status'>;
export interface FlowNode {
  id: string;
  kind: string;
  label: string;
  detail: string;
  active: boolean;
  taskId?: string;
  runId?: string;
  outcomes?: Outcomes;
  usage?: TokenUsageSummary;
  x: number;
  y: number;
}
export interface FlowEdge { from: string; to: string; active: boolean; label?: string }
export interface FlowGraph { scope: FlowScope; taskId: string | null; nodes: FlowNode[]; edges: FlowEdge[]; width: number; height: number }
export const NODE_WIDTH = 216;
export const NODE_HEIGHT = 108;
const column = NODE_WIDTH + 68;
const row = NODE_HEIGHT + 38;
const eventKinds = ['command_execution', 'mcp_tool_call', 'web_search', 'file_change', 'verify'];
export const runNodeId = (task: string, run: string) => 'run/' + task + '/' + run;
export const eventNodeId = (task: string, run: string, key: string) => runNodeId(task, run) + '/event/' + key;
export const agentNodeId = (task: string, run: string, id: string) => runNodeId(task, run) + '/agent/' + id;

function outcomes(run: BoardRevisionDetail | undefined): Outcomes | undefined {
  if (!run) return;
  const { execution_status, reported_status, verification_status } = run;
  return { execution_status, reported_status, verification_status };
}

export function buildFlowGraph(board: PassboxBoardSnapshot | null, options: {
  scope?: UiPreferences['flow_scope']; taskId?: string | null; runId?: string; tasks?: BoardTaskItem[]; selectedNode?: string;
} = {}): FlowGraph {
  const tasks = options.tasks ?? board?.tasks ?? [];
  const scope = options.scope === 'fleet' ? 'fleet' : 'run';
  const taskId = options.taskId ?? board?.focus_task_id ?? board?.task_detail?.task_id;
  const task = tasks.find(t => t.task_id === taskId) ?? tasks[0];
  const graph: FlowGraph = { scope, taskId: task?.task_id ?? null, nodes: [], edges: [], width: 0, height: 0 };
  if (!task) return graph;

  function add(node: FlowNode) {
    graph.nodes.push(node);
    graph.width = Math.max(graph.width, node.x + NODE_WIDTH);
    graph.height = Math.max(graph.height, node.y + NODE_HEIGHT);
    return node;
  }
  function link(from: FlowNode, to: FlowNode, active = to.active, label?: string) {
    graph.edges.push({ from: from.id, to: to.id, active, label });
  }
  function coordinator(t: BoardTaskItem, y: number) {
    const { agent, model } = t.coordinator;
    return add({ id: 'coordinator/' + JSON.stringify([agent, model]), kind: 'coordinator', label: agent || 'Antigravity',
      detail: model || 'Coordinator', taskId: t.task_id, active: false, x: 0, y });
  }

  if (scope === 'fleet') {
    const middle = (tasks.length - 1) * row / 2;
    const firewall = add({ id: 'firewall', kind: 'firewall', label: 'Evidence Firewall', detail: 'Execution · Report · Verify',
      active: false, x: 2 * column, y: middle });
    const hosts = new Map<string, FlowNode>();
    tasks.forEach((t, index) => {
      const key = JSON.stringify([t.coordinator.agent, t.coordinator.model]);
      let host = hosts.get(key);
      if (!host) {
        host = coordinator(t, index * row);
        hosts.set(key, host);
      }
      const latest = t.runs.at(-1);
      const node = add({ id: 'task/' + t.task_id, taskId: t.task_id, kind: t.workspace_mode, label: t.title,
        detail: [t.workspace_mode, t.executor.phase, t.ledger_totals.files_changed + ' files'].join(' · '),
        usage: taskUsage(t), outcomes: outcomes(latest), active: t.state === 'running', x: column, y: index * row });
      host.active ||= node.active;
      link(host, node);
      link(node, firewall, node.active);
    });
    if (hosts.size === 1) [...hosts.values()][0].y = middle;
    return graph;
  }

  const host = coordinator(task, 0);
  const detail = board?.task_detail?.task_id === task.task_id ? board.task_detail : undefined;
  const rounds = new Map<string, Pick<BoardRevisionDetail, 'sequence' | 'mode' | 'run_id'> & { usage?: TokenUsageSummary | null }>();
  for (const r of [...(detail?.runs_prompts ?? []), ...task.runs]) rounds.set(r.run_id, r);
  const history = [...rounds.values()].sort((a, b) => a.sequence - b.sequence);
  const selectedId = options.runId ?? detail?.selected_run_id ?? history.at(-1)?.run_id;
  const selectedRun = task.runs.find(r => r.run_id === selectedId);
  const ctx = { taskId: task.task_id, runId: selectedId };
  const live = detail?.selected_run_id === selectedId ? detail?.selected_run_live : null;
  let previous = host;
  let selected = host;
  for (const [index, r] of history.entries()) {
    const run = task.runs.find(item => item.run_id === r.run_id);
    const node = add({ id: runNodeId(task.task_id, r.run_id), taskId: task.task_id, runId: r.run_id, kind: 'run',
      label: 'Run ' + r.sequence, detail: r.mode + (run?.resolved_model ? ' · ' + run.resolved_model : ''),
      usage: r.usage ?? (r.run_id === selectedId ? live?.usage : undefined),
      active: run?.execution_status === 'running', outcomes: outcomes(run), x: 0, y: (index + 1) * row });
    link(previous, node, node.active, r.mode === 'reset_context' ? 'Reset' : r.mode === 'resume' ? 'Steer' : undefined);
    previous = node;
    if (r.run_id === selectedId) selected = node;
  }

  const leaves: FlowNode[] = [];
  function branch(node: Pick<FlowNode, 'id' | 'kind' | 'label' | 'detail' | 'active'>) {
    const leaf = add({ ...node, ...ctx, x: column, y: leaves.length * row });
    leaves.push(leaf);
    link(selected, leaf);
  }
  if (live && selectedId) {
    for (const agent of live.subagents ?? []) {
      branch({ id: agentNodeId(task.task_id, selectedId, agent.id), kind: 'subagent', label: agent.name || agent.role || agent.id,
        detail: [agent.role, agent.status, agent.tool, agent.summary].filter(Boolean).join(' · '), active: selected.active && agent.active });
    }
    // One branch per native operation kind keeps busy runs navigable. Its
    // inspector target is the newest running operation, or the latest result.
    for (const kind of eventKinds) {
      const entries = live.entries.filter(e => e.kind === kind);
      entries.reverse();
      const entry: LiveEntry | undefined = entries.find(e => eventNodeId(task.task_id, selectedId, e.key) === options.selectedNode)
        ?? entries.find(e => e.status === 'running') ?? entries[0];
      if (!entry) continue;
      branch({ id: eventNodeId(task.task_id, selectedId, entry.key), kind,
        label: (kind === 'file_change' ? entry.files?.[0]?.path : entry.text) || kind,
        detail: entry.status + ' · ' + entries.length, active: selected.active && entry.status === 'running' });
    }
  }
  const firewall = add({ id: 'firewall', ...ctx, kind: 'firewall', label: 'Evidence Firewall',
    detail: 'Execution · Report · Verify', active: false, outcomes: outcomes(selectedRun),
    x: leaves.length ? 2 * column : column, y: leaves.length ? (leaves.length - 1) * row / 2 : selected.y });
  for (const source of leaves.length ? leaves : [selected]) link(source, firewall, source.active);
  return graph;
}
