// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initCallGraphUI } from '../../../console/call-graph/main';
import type {
  AgentEvent,
  ProjectRoute,
  ProjectCatalog,
  MethodGraph,
} from '../../../console/call-graph/types';

const first: ProjectRoute = {
  id: 'get:1',
  method: 'GET',
  path: '/version/:id',
  file: 'routes/version.ts',
  line: 1,
};
const second: ProjectRoute = { ...first, id: 'post:2', method: 'POST', line: 2 };
const node = { id: 'service:14', name: 'Version.get', file: 'service.ts', line: 14 };
const helper = {
  id: 'service:22',
  name: 'format',
  file: 'service.ts',
  line: 22,
  computationOnly: true,
};
const child = { id: 'service:38', name: 'read', file: 'service.ts', line: 38 };
const graph: MethodGraph = {
  roots: [node.id],
  nodes: [node, helper, child],
  edges: [
    { from: node.id, to: helper.id },
    { from: helper.id, to: child.id },
  ],
  warnings: [],
};
const template = readFileSync('public/html/call-graph.html', 'utf8');
const reply = (data: unknown) => Response.json({ code: 200, data });
const encoder = new TextEncoder();
let cleanup: (() => void) | undefined;

function get<T extends Element = HTMLElement>(selector: string) {
  const element = document.querySelector<T>(selector);
  if (!element)
    throw new Error(
      '未找到 ' + selector + '，页面提示 ' + document.querySelector('[data-error]')?.textContent,
    );
  return element;
}
function click(selector: string) {
  get(selector).dispatchEvent(new MouseEvent('click', { bubbles: true }));
}
function press(name: string) {
  const button = [...document.querySelectorAll('button')].find((item) =>
    item.textContent?.startsWith(name),
  );
  if (!button) throw new Error('未找到按钮 ' + name);
  button.click();
}
function change(selector: string, value: string, event = 'change') {
  const element = get<HTMLInputElement>(selector);
  element.value = value;
  element.dispatchEvent(new Event(event, { bubbles: true }));
}

function fixture(options: Partial<ProjectCatalog> = {}, routes = [first, second]) {
  const projects = {
    enabled: true,
    list: [
      {
        id: 'gateway-service',
        name: 'gateway-service',
        instances: [
          { id: 'instance-1', name: '网关一号' },
          { id: 'instance-2', name: '网关二号' },
        ],
      },
      {
        id: 'NestCloud',
        name: 'NestCloud（自身）',
        instances: [{ id: 'self', name: '当前实例' }],
      },
    ],
    ...options,
  };
  const starts: unknown[] = [];
  const stops: unknown[] = [];
  const scans: unknown[] = [];
  const subscriptions: URL[] = [];
  const graphs: unknown[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let seq = 0;
  const handler = vi.fn((input: string | URL, init?: RequestInit) => {
    if (String(input) === './html/call-graph.html') return Promise.resolve(new Response(template));
    const url = new URL(input);
    const form = init?.body ? JSON.parse(String(init.body)) : undefined;
    switch (url.pathname) {
      case '/public/api/call-graph/projects':
        return Promise.resolve(reply(projects));
      case '/public/api/call-graph/scan':
        scans.push(form);
        return Promise.resolve(
          reply({ project: form.project, instanceId: form.instanceId, routes, warnings: [] }),
        );
      case '/public/api/call-graph/graph':
        graphs.push(form);
        return Promise.resolve(reply(graph));
      case '/public/api/call-graph/start':
        starts.push(form);
        return Promise.resolve(
          reply({ sessionId: 'sid', expiresAt: Date.now() + 60000, mode: form.mode }),
        );
      case '/public/api/call-graph/stop':
        stops.push(form);
        return Promise.resolve(reply({ ok: true }));
      case '/public/api/call-graph/events':
        subscriptions.push(url);
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller;
              },
            }),
            { headers: { 'Content-Type': 'application/x-ndjson' } },
          ),
        );
      default:
        throw new Error(url.pathname);
    }
  });
  vi.stubGlobal('fetch', handler);
  return {
    handler,
    starts,
    stops,
    scans,
    subscriptions,
    graphs,
    send(...events: AgentEvent[]) {
      stream.enqueue(
        encoder.encode(events.map((e) => JSON.stringify({ ...e, seq: ++seq })).join('\n') + '\n'),
      );
    },
    live() {
      stream.enqueue(encoder.encode('\n'));
    },
    disconnect() {
      stream.close();
    },
  };
}

