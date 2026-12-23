import { prepareCallConnectors } from '../shared/graph/apiCallConnector.js';
import { createGraphEdge, createRunningMeteors } from '../shared/graph/edge.js';
import { bindActivation, svg } from '../shared/graph/svg.js';
import { httpEntryId } from './apiCallBranches.js';
import {
  edgeKey,
  formatDuration,
  type Activity,
  type Invocation,
  type RecordedRequest,
  type Recording,
} from './apiCallTrace.js';
import { httpStatus, methodSource, runningTime, updateText } from './elements.js';
import type { DiagramView, MethodLayout, Position, layoutView } from './model.js';
import type { ProjectRoute } from './types.js';

type State = Activity['state'] | 'idle';
const statuses = {
  running: '执行中',
  completed: '已返回',
  error: '异常',
  incomplete: '未完成',
  idle: '待采集',
};
const edgeStates = {
  running: 'running',
  completed: 'succeeded',
  error: 'failed',
  incomplete: 'neutral',
  idle: 'pending',
};

export interface SceneEvents {
  selectNode: (id: string) => void;
  toggleBranch: (id: string) => void;
  selectEdge: (key: string) => void;
}
interface SceneUpdate {
  request?: RecordedRequest;
  interrupted: boolean;
  live?: Recording['liveReturns'];
  known: ReadonlySet<string>;
}

function previewCallOrder(calls: Invocation[] | undefined, width: number) {
  if (!calls?.length) return '';
  const labels = calls.slice(0, 3).map((call) => '#' + call.requestOrder);
  while (
    labels.length > 1 &&
    (labels.join(' ').length + (labels.length < calls.length ? 2 : 0)) * 7 > width
  )
    labels.pop();
  return labels.join(' ') + (labels.length < calls.length ? ' …' : '');
}

/** 同一请求内进入顺序固定，未变化的卡片沿用原有文本和动效。 */
function sameActivity(before?: Activity, after?: Activity) {
  return (
    before === after ||
    (before &&
      after &&
      before.state === after.state &&
      before.count === after.count &&
      before.errors === after.errors &&
      before.lastExit === after.lastExit &&
      before.firstRunningAt === after.firstRunningAt)
  );
}

function qualifiedName(node: Position['node']) {
  return node.service ? node.service + ' · ' + node.name : node.name;
}

function nodeLabel(name: string) {
  if (name.length <= 26) return name;
  const method = name.split('.').at(-1) || name;
  return method.length > 26 ? method.slice(0, 25) + '…' : method;
}

function compactConnector(from: Position, to: Position, layout: MethodLayout) {
  const { cardWidth, cardHeight } = layout;
  const startX = from.x + cardWidth / 2;
  const startY = from.y + cardHeight;
  const endX = to.x + cardWidth / 2;
  const midY = startY + layout.rowGap / 2;
  if (to.y === startY + layout.rowGap) {
    return `M ${startX} ${startY} V ${midY} H ${endX} L ${endX} ${to.y - 4}`;
  }
  if (from.y === to.y && from.x !== to.x) {
    const rightward = from.x < to.x;
    return `M ${rightward ? from.x + cardWidth : from.x} ${from.y + cardHeight / 2} L ${rightward ? to.x - 4 : to.x + cardWidth + 4} ${to.y + cardHeight / 2}`;
  }
  const left = endX < layout.width / 2 || (endX === layout.width / 2 && startX <= endX);
  const portX = left ? to.x - 4 : to.x + cardWidth + 4;
  const rowDistance = Math.round(Math.abs(to.y - from.y) / (cardHeight + layout.rowGap));
  const inset = 4 + (rowDistance % 3) * 3;
  const laneX = left ? inset : layout.width - inset;
  return `M ${startX} ${startY} V ${midY} H ${laneX} V ${to.y + cardHeight / 2} L ${portX} ${to.y + cardHeight / 2}`;
}

// 共享路由器和紧凑布局均以 M 开始，以显式坐标对结束。
function endpoints(path: string) {
  const parts = path.split(' ');
  return {
    from: { x: Number(parts[1]), y: Number(parts[2]) },
    to: { x: Number(parts.at(-2)), y: Number(parts.at(-1)) },
  };
}

