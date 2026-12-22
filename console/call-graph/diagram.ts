import { GraphCamera, MAX_TRACE_ZOOM, MIN_TRACE_ZOOM } from '../shared/graph/camera.js';
import { svg } from '../shared/graph/svg.js';
import { buildCallBranches, expandPathToMethod, httpEntryId } from './apiCallBranches.js';
import { type RecordedRequest, type Recording } from './apiCallTrace.js';
import { MethodDetails } from './details.js';
import { button, element, toggle, updateText } from './elements.js';
import { MethodFilter } from './filter.js';
import { entry, layoutView, MethodModel, sameTopology, type DiagramView } from './model.js';
import { MethodScene } from './scene.js';
import type { MethodGraph, ProjectRoute } from './types.js';

let nextDiagramId = 0;
const zoomStep = 1.25;

export class MethodDiagram {
  private readonly route: ProjectRoute;
  private readonly model: MethodModel;
  private readonly world = svg('g');
  private readonly diagram = element('section', 'nc-graph-theme cg-diagram');
  private readonly viewport = element('div', 'cg-viewport');
  private readonly empty = element('p', 'cg-empty');
  private readonly filterButton = button('过滤方法', () => this.toggleFilter());
  private readonly expandedButton = button('展开全部', () => {
    this.collapsed.clear();
    this.refresh(true);
  });
  private readonly extra = toggle('显示探针补充的方法', false, (checked) => {
    this.model.showExtras = checked;
    this.refresh();
  });
  private readonly hidden = element('span', 'cg-note');
  private readonly orderHint = element('span', 'cg-note', '# 表示本次请求的进入顺序');
  private readonly details: MethodDetails;
  private readonly filter: MethodFilter;
  private readonly resize: ResizeObserver;
  private readonly pattern = svg('pattern', {
    id: 'cg-grid-' + ++nextDiagramId,
    width: 20,
    height: 20,
    patternUnits: 'userSpaceOnUse',
  });
  private camera?: GraphCamera;
  private view?: DiagramView;
  private scene?: MethodScene;
  private compactWidth?: number;
  private collapsed = new Set<string>();
  private request?: RecordedRequest;
  private interrupted = false;
  private selected?: string;
  private selectedEdge?: string;
  private consumedReturns?: Recording['liveReturns'];