function request(requestId: string, route = first): AgentEvent {
  return {
    type: 'request',
    seq: 0,
    requestId,
    method: route.method,
    path: '/version/2',
    startedAt: Date.now(),
    traceId: 'trace-' + requestId,
    userId: 'user-' + requestId,
    instanceId: 'instance-1',
    service: 'gateway-service',
    routeId: route.id,
    requestHeaders: { accept: 'application/json' },
    parameters: { path: { id: 2 } },
  };
}

function calls(id: number, requestId: string, label: string): AgentEvent[] {
  return [
    { type: 'enter', seq: 0, requestId, callId: String(id), parentId: null, node, args: [label] },
    {
      type: 'leave',
      seq: 0,
      requestId,
      callId: String(id),
      state: 'ok',
      durationMs: 1.2,
      result: label + '-out',
    },
  ];
}

async function mount() {
  cleanup = await initCallGraphUI();
  await vi.waitFor(() => expect(get('[data-project-loading]').hidden).toBe(true));
}

async function choose(method = 'GET') {
  click('.cg-route[aria-label^="' + method + ' "]');
  await vi.waitFor(() => expect(get('[data-analysis]').hidden).toBe(true));
  expect(get('[data-error]').textContent).toBe('');
  expect(get('[data-route-method]').textContent).toBe(method);
}

beforeEach(() => {
  document.body.innerHTML = '<main class="main-content"></main>';
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    };
  }
});
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('切换时取消旧的静态分析，即使较慢的请求最后完成也不会覆盖新图', async () => {
  const server = fixture();
  await mount();
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  server.handler.mockImplementationOnce(() => pending);
  click('.cg-route[aria-label^="GET "]');
  expect(get('[data-analysis]').hidden).toBe(false);
  const signal = server.handler.mock.calls.at(-1)?.[1]?.signal;
  click('[data-switch]');
  await choose('POST');
  expect(signal?.aborted).toBe(true);
  const diagram = get('.cg-diagram');
  finish(reply({ nodes: [], edges: [], roots: [], warnings: ['旧接口警告'] }));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(get('.cg-diagram')).toBe(diagram);
  expect(get('[data-route-method]').textContent).toBe('POST');
  expect(get('[data-warnings]').textContent).not.toContain('旧接口警告');
});

it('收起分支后能定位，过滤中间节点只连接最近可见调用方，连线支持键盘高亮', async () => {
  fixture();
  await mount();
  await choose();
  expect(document.querySelector('[data-node-id="service:22"]')).toBeNull();
  const edge = get('[data-from="service:14"][data-to="service:38"]');
  edge.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(edge.getAttribute('aria-pressed')).toBe('true');
  expect(document.querySelectorAll('[data-endpoint=true]')).toHaveLength(2);
  edge.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(document.querySelectorAll('[data-endpoint=true]')).toHaveLength(0);
  click('[aria-label="收起 Version.get 的下游方法"]');
  expect(document.querySelector('[data-node-id="service:38"]')).toBeNull();
  press('过滤方法');
  change('[aria-label="搜索方法"]', 'read', 'input');
  click('[aria-label^="定位 read"]');
  expect(get('.cg-details').textContent).toContain('read');
  expect(get('.cg-filters').hidden).toBe(true);
  expect(get('[data-node-id="service:38"]').getAttribute('aria-pressed')).toBe('true');
  press('过滤方法');
  press('清除过滤');
  click('[aria-label="关闭方法过滤"]');
  expect(get('.cg-details').hidden).toBe(false);
  expect(get('.cg-details').textContent).toContain('read');
  expect(get('[data-node-id="service:22"]').dataset.state).toBe('idle');
});

