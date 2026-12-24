// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MethodDiagram } from '../../../console/call-graph/diagram';
import { applyEvents, emptyRecording } from '../../../console/call-graph/apiCallTrace';
import type { AgentEvent, MethodGraph, MethodNode } from '../../../console/call-graph/types';

const local: MethodNode = {
  id: 'a:load',
  name: 'Api.load',
  service: 'orders',
  file: 'api.ts',
  line: 11,
};
const remote: MethodNode = { ...local, id: 'b:load', service: 'files' };
const route = { id: 'get', method: 'GET', path: '/one', file: 'api.ts', line: 1 };
const graph: MethodGraph = { nodes: [local], edges: [], roots: [local.id], warnings: [] };
const empty: MethodGraph = { nodes: [], edges: [], roots: [], warnings: [] };
const request = (requestId: string): AgentEvent => ({
  type: 'request',
  seq: 1,
  requestId,
  traceId: 'trace',
  method: 'GET',
  path: '/one',
  service: 'orders',
  startedAt: Date.now(),
  parameters: { body: { requestId } },
});
const enter = (seq: number, callId: string, parentId: string | null, node = local): AgentEvent => ({
  type: 'enter',
  seq,
  requestId: 'a',
  callId,
  parentId,
  node,
  startedAt: Date.now(),
  args: ['a-in-' + callId],
});
const leave = (seq: number, callId: string, state: 'ok' | 'error' = 'ok'): AgentEvent => ({
  type: 'leave',
  seq,
  requestId: 'a',
  callId,
  state,
  result: 'a-out-' + callId,
  durationMs: seq * 10,
});
const end = (aborted = false): AgentEvent => ({
  type: 'end',
  seq: 80,
  requestId: 'a',
  status: 200,
  durationMs: 752,
  dropped: 0,
  aborted,
});
let diagram: MethodDiagram;
let host: HTMLElement;
function mount(initial = graph) {
  host = document.createElement('div');
  document.body.append(host);
  diagram = new MethodDiagram(host, route, initial);
}
function get<T extends Element = HTMLElement>(selector: string): T {
  const item = host.querySelector<T>(selector);
  if (!item) throw Error('找不到 ' + selector);
  return item;
}
function click(selector: string) {
  get(selector).dispatchEvent(new MouseEvent('click', { bubbles: true }));
}
function button(name: string) {
  const item = [...host.querySelectorAll('button')].find((item) => item.textContent === name);
  if (!item) throw Error('找不到按钮 ' + name);
  item.click();
}
function change(selector: string, value: string, event = 'change') {
  const input = get<HTMLInputElement | HTMLSelectElement>(selector);
  input.value = value;
  input.dispatchEvent(new Event(event, { bubbles: true }));
}
const first = '[data-node-id="a:load"]';
const second = '[data-node-id="b:load"]';
const http = '[data-node-id="http:entry"]';
const edge = '[data-from="a:load"][data-to="b:load"]';
const incoming = '[data-from="http:entry"][data-to="a:load"]';
const metric = (id: string) => get(id + ' .cg-metric').textContent;
const details = () => get('.cg-details');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-22T08:00:00.000Z'));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1080);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(720);
});
afterEach(() => {
  diagram?.destroy();
  host?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('桌面小图适度放大，大图默认保证可读，适应窗口仍展示全图', () => {
  mount();
  const zoom = () => get('[aria-label="缩放比例"]').textContent;
  expect(zoom()).toBe('125%');
  const calls = Array.from({ length: 12 }, (_, i) =>
    enter(i + 2, String(i), null, { ...local, id: 'node' + i, name: 'Method.' + i }),
  );
  const events = applyEvents(emptyRecording(), [request('a'), ...calls]);
  diagram.update(events.requests.get('a'), false);
  expect(zoom()).toBe('100%');
  button('适应窗口');
  expect(parseInt(zoom()!, 10)).toBeLessThan(100);
});

it('下游 HTTP 按分组显示两组头，合并延迟参数，安全渲染多值和脱敏标记', () => {
  mount();
  const node = { ...remote, id: 'files:http:GET /files', name: 'GET /files' };
  const events = applyEvents(emptyRecording(), [
    request('a'),
    enter(2, 'root', null),
    {
      ...(enter(3, 'child', 'root', node) as Extract<AgentEvent, { type: 'enter' }>),
      args: {
        requestHeaders: { 'x-custom': '<img src=x>', authorization: '[REDACTED]' },
        parameters: {},
      },
    },
    {
      ...(leave(4, 'child') as Extract<AgentEvent, { type: 'leave' }>),
      result: {
        status: 201,
        parameters: { body: { q: 'files' } },
        responseHeaders: { vary: ['Accept', 'Origin'] },
        responseBody: { id: 4 },
      },
    },
  ]);
  diagram.update(events.requests.get('a'), false);
  click('[data-node-id="files:http:GET /files"]');
  expect([...details().querySelectorAll('summary')].map((item) => item.textContent)).toEqual([
    '请求头（2）',
    '响应头（1）',
  ]);
  expect([...details().querySelectorAll('dd')].map((item) => item.textContent)).toEqual([
    '<img src=x>',
    '[REDACTED]',
    'Accept',
    'Origin',
  ]);
  expect(details().querySelector('img')).toBeNull();
  expect(details().textContent).toContain('HTTP 201');
  expect(details().textContent).toContain('"q": "files"');
  expect(details().textContent).toContain('"id": 4');
});

it('静态图之外的跨服务同名方法默认展示，子调用只沿真实父边高亮，搜索与详情展示来源', () => {
  mount();
  let events = applyEvents(emptyRecording(), [
    request('a'),
    enter(2, 'p', null),
    enter(3, 'c', 'p', remote),
  ]);
  diagram.update(events.requests.get('a'), false);
  expect(get(first + ' .cg-node-source').textContent).toContain('orders');
  expect(get(second + ' .cg-node-source').textContent).toContain('files');
  expect(get(edge).dataset).toMatchObject({
    crossesService: 'true',
    state: 'running',
    playbackState: 'running',
  });
  expect(host.querySelector('[data-from="http:entry"][data-to="b:load"]')).toBeNull();
  const node = get(second);
  const connector = get(edge);
  click(edge);
  expect(host.querySelectorAll('[data-endpoint="true"]')).toHaveLength(2);
  expect(get(http).dataset.endpoint).toBe('false');
  button('过滤方法');
  change('[aria-label="搜索方法"]', 'files', 'input');
  expect(host.querySelectorAll('.cg-filter-row')).toHaveLength(1);
  click('.cg-filter-row button');
  expect(details().textContent).toContain('files · api.ts:11');
  events = applyEvents(events, [leave(4, 'c', 'error')]);
  diagram.update(events.requests.get('a'), false);
  expect(get(second)).toBe(node);
  expect(get(edge)).toBe(connector);
  expect(get(edge).dataset.playbackState).toBe('failed');
  expect(get(second).dataset.state).toBe('error');
  expect(get(first).dataset.state).toBe('running');
  expect(details().textContent).toContain('抛出异常');
  expect(details().textContent).toContain('a-out-c');
});

it('过滤入口方法时跨服务调用仍能直连真实入口，关闭运行时新增方法后可恢复原路径', () => {
  mount();
  const events = applyEvents(emptyRecording(), [
    request('a'),
    enter(2, 'p', null),
    enter(3, 'c', 'p', { ...remote, computationOnly: true }),
  ]);
  diagram.update(events.requests.get('a'), false);
  expect(get(edge).dataset.crossesService).toBe('true');
  const toggle = get<HTMLInputElement>('.cg-toolbar .cg-toggle input');
  expect(toggle.checked).toBe(true);
  toggle.click();
  expect(host.querySelector(second)).toBeNull();
  toggle.click();
  expect(get(edge).dataset.state).toBe('running');
  button('过滤方法');
  get<HTMLInputElement>('.cg-filter-row input[aria-label*="orders"]').click();
  const direct = get('[data-from="http:entry"][data-to="b:load"]');
  expect(direct.dataset).toMatchObject({ crossesService: 'true', state: 'running' });
  expect(direct.getAttribute('aria-label')).toContain('orders · HTTP 入口 → files · Api.load');
  expect(host.querySelector(first)).toBeNull();
});

it('父 enter 晚到时保留孤立节点，不补虚假的 HTTP 入口边，收到真实父链后恢复连接', () => {
  mount(empty);
  let events = applyEvents(emptyRecording(), [request('a'), enter(2, 'c', 'p', remote)]);
  diagram.update(events.requests.get('a'), false);
  expect(get(second).dataset.state).toBe('running');
  expect(host.querySelectorAll('.nc-graph-edge')).toHaveLength(0);
  events = applyEvents(events, [enter(3, 'p', null)]);
  diagram.update(events.requests.get('a'), false);
  expect(get(incoming).dataset.state).toBe('running');
  expect(get(edge).dataset.state).toBe('running');
  expect(get(second + ' .cg-order').textContent).toBe('#1');
  expect(get(first + ' .cg-order').textContent).toBe('#2');
});

it('执行时仅更新已获开始时间的活跃卡片和详情，重复调用不重建画布，最终采用真实耗时', () => {
  mount();
  let events = applyEvents(emptyRecording(), [request('a'), enter(2, 'first', null)]);
  diagram.update(events.requests.get('a'), false);
  const card = get(first);
  const connector = get(incoming);
  const outline = get(first + ' [data-running-outline]');
  click(first);
  const input = get('.cg-fields pre');
  vi.advanceTimersByTime(1250);
  expect(metric(http)).toBe('≈1.3 s');
  expect(metric(first)).toBe('≈1.3 s');
  expect(details().textContent).toContain('≈1.3 s');
  expect(get('.cg-fields pre')).toBe(input);
  events = applyEvents(events, [enter(3, 'second', null)]);
  diagram.update(events.requests.get('a'), false);
  vi.advanceTimersByTime(500);
  expect(metric(first)).toBe('≈1.8 s');
  expect(details().textContent).toContain('≈0.5 s');
  events = applyEvents(events, [leave(4, 'first')]);
  diagram.update(events.requests.get('a'), false);
  expect(metric(first)).toBe('≈0.5 s');
  expect(get(first)).toBe(card);
  expect(get(first + ' [data-running-outline]')).toBe(outline);
  expect(get(incoming)).toBe(connector);
  events = applyEvents(events, [leave(5, 'second'), end()]);
  diagram.update(events.requests.get('a'), false);
  expect(metric(http)).toBe('752 ms');
  expect(metric(first)).toBe('50 ms');
  expect(get(incoming).dataset.state).toBe('completed');
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(60000);
  expect(metric(first)).toBe('50 ms');
  expect(get(first)).toBe(card);
});

it('同一 trace 的并发请求可以复用 callId，选中的调用次数、视角、筛选和折叠按请求隔离，淘汰后清理', () => {
  mount();
  const calls = [
    enter(2, 'first', null),
    leave(3, 'first'),
    enter(4, 'second', null),
    leave(5, 'second'),
    enter(6, 'child', 'first', remote),
  ];
  const events = applyEvents(emptyRecording(), [
    request('a'),
    ...calls,
    request('b'),
    ...calls.map((event): AgentEvent => {
      if (event.type === 'enter')
        return { ...event, requestId: 'b', args: ['b-in-' + event.callId] };
      if (event.type === 'leave')
        return { ...event, requestId: 'b', result: 'b-out-' + event.callId };
      throw Error('非调用事件');
    }),
  ]);
  const a = events.requests.get('a'),
    b = events.requests.get('b');
  diagram.update(a, false);
  const initialZoom = get('output').textContent;
  click('[aria-label="放大"]');
  const zoom = get('output').textContent;
  expect(zoom).not.toBe(initialZoom);
  button('过滤方法');
  change('[aria-label="最短执行时间（秒）"]', '0.01', 'input');
  change('[aria-label="搜索方法"]', 'files', 'input');
  click('[aria-label="关闭方法过滤"]');
  click('[aria-label="收起 orders · Api.load 的下游方法"]');
  expect(host.querySelector(second)).toBeNull();
  click(first);
  change('.cg-details select', '0');
  expect(details().textContent).toContain('a-in-first');
  expect(details().textContent).toContain('a-out-first');
  diagram.update(b, false);
  expect(details().hidden).toBe(true);
  expect(details().textContent).not.toContain('a-in-first');
  expect(get('output').textContent).toBe(initialZoom);
  expect(get(second).dataset.state).toBe('running');
  button('过滤方法');
  expect(get<HTMLInputElement>('[aria-label="搜索方法"]').value).toBe('');
  expect(get<HTMLInputElement>('[aria-label="最短执行时间（秒）"]').value).toBe('');
  click('[aria-label="关闭方法过滤"]');
  click(first);
  expect(details().textContent).toContain('b-out-second');
  diagram.update(a, false);
  expect(get('output').textContent).toBe(zoom);
  expect(host.querySelector(second)).toBeNull();
  expect(details().textContent).toContain('a-out-first');
  expect(details().textContent).not.toContain('b-out');
  button('过滤方法');
  expect(get<HTMLInputElement>('[aria-label="搜索方法"]').value).toBe('files');
  expect(get<HTMLInputElement>('[aria-label="最短执行时间（秒）"]').value).toBe('0.01');
  diagram.update(b, false);
  expect(details().textContent).toContain('b-out-second');
  diagram.syncRequests(new Map([['b', b!]]));
  diagram.update(a, false);
  expect(details().hidden).toBe(true);
  expect(get(second).dataset.state).toBe('running');
  expect(get('output').textContent).toBe(initialZoom);
});

it('实时成功返回沿父边反向提示，切换请求立即清理，历史事件与其他请求均不回放', () => {
  mount();
  const previous = Object.getOwnPropertyDescriptor(SVGElement.prototype, 'animate');
  const cancel = vi.fn();
  const animate = vi.fn((_frames: Keyframe[]) => ({ cancel }));
  Object.defineProperty(SVGElement.prototype, 'animate', { configurable: true, value: animate });
  try {
    const events = applyEvents(emptyRecording(), [
      request('a'),
      enter(2, 'one', null),
      leave(3, 'one'),
      request('b'),
    ]);
    const a = events.requests.get('a'),
      b = events.requests.get('b');
    const live = {
      sequences: new Set([3]),
      receivedAt: performance.now(),
      requestIds: new Set(['a']),
    };
    diagram.update(a, false, live);
    expect(animate).toHaveBeenCalledOnce();
    const frames = animate.mock.calls[0][0];
    expect(Number(frames[0].strokeDashoffset)).toBeLessThan(
      Number(frames.at(-1)?.strokeDashoffset),
    );
    expect(get(incoming + ' .cg-return').dataset.returnSeq).toBe('3');
    diagram.update(b, false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(host.querySelector('.cg-return')).toBeNull();
    diagram.update(a, false, live);
    diagram.update(b, false);
    diagram.update(a, false, { ...live, requestIds: new Set(['b']) });
    expect(animate).toHaveBeenCalledOnce();
  } finally {
    if (previous) Object.defineProperty(SVGElement.prototype, 'animate', previous);
    else Reflect.deleteProperty(SVGElement.prototype, 'animate');
  }
});

it('大量重复调用只刷新对应方法，既有连线、无关节点和手动选定的详情保持不动', () => {
  mount();
  let events = applyEvents(emptyRecording(), [
    request('a'),
    enter(2, 'p', null),
    enter(3, 'child', 'p', remote),
    leave(4, 'child'),
    enter(5, 'other', 'p', remote),
    leave(6, 'other'),
  ]);
  diagram.update(events.requests.get('a'), false);
  const parent = get(first);
  const child = get(second);
  const link = get(edge);
  click(second);
  change('.cg-details select', '0');
  const fields = get('.cg-fields section');
  const mutations = new MutationObserver(vi.fn());
  mutations.observe(parent, {
    subtree: true,
    attributes: true,
    childList: true,
    characterData: true,
  });
  const batch: AgentEvent[] = [];
  for (let i = 0; i < 4000; i++) {
    const callId = 'repeat-' + i;
    batch.push(enter(7 + i * 2, callId, 'p', remote), leave(8 + i * 2, callId));
  }
  events = applyEvents(events, batch);
  diagram.update(events.requests.get('a'), false);
  expect(mutations.takeRecords()).toHaveLength(0);
  mutations.disconnect();
  expect(get(first)).toBe(parent);
  expect(get(second)).toBe(child);
  expect(get(edge)).toBe(link);
  expect(child.textContent).toContain('4002 次');
  expect(get('.cg-fields section')).toBe(fields);
  expect(details().textContent).toContain('a-out-child');
  change('.cg-details select', '');
  expect(details().textContent).toContain('a-out-repeat-3999');
  expect(get<HTMLSelectElement>('.cg-details select').options.length).toBeLessThanOrEqual(101);
});

it('没有开始时间时不伪造动态耗时，客户端中断和监听中断均停止计时', () => {
  mount();
  const call = enter(2, 'one', null);
  if (call.type === 'enter') delete call.startedAt;
  let events = applyEvents(emptyRecording(), [request('a'), call]);
  diagram.update(events.requests.get('a'), false);
  vi.advanceTimersByTime(1000);
  expect(metric(first)).toBe('');
  diagram.update(events.requests.get('a'), true);
  expect(get(first).dataset.state).toBe('incomplete');
  expect(vi.getTimerCount()).toBe(0);
  events = applyEvents(events, [end(true)]);
  diagram.update(events.requests.get('a'), false);
  expect(get(http).dataset.state).toBe('incomplete');
  click(http);
  expect(details().textContent).toContain('请求已中断');
  expect(details().textContent).not.toContain('已返回');
  expect(vi.getTimerCount()).toBe(0);
});

it('原实例失联只标记连接中断，未收到的 HTTP 状态和结束耗时不展示', () => {
  mount();
  const queue = { ...remote, kind: 'queue' as const };
  let events = applyEvents(emptyRecording(), [
    request('a'),
    enter(2, 'one', null),
    enter(3, 'work', 'one', queue),
  ]);
  diagram.update(events.requests.get('a'), false);
  click(http);
  vi.advanceTimersByTime(2000);
  expect(metric(http)).toBe('≈2.0 s');
  events = applyEvents(events, [
    { type: 'end', seq: 4, requestId: 'a', aborted: true, incomplete: true },
  ]);
  diagram.update(events.requests.get('a'), false);
  expect(get(http + ' .cg-node-state').textContent).toBe('连接中断 · 结束时间未知');
  expect(metric(http)).toBe('');
  expect(details().textContent).toContain('连接中断 · 结束时间未知');
  expect(details().textContent).not.toMatch(/HTTP (?:undefined|\d{3})|NaN|≈|已返回/);
  expect(get(second).dataset.state).toBe('incomplete');
  expect(get(edge).dataset.playbackState).toBe('neutral');
  expect(vi.getTimerCount()).toBe(0);
});
