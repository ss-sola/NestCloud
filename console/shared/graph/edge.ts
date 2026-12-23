import { bindActivation, svg } from './svg.js';

type Point = { x: number; y: number };
export interface GraphEdge {
  id: string;
  parentId: string;
  path: string;
  from: Point;
  to: Point;
  kind?: string;
  failed?: boolean;
  highPriority?: boolean;
  viaHidden?: number;
}
interface EdgeInteraction {
  label?: string;
  onToggle?: (id: string, parentId: string) => void;
  onPoint?: (id?: string) => void;
}

const TRAVEL_MS = [1700, 2200, 2800] as const;
const motionPaths = new WeakMap<SVGGElement, { pathId: string; count: number; duration: number }>();
let pathSequence = 0;

function phaseOffset(id: string, duration: number) {
  let value = 0;
  for (const character of id) value = (Math.imul(value, 31) + character.charCodeAt(0)) >>> 0;
  return value % duration;
}

/** 路径、端点和交互区域常驻，运动元素只在连线进入视口后创建。 */
export function createGraphEdge(edge: GraphEdge, interaction: EdgeInteraction = {}): SVGGElement {
  const { id, parentId, from, to, path } = edge;
  const { onPoint, onToggle, label } = interaction;
  const crossesService = edge.kind === 'between';
  const portRadius = crossesService || onToggle ? 3 : 6;
  const omitted = edge.viaHidden ? `省略 ${edge.viaHidden} 个中间步骤` : undefined;
  const hint = [label, omitted].filter(Boolean).join(' · ');
  // 路径 ID 由当前文档生成。文件导入的节点标识可能重复或含特殊字符。
  const pathId = 'nc-graph-path-' + ++pathSequence;
  const group = svg('g', {
    class: 'nc-graph-edge',
    'data-edge-id': id,
    'data-crosses-service': crossesService,
    'data-via-hidden': Boolean(edge.viaHidden),
    'data-failed': Boolean(edge.failed),
    'data-priority': Boolean(edge.highPriority),
  });

  if (onToggle) {
    group.dataset.methodEdge = id;
    group.setAttribute('aria-pressed', 'false');
    bindActivation(group, label ? '方法连线 ' + hint : hint || '调用连线', () =>
      onToggle(id, parentId),
    );
    if (onPoint) {
      group.addEventListener('pointerenter', () => onPoint(id));
      group.addEventListener('pointerleave', () => onPoint());
      group.addEventListener('focus', () => onPoint(id));
      group.addEventListener('blur', () => onPoint());
    }
  } else {
    group.setAttribute('aria-hidden', 'true');
  }
  if (hint) group.append(svg('title', {}, hint));
  group.append(
    svg('path', { class: 'nc-graph-hit', d: path }),
    svg('path', { class: 'nc-graph-halo', d: path }),
    svg('path', { class: 'nc-graph-glow', d: path }),
    svg('path', { class: 'nc-graph-track', id: pathId, d: path }),
    svg('circle', { class: 'nc-graph-port', cx: from.x, cy: from.y, r: portRadius }),
    svg('circle', { class: 'nc-graph-port', cx: to.x, cy: to.y, r: portRadius }),
  );
  const span = Math.hypot(to.x - from.x, to.y - from.y);
  const count = Math.max(1, Math.min(3, Math.floor(span / 90)));
  const duration = TRAVEL_MS[count - 1] * (edge.failed ? 2 : 1);
  motionPaths.set(group, { pathId, count, duration });
  return group;
}

function createPulses(group: SVGGElement) {
  const motion = motionPaths.get(group);
  if (!motion) return;
  const { pathId, count, duration } = motion;
  const phase = phaseOffset(group.dataset.edgeId ?? '', duration);
  const layer = svg('g', { class: 'nc-graph-motion', 'aria-hidden': true });
  const trail = svg('linearGradient', { id: pathId + '-trail' });
  trail.append(
    svg('stop', { offset: 0, 'stop-color': 'var(--signal-tail)', 'stop-opacity': 0 }),
    svg('stop', { offset: 0.42, 'stop-color': 'var(--signal-tail)', 'stop-opacity': 0.65 }),
    svg('stop', { offset: 0.8, 'stop-color': 'var(--signal)' }),
    svg('stop', { offset: 1, 'stop-color': 'var(--core)' }),
  );
  const glow = svg('radialGradient', { id: pathId + '-glow' });
  glow.append(
    svg('stop', { 'stop-color': 'var(--signal)', 'stop-opacity': 0.84 }),
    svg('stop', { offset: 0.42, 'stop-color': 'var(--signal)', 'stop-opacity': 0.44 }),
    svg('stop', { offset: 1, 'stop-color': 'var(--signal)', 'stop-opacity': 0 }),
  );
  const defs = svg('defs');
  defs.append(trail, glow);
  layer.append(defs);
  for (let i = 0; i < count; i++) {
    const timing = {
      dur: duration + 'ms',
      begin: '-' + ((phase + (i * duration) / count) % duration) + 'ms',
      repeatCount: 'indefinite',
    };
    const particle = svg('g', { class: 'nc-graph-particle', 'data-trace-flow': '' });
    const move = svg('animateMotion', { ...timing, rotate: 'auto' });
    move.append(svg('mpath', { href: '#' + pathId }));
    particle.append(
      move,
      svg('animate', {
        ...timing,
        attributeName: 'opacity',
        values: '0;1;1;0',
        keyTimes: '0;.06;.94;1',
      }),
      svg('ellipse', { cx: -1, rx: 9, ry: 5.5, fill: 'url(#' + glow.id + ')' }),
      svg('path', {
        d: 'M -16 0 Q -9 -.7 -2.5 -2.1 Q 1.5 -2.3 2 0 Q 1.5 2.3 -2.5 2.1 Q -9 .7 -16 0 Z',
        fill: 'url(#' + trail.id + ')',
      }),
      svg('circle', { class: 'nc-graph-core', r: 2.7 }),
    );
    layer.append(particle);
  }
  return layer;
}