it('连续监听时保留 16000 次调用的分页和独立选择', async () => {
  const server = fixture();
  await mount();
  await choose();
  click('[data-continuous]');
  click('[data-level="full"]');
  click('[data-probe]');
  await vi.waitFor(() => expect(server.subscriptions).toHaveLength(1));
  server.live();
  server.send(
    { type: 'status', seq: 0, state: 'listening' },
    { type: 'warning', seq: 0, message: '限制提示' },
    { type: 'warning', seq: 0, message: '限制提示' },
    request('a'),
  );
  for (let offset = 0; offset < 16000; offset += 250) {
    const batch: AgentEvent[] = [];
    for (let i = offset + 1; i <= offset + 250; i++) batch.push(...calls(i, 'a', 'GET-' + i));
    server.send(...batch);
  }
  await vi.waitFor(() =>
    expect(get('[data-node-id="service:14"]').textContent).toContain('16000 次'),
  );
  expect(get('[data-node-id="service:14"]').textContent).toContain('#1 #2 #3 …');
  expect(get('[data-probe-status]').textContent).toContain('监听中');
  expect(document.querySelectorAll('[data-warnings] li')).toHaveLength(1);
  click('[data-node-id="service:14"]');
  expect(get('.cg-details').textContent).toContain('GET-16000-out');
  expect(get<HTMLSelectElement>('.cg-details select').options).toHaveLength(101);
  press('上一页');
  expect(get('.cg-details').textContent).toContain('15801–15900 / 16000');
  change('.cg-pagination input', '42');
  press('跳转');
  expect(get('.cg-details').textContent).toContain('GET-42-out');
  server.send(...calls(16001, 'a', 'GET-16001'));
  await vi.waitFor(() =>
    expect(get('[data-node-id="service:14"]').textContent).toContain('16001 次'),
  );
  expect(get('.cg-details').textContent).toContain('GET-42-out');
  change('.cg-details select', '');
  expect(get('.cg-details').textContent).toContain('GET-16001-out');
}, 15000);

function end(requestId: string, status = 200, durationMs = 4): AgentEvent {
  return { type: 'end', requestId, seq: 0, status, durationMs, dropped: 0 };
}

it.each([
  { options: { enabled: false }, hint: '未启用接口调用图' },
  { options: { list: [] }, hint: '暂无在线服务' },
  { options: { list: [{ id: 'node', name: '离线服务', instances: [] }] }, hint: '暂无在线服务' },
])('仅展示在线服务，没有目标时提示 $hint', async ({ options, hint }) => {
  const server = fixture(options);
  cleanup = await initCallGraphUI();
  await vi.waitFor(() => expect(get('[data-project-loading]').textContent).toContain(hint));
  expect(get('[data-listen]').hidden).toBe(true);
  expect(server.scans).toHaveLength(0);
  expect(server.starts).toHaveLength(0);
});

