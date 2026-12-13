import { NODE_HEIGHT, NODE_WIDTH, type FlowGraph, type FlowNode } from './flow-graph.js';
import { esc, execStatusBadge, formatCompactNum, formatMeasuredUsage, reportedStatusBadge, verifyStatusBadge } from './format.js';
import { state, t } from './state.js';
import { reviewPhase } from './review.js';

const svgNS = 'http://www.w3.org/2000/svg';
function clipped(text: string, cells: number) {
  let length = 0;
  let result = '';
  for (const ch of text) {
    length += ch.codePointAt(0)! > 255 ? 2 : 1;
    if (length > cells) return result + '…';
    result += ch;
  }
  return result;
}

function nodeMarkup(n: FlowNode, measured: string) {
  const statuses = n.outcomes && [
    [state.lang === 'zh' ? '执行' : 'EXEC', n.outcomes.execution_status, execStatusBadge(n.outcomes.execution_status).text],
    [state.lang === 'zh' ? '自报' : 'SELF', n.outcomes.reported_status, reportedStatusBadge(n.outcomes.reported_status).text],
    [state.lang === 'zh' ? '验证' : 'VERIFY', n.outcomes.verification_status, verifyStatusBadge(n.outcomes.verification_status).text],
  ];
  const badges = statuses?.map(([label, value, localized], i) => {
    const x = 12 + i * 65;
    return `<g class="outcome outcome-${esc(value)}"><rect x="${x}" y="70" width="62" height="29" rx="4"/>
      <text x="${x + 5}" y="81" class="badge-key">${label}</text><circle class="outcome-led" cx="${x + 54}" cy="78" r="2"/><text x="${x + 5}" y="94">${esc(state.lang === 'zh' ? clipped(localized.replace(/^独立验证/, '') || localized, 10) : value)}</text></g>`;
  }).join('') ?? '';
  const kinds = t('eventKinds') as Record<string, string>;
  const nodeKinds: Record<string, string> = {
    subagent: t('agents'), coordinator: t('coordRole'), snapshot: t('wsSnapshot'),
    worktree: t('wsWorktree'), run: t('run'), firewall: t('evidenceFirewall'),
  };
  const kind = n.role || (nodeKinds[n.kind] ?? kinds[n.kind] ?? n.kind.replace('_', ' '));
  const label = n.kind === 'firewall' ? t('evidenceFirewall') :
    n.kind === 'run' && n.reviewPhase ? n.label + ' · ' + reviewPhase(n.reviewPhase) : n.label;
  const input = n.handoff;
  const binding = input && [n.reviewPhase ? reviewPhase(n.reviewPhase) :
    input.relation === 'reviews' ? state.lang === 'zh' ? '审查' : 'Reviews' : state.lang === 'zh' ? '依赖' : 'Input',
    input.revision ? 'r' + input.revision : '?', input.match === 'changed' ? '→ r' + input.latest_revision : input.match === 'unknown' ? '?' : '',
    input.report_match === 'changed' ? state.lang === 'zh' ? '报告已变化' : 'Report changed' : '',
    input.inferred ? state.lang === 'zh' ? '推断' : 'inferred' : ''].filter(Boolean).join(' ');
  const detail = binding || (n.kind === 'firewall' ? t('evidenceAxes') : n.detail);
  const usage = n.usage;
  const tokenLabel = usage?.input_tokens !== undefined && usage.output_tokens !== undefined
    ? formatCompactNum(usage.input_tokens + usage.output_tokens) + ' tok' : usage && clipped(formatMeasuredUsage(usage), 18);
  return `<title>${esc([label, detail, measured, ...(statuses?.map(([key, , localized]) => key + ' ' + localized) ?? [])].filter(Boolean).join('\n'))}</title>
    <rect class="node-box" width="${NODE_WIDTH}" height="${NODE_HEIGHT}" rx="9"/>
    <circle class="node-led" cx="16" cy="18" r="3.5"/><text class="node-kind" x="26" y="21">${esc(clipped(kind.toUpperCase() + (n.revision ? ' · r' + n.revision : ''), measured ? 16 : 26))}</text>
    ${measured ? `<text class="node-detail" text-anchor="end" x="${NODE_WIDTH - 12}" y="21">${esc(tokenLabel)}</text>` : ''}
    <text class="node-title" x="12" y="43">${esc(clipped(label, 23))}</text>
    <text class="node-detail${input && (input.match !== 'same' || (input.report_match && input.report_match !== 'same')) ? ' outdated' : ''}" x="12" y="62">${esc(clipped(detail, 34))}</text>${badges}`;
}

export class FlowStage {
  private readonly world: SVGGElement;
  private readonly nodes: SVGGElement;
  private readonly edges: SVGGElement;
  private readonly observer?: ResizeObserver;
  private readonly items = new Map<string, { el: SVGGElement; markup: string }>();
  private graph?: FlowGraph;
  private x = 0;
  private y = 0;
  private scale = 1;
  private placed = false;
  private manual = false;

