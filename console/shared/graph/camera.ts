import { GraphEdgeMotion } from './edge.js';

type Point = { x: number; y: number };
type Contact = { start: Point; point: Point };
export type Camera = Point & { zoom: number };
/** 手动视角以入口相对视口中心的偏移保存，切回请求时布局可能已发生变化。 */
export type CameraView = { mode: 'initial' | 'fit' } | ({ mode: 'manual' } & Camera);
export interface GraphLayout {
  width: number;
  height: number;
  entry?: Point;
  /** 仅影响初次定位；手动缩放和「适应窗口」不受限制。 */
  initialZoom?: { min: number; max: number };
}
export interface GraphCameraOptions extends GraphLayout {
  viewport: HTMLElement;
  world: SVGGElement;
  onChange?: (camera: Camera) => void;
}

export const MIN_TRACE_ZOOM = 0.25;
export const MAX_TRACE_ZOOM = 2;
const DRAG_THRESHOLD = 5;
const LOCATE_DURATION_MS = 360;
const KEY_PAN = 48;
const KEY_ZOOM = 1.25;

function frameAxis(available: number, extent: number, anchor: number, zoom: number) {
  const space = available - extent * zoom;
  if (space >= 0) return space / 2;
  return Math.max(space, Math.min(0, available / 2 - anchor * zoom));
}

function distance(first: Point, second: Point) {
  return Math.hypot(second.x - first.x, second.y - first.y);
}

function midpoint(first: Point, second: Point) {
  return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
}

/** 将原图上的同一点从旧触点移到新触点，支持同时移动和缩放。 */
export function scaleCamera(camera: Camera, desired: number, from: Point, to: Point): Camera {
  // 适应窗口有时会小于手动最小倍数，首次缩放时继续从当前倍数开始。
  const zoom = Math.max(Math.min(camera.zoom, MIN_TRACE_ZOOM), Math.min(MAX_TRACE_ZOOM, desired));
  const factor = zoom / camera.zoom;
  return { zoom, x: to.x - (from.x - camera.x) * factor, y: to.y - (from.y - camera.y) * factor };
}

export class GraphCamera {
  private current: Camera = { x: 0, y: 0, zoom: 1 };
  private layout: GraphLayout;
  private readonly contacts = new Map<number, Contact>();
  private readonly events = new AbortController();
  private readonly resize?: ResizeObserver;
  private readonly edges: GraphEdgeMotion;
  private readonly world: SVGGElement;
  private readonly onChange?: GraphCameraOptions['onChange'];
  readonly viewport: HTMLElement;
  private framing: CameraView['mode'] = 'initial';
  private motionFrame?: number;
  private suppress = false;
  private panning = false;