it('服务与实例切换时自动获取接口，搜索和分页仅影响候选清单，选择后才可开启监听', async () => {
  const server = fixture({}, [
    first,
    second,
    ...Array.from({ length: 50 }, (_, i) => ({ ...first, id: 'get' + i, path: '/items/' + i })),
  ]);
  await mount();
  expect(server.scans).toEqual([{ project: 'gateway-service' }]);
  expect(get('[data-listen]').hidden).toBe(true);
  expect(document.querySelectorAll('.cg-route')).toHaveLength(50);
  click('[data-more]');
  expect(document.querySelectorAll('.cg-route')).toHaveLength(52);
  change('[data-project]', 'NestCloud');
  await vi.waitFor(() => expect(get('[data-catalog]').hidden).toBe(false));
  change('[data-instance]', 'self');
  await vi.waitFor(() => expect(get('[data-catalog]').hidden).toBe(false));
  expect(server.scans.at(-1)).toEqual({ project: 'NestCloud', instanceId: 'self' });
  change('[data-search]', 'POST version', 'input');
  expect(document.querySelectorAll('.cg-route')).toHaveLength(1);
  await choose('POST');
  expect(server.graphs).toEqual([{ project: 'NestCloud', instanceId: 'self', routeId: second.id }]);
  expect(server.starts).toHaveLength(0);
  expect(get('[data-project-name]').textContent).toContain('NestCloud（自身）');
  const diagram = get('.cg-diagram');
  click('[data-switch]');
  expect(get<HTMLDialogElement>('[data-picker]').open).toBe(true);
  click('[data-close-picker]');
  click('[data-fullscreen]');
  expect(get('.nc-call-graph').hasAttribute('data-expanded')).toBe(true);
  expect(get('[data-list-toggle]').getAttribute('aria-expanded')).toBe('false');
  document.dispatchEvent(new Event('fullscreenchange'));
  expect(get('[data-list-toggle]').getAttribute('aria-expanded')).toBe('true');
  click('[data-list-toggle]');
  click('[data-fullscreen]');
  click('[data-fullscreen]');
  expect(get('[data-list-toggle]').getAttribute('aria-expanded')).toBe('false');
  expect(get('.cg-diagram')).toBe(diagram);
});

it('首次加载服务异常可重试，接口清单迟到不会覆盖新选实例', async () => {
  const server = fixture();
  server.handler
    .mockResolvedValueOnce(new Response(template))
    .mockResolvedValueOnce(Response.json({ code: 503, message: '暂不可用' }, { status: 503 }));
  await mount();
  expect(get('[data-scan-error]').textContent).toBe('暂不可用');
  click('[data-refresh]');
  await vi.waitFor(() => expect(get('[data-catalog]').hidden).toBe(false));
  let finish!: (result: Response) => void;
  server.handler.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  change('[data-instance]', 'instance-1');
  const signal = server.handler.mock.calls.at(-1)?.[1]?.signal;
  change('[data-instance]', 'instance-2');
  await vi.waitFor(() => expect(get('[data-catalog]').hidden).toBe(false));
  expect(signal?.aborted).toBe(true);
  finish(reply({ project: 'gateway-service', routes: [], warnings: [] }));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(document.querySelectorAll('.cg-route')).toHaveLength(2);
  await choose();
  expect(server.graphs[0]).toEqual({
    project: 'gateway-service',
    instanceId: 'instance-2',
    routeId: first.id,
  });
});

it('默认捕获下一次，锁定首个匹配请求并在服务端结束监听后保留结果', async () => {
  const server = fixture();
  await mount();
  change('[data-instance]', 'instance-1');
  await vi.waitFor(() => expect(get('[data-catalog]').hidden).toBe(false));
  await choose();
  expect(get<HTMLInputElement>('[data-next]').checked).toBe(true);
  expect(get<HTMLInputElement>('[data-level="timing"]').checked).toBe(true);
  expect(get('[data-sampling]').hidden).toBe(true);
  change('[data-trace-input]', ' trace-a ');
  change('[data-user-input]', 'user-a');
  click('[data-probe]');
  await vi.waitFor(() => expect(server.subscriptions).toHaveLength(1));
  expect(server.starts).toEqual([
    {
      project: 'gateway-service',
      instanceId: 'instance-1',
      routeId: first.id,
      mode: 'next',
      captureLevel: 'timing',
      traceId: 'trace-a',
      userId: 'user-a',
    },
  ]);
  server.live();
  server.send(
    { type: 'status', seq: 0, state: 'listening' },
    request('wrong', second),
    request('a'),
    ...calls(1, 'a', 'chosen'),
    request('b'),
    ...calls(1, 'b', 'wrong'),
  );
  await vi.waitFor(() => expect(get('[data-request-info]').textContent).toContain('已锁定'));
  expect(get('[data-request-info]').textContent).toContain('运行中');
  expect(get('[data-request-meta]').textContent).toContain('trace-a');
  expect(get('[data-request-id="a"]').textContent).toMatch(/\d\d:\d\d:\d\d\.\d\d\d/);
  expect(get('[data-request-id="a"]').textContent).toContain('网关一号');
  expect(document.querySelectorAll('[data-request-id]')).toHaveLength(1);
  expect(get('[data-follow-label]').hidden).toBe(true);
  click('[data-node-id="service:14"]');
  expect(get('.cg-details').textContent).toContain('仅采集调用关系和耗时');
  expect(get('.cg-details').textContent).not.toContain('chosen');
  server.send(end('a'), { type: 'status', seq: 0, state: 'stopped' });
  await vi.waitFor(() => expect(get('[data-probe-status]').textContent).toContain('已捕获 1 条'));
  expect(get('[data-probe]').textContent).toBe('开启监听');
  click('[data-level="full"]');
  expect(get('.cg-details').textContent).toContain('仅采集调用关系和耗时');
  click('[data-node-id="http:entry"]');
  expect(get('.cg-details').textContent).toContain('仅采集调用关系和耗时');
  expect(get('.cg-details').textContent).not.toContain('请求头');
  expect(get('[data-request-info]').textContent).toContain('HTTP 200');
  expect(server.stops).toEqual([]);
});