function foldButton(
  id: string,
  name: string,
  expanded: boolean,
  layout: MethodLayout,
  actions: SceneEvents,
) {
  const label = (expanded ? '收起 ' : '展开 ') + name + ' 的下游方法';
  const fold = svg('g', {
    class: 'cg-fold',
    transform: `translate(${layout.cardWidth - 34} ${layout.compact ? 23 : 5})`,
    'aria-expanded': expanded,
  });
  bindActivation(fold, label, () => actions.toggleBranch(id));
  fold.append(
    svg('title', {}, label),
    svg('rect', { width: 28, height: 24, rx: 4 }),
    svg('path', { d: expanded ? 'M9 10 L14 15 L19 10' : 'M12 7 L17 12 L12 17' }),
  );
  return fold;
}

function createCard(
  position: Position,
  layout: MethodLayout,
  route: ProjectRoute,
  fold: SVGGElement | undefined,
  actions: SceneEvents,
) {
  const { node, x, y } = position;
  const { compact, cardWidth: width, cardHeight: height } = layout;
  const isEntry = node.id === httpEntryId;
  const name = isEntry ? 'HTTP 入口 · ' + route.method : node.name;
  const source = isEntry ? route.path : methodSource(node, true);
  const title = isEntry ? route.method + ' ' + route.path : node.name + '\n' + methodSource(node);
  const group = svg('g', { transform: `translate(${x} ${y})` });
  const card = svg('g', {
    class: 'cg-method',
    'data-entry': isEntry,
    'data-node-id': node.id,
    'data-service': node.service,
  });
  bindActivation(card, name, () => actions.selectNode(node.id));
  const inset = compact ? 9 : 12;
  const innerWidth = width - inset * 2;
  const descriptionWidth = innerWidth - (fold && compact ? 28 : 0);
  const header = svg('svg', {
    x: inset,
    width: innerWidth - (fold && !compact ? 30 : 0),
    height: 30,
    overflow: 'hidden',
  });
  const heading = svg(
    'text',
    { class: 'cg-node-name' },
    nodeLabel(compact && !isEntry ? (name.split('.').at(-1) ?? name) : name),
  );
  header.append(heading);
  const description = svg('svg', { x: inset, width: descriptionWidth, height, overflow: 'hidden' });
  const file = svg('text', { class: 'cg-node-source' }, source);
  const order = svg('text', { class: 'cg-order', y: compact ? 47 : 55 });
  description.append(file, order);
  const bottom = svg('svg', { x: inset, width: innerWidth, height, overflow: 'hidden' });
  const state = svg('text', { class: 'cg-node-state' });
  const metric = svg('text', { class: 'cg-metric', x: innerWidth, 'text-anchor': 'end' });
  bottom.append(state, metric);
  card.append(
    svg('title', {}, title),
    svg('rect', { class: 'cg-box', width, height, rx: 8 }),
    header,
    description,
    bottom,
  );
  group.append(card);
  if (fold) group.append(fold);
  let glow: SVGGElement | undefined;
  let runningSince: number | undefined;
  function updateTime(now: number) {
    updateText(metric, runningTime(runningSince, now));
  }
  function update(view: DiagramView, context: SceneUpdate, now: number) {
    const { request, interrupted, known } = context;
    const { nodeStates, byNode } = view.observed;
    const activity = nodeStates.get(node.id);
    const entry = isEntry ? httpStatus(request, interrupted) : undefined;
    const current: State = entry?.state ?? activity?.state ?? 'idle';
    const label = entry?.label ?? (current === 'idle' && request ? '未执行' : statuses[current]);
    const calls = previewCallOrder(byNode.get(node.id), descriptionWidth);
    const http = request ?? route;
    const service = isEntry ? request?.service : node.service;
    const accessible = [
      service,
      isEntry ? 'HTTP 入口 · ' + http.method + ' ' + http.path : name,
      label,
    ]
      .filter(Boolean)
      .join('，');
    if (isEntry) {
      if (service && service !== card.dataset.service) card.dataset.service = service;
      else if (!service && card.dataset.service) delete card.dataset.service;
      updateText(heading, 'HTTP 入口 · ' + http.method);
      updateText(file, [service, http.path].filter(Boolean).join(' · '));
    }
    if (card.getAttribute('aria-label') !== accessible) card.setAttribute('aria-label', accessible);
    if (card.dataset.state !== current) {
      card.dataset.state = current;
      if (current === 'running') {
        glow = createRunningMeteors(width, height, 8);
        card.append(glow);
      } else {
        glow?.remove();
        glow = undefined;
      }
    }
    if (!heading.hasAttribute('y') || order.textContent !== calls) {
      updateText(order, calls);
      if (calls) card.setAttribute('aria-description', '本次请求的进入顺序 ' + calls);
      else card.removeAttribute('aria-description');
      heading.setAttribute('y', String((compact ? 19 : 23) - (calls ? 3 : 0)));
      file.setAttribute('y', String((compact ? 39 : 44) - (calls ? 7 : 0)));
      const line = String((compact ? 57 : 67) + (calls ? 6 : 0));
      state.setAttribute('y', line);
      metric.setAttribute('y', line);
    }
    const detail = [label];
    if (entry?.status !== undefined) detail.push('HTTP ' + entry.status);
    if (activity) {
      detail.push(activity.count + ' 次');
      if (activity.errors && current === 'running') detail.push(activity.errors + ' 次异常');
    }
    const duration = isEntry
      ? entry?.durationMs
      : current === 'incomplete'
        ? undefined
        : activity?.lastExit?.durationMs;
    runningSince =
      current === 'running' ? (isEntry ? request?.startedAt : activity?.firstRunningAt) : undefined;
    const time =
      current === 'running'
        ? runningTime(runningSince, now)
        : duration !== undefined
          ? formatDuration(duration)
          : !known.has(node.id) && !isEntry
            ? '动态'
            : '';
    const status = detail.join(' · ');
    const space = innerWidth - Math.max(runningSince ? 64 : 0, time.length * 7);
    updateText(state, status.length * 8 > space ? label : status);
    updateText(metric, time);
    const caption = isEntry
      ? [service, http.method + ' ' + http.path].filter(Boolean).join(' · ')
      : title;
    updateText(
      card.firstElementChild!,
      [caption, status, runningSince ? '' : time, calls].filter(Boolean).join('\n'),
    );
    return Boolean(runningSince);
  }
  return { group, card, update, updateTime };
}