  constructor(options: GraphCameraOptions) {
    const { viewport, world, onChange, width, height, entry } = options;
    this.viewport = viewport;
    this.world = world;
    this.layout = { width, height, entry, initialZoom: options.initialZoom };
    this.onChange = onChange;
    this.edges = new GraphEdgeMotion(world);
    viewport.classList.add('nc-graph-viewport');
    if (!viewport.hasAttribute('tabindex')) viewport.tabIndex = 0;
    const { signal } = this.events;
    viewport.addEventListener('wheel', this.wheel, { passive: false, signal });
    viewport.addEventListener('keydown', this.keyDown, { signal });
    viewport.addEventListener('pointerdown', this.pointerDown, { signal });
    viewport.addEventListener('pointermove', this.pointerMove, { signal });
    viewport.addEventListener('pointerup', this.pointerEnd, { signal });
    viewport.addEventListener('pointercancel', this.pointerEnd, { signal });
    viewport.addEventListener('lostpointercapture', this.pointerEnd, { signal });
    viewport.addEventListener(
      'pointerleave',
      (event) => {
        if (!this.panning) this.pointerEnd(event);
      },
      { signal },
    );
    viewport.addEventListener(
      'click',
      (event) => {
        if (this.suppress && event.detail > 0) {
          event.stopPropagation();
          event.preventDefault();
        }
      },
      { capture: true, signal },
    );

    let lastWidth = viewport.clientWidth;
    let lastHeight = viewport.clientHeight;
    const measure = () => {
      const dx = viewport.clientWidth - lastWidth;
      const dy = viewport.clientHeight - lastHeight;
      lastWidth = viewport.clientWidth;
      lastHeight = viewport.clientHeight;
      if ((!dx && !dy) || !lastWidth || !lastHeight) return;
      if (this.framing !== 'manual') this.frame();
      else this.panBy(dx / 2, dy / 2);
    };
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure, { signal });
    } else {
      this.resize = new ResizeObserver(measure);
      this.resize.observe(viewport);
    }
    this.frame();
  }

  get camera() {
    return this.current;
  }
  get suppressClick() {
    return this.suppress;
  }
  get dragging() {
    return this.panning;
  }

  capture(): CameraView {
    if (this.framing !== 'manual') return { mode: this.framing };
    const { x, y, zoom } = this.current;
    const entry = this.layout.entry;
    return {
      mode: 'manual',
      x: x + (entry?.x ?? 0) * zoom - this.viewport.clientWidth / 2,
      y: y + (entry?.y ?? 0) * zoom - this.viewport.clientHeight / 2,
      zoom,
    };
  }

  restore(view: CameraView = { mode: 'initial' }) {
    this.stopMotion();
    this.releaseContacts();
    this.framing = view.mode;
    if (view.mode !== 'manual') return this.frame();
    const entry = this.layout.entry;
    this.apply({
      x: this.viewport.clientWidth / 2 + view.x - (entry?.x ?? 0) * view.zoom,
      y: this.viewport.clientHeight / 2 + view.y - (entry?.y ?? 0) * view.zoom,
      zoom: view.zoom,
    });
  }

  /** 手动操作后更新布局时保持入口在视口内的相对位置。 */
  updateLayout(layout: GraphLayout) {
    const prior = this.layout;
    this.layout = layout;
    this.edges.sync();
    if (this.framing !== 'manual') this.frame();
    else if (prior.entry && layout.entry) {
      const dx = prior.entry.x - layout.entry.x;
      const dy = prior.entry.y - layout.entry.y;
      if (dx || dy) this.panBy(dx * this.current.zoom, dy * this.current.zoom);
    }
  }

  private apply(next: Camera) {
    this.current = next;
    this.world.setAttribute('transform', `translate(${next.x} ${next.y}) scale(${next.zoom})`);
    this.onChange?.(next);
  }

  private stopMotion() {
    if (this.motionFrame === undefined) return;
    window.cancelAnimationFrame(this.motionFrame);
    this.motionFrame = undefined;
  }

  private frame() {
    this.stopMotion();
    const { clientWidth, clientHeight } = this.viewport;
    const { width, height, entry } = this.layout;
    if (!clientWidth || !clientHeight) return;
    if (!entry && this.framing === 'initial') {
      this.apply({ x: (clientWidth - width) / 2, y: 0, zoom: 1 });
      return;
    }
    const fitZoom = Math.min(clientWidth / Math.max(1, width), clientHeight / Math.max(1, height));
    const { min, max } = this.layout.initialZoom ?? { min: 0.75, max: 1 };
    const zoom =
      this.framing === 'fit' ? Math.min(1, fitZoom) : Math.max(min, Math.min(max, fitZoom));
    this.apply({
      x: frameAxis(clientWidth, width, entry?.x ?? width / 2, zoom),
      y: frameAxis(clientHeight, height, entry?.y ?? height / 2, zoom),
      zoom,
    });
  }

  fit = () => {
    this.framing = 'fit';
    this.frame();
  };

  zoomFromCenter(value: number) {
    const center = { x: this.viewport.clientWidth / 2, y: this.viewport.clientHeight / 2 };
    this.scale(value, center, center);
  }

  private scale(value: number, from: Point, to: Point) {
    this.stopMotion();
    this.framing = 'manual';
    this.apply(scaleCamera(this.current, value, from, to));
  }

  panBy(dx: number, dy: number) {
    this.stopMotion();
    this.framing = 'manual';
    const { x, y, zoom } = this.current;
    this.apply({ x: x + dx, y: y + dy, zoom });
  }

  centerOn(
    x: number,
    y: number,
    options: { behavior?: 'instant' | 'smooth'; preserveZoom?: boolean } = {},
  ) {
    this.stopMotion();
    this.framing = 'manual';
    const from = this.current;
    const zoom = !options.preserveZoom && from.zoom < 0.85 ? 1 : from.zoom;
    const target = {
      x: this.viewport.clientWidth / 2 - x * zoom,
      y: this.viewport.clientHeight / 2 - y * zoom,
      zoom,
    };
    if (
      options.behavior !== 'smooth' ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      this.apply(target);
      return;
    }
    if (from.x === target.x && from.y === target.y && from.zoom === target.zoom) return;
    const startedAt = performance.now();
    const step = (now: number) => {
      const progress = Math.max(0, Math.min(1, (now - startedAt) / LOCATE_DURATION_MS));
      const eased = progress * progress * (3 - 2 * progress);
      this.apply({
        x: from.x + (target.x - from.x) * eased,
        y: from.y + (target.y - from.y) * eased,
        zoom: from.zoom + (target.zoom - from.zoom) * eased,
      });
      this.motionFrame = progress < 1 ? window.requestAnimationFrame(step) : undefined;
    };
    this.motionFrame = window.requestAnimationFrame(step);
  }

  private localPoint(event: MouseEvent) {
    const rect = this.viewport.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  private wheel = (event: WheelEvent) => {
    event.preventDefault();
    const anchor = this.localPoint(event);
    const units =
      event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewport.clientHeight : 1;
    this.scale(this.current.zoom * Math.exp(-event.deltaY * units * 0.002), anchor, anchor);
  };

  private keyDown = (event: KeyboardEvent) => {
    if (event.target !== this.viewport || event.altKey || event.metaKey || event.ctrlKey) return;
    switch (event.key) {
      case 'ArrowLeft':
        this.panBy(KEY_PAN, 0);
        break;
      case 'ArrowRight':
        this.panBy(-KEY_PAN, 0);
        break;
      case 'ArrowUp':
        this.panBy(0, KEY_PAN);
        break;
      case 'ArrowDown':
        this.panBy(0, -KEY_PAN);
        break;
      case '+':
      case '=':
        this.zoomFromCenter(this.current.zoom * KEY_ZOOM);
        break;
      case '-':
        this.zoomFromCenter(this.current.zoom / KEY_ZOOM);
        break;
      case '0':
        this.fit();
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  private beginDrag() {
    this.framing = 'manual';
    this.panning = true;
    this.suppress = true;
    this.viewport.dataset.panning = 'true';
    for (const id of this.contacts.keys()) this.viewport.setPointerCapture?.(id);
  }

  private pointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || this.contacts.size >= 2) return;
    this.stopMotion();
    const point = this.localPoint(event);
    if (!this.contacts.size) this.suppress = false;
    this.contacts.set(event.pointerId, { start: point, point });
    if (this.contacts.size === 2) this.beginDrag();
  };

  private pointerMove = (event: PointerEvent) => {
    const contact = this.contacts.get(event.pointerId);
    if (!contact) return;
    const point = this.localPoint(event);
    const previousPoint = contact.point;
    contact.point = point;
    const other = [...this.contacts.values()].find((item) => item !== contact);
    if (other) {
      const factor =
        distance(point, other.point) / Math.max(1, distance(previousPoint, other.point));
      this.scale(
        this.current.zoom * factor,
        midpoint(previousPoint, other.point),
        midpoint(point, other.point),
      );
    } else if (this.panning) {
      this.panBy(point.x - previousPoint.x, point.y - previousPoint.y);
    } else if (distance(point, contact.start) >= DRAG_THRESHOLD) {
      this.beginDrag();
      this.panBy(point.x - contact.start.x, point.y - contact.start.y);
    }
  };

  private pointerEnd = (event: PointerEvent) => {
    if (event.type === 'lostpointercapture' && event.target !== this.viewport) return;
    if (!this.contacts.delete(event.pointerId) || this.contacts.size) return;
    this.panning = false;
    delete this.viewport.dataset.panning;
  };

  private releaseContacts() {
    // 在自动跟随时，请求可能恰好在按下与松开之间切换。
    if (this.contacts.size) this.suppress = true;
    for (const id of this.contacts.keys()) {
      if (this.viewport.hasPointerCapture?.(id)) this.viewport.releasePointerCapture(id);
    }
    this.contacts.clear();
    this.panning = false;
    delete this.viewport.dataset.panning;
  }

  destroy() {
    this.events.abort();
    this.stopMotion();
    this.edges.destroy();
    this.resize?.disconnect();
    this.releaseContacts();
    this.viewport.classList.remove('nc-graph-viewport');
  }
}
