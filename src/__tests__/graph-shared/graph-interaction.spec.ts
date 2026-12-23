// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Point = { x: number; y: number };
type Camera = Point & { zoom: number };
type Layout = { width: number; height: number; entry?: Point };

const graphModule = '../../../console/shared/graph/';

async function scene() {
  const { GraphCamera } = await vi.importActual<{
    GraphCamera: new (options: Layout & { viewport: HTMLElement; world: SVGGElement }) => {
      camera: Camera;
      centerOn(x: number, y: number, options?: { behavior: 'smooth' }): void;
      updateLayout(layout: Layout): void;
      capture(): object;
      restore(view?: object): void;
      fit(): void;
      destroy(): void;
    };
  }>(graphModule + 'camera.ts');
  const viewport = document.createElement('div');
  Object.defineProperties(viewport, {
    clientWidth: { value: 400 },
    clientHeight: { value: 300 },
  });
  viewport.setPointerCapture = vi.fn();
  const world = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  viewport.append(world);
  document.body.append(viewport);
  const controls = new GraphCamera({ viewport, world, width: 200, height: 160 });
  return { viewport, world, controls };
}

function pointer(view: Element, type: string, pointerId: number, clientX = 0, clientY = 0) {
  view.dispatchEvent(
    new PointerEvent(type, { pointerId, clientX, clientY, bubbles: true, button: 0 }),
  );
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.stubGlobal('IntersectionObserver', undefined);
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('共享画布', () => {
  it('请求间恢复手动视角时抵消入口重排的偏移，适应窗口则按最新布局重新计算', async () => {
    const { controls } = await scene();
    controls.updateLayout({ width: 600, height: 400, entry: { x: 100, y: 50 } });
    controls.centerOn(120, 80);
    const manual = controls.capture();
    const previous = controls.camera;
    controls.fit();
    const fitted = controls.capture();
    controls.updateLayout({ width: 800, height: 600, entry: { x: 250, y: 150 } });
    controls.restore(manual);
    expect(controls.camera).toEqual({ x: previous.x - 150, y: previous.y - 100, zoom: 1 });
    controls.restore(fitted);
    expect(controls.camera).toEqual({ x: 0, y: 0, zoom: 0.5 });
    controls.restore();
    expect(controls.camera.zoom).toBe(0.75);
    controls.destroy();
  });

  it('滚轮保留鼠标对应的画布坐标，适应窗口和键盘平移可独立使用', async () => {
    const { viewport, world, controls } = await scene();
    const initial = controls.camera;
    const wheel = new WheelEvent('wheel', {
      clientX: 180,
      clientY: 80,
      deltaY: -130,
      cancelable: true,
    });
    viewport.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    const camera = controls.camera;
    expect(camera.zoom).toBeGreaterThan(1);
    expect((180 - camera.x) / camera.zoom).toBeCloseTo(180 - initial.x);
    expect((80 - camera.y) / camera.zoom).toBeCloseTo(80 - initial.y);
    controls.updateLayout({ width: 800, height: 400, entry: { x: 100, y: 100 } });
    controls.fit();
    expect(controls.camera).toEqual({ x: 0, y: 50, zoom: 0.5 });
    viewport.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    expect(controls.camera.x).toBeGreaterThan(0);
    expect(world.getAttribute('transform')).toContain('scale(0.5)');
    const last = controls.camera;
    controls.destroy();
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -140 }));
    expect(controls.camera).toBe(last);
  });
  it('自动切换请求会结束旧手势，旧指针的松开不能误选新请求的节点', async () => {
    const { controls, viewport, world } = await scene();
    const click = vi.fn();
    world.addEventListener('click', click);
    pointer(world, 'pointerdown', 1, 100, 60);
    pointer(viewport, 'pointermove', 1, 150, 80);
    controls.restore();
    const camera = controls.camera;
    pointer(viewport, 'pointermove', 1, 180, 90);
    pointer(viewport, 'pointerup', 1);
    world.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(click).not.toHaveBeenCalled();
    expect(controls.camera).toBe(camera);
    expect(viewport.dataset.panning).toBeUndefined();
    controls.destroy();
  });

  it('双指缩放接续单指拖拽，拦截松手误点并允许下一次点击', async () => {
    const { viewport, world, controls } = await scene();
    const click = vi.fn();
    world.addEventListener('click', click);
    pointer(world, 'pointerdown', 1, 100, 60);
    pointer(world, 'pointerdown', 2, 200, 60);
    pointer(viewport, 'pointermove', 2, 250, 60);
    expect(controls.camera).toEqual({ x: 100, y: -30, zoom: 1.5 });
    pointer(viewport, 'pointerup', 2);
    pointer(viewport, 'pointermove', 1, 115, 75);
    expect(controls.camera).toEqual({ x: 115, y: -15, zoom: 1.5 });
    pointer(viewport, 'pointerup', 1);
    world.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(click).not.toHaveBeenCalled();
    pointer(world, 'pointerdown', 3, 100, 60);
    pointer(world, 'pointerup', 3);
    world.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(click).toHaveBeenCalledOnce();
    expect(viewport.dataset.panning).toBeUndefined();
    controls.destroy();
  });
  it('定位时可用滚轮打断平移，减少动效时立即定位', async () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal('matchMedia', () => media);
    const callback = vi.fn<(fn: FrameRequestCallback) => number>().mockReturnValue(1);
    const cancel = vi.fn();
    vi.stubGlobal('requestAnimationFrame', callback);
    vi.stubGlobal('cancelAnimationFrame', cancel);
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    const { viewport, controls } = await scene();
    controls.centerOn(320, 210, { behavior: 'smooth' });
    callback.mock.calls[0][0](1180);
    expect(controls.camera).toEqual({ x: -10, y: -30, zoom: 1 });
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: 40 }));
    expect(cancel).toHaveBeenCalledWith(1);
    media.matches = true;
    controls.fit();
    controls.centerOn(320, 210, { behavior: 'smooth' });
    expect(controls.camera).toEqual({ x: -120, y: -60, zoom: 1 });
    controls.destroy();
  });
});