it('只选入参时显示入参和方法耗时，不使用 undefined 代替未采集的结果', async () => {
  const server = fixture();
  await mount();
  await choose();
  click('[data-continuous]');
  change('[data-rate]', '25');
  change('[data-limit]', '10');
  click('[data-level="inputs"]');
  expect(get('[data-level-note]').hidden).toBe(false);
  expect(get('[data-sampling]').hidden).toBe(false);
  click('[data-probe]');
  await vi.waitFor(() => expect(server.subscriptions).toHaveLength(1));
  expect(server.starts[0]).toMatchObject({
    captureLevel: 'inputs',
    sampleRate: 25,
    maxRequestsPerSecond: 10,
  });
  await vi.waitFor(() => expect(get<HTMLInputElement>('[data-limit]').disabled).toBe(true));
  expect(get<HTMLInputElement>('[data-level="full"]').disabled).toBe(true);
  server.send(request('p'), ...calls(1, 'p', 'shown'), end('p'));
  await vi.waitFor(() => expect(get('[data-request-meta]').textContent).toContain('trace-p'));
  click('[data-node-id="service:14"]');
  expect(get('.cg-details').textContent).toContain('shown');
  expect(get('.cg-details').textContent).toContain('未采集出参');
  expect(get('.cg-details').textContent).not.toMatch(/shown-out|undefined/);
  click('[data-node-id="http:entry"]');
  expect(get('.cg-details').textContent).toContain('请求头');
  expect(get('.cg-details').textContent).not.toContain('响应头');
  click('[data-probe]');
  await vi.waitFor(() => expect(get<HTMLInputElement>('[data-limit]').disabled).toBe(false));
  click('[data-next]');
  expect(get('[data-sampling]').hidden).toBe(true);
  expect(get<HTMLInputElement>('[data-limit]').disabled).toBe(true);
});

