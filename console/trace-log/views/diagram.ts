import {
  GraphCamera,
  MAX_TRACE_ZOOM,
  MIN_TRACE_ZOOM,
  type Camera,
} from '../../shared/graph/camera.js';
import { createGraphEdge } from '../../shared/graph/edge.js';
import {
  GraphPlayback,
  type PlaybackFrame,
  type PlaybackState,
} from '../../shared/graph/playback.js';
import { svg } from '../../shared/graph/svg.js';
import { button, el, type TraceView, type TraceViewContext } from './dom.js';
import { TraceDialog } from './details.js';
import {
  serviceRegion,
  TraceNodeCard,
  tracePlaybackSteps,
  type TraceGraph,
} from './graph-nodes.js';
import { buildTraceCallView, buildUniqueTraceCallGraph } from './traceLogPresentation.js';

const ZOOM_STEP = 1.25;
type Edge = TraceGraph['edges'][number];
interface EdgeView {
  element: SVGGElement;
  edge: Edge;
  state?: PlaybackState | 'pending';
}

export class TraceDiagram implements TraceView {
  private readonly context: TraceViewContext;
  private readonly excluded: Set<string>;
  private readonly root = el('section', 'nct-diagram nc-graph-theme');
  private readonly toolbar = el('div', 'nct-diagram-tools');
  private readonly viewport = el('div', 'nct-viewport');
  private readonly canvas = svg('svg', {
    width: '100%',
    height: '100%',
    'aria-label': '服务与方法调用关系',
  });
  private readonly world = svg('g', { 'data-trace-world': '' });
  private readonly empty = el('p', 'nct-no-calls', '没有符合筛选条件的调用');
  private readonly zoom = el('output', '', '100%');
  private readonly zoomOut = button('−', () =>
    this.camera.zoomFromCenter(this.camera.camera.zoom / ZOOM_STEP),
  );
  private readonly zoomIn = button('+', () =>
    this.camera.zoomFromCenter(Math.max(MIN_TRACE_ZOOM, this.camera.camera.zoom * ZOOM_STEP)),
  );
  private readonly filterToggle = button('过滤方法', () =>
    this.toggleFilter(Boolean(this.filter.hidden)),
  );
  private readonly filter = el('section', 'nct-filter');
  private readonly search = el('input');
  private readonly clear = button('清除过滤', () => {
    this.excluded.clear();
    this.draw();
  });
  private readonly methods = el('div', 'nct-methods');
  private readonly dialog: TraceDialog;
  private readonly camera: GraphCamera;
  private readonly playerHost = el('div', 'nct-playback');
  private readonly nodes = new Map<string, TraceNodeCard>();
  private readonly edges = new Map<string, EdgeView>();
  private readonly adjacent = new Map<string, Set<SVGGElement>>();
  private highlighted: ReadonlySet<SVGGElement> = new Set();
  private linked = new Set<SVGGElement>();
  private marked?: SVGGElement;
  private pressed?: SVGGElement;
  private readonly positions = new Map<string, { x: number; y: number }>();
  private player?: GraphPlayback;
  private graph!: TraceGraph;
  private methodList: ReturnType<typeof buildTraceCallView>['methods'] = [];
  private minimum: number;
  private selected?: string;
  private pointed?: string;
  private pinned?: string;
  private frame = 0;

  constructor(host: HTMLElement, context: TraceViewContext, excluded: Set<string>) {
    this.context = context;
    this.minimum = context.minimum;
    this.excluded = excluded;
    this.dialog = new TraceDialog(host, context.detail);
    this.root.setAttribute('aria-label', '调用树图');
    this.toolbar.setAttribute('role', 'group');
    this.toolbar.setAttribute('aria-label', '调用图工具');
    this.zoom.setAttribute('aria-label', '缩放比例');
    this.zoomOut.setAttribute('aria-label', '缩小');
    this.zoomIn.setAttribute('aria-label', '放大');
    this.toolbar.append(
      this.zoomOut,
      this.zoom,
      this.zoomIn,
      button('适应窗口', () => this.camera.fit()),
      button('实际大小', () => this.camera.zoomFromCenter(1)),
      this.filterToggle,
    );
    this.setupFilter();
    this.viewport.setAttribute('aria-label', '流程图视图');
    this.canvas.append(this.world);
    this.viewport.append(this.canvas);
    const stage = el('div', 'nct-stage');
    this.empty.setAttribute('role', 'status');
    stage.append(this.viewport, this.empty, this.filter);
    this.root.append(this.toolbar, this.playerHost, stage);
    host.append(this.root);
    this.camera = new GraphCamera({
      viewport: this.viewport,
      world: this.world,
      width: 1,
      height: 1,
      onChange: (camera) => this.updateZoom(camera),
    });
    this.draw();
  }

  setMinimum(minimum: number) {
    if (this.minimum === minimum) return;
    this.minimum = minimum;
    this.draw();
  }