  constructor(host: HTMLElement, route: ProjectRoute, graph: MethodGraph) {
    this.route = route;
    this.model = new MethodModel(graph);
    this.details = new MethodDetails(route, () => this.closeDetails());
    this.filter = new MethodFilter(this.model, {
      apply: () => this.refresh(),
      locate: (id) => this.locate(id),
      close: () => this.toggleFilter(false),
    });
    const toolbar = element('div', 'cg-tools cg-toolbar');
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', '调用图工具');
    const zoomOut = button(
      '−',
      () => this.camera?.zoomFromCenter(this.camera.camera.zoom / zoomStep),
      '缩小',
    );
    const zoom = element('output', '', '100%');
    zoom.setAttribute('aria-label', '缩放比例');
    const zoomIn = button(
      '+',
      () =>
        this.camera?.zoomFromCenter(Math.max(MIN_TRACE_ZOOM, this.camera.camera.zoom * zoomStep)),
      '放大',
    );
    this.filter.panel.id = 'cg-filters-' + nextDiagramId;
    this.filterButton.setAttribute('aria-controls', this.filter.panel.id);
    this.filterButton.setAttribute('aria-expanded', 'false');
    toolbar.append(
      zoomOut,
      zoom,
      zoomIn,
      button('适应窗口', () => this.camera?.fit()),
      this.filterButton,
      this.orderHint,
      this.hidden,
      this.expandedButton,
      this.extra.control,
    );

    const stage = element('div', 'cg-stage');
    this.viewport.setAttribute('aria-label', '流程图视图');
    const chart = svg('svg', { width: '100%', height: '100%', 'aria-label': '方法调用流程图' });
    this.pattern.append(svg('circle', { cx: 1, cy: 1, r: 1, fill: 'var(--wf-border)' }));
    const defs = svg('defs');
    const marker = svg('marker', {
      id: 'cg-arrow-' + nextDiagramId,
      viewBox: '0 0 8 8',
      refX: 7,
      refY: 4,
      markerWidth: 5,
      markerHeight: 5,
      orient: 'auto',
    });
    marker.append(svg('path', { d: 'M0 0 L8 4 L0 8Z', fill: 'context-stroke' }));
    this.world.style.setProperty('--cg-arrow', 'url(#' + marker.id + ')');
    defs.append(this.pattern, marker);
    const background = svg('rect', {
      width: '100%',
      height: '100%',
      fill: 'url(#' + this.pattern.id + ')',
    });
    background.addEventListener('click', () => {
      this.selectedEdge = undefined;
      this.scene?.highlight(this.selected);
    });
    chart.append(defs, background, this.world);
    this.viewport.append(chart);
    stage.append(this.viewport, this.empty, this.filter.panel, this.details.panel);
    this.diagram.append(toolbar, stage);
    this.diagram.setAttribute('aria-label', '接口方法调用关系');
    this.diagram.onkeydown = (event) => {
      if (event.key !== 'Escape') return;
      if (!this.filter.panel.hidden) this.toggleFilter(false);
      else if (this.selectedEdge) this.selectEdge(this.selectedEdge);
      else if (this.selected) this.closeDetails();
      else return;
      event.stopPropagation();
      event.preventDefault();
    };
    host.replaceChildren(this.diagram);
    this.measure();
    this.refresh(true);
    this.camera = new GraphCamera({
      viewport: this.viewport,
      world: this.world,
      ...this.cameraLayout(),
      onChange: (camera) => {
        updateText(zoom, Math.round(camera.zoom * 100) + '%');
        zoomOut.disabled = camera.zoom <= MIN_TRACE_ZOOM;
        zoomIn.disabled = camera.zoom >= MAX_TRACE_ZOOM;
        this.pattern.setAttribute(
          'patternTransform',
          `translate(${camera.x} ${camera.y}) scale(${camera.zoom})`,
        );
      },
    });
    this.resize = new ResizeObserver(() => {
      const old = this.compactWidth;
      this.measure();
      if (this.compactWidth !== old) this.refresh(true);
    });
    this.resize.observe(stage);
  }

  private measure() {
    const width = this.viewport.clientWidth;
    this.compactWidth = width > 0 && width <= 600 ? width : undefined;
  }

  private cameraLayout() {
    const { width, height, positions, cardWidth, cardHeight } = this.scene!.layout;
    const at = positions.get(httpEntryId)!;
    return { width, height, entry: { x: at.x + cardWidth / 2, y: at.y + cardHeight / 2 } };
  }

  update(
    request: RecordedRequest | undefined,
    interrupted: boolean,
    live?: Recording['liveReturns'],
  ) {
    if (request === this.request && interrupted === this.interrupted) return;
    if (this.request?.requestId !== request?.requestId && this.selectedEdge) {
      this.selectedEdge = undefined;
      this.scene?.highlight(this.selected);
    }
    this.request = request;
    this.interrupted = interrupted;
    this.refresh(false, live === this.consumedReturns ? undefined : live);
    if (live) this.consumedReturns = live;
  }