  constructor(private svg: SVGSVGElement) {
    this.world = svg.querySelector('[data-world]')!;
    this.nodes = svg.querySelector('[data-nodes]')!;
    this.edges = svg.querySelector('[data-edges]')!;
    let drag: { id: number; x: number; y: number; startX: number; startY: number } | null = null;
    let moved = false;
    svg.addEventListener('pointerdown', e => {
      if (e.button || !e.isPrimary) return;
      drag = { id: e.pointerId, x: this.x, y: this.y, startX: e.clientX, startY: e.clientY };
      moved = false;
      if (!(e.target as Element).closest('[data-node]')) svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      if (!moved) svg.setPointerCapture(e.pointerId);
      moved = this.manual = true;
      this.x = drag.x + dx;
      this.y = drag.y + dy;
      this.transform();
    });
    const end = (e: PointerEvent) => { if (drag?.id === e.pointerId) drag = null; };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
    svg.addEventListener('lostpointercapture', end);
    svg.addEventListener('click', e => { if (moved) { e.stopPropagation(); moved = false; } }, true);
    svg.addEventListener('wheel', e => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      this.zoom(e.deltaY > 0 ? 1 / 1.15 : 1.15, e.clientX - rect.left, e.clientY - rect.top);
    }, { passive: false });
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(() => { if (!this.manual) this.fit(); });
      this.observer.observe(svg);
    }
  }

  dispose() { this.observer?.disconnect(); }
  private transform() {
    this.world.setAttribute('transform', `translate(${this.x} ${this.y}) scale(${this.scale})`);
  }
  zoom(factor: number, x = this.svg.clientWidth / 2, y = this.svg.clientHeight / 2) {
    const next = Math.max(0.03, Math.min(4, this.scale * factor));
    this.x = x - (x - this.x) * next / this.scale;
    this.y = y - (y - this.y) * next / this.scale;
    this.scale = next;
    this.manual = true;
    this.transform();
  }
  fit() {
    const { clientWidth: width, clientHeight: height } = this.svg;
    if (!this.graph?.width || width < 40 || height < 40) return;
    this.scale = Math.min((width - 32) / this.graph.width, (height - 32) / this.graph.height, 1.25);
    this.x = (width - this.graph.width * this.scale) / 2;
    this.y = (height - this.graph.height * this.scale) / 2;
    this.placed = true;
    this.manual = false;
    this.transform();
  }

  update(graph: FlowGraph, selected: string) {
    if (this.graph?.taskId !== graph.taskId || this.graph.scope !== graph.scope) {
      this.placed = false;
      this.manual = false;
    }
    const layoutChanged = this.graph?.width !== graph.width || this.graph.height !== graph.height;
    this.graph = graph;
    const remaining = new Set(this.items.keys());
    const group = (key: string, parent: SVGGElement, markup: string) => {
      remaining.delete(key);
      let item = this.items.get(key);
      if (!item) {
        item = { el: document.createElementNS(svgNS, 'g'), markup: '' };
        this.items.set(key, item);
        parent.appendChild(item.el);
      }
      if (item.markup !== markup) {
        item.el.innerHTML = markup;
        item.markup = markup;
      }
      return item.el;
    };
    const positions = new Map(graph.nodes.map(n => [n.id, n]));
    for (const e of graph.edges) {
      const a = positions.get(e.from)!;
      const b = positions.get(e.to)!;
      const down = a.x === b.x;
      const x1 = a.x + (down ? NODE_WIDTH / 2 : NODE_WIDTH), x2 = b.x + (down ? NODE_WIDTH / 2 : 0);
      const y1 = a.y + (down ? NODE_HEIGHT : NODE_HEIGHT / 2), y2 = b.y + (down ? 0 : NODE_HEIGHT / 2);
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      const curve = down ? `${x1} ${my}, ${x2} ${my}` : `${mx} ${y1}, ${mx} ${y2}`;
      // Route long dependencies outside intervening cards.
      const path = graph.scope === 'fleet' && Math.abs(b.x - a.x) > NODE_WIDTH * 2
        ? `M${x1} ${y1} H${x1 + 16} V${this.graph.height + 7} H${x2 - 16} V${y2} H${x2}`
        : `M${x1} ${y1} C${curve}, ${x2} ${y2}`;
      const markup = `<path class="wire" d="${path}" marker-end="url(#arrow)"/>` +
        (e.active ? `<path class="signal" d="${path}"/>` : '') +
        (e.label && graph.scope !== 'fleet' ? `<text class="edge-label" x="${mx + 8}" y="${my + 4}">${esc(e.label)}</text>` : '');
      group(JSON.stringify([a.id, b.id]), this.edges, markup);
    }
    for (const lane of ['subagents', 'operations'] as const) {
      const first = graph.nodes.find(node => node.lane === lane);
      if (first) group('lane/' + lane, this.nodes,
        `<text class="flow-lane" x="${first.x}" y="${first.y - 9}">${esc(t(lane === 'subagents' ? 'nativeSubagents' : 'nativeOperations'))}</text>`);
    }
    for (const n of graph.nodes) {
      const measured = n.usage ? t('tokMeasured') + ' · ' + formatMeasuredUsage(n.usage, false) : '';
      const el = group(n.id, this.nodes, nodeMarkup(n, measured));
      el.setAttribute('class', 'flow-node ' + n.kind + (n.active ? ' active' : ''));
      el.setAttribute('transform', `translate(${n.x} ${n.y})`);
      el.dataset.node = n.id;
      el.dataset.action = 'flow-node';
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.setAttribute('aria-pressed', String(n.id === selected));
      el.setAttribute('aria-label', [n.label, n.detail, measured].filter(Boolean).join(' · '));
    }
    for (const key of remaining) { this.items.get(key)!.el.remove(); this.items.delete(key); }
    if (!this.placed || (layoutChanged && !this.manual)) this.fit();
  }
  node(id: string) { return this.graph?.nodes.find(n => n.id === id); }
}
