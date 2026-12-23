import { createRunningMeteors } from '../../shared/graph/edge.js';
import { bindActivation, svg } from '../../shared/graph/svg.js';
import type { PlaybackState, PlaybackStep } from '../../shared/graph/playback.js';
import { el, formatDuration, formatTraceLogTime } from './dom.js';
import { callName, traceNodeTitle } from './details.js';
import {
  formatTraceRequest,
  methodOutcomeLabels,
  queuePhaseLabels,
  summarizeTraceLog,
  traceCallStatus,
  traceNodeKind,
  type TraceCallNode,
  type buildUniqueTraceCallGraph,
} from './traceLogPresentation.js';

export type TraceGraph = ReturnType<typeof buildUniqueTraceCallGraph>;
type NodePosition = TraceGraph['nodes'][number];
type VisualState = PlaybackState | 'pending';

const playbackLabels: Record<VisualState, string> = {
  pending: '待执行',
  running: '执行中',
  succeeded: '已返回',
  failed: '异常',
  neutral: '结果未知',
};
const kindLabels = {
  method: '方法',
  rpc: 'RPC',
  enqueue: '入队',
  worker: 'Worker',
  gateway: '网关',
  service: '服务',
};

export function tracePlaybackSteps(graph: TraceGraph): PlaybackStep[] {
  const origin = graph.steps.reduce(
    (start, { node }) => (node.row.order < start ? node.row.order : start),
    graph.steps[0]?.node.row.order ?? 0n,
  );
  return graph.steps.map(({ node, number, visualId, edgeId }) => {
    const { parsed, order, hasStartTime, entry } = node.row;
    const queue = parsed.queueEvent;
    const label = queue
      ? [
          queuePhaseLabels[queue.phase] + ' ' + queue.name,
          queue.attempt && '第 ' + queue.attempt + ' 次',
        ]
          .filter(Boolean)
          .join(' · ')
      : callName(node);
    return {
      id: node.id,
      number,
      visualId,
      edgeId,
      label,
      startMs: Number(order - origin) / 1e6,
      durationMs: hasStartTime ? (parsed.fields?.durationMs ?? 0) : 0,
      outcome: traceCallStatus(parsed, entry.level),
    };
  });
}

export function serviceRegion(group: TraceGraph['groups'][number], index: number) {
  const { id, label, x, y, width, height } = group;
  const area = svg('g', {
    'data-service-area': id,
    'data-area-tone': index % 6,
    'aria-hidden': true,
    class: 'nct-region',
  });
  const right = x + width;
  const bottom = y + height;
  const d = [
    `M ${x + 26} ${y} H ${right - 38}`,
    `Q ${right} ${y} ${right} ${y + 30} V ${bottom - 21}`,
    `Q ${right} ${bottom} ${right - 29} ${bottom} H ${x + 40}`,
    `Q ${x} ${bottom} ${x} ${bottom - 31} V ${y + 25}`,
    `Q ${x} ${y} ${x + 26} ${y} Z`,
  ].join(' ');
  const caption = svg('svg', { x: x + 16, y, width: width - 32, height: 28, overflow: 'hidden' });
  caption.append(svg('text', { y: 21 }, label));
  area.append(svg('path', { d }), caption);
  return area;
}

function repeatedSummary(calls: TraceCallNode[]) {
  const outcomes = calls.map(({ row }) => traceCallStatus(row.parsed, row.entry.level));
  const failed = outcomes.filter((result) => result === 'failed').length;
  const first = calls[0].row.parsed.fields?.status;
  return {
    failedLabel: failed ? failed + ' 次失败' : '',
    status: failed
      ? 'failed'
      : outcomes.every((result) => result === 'succeeded')
        ? 'succeeded'
        : 'neutral',
    httpStatus: calls.every(({ row }) => row.parsed.fields?.status === first) ? first : undefined,
  } as const;
}

export class TraceNodeCard {
  readonly element: SVGGElement;
  private readonly badge = el('span', 'nct-card-status');
  private readonly radius: number;
  private readonly originalLabel: string;
  private readonly originalStatus: PlaybackStep['outcome'];
  private outline?: SVGGElement;
  private readonly position: NodePosition;
  private state?: VisualState;