const returnDuration = 650;
function flash(group: SVGGElement, seq: number, active: Map<SVGGElement, Animation>) {
  const track = group.querySelector<SVGPathElement>('.nc-graph-track');
  if (
    !track ||
    !track.animate ||
    document.hidden ||
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  )
    return;
  if (active.has(group)) {
    active.get(group)?.cancel?.();
    group.querySelector('.cg-return')?.remove();
  }
  const pulse = svg('path', {
    class: 'cg-return',
    d: track.getAttribute('d')!,
    pathLength: 100,
    'data-return-seq': seq,
  });
  group.append(pulse);
  // 轨迹从调用方指向被调用方。成功返回从末端沿原路径反向流回。
  const animation = pulse.animate(
    [
      { strokeDashoffset: '-100', opacity: 0 },
      { strokeDashoffset: '-86', opacity: 1, offset: 0.1 },
      { strokeDashoffset: '0', opacity: 1, offset: 0.88 },
      { strokeDashoffset: '12', opacity: 0 },
    ],
    { duration: returnDuration, easing: 'linear' },
  );
  active.set(group, animation);
  animation.onfinish = animation.oncancel = () => {
    pulse.remove();
    if (active.get(group) === animation) active.delete(group);
  };
}

/** 拓扑变化才重建节点和曲线。普通 enter/leave 批次只更新文本及状态。 */
export class MethodScene {
  readonly layout: MethodLayout;
  readonly branches: ReturnType<typeof layoutView>['branches'];
  private readonly cards = new Map<string, ReturnType<typeof createCard>>();
  private readonly links = new Map<string, SVGGElement>();
  private readonly timers = new Set<ReturnType<typeof createCard>>();
  private readonly returns = new Map<SVGGElement, Animation>();
  private previousStates?: ReadonlyMap<string, Activity>;
  private previousRequestId?: string;