it('连续监听并发调用独立，手动锁定不被打断，筛选和收起列表不改变当前图', async () => {
  const server = fixture();
  await mount();
  await choose();
  click('[data-continuous]');
  click('[data-level="full"]');
  click('[data-probe]');
  await vi.waitFor(() => expect(server.subscriptions).toHaveLength(1));
  expect(server.starts).toEqual([
    {
      project: 'gateway-service',
      routeId: first.id,
      mode: 'continuous',
      captureLevel: 'full',
      sampleRate: 100,
      maxRequestsPerSecond: 0,
    },
  ]);
  server.live();
  server.send(
    request('a'),
    calls(1, 'a', 'alpha')[0],
    request('b'),
    ...calls(1, 'b', 'beta'),
    end('b', 500, 45),
  );
  await vi.waitFor(() => expect(get('[data-request-meta]').textContent).toContain('trace-b'));
  expect(get<HTMLInputElement>('[data-follow]').checked).toBe(true);
  click('[data-node-id="service:14"]');
  expect(get('.cg-details').textContent).toContain('beta-out');
  click('[data-request-id="a"]');
  expect(get('.cg-details').hidden).toBe(true);
  expect(get<HTMLInputElement>('[data-follow]').checked).toBe(false);
  expect(get('[data-node-id="service:14"]').dataset.state).toBe('running');
  click('[data-node-id="service:14"]');
  expect(get('.cg-details').textContent).toContain('alpha');
  server.send(
    request('c'),
    ...calls(1, 'c', 'gamma'),
    calls(1, 'a', 'alpha')[1],
    end('c', 200, 50),
    end('a', 200, 10),
  );
  await vi.waitFor(() => expect(get('[data-arrivals]').textContent).toContain('1 条新请求'));
  expect(get('[data-request-meta]').textContent).toContain('trace-a');
  expect(get('.cg-details').textContent).toContain('alpha-out');
  click('[data-list-toggle]');
  expect(get('[data-request-body]').hidden).toBe(true);
  expect(get('.cg-details').textContent).toContain('alpha-out');
  click('[data-list-toggle]');
  click('[data-failed]');
  expect(document.querySelectorAll('[data-request-id]')).toHaveLength(1);
  expect(get('[data-request-id="b"]').textContent).toContain('HTTP 500');
  click('[data-failed]');
  change('[data-minimum]', '45', 'input');
  expect(document.querySelectorAll('[data-request-id]')).toHaveLength(2);
  change('[data-request-query]', 'USER-B', 'input');
  expect(document.querySelectorAll('[data-request-id]')).toHaveLength(1);
  click('[data-request-id="b"]');
  expect(get('.cg-details').textContent).toContain('beta-out');
  change('[data-request-query]', '', 'input');
  change('[data-minimum]', '', 'input');
  click('[data-request-id="a"]');
  expect(get('.cg-details').textContent).toContain('alpha-out');
  server.send(request('d'), {
    type: 'end',
    requestId: 'd',
    seq: 0,
    aborted: true,
    incomplete: true,
  });
  await vi.waitFor(() => expect(get('[data-arrivals]').hidden).toBe(false));
  click('[data-arrivals]');
  expect(get<HTMLInputElement>('[data-follow]').checked).toBe(true);
  expect(get('[data-request-info]').textContent).toContain('连接中断 · 结束时间未知');
  expect(get('[data-request-info]').textContent).not.toContain('HTTP 0');
  expect(get('[data-request-info]').textContent).not.toContain('0 ms');
  click('[data-probe]');
  await vi.waitFor(() => expect(get('[data-probe]').textContent).toBe('开启监听'));
  expect(server.stops).toEqual([{ sessionId: 'sid' }]);
});