  constructor(position: NodePosition, graph: TraceGraph, onSelect: (id: string) => void) {
    this.position = position;
    const { node, x, y, width, height, groupId } = position;
    const calls = graph.callsByNode.get(node.id)!;
    const { entry, parsed, timestampNs } = node.row;
    const { methodName, fields, queueEvent } = parsed;
    const kind = traceNodeKind(node);
    const number = graph.numbers.get(node.id)!;
    const summary = summarizeTraceLog(parsed);
    const request = formatTraceRequest(fields) ?? summary;
    const address = entry.instanceAddress ?? (entry.instance || '—');
    const repeated = calls.length > 1 ? repeatedSummary(calls) : undefined;
    this.originalStatus = repeated?.status ?? traceCallStatus(parsed, entry.level);
    const count = repeated ? calls.length + (queueEvent ? ' 次执行' : ' 次调用') : '';
    const httpStatus = repeated ? repeated.httpStatus : fields?.status;
    const failedLabel = repeated?.failedLabel;
    const action = Boolean(methodName || queueEvent || kind === 'rpc');
    const status =
      fields?.outcome === 'aborted' ? '已中止' : methodOutcomeLabels[this.originalStatus];
    this.originalLabel =
      failedLabel ||
      (typeof httpStatus === 'number'
        ? 'HTTP ' +
          httpStatus +
          (httpStatus < 400 && this.originalStatus === 'failed' ? ' · 失败' : '')
        : repeated
          ? '按次查看'
          : status);
    this.badge.textContent = this.originalLabel;
    const label = repeated
      ? [traceNodeTitle(node), count, failedLabel].filter(Boolean).join(' · ')
      : ['调用 #' + number, kindLabels[kind], entry.service, address, summary]
          .filter(Boolean)
          .join(' · ');
    this.radius = kind === 'rpc' ? 18 : 9;
    const element = svg('g', {
      class: 'nct-node',
      transform: `translate(${x} ${y})`,
      'data-call-id': node.id,
      'data-node-kind': kind,
      'data-group-id': groupId,
      'data-call-number': number,
      'data-repeat-count': repeated ? calls.length : undefined,
      'aria-haspopup': 'dialog',
      'data-status': this.originalStatus,
    });
    this.element = element;
    bindActivation(element, label, () => {
      element.focus({ preventScroll: true });
      onSelect(node.id);
    });
    const box = svg('rect', { class: 'nct-box', width, height, rx: this.radius });
    const content = svg('foreignObject', {
      x: 12,
      y: 8,
      width: width - 24,
      height: height - 16,
      'aria-hidden': true,
    });
    const body = el('div', action ? 'nct-action-card' : 'nct-service-card');
    const header = el('div', 'nct-card-head');
    const bottom = el('div', 'nct-card-foot');
    const sequence = el('span', 'nct-sequence', '#' + number + (repeated ? ' 起' : ''));
    const timing = el(
      'span',
      repeated ? 'nct-repeat' : 'nct-elapsed',
      count || formatDuration(fields?.durationMs),
    );
    if (action) {
      const split = methodName?.lastIndexOf('.') ?? -1;
      const actionName =
        queueEvent?.name ?? methodName?.slice(split + 1) ?? fields?.targetService ?? request;
      const context =
        queueEvent?.queue ?? (kind === 'rpc' ? request : methodName?.slice(0, Math.max(0, split)));
      const icon = queueEvent ? queuePhaseLabels[queueEvent.phase] : kind === 'rpc' ? 'RPC' : 'ƒ';
      header.append(el('span', 'nct-action-kind', icon), el('span', 'nct-clip', context), sequence);
      bottom.append(this.badge);
      if (queueEvent) {
        const meta = [
          queueEvent.jobId && 'ID ' + queueEvent.jobId,
          !repeated && queueEvent.attempt && '第 ' + queueEvent.attempt + ' 次',
        ]
          .filter(Boolean)
          .join(' · ');
        if (meta) bottom.append(el('span', 'nct-clip', meta));
      }
      bottom.append(timing);
      body.append(header, el('strong', 'nct-action-title', actionName), bottom);
    } else {
      header.append(el('strong', 'nct-clip', entry.service || kindLabels[kind]), sequence);
      const route = el('div', 'nct-route');
      const verb = fields?.method;
      if (verb) route.append(el('span', 'nct-verb', verb));
      route.append(
        el(
          'span',
          'nct-clip',
          verb && request.startsWith(verb + ' ') ? request.slice(verb.length + 1) : request,
        ),
        this.badge,
      );
      bottom.append(el('span', 'nct-clip', address), timing);
      body.append(header, route, bottom);
      if (!groupId) body.append(el('div', 'nct-card-time', formatTraceLogTime(timestampNs)));
    }
    content.append(body);
    element.append(svg('title', {}, label), box, content);
  }

  update(state?: VisualState) {
    if (this.state === state) return;
    this.state = state;
    this.element.dataset.status =
      state === 'pending' || state === 'running' ? 'neutral' : (state ?? this.originalStatus);
    if (state) this.element.dataset.playbackState = state;
    else delete this.element.dataset.playbackState;
    this.badge.textContent = state ? playbackLabels[state] : this.originalLabel;
    this.outline?.remove();
    if (state === 'running') {
      this.outline = createRunningMeteors(this.position.width, this.position.height, this.radius);
      this.element.append(this.outline);
    } else this.outline = undefined;
  }
}