  constructor(
    world: SVGGElement,
    prepared: ReturnType<typeof layoutView>,
    route: ProjectRoute,
    collapsed: ReadonlySet<string>,
    actions: SceneEvents,
  ) {
    const { layout, branches } = prepared;
    this.layout = layout;
    this.branches = branches;
    const fragment = document.createDocumentFragment();
    if ('groups' in layout)
      for (const { x, y, width, height, owner, count } of layout.groups) {
        const family = svg('g', { class: 'cg-family' });
        const label = svg('svg', {
          x: x + 16,
          y: y + 5,
          width: width - 32,
          height: 22,
          overflow: 'hidden',
        });
        label.append(svg('text', { y: 15 }, qualifiedName(owner) + ' · ' + count + ' 个下游方法'));
        family.append(svg('rect', { x, y, width, height, rx: 36 }), label);
        fragment.append(family);
      }
    const connect =
      layout.compact && !('groups' in layout)
        ? undefined
        : prepareCallConnectors(layout.positions, layout.cardWidth, layout.cardHeight);
    for (const edge of branches.edges) {
      const from = layout.positions.get(edge.from)!;
      const to = layout.positions.get(edge.to)!;
      const key = edgeKey(edge);
      const path = connect?.(edge.from, edge.to) || compactConnector(from, to, layout);
      const crossService =
        from.node.service && to.node.service && from.node.service !== to.node.service;
      const label = qualifiedName(from.node) + ' → ' + qualifiedName(to.node);
      const group = createGraphEdge(
        {
          id: 'link-' + this.links.size,
          parentId: edge.from,
          ...endpoints(path),
          path,
          kind: crossService ? 'between' : 'inside',
        },
        { label, onToggle: () => actions.selectEdge(key) },
      );
      group.dataset.from = edge.from;
      group.dataset.to = edge.to;
      if ('owners' in layout && layout.owners.get(edge.to) !== edge.from)
        group.dataset.branch = 'shared';
      group.dataset.playbackState = 'pending';
      group.setAttribute('aria-label', '调用连线：' + label);
      this.links.set(key, group);
      fragment.append(group);
    }
    for (const [id, pos] of layout.positions) {
      const fold = branches.childCounts.get(id)
        ? foldButton(
            id,
            id === httpEntryId ? 'HTTP 入口' : qualifiedName(pos.node),
            !collapsed.has(id),
            layout,
            actions,
          )
        : undefined;
      const item = createCard(pos, layout, route, fold, actions);
      this.cards.set(id, item);
      fragment.append(item.group);
    }
    world.replaceChildren(fragment);
  }

  hasEdge(key: string) {
    return this.links.has(key);
  }

  highlight(nodeId?: string, selectedEdge?: string) {
    const current = selectedEdge ? this.links.get(selectedEdge) : undefined;
    for (const [id, { card }] of this.cards) {
      card.setAttribute('aria-pressed', String(id === nodeId));
      card.dataset.endpoint = String(id === current?.dataset.from || id === current?.dataset.to);
    }
    for (const group of this.links.values()) {
      group.dataset.highlight = String(group === current);
      group.setAttribute('aria-pressed', String(group === current));
      group.dataset.dimmed = String(Boolean(current && group !== current));
    }
  }

  get hasRunningTimes() {
    return this.timers.size > 0;
  }

  updateTime(now: number) {
    for (const item of this.timers) item.updateTime(now);
  }

  clearReturns() {
    for (const [group, animation] of this.returns) {
      animation.cancel?.();
      group.querySelector('.cg-return')?.remove();
    }
    this.returns.clear();
  }

  update(view: DiagramView, context: SceneUpdate) {
    const { live, request } = context;
    const now = Date.now();
    const previous =
      this.previousRequestId === request?.requestId ? this.previousStates : undefined;
    const next = view.observed.nodeStates;
    for (const [id, item] of this.cards) {
      if (id !== httpEntryId && previous && sameActivity(previous.get(id), next.get(id))) continue;
      if (item.update(view, context, now)) this.timers.add(item);
      else this.timers.delete(item);
    }
    this.previousStates = next;
    this.previousRequestId = request?.requestId;
    const pulse =
      live &&
      request &&
      (!live.requestIds || live.requestIds.has(request.requestId)) &&
      performance.now() - live.receivedAt < returnDuration;
    for (const [key, group] of this.links) {
      const activity =
        group.dataset.from === httpEntryId
          ? view.observed.entryStates.get(group.dataset.to!)
          : view.observed.edgeStates.get(key);
      const state = activity?.state ?? 'idle';
      if (group.dataset.state !== state) {
        group.dataset.state = state;
        group.dataset.playbackState = edgeStates[state];
        group.setAttribute('aria-description', statuses[state]);
      }
      if (
        pulse &&
        activity?.lastSuccessSeq !== undefined &&
        live.sequences.has(activity.lastSuccessSeq)
      )
        flash(group, activity.lastSuccessSeq, this.returns);
    }
  }
}