  private refresh(force = false, live?: Recording['liveReturns']) {
    const next = this.model.project(this.request, this.interrupted);
    const changed = !this.view || !sameTopology(this.view.topology, next.topology);
    this.view = next;
    if (force || changed || !this.scene) {
      this.scene = new MethodScene(
        this.world,
        layoutView(next, this.collapsed, this.compactWidth),
        this.route,
        this.collapsed,
        {
          selectNode: (id) => this.selectNode(id),
          toggleBranch: (id) => this.toggleBranch(id),
          selectEdge: (key) => this.selectEdge(key),
        },
      );
      if (this.selected && !this.scene.layout.positions.has(this.selected)) {
        this.selected = undefined;
        this.details.hide();
      }
      this.camera?.updateLayout(this.cameraLayout());
      this.scene.highlight(this.selected, this.selectedEdge);
    }
    this.scene.update(next, this.model.known, this.request, this.interrupted, live);
    this.empty.hidden = next.topology.nodes.length > 0;
    if (!this.empty.hidden)
      this.empty.textContent = next.filteredCount
        ? '当前方法已全部过滤，可在「过滤方法」中恢复。'
        : '未发现具名方法，运行探针可补充实际调用。';
    updateText(
      this.filterButton,
      '过滤方法' + (next.filteredCount ? '（' + next.filteredCount + '）' : ''),
    );
    this.orderHint.hidden = !this.request?.calls.size;
    this.extra.control.hidden = !next.extras;
    updateText(this.extra.caption, '显示探针补充的方法（' + next.extras + '）');
    this.hidden.hidden = this.expandedButton.hidden = !this.collapsed.size;
    updateText(
      this.hidden,
      '已收起 ' +
        this.collapsed.size +
        ' 处分支 · 隐藏 ' +
        this.scene.branches.hiddenCount +
        ' 个方法',
    );
    this.filter.update(next, Boolean(this.request));
    this.showDetails();
  }

  private toggleFilter(open = this.filter.panel.hidden) {
    this.filterButton.setAttribute('aria-expanded', String(open));
    if (open && this.view) {
      this.selectedEdge = undefined;
      this.scene?.highlight(this.selected);
      this.details.panel.hidden = true;
      this.filter.open(this.view, Boolean(this.request));
    } else {
      this.filter.panel.hidden = true;
      this.showDetails();
      this.filterButton.focus({ preventScroll: true });
    }
  }

  private toggleBranch(id: string) {
    if (this.collapsed.has(id)) this.collapsed.delete(id);
    else this.collapsed.add(id);
    this.selectedEdge = undefined;
    this.refresh(true);
  }

  private locate(id: string) {
    if (!this.view || !this.scene) return;
    if (!this.scene.layout.positions.has(id)) {
      const all = buildCallBranches(this.view.topology, entry, new Set());
      this.collapsed = expandPathToMethod(all, this.collapsed, id);
      this.refresh(true);
    }
    const { positions, cardWidth, cardHeight } = this.scene.layout;
    const position = positions.get(id);
    if (!position) return;
    this.camera?.centerOn(position.x + cardWidth / 2, position.y + cardHeight / 2, {
      behavior: 'smooth',
      preserveZoom: true,
    });
    this.selectNode(id);
    this.viewport.focus({ preventScroll: true });
  }

  private selectEdge(key: string) {
    if (!this.filter.panel.hidden) this.toggleFilter(false);
    this.selected = undefined;
    this.selectedEdge = key === this.selectedEdge ? undefined : key;
    this.scene?.highlight(undefined, this.selectedEdge);
    this.details.hide();
  }

  private selectNode(id: string) {
    if (!this.filter.panel.hidden) this.toggleFilter(false);
    this.selected = id;
    this.selectedEdge = undefined;
    this.scene?.highlight(id);
    this.showDetails();
  }

  private showDetails() {
    if (!this.filter.panel.hidden) return;
    const node = this.selected ? this.scene?.layout.positions.get(this.selected)?.node : undefined;
    if (node && this.view)
      this.details.show(
        node,
        this.request,
        this.view.observed.byNode.get(node.id) ?? [],
        this.interrupted,
      );
    else if (!this.details.panel.hidden) this.details.hide();
  }

  private closeDetails() {
    this.selected = undefined;
    this.scene?.highlight();
    this.details.hide();
    this.viewport.focus({ preventScroll: true });
  }

  destroy() {
    this.resize.disconnect();
    this.camera?.destroy();
    this.diagram.remove();
  }
}