describe('共享连线', () => {
  async function line(width: number) {
    const { createGraphEdge } = await vi.importActual<{
      createGraphEdge(
        edge: {
          id: string;
          parentId: string;
          from: Point;
          to: Point;
          path: string;
          viaHidden: number;
        },
        options: { label: string; onToggle: () => void },
      ): SVGGElement;
    }>(graphModule + 'edge.ts');
    const { world, controls } = await scene();
    const toggle = vi.fn();
    const group = createGraphEdge(
      {
        id: 'target',
        parentId: 'source',
        from: { x: 0, y: 0 },
        to: { x: width, y: 0 },
        path: 'M 0 0 L ' + width + ' 0',
        viaHidden: 2,
      },
      { label: '<text>→下游', onToggle: toggle },
    );
    world.append(group);
    controls.updateLayout({ width: width + 40, height: 160 });
    return { group, toggle, controls };
  }

  it.each([
    [34, 1],
    [200, 2],
    [500, 3],
  ])('为跨度 %i 的可见连线渲染 %i 个光点，回放状态变化时保留轨道', async (width, count) => {
    const { group, controls, toggle } = await line(width);
    const track = group.querySelector('.nc-graph-track')!;
    expect(group.querySelectorAll('[data-trace-flow]')).toHaveLength(count);
    expect(group.querySelector('mpath')?.getAttribute('href')).toBe('#' + track.id);
    expect(group.getAttribute('aria-label')).toContain('省略 2 个中间步骤');
    expect(group.querySelector('title')?.textContent).toContain('<text>');
    expect(group.querySelector('text')).toBeNull();
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(toggle).toHaveBeenCalledWith('target', 'source');
    group.dataset.playbackState = 'pending';
    await Promise.resolve();
    expect(group.querySelector('[data-trace-flow]')).toBeNull();
    group.dataset.playbackState = 'running';
    await Promise.resolve();
    expect(group.querySelectorAll('[data-trace-flow]')).toHaveLength(count);
    expect(group.querySelector('.nc-graph-track')).toBe(track);
    controls.destroy();
    expect(group.querySelector('[data-trace-flow]')).toBeNull();
  });

  it('离开视口、切换减少动效、移除节点时批量释放动画', async () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal('matchMedia', () => media);
    let notify!: (entries: Pick<IntersectionObserverEntry, 'target' | 'isIntersecting'>[]) => void;
    const stop = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: typeof notify) {
          notify = callback;
        }
        observe = vi.fn();
        unobserve = stop;
        disconnect = vi.fn();
      },
    );
    const { group, controls } = await line(240);
    const particles = () => group.querySelectorAll('[data-trace-flow]').length;
    expect(particles()).toBe(0);
    notify([{ target: group, isIntersecting: true }]);
    expect(particles()).toBe(2);
    notify([{ target: group, isIntersecting: false }]);
    expect(particles()).toBe(0);
    notify([{ target: group, isIntersecting: true }]);
    media.matches = true;
    media.dispatchEvent(new Event('change'));
    expect(particles()).toBe(0);
    media.matches = false;
    media.dispatchEvent(new Event('change'));
    expect(particles()).toBe(2);
    group.remove();
    controls.updateLayout({ width: 300, height: 140 });
    expect(stop).toHaveBeenCalledWith(group);
    expect(particles()).toBe(0);
    controls.destroy();
  });
});