/** 画布共用一个可见性观察器，离开页面时由 GraphCamera 回收。 */
export class GraphEdgeMotion {
  private readonly observed = new Set<SVGGElement>();
  private readonly visible = new Set<SVGGElement>();
  private readonly layers = new Map<SVGGElement, SVGGElement>();
  private readonly intersections?: IntersectionObserver;
  private readonly updates?: MutationObserver;
  private readonly preference = window.matchMedia?.('(prefers-reduced-motion: reduce)');

  constructor(private readonly world: SVGGElement) {
    if (typeof IntersectionObserver !== 'undefined') {
      this.intersections = new IntersectionObserver((entries) => {
        for (const { target, isIntersecting } of entries) {
          const edge = target as SVGGElement;
          if (!this.observed.has(edge)) continue;
          if (isIntersecting) this.visible.add(edge);
          else this.visible.delete(edge);
          this.refresh(edge);
        }
      });
    }
    if (typeof MutationObserver !== 'undefined') {
      this.updates = new MutationObserver((entries) => {
        for (const entry of entries) {
          const edge = entry.target as SVGGElement;
          if (this.visible.has(edge)) this.refresh(edge);
        }
      });
      this.updates.observe(world, {
        attributes: true,
        subtree: true,
        attributeFilter: ['data-playback-state'],
      });
    }
    this.preference?.addEventListener?.('change', this.refreshVisible);
    this.sync();
  }

  sync() {
    const edges = new Set(this.world.querySelectorAll<SVGGElement>('.nc-graph-edge'));
    for (const edge of this.observed) {
      if (edges.has(edge)) continue;
      this.intersections?.unobserve(edge);
      this.observed.delete(edge);
      this.visible.delete(edge);
      this.refresh(edge);
    }
    for (const edge of edges) {
      if (this.observed.has(edge)) continue;
      this.observed.add(edge);
      if (this.intersections) this.intersections.observe(edge);
      else {
        this.visible.add(edge);
        this.refresh(edge);
      }
    }
  }

  private refreshVisible = () => {
    for (const edge of this.visible) this.refresh(edge);
  };

  private refresh(edge: SVGGElement) {
    const state = edge.dataset.playbackState;
    const moving =
      this.visible.has(edge) && !this.preference?.matches && (!state || state === 'running');
    const layer = this.layers.get(edge);
    if (!moving && layer) {
      layer.remove();
      this.layers.delete(edge);
    } else if (moving && !layer) {
      const pulses = createPulses(edge);
      if (!pulses) return;
      this.layers.set(edge, pulses);
      edge.append(pulses);
    }
  }

  destroy() {
    this.intersections?.disconnect();
    this.updates?.disconnect();
    this.preference?.removeEventListener?.('change', this.refreshVisible);
    for (const layer of this.layers.values()) layer.remove();
    this.layers.clear();
    this.observed.clear();
    this.visible.clear();
  }
}

const METEOR_TRAIL = [
  { offset: 40, color: 'rgb(255 122 182 / 12%)', width: 1 },
  { offset: 33, color: 'rgb(255 122 182 / 32%)', width: 1.6 },
  { offset: 26, color: 'rgb(223 128 221 / 58%)', width: 2.2 },
  { offset: 19, color: 'rgb(169 139 255 / 75%)', width: 2.8 },
  { offset: 12, color: 'rgb(117 184 246 / 90%)', width: 3.4 },
  { offset: 5, color: '#4fd1e8', width: 4 },
];

export function createRunningMeteors(width: number, height: number, radius = 9) {
  const corner = radius - radius / Math.SQRT2;
  const right = width - corner;
  const bottom = height - corner;
  const arc = `A ${radius} ${radius} 0 0 1`;
  // 每段在相邻两角的圆弧中点交接，与节点矩形共用半径。
  const tracks = [
    `M ${corner} ${corner} ${arc} ${radius} 0 H ${width - radius} ${arc} ${right} ${corner}`,
    `M ${right} ${corner} ${arc} ${width} ${radius} V ${height - radius} ${arc} ${right} ${bottom}`,
    `M ${right} ${bottom} ${arc} ${width - radius} ${height} H ${radius} ${arc} ${corner} ${bottom}`,
    `M ${corner} ${bottom} ${arc} 0 ${height - radius} V ${radius} ${arc} ${corner} ${corner}`,
  ];
  const outline = svg('g', {
    class: 'nc-graph-running-meteors',
    'aria-hidden': true,
    'data-running-outline': '',
  });
  for (const d of tracks) {
    const track = svg('g', { class: 'nc-graph-meteor-track' });
    for (const { offset, color, width: strokeWidth } of METEOR_TRAIL) {
      const tail = svg('path', {
        class: 'nc-graph-meteor-tail',
        d,
        pathLength: 100,
        stroke: color,
        'stroke-width': strokeWidth,
      });
      tail.style.setProperty('--meteor-offset', offset + 'px');
      track.append(tail);
    }
    track.append(
      svg('path', { class: 'nc-graph-meteor-star', d, pathLength: 100, 'data-running-meteor': '' }),
    );
    outline.append(track);
  }
  return outline;
}