  private updateZoom({ x, y, zoom }: Camera) {
    this.zoom.value = Math.round(zoom * 100) + '%';
    this.zoomIn.disabled = zoom >= MAX_TRACE_ZOOM;
    this.zoomOut.disabled = zoom <= MIN_TRACE_ZOOM;
    this.viewport.style.backgroundPosition = x + 'px ' + y + 'px';
    this.viewport.style.backgroundSize =
      Math.max(6, 20 * zoom) + 'px ' + Math.max(6, 20 * zoom) + 'px';
  }

  private setupFilter() {
    this.filter.hidden = true;
    this.filter.setAttribute('aria-label', '过滤方法');
    this.filterToggle.setAttribute('aria-expanded', 'false');
    this.search.type = 'search';
    this.search.placeholder = '搜索方法名';
    this.search.setAttribute('aria-label', '搜索方法');
    this.search.addEventListener('input', () => {
      cancelAnimationFrame(this.frame);
      this.frame = requestAnimationFrame(() => this.renderMethods());
    });
    const bar = el('div', 'nct-filter-bar');
    const close = button('关闭', () => this.toggleFilter(false));
    close.setAttribute('aria-label', '关闭方法过滤');
    bar.append(this.search, this.clear, close);
    this.filter.append(bar, el('p', '', '勾选可隐藏该方法的所有调用。'), this.methods);
    this.root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !this.filter.hidden) {
        event.preventDefault();
        this.toggleFilter(false);
      }
    });
  }

  private toggleFilter(open: boolean) {
    this.filter.hidden = !open;
    this.filterToggle.setAttribute('aria-expanded', String(open));
    if (open) {
      this.renderMethods();
      this.search.focus();
    } else {
      this.filterToggle.focus({ preventScroll: true });
    }
  }

  private renderMethods() {
    if (this.filter.hidden) return;
    const terms = this.search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const fragment = document.createDocumentFragment();
    this.clear.disabled = !this.excluded.size;
    for (const method of this.methodList) {
      const { name, count, visibleId } = method;
      if (!terms.every((term) => name.toLowerCase().includes(term))) continue;
      const row = el('div', 'nct-method');
      const label = el('label');
      const check = el('input');
      check.type = 'checkbox';
      check.checked = this.excluded.has(name);
      check.setAttribute('aria-label', '隐藏 ' + name);
      check.onchange = () => {
        if (check.checked) this.excluded.add(name);
        else this.excluded.delete(name);
        const scroll = this.methods.scrollTop;
        this.draw();
        this.methods.scrollTop = scroll;
        Array.from(this.methods.querySelectorAll('input'))
          .find((item) => item.getAttribute('aria-label') === '隐藏 ' + name)
          ?.focus({ preventScroll: true });
      };
      const description = el('span', '', name);
      description.append(el('small', '', count + ' 次调用'));
      label.append(check, description);
      const locate = button('定位', () => {
        if (!visibleId) return;
        this.player?.reset();
        this.toggleFilter(false);
        const visualId = this.graph.nodeByCall.get(visibleId) ?? visibleId;
        this.pinned = this.pointed = undefined;
        this.selected = visualId;
        this.highlight();
        this.centerOn(visualId, false);
        this.viewport.focus({ preventScroll: true });
      });
      locate.disabled = !visibleId;
      locate.setAttribute('aria-label', '定位 ' + name);
      row.append(label, locate);
      fragment.append(row);
    }
    if (!fragment.childElementCount) fragment.append(el('p', '', '没有匹配的方法。'));
    this.methods.replaceChildren(fragment);
  }

  private centerOn(id: string, preserveZoom: boolean) {
    const center = this.positions.get(id);
    if (center) this.camera.centerOn(center.x, center.y, { behavior: 'smooth', preserveZoom });
  }

  private openNode = (id: string) => {
    const calls = this.graph.callsByNode.get(id);
    if (!calls?.length) return;
    this.player?.pause();
    const active = this.player?.activeStep;
    this.pinned = this.pointed = undefined;
    this.selected = id;
    this.highlight();
    this.dialog.open(calls, this.graph.numbers, active?.visualId === id ? active.id : undefined);
  };

  private toggleEdge = (id: string) => {
    this.pinned = this.pinned === id ? undefined : id;
    this.highlight();
  };

  private pointEdge = (id?: string) => {
    this.pointed = id;
    this.highlight();
  };

  private highlight() {
    const step = this.player?.activeStep;
    const activeId = step ? undefined : (this.pointed ?? this.pinned);
    const active = activeId ? this.edges.get(activeId)?.edge : undefined;
    const selected = active ? undefined : (step?.visualId ?? this.selected);
    const marked = selected ? this.nodes.get(selected)?.element : undefined;
    const pressed = this.pinned ? this.edges.get(this.pinned)?.element : undefined;
    if (this.marked !== marked) {
      if (this.marked) this.marked.dataset.selected = 'false';
      if (marked) marked.dataset.selected = 'true';
      this.marked = marked;
    }
    if (this.pressed !== pressed) {
      this.pressed?.setAttribute('aria-pressed', 'false');
      pressed?.setAttribute('aria-pressed', 'true');
      this.pressed = pressed;
    }
    // 鼠标移动和逐步回放只触碰前后两次命中的节点和连线。
    const linked = new Set<SVGGElement>();
    if (active) {
      linked.add(this.nodes.get(active.parentId)!.element);
      linked.add(this.nodes.get(active.targetId ?? active.id)!.element);
    }
    for (const node of this.linked) if (!linked.has(node)) node.dataset.edgeLinked = 'false';
    for (const node of linked) if (!this.linked.has(node)) node.dataset.edgeLinked = 'true';
    this.linked = linked;

    const edgeId = step?.edgeId ?? activeId;
    const highlighted = edgeId
      ? new Set([this.edges.get(edgeId)!.element])
      : ((!step && selected ? this.adjacent.get(selected) : undefined) ?? new Set<SVGGElement>());
    for (const edge of this.highlighted)
      if (!highlighted.has(edge)) edge.dataset.highlight = 'false';
    for (const edge of highlighted)
      if (!this.highlighted.has(edge)) edge.dataset.highlight = 'true';
    this.highlighted = highlighted;
  }

  private updatePlayback(frame: PlaybackFrame) {
    const paused = Boolean(frame.activeStep && !frame.playing);
    if (this.root.dataset.playbackPaused !== String(paused)) {
      this.root.dataset.playbackPaused = String(paused);
      if (paused) this.canvas.pauseAnimations?.();
      else this.canvas.unpauseAnimations?.();
    }
    for (const [id, card] of this.nodes) {
      card.update(frame.activeStep ? (frame.nodeStates.get(id) ?? 'pending') : undefined);
    }
    for (const [id, edge] of this.edges) {
      const state = frame.activeStep ? (frame.edgeStates.get(id) ?? 'pending') : undefined;
      if (edge.state === state) continue;
      edge.state = state;
      if (state) edge.element.dataset.playbackState = state;
      else delete edge.element.dataset.playbackState;
    }
    this.highlight();
  }

  private draw() {
    this.player?.destroy();
    this.pinned = this.pointed = undefined;
    this.canvas.unpauseAnimations?.();
    this.root.dataset.playbackPaused = 'false';
    const view = buildTraceCallView(
      this.context.roots,
      this.excluded,
      this.minimum,
      this.context.numbers,
    );
    const graph = buildUniqueTraceCallGraph(view);
    this.graph = graph;
    this.methodList = view.methods;
    this.filterToggle.hidden = !view.methods.length;
    this.filterToggle.textContent = this.excluded.size
      ? '过滤方法（' + this.excluded.size + '）'
      : '过滤方法';
    this.renderMethods();
    this.empty.hidden = Boolean(graph.nodes.length);
    this.nodes.clear();
    this.edges.clear();
    this.adjacent.clear();
    this.positions.clear();
    const fragment = document.createDocumentFragment();
    graph.groups.forEach((region, index) => fragment.append(serviceRegion(region, index)));
    const crossEdges = document.createDocumentFragment();
    for (const edge of graph.edges) {
      const label =
        '#' + view.numbers.get(edge.parentId) + ' → #' + view.numbers.get(edge.targetId ?? edge.id);
      const element = createGraphEdge(
        edge,
        edge.kind === 'inside'
          ? { label, onToggle: this.toggleEdge, onPoint: this.pointEdge }
          : { label },
      );
      this.edges.set(edge.id, { element, edge });
      for (const id of [edge.parentId, edge.targetId ?? edge.id]) {
        const links = this.adjacent.get(id) ?? new Set<SVGGElement>();
        links.add(element);
        this.adjacent.set(id, links);
      }
      (edge.kind === 'inside' ? fragment : crossEdges).append(element);
    }
    for (const position of graph.nodes) {
      const card = new TraceNodeCard(position, graph, this.openNode);
      const { node, x, y, width, height } = position;
      this.nodes.set(node.id, card);
      this.positions.set(node.id, { x: x + width / 2, y: y + height / 2 });
      fragment.append(card.element);
    }
    fragment.append(crossEdges);
    this.world.replaceChildren(fragment);
    this.player = new GraphPlayback({
      steps: tracePlaybackSteps(graph),
      onFrame: (frame) => this.updatePlayback(frame),
      onLocate: (step) => this.centerOn(step.visualId, true),
    });
    this.playerHost.replaceChildren(this.player.element);
    this.camera.updateLayout({
      width: graph.width,
      height: graph.height,
      entry: this.positions.values().next().value,
    });
    this.highlight();
  }

  destroy() {
    this.dialog.destroy();
    this.player?.destroy();
    this.camera.destroy();
    cancelAnimationFrame(this.frame);
    this.root.remove();
  }
}