it('恢复尚存监听，断线后从游标续读，详情安全合并，离开页面时停止', async () => {
  const server = fixture({
    activeSession: {
      project: 'gateway-service',
      sessionId: 'running',
      routeId: first.id,
      instanceId: 'instance-1',
      mode: 'continuous',
      captureLevel: 'full',
      sampleRate: 50,
      maxRequestsPerSecond: 8,
      userId: 'user-one',
      expiresAt: Date.now() + 60000,
    },
  });
  await mount();
  await vi.waitFor(() => expect(get('[data-graph]').hidden).toBe(false));
  expect(server.starts).toHaveLength(0);
  expect(server.subscriptions[0].searchParams.get('sessionId')).toBe('running');
  expect(get<HTMLInputElement>('[data-continuous]').checked).toBe(true);
  expect(get<HTMLInputElement>('[data-level="full"]').checked).toBe(true);
  expect(get<HTMLInputElement>('[data-rate]').value).toBe('50');
  expect(get<HTMLInputElement>('[data-limit]').value).toBe('8');
  expect(get<HTMLInputElement>('[data-rate]').disabled).toBe(true);
  expect(get<HTMLInputElement>('[data-user-input]').value).toBe('user-one');
  server.send({ type: 'status', seq: 0, state: 'listening' }, request('one'), {
    type: 'requestParams',
    requestId: 'one',
    seq: 0,
    parameters: { query: { a: '参数' }, body: '<img src=x>' },
  });
  server.disconnect();
  await vi.waitFor(() => expect(get('[data-reconnect]').hidden).toBe(false));
  click('[data-node-id="http:entry"]');
  expect(get('.cg-details').textContent).toContain('参数');
  expect(get('.cg-details').textContent).toContain('<img src=x>');
  expect(document.querySelector('.cg-details img')).toBeNull();
  const headers = get<HTMLDetailsElement>('.cg-headers');
  expect(headers.textContent).toContain('application/json');
  headers.open = false;
  click('[data-reconnect]');
  expect(server.subscriptions[1].searchParams.get('after')).toBe('3');
  server.send({
    type: 'end',
    requestId: 'one',
    seq: 0,
    status: 200,
    durationMs: 3,
    dropped: 0,
    responseHeaders: { vary: 'origin' },
    responseBody: '成功',
  });
  await vi.waitFor(() => expect(get('.cg-details').textContent).toContain('成功'));
  expect(get('.cg-details').textContent).toContain('"id": 2');
  expect(get('.cg-details').textContent).toContain('origin');
  expect(get<HTMLDetailsElement>('.cg-headers').open).toBe(false);
  expect(document.querySelectorAll('.cg-headers')).toHaveLength(2);
  cleanup?.();
  expect(server.stops).toEqual([{ sessionId: 'running' }]);
  expect(document.querySelector('.nc-call-graph')).toBeNull();
});

it('新请求超过保留窗口也不会挤掉人工锁定项，返回最新后仍可继续接收', async () => {
  const server = fixture();
  await mount();
  await choose();
  click('[data-continuous]');
  click('[data-probe]');
  await vi.waitFor(() => expect(server.subscriptions).toHaveLength(1));
  server.send(request('first'), end('first'));
  await vi.waitFor(() => expect(get('[data-request-meta]').textContent).toContain('trace-first'));
  click('[data-request-id="first"]');
  const firstRow = get('[data-request-id="first"]');
  const events: AgentEvent[] = [];
  for (let i = 0; i < 110; i++) events.push(request(String(i)), end(String(i)));
  server.send(...events);
  await vi.waitFor(() => expect(get('[data-arrivals]').textContent).toContain('110 条新请求'), {
    timeout: 3000,
  });
  expect(get('[data-request-id="first"]')).toBe(firstRow);
  expect(document.querySelectorAll('[data-request-id]')).toHaveLength(96);
  expect(get('[data-request-id]').dataset.requestId).toBe('109');
  expect(get('[data-request-limit]').textContent).toContain('已接收 111 条');
  expect(get('[data-request-meta]').textContent).toContain('trace-first');
  click('[data-follow]');
  expect(get('[data-request-meta]').textContent).toContain('trace-109');
  server.send(request('newer'), end('newer'));
  await vi.waitFor(() => expect(get('[data-request-meta]').textContent).toContain('trace-newer'));
  expect(document.querySelector('[data-request-id="first"]')).toBeNull();
});

it('浏览接口不会打断监听，停止失败时保留原图，重新选择成功后才清空记录', async () => {
  const server = fixture();
  await mount();
  await choose();
  click('[data-continuous]');
  click('[data-probe]');
  await vi.waitFor(() => expect(server.subscriptions).toHaveLength(1));
  server.send(request('a'), end('a'));
  await vi.waitFor(() => expect(get('[data-request-meta]').textContent).toContain('trace-a'));
  const diagram = get('.cg-diagram');
  click('[data-switch]');
  click('[data-close-picker]');
  expect(server.stops).toEqual([]);
  server.handler.mockResolvedValueOnce(
    Response.json({ code: 503, message: '暂时无法停止' }, { status: 503 }),
  );
  click('[data-switch]');
  click('.cg-route[aria-label^="POST "]');
  await vi.waitFor(() => expect(get('[data-probe-message]').textContent).toContain('暂时无法停止'));
  expect(get('.cg-diagram')).toBe(diagram);
  expect(get('[data-route-method]').textContent).toBe('GET');
  expect(get('[data-request-meta]').textContent).toContain('trace-a');
  click('[data-switch]');
  click('.cg-route[aria-label^="POST "]');
  await vi.waitFor(() => expect(get('[data-route-method]').textContent).toBe('POST'));
  expect(server.stops).toEqual([{ sessionId: 'sid' }]);
  expect(get('[data-probe]').textContent).toBe('开启监听');
  expect(document.querySelectorAll('[data-request-id]')).toHaveLength(0);
  expect(get<HTMLInputElement>('[data-next]').checked).toBe(true);
});

it('开启失败不会清除上一会话的结果', async () => {
  const server = fixture();
  await mount();
  await choose();
  click('[data-probe]');
  await vi.waitFor(() => expect(server.subscriptions).toHaveLength(1));
  server.send(request('first'), end('first'), {
    type: 'status',
    state: 'stopped',
    seq: 0,
    message: '已捕获一次请求',
  });
  await vi.waitFor(() => expect(get('[data-probe-status]').textContent).toBe('已捕获一次请求'));
  server.handler.mockResolvedValueOnce(
    Response.json({ code: 409, message: '当前会话已有监听' }, { status: 409 }),
  );
  click('[data-probe]');
  await vi.waitFor(() =>
    expect(get('[data-probe-message]').textContent).toContain('当前会话已有监听'),
  );
  expect(get('[data-request-meta]').textContent).toContain('trace-first');
  expect(get('[data-probe]').textContent).toBe('开启监听');
});

it('不读取业务会话的服务隐藏用户筛选，切换到业务服务后恢复', async () => {
  const server = fixture({
    list: [
      {
        id: 'gateway-service',
        name: '网关',
        supportsUserFilter: false,
        instances: [{ id: '1', name: 'a' }],
      },
      {
        id: 'system-service',
        name: '系统',
        supportsUserFilter: true,
        instances: [{ id: '2', name: 'b' }],
      },
    ],
  });
  await mount();
  await choose();
  expect(get('[data-user-input]').hidden).toBe(true);
  click('[data-switch]');
  change('[data-project]', 'system-service');
  await vi.waitFor(() => expect(get('[data-catalog]').hidden).toBe(false));
  await choose();
  expect(get('[data-user-input]').hidden).toBe(false);
  change('[data-user-input]', '42');
  change('[data-trace-input]', 'ABCD');
  click('[data-probe]');
  await vi.waitFor(() =>
    expect(server.starts[0]).toMatchObject({
      project: 'system-service',
      userId: '42',
      traceId: 'abcd',
    }),
  );
});

it('注册中心跳转后只扫描指定服务，不会先加载默认服务', async () => {
  const server = fixture();
  cleanup = await initCallGraphUI('NestCloud');
  await vi.waitFor(() => expect(server.scans).toEqual([{ project: 'NestCloud' }]));
  expect(get<HTMLSelectElement>('[data-project]').value).toBe('NestCloud');
});

it('指定服务离线时给出提示，手动选择其他在线服务后可正常扫描', async () => {
  const server = fixture();
  cleanup = await initCallGraphUI('offline-orders');
  await vi.waitFor(() =>
    expect(get('[data-project-loading]').textContent).toContain(
      'offline-orders 尚未接入监控或已离线',
    ),
  );
  expect(server.scans).toEqual([]);
  expect(get<HTMLSelectElement>('[data-project]').value).toBe('');
  change('[data-project]', 'gateway-service');
  await vi.waitFor(() => expect(server.scans).toEqual([{ project: 'gateway-service' }]));
});
