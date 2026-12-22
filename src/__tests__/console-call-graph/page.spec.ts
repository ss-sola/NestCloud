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
    probeEnabled: true,
    list: [
      { id: 'version', name: '版本服务', probeEnabled: true },
      { id: 'static', name: '静态服务', probeEnabled: false },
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
          reply({ project: form.project, framework: 'nestjs', routes, warnings: [] }),
        );
      case '/public/api/call-graph/graph':
        graphs.push(form);
        return Promise.resolve(reply(graph));
      case '/public/api/call-graph/start':
        starts.push(form);
        return Promise.resolve(reply({ sessionId: 'sid' }));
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
    startedAt: 1,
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

async function scan() {
  get('[data-scan-button]').click();
  await vi.waitFor(() => expect(get('[data-catalog]').hidden).toBe(false));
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

it.each([
  { options: { enabled: false }, hint: '当前实例未启用接口调用图。' },
  { options: { list: [] }, hint: '当前未配置可分析的项目。' },
])('没有可选项目时隐藏扫描和启动操作，提示 $hint', async ({ options, hint }) => {
  const server = fixture(options);
  await mount();
  expect(get('[data-project-hint]').textContent).toBe(hint);
  expect(get('[data-scan]').hidden).toBe(true);
  expect(get('[data-probe]').hidden).toBe(true);
  expect(server.scans).toHaveLength(0);
  expect(server.starts).toHaveLength(0);
});

it('加载失败可重试，实例或项目未开启探针时仅展示静态分析', async () => {
  const server = fixture({ probeEnabled: false });
  server.handler
    .mockResolvedValueOnce(new Response(template))
    .mockResolvedValueOnce(Response.json({ code: 503, message: '暂不可用' }, { status: 503 }));
  await mount();
  expect(get('[data-error]').textContent).toBe('暂不可用');
  click('[data-retry]');
  await vi.waitFor(() => expect(get('[data-project-hint]').textContent).toContain('探针未启用'));
  expect(get<HTMLSelectElement>('[data-project]').value).toBe('version');
  await scan();
  expect(get<HTMLButtonElement>('[data-probe]').disabled).toBe(true);
  await choose();
  expect(get('[data-node-id="service:14"]').dataset.state).toBe('idle');
  expect(server.starts).toEqual([]);
  expect(server.scans).toEqual([{ project: 'version' }]);
  expect(server.graphs).toEqual([{ project: 'version', routeId: first.id }]);
});

it('仅显示配置项目，分页检索接口。切换弹窗和全屏不重建已选图', async () => {
  const server = fixture({}, [
    first,
    second,
    ...Array.from({ length: 50 }, (_, i) => ({ ...first, id: 'item-' + i, path: '/item/' + i })),
  ]);
  await mount();
  change('[data-project]', 'static');
  expect(get('[data-project-hint]').textContent).toContain('仅支持静态分析');
  await scan();
  expect(get<HTMLButtonElement>('[data-probe]').disabled).toBe(true);
  expect(document.querySelectorAll('.cg-route')).toHaveLength(50);
  click('[data-more]');
  expect(document.querySelectorAll('.cg-route')).toHaveLength(52);
  change('[data-search]', 'POST version', 'input');
  expect(document.querySelectorAll('.cg-route')).toHaveLength(1);
  await choose('POST');
  const diagram = get('.cg-diagram');
  click('[data-switch]');
  expect(get<HTMLDialogElement>('[data-picker]').open).toBe(true);
  click('[data-close-picker]');
  click('[data-fullscreen]');
  expect(get('.nc-call-graph').hasAttribute('data-expanded')).toBe(true);
  click('[data-fullscreen]');
  expect(get('.cg-diagram')).toBe(diagram);
  expect(server.graphs).toEqual([{ project: 'static', routeId: second.id }]);
});

it('切换时取消旧的静态分析，即使较慢的请求最后完成也不会覆盖新图', async () => {
  const server = fixture();
  await mount();
  await scan();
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

it('新请求清除旧连线选择，手动选择历史请求不重复播放成功返回提示', async () => {
  const server = fixture();
  await mount();
  await scan();
  await choose();
  const animate = vi.fn(() => ({}));
  Object.defineProperty(SVGElement.prototype, 'animate', { configurable: true, value: animate });
  try {
    click('[data-probe]');
    await vi.waitFor(() => expect(server.subscriptions).toHaveLength(1));
    server.send(request('old'), ...calls(1, 'old', 'past'));
    await vi.waitFor(() =>
      expect(get('[data-node-id="service:14"]').dataset.state).toBe('completed'),
    );
    expect(animate).not.toHaveBeenCalled();
    click('[data-from="http:entry"][data-to="service:14"]');
    expect(document.querySelectorAll('[data-endpoint=true]')).toHaveLength(2);
    server.live();
    server.send(request('new'), ...calls(1, 'new', 'live'));
    await vi.waitFor(() => expect(animate).toHaveBeenCalledOnce());
    expect(document.querySelectorAll('[data-endpoint=true]')).toHaveLength(0);
    click('[data-node-id="service:14"]');
    expect(get('.cg-details').textContent).toContain('live-out');
    change('[data-request]', 'old');
    expect(get('.cg-details').textContent).toContain('past-out');
    change('[data-request]', 'new');
    expect(get('.cg-details').textContent).toContain('live-out');
    expect(animate).toHaveBeenCalledOnce();
  } finally {
    Reflect.deleteProperty(SVGElement.prototype, 'animate');
  }
});

it('收起分支后能定位，过滤中间节点只连接最近可见调用方，连线支持键盘高亮', async () => {
  fixture();
  await mount();
  await scan();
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

it('探针恢复、断线重连、HTTP 详情合并和离开页面回收共用原会话', async () => {
  const server = fixture({ activeSession: { project: 'version', sessionId: 'running' } });
  await mount();
  await choose();
  expect(server.starts).toEqual([]);
  expect(server.subscriptions[0].searchParams.get('sessionId')).toBe('running');
  server.send({ type: 'status', seq: 0, state: 'listening', port: 40001 }, request('one'), {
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
    responseBody: '请求成功',
  });
  await vi.waitFor(() => expect(get('.cg-details').textContent).toContain('请求成功'));
  expect(get('.cg-details').textContent).toContain('"id": 2');
  expect(get('.cg-details').textContent).toContain('参数');
  expect(get('.cg-details').textContent).toContain('origin');
  expect(get('[data-request-info]').textContent).toContain('HTTP 200');
  cleanup?.();
  expect(server.stops).toEqual([{ sessionId: 'running' }]);
  expect(document.querySelector('.nc-call-graph')).toBeNull();
});

it('单个订阅采集整个项目，16000 次调用分页、跳转和接口切换保持独立选择', async () => {
  const server = fixture();
  await mount();
  await scan();
  click('[data-probe]');
  await vi.waitFor(() => expect(server.subscriptions).toHaveLength(1));
  server.live();
  server.send(
    { type: 'status', seq: 0, state: 'listening', port: 40001 },
    { type: 'warning', seq: 0, message: '缺少映射' },
    { type: 'warning', seq: 0, message: '缺少映射' },
    request('a'),
    request('b', second),
    ...calls(1, 'b', 'POST-1'),
  );
  for (let offset = 0; offset < 16000; offset += 250) {
    const batch: AgentEvent[] = [];
    for (let i = offset + 1; i <= offset + 250; i++) batch.push(...calls(i, 'a', 'GET-' + i));
    server.send(...batch);
  }
  await choose();
  await vi.waitFor(() =>
    expect(get('[data-node-id="service:14"]').textContent).toContain('16000 次'),
  );
  expect(get('[data-node-id="service:14"]').textContent).toContain('#1 #2 #3 …');
  expect(get('[data-probe-status]').textContent).toContain('40001');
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
  change('[data-request]', 'a');
  click('[data-switch]');
  expect(get<HTMLSelectElement>('[data-project]').disabled).toBe(true);
  await choose('POST');
  click('[data-node-id="service:14"]');
  expect(get('.cg-details').textContent).toContain('POST-1-out');
  expect(get<HTMLSelectElement>('[data-request]').options).toHaveLength(2);
  click('[data-switch]');
  await choose();
  expect(get<HTMLSelectElement>('[data-request]').value).toBe('a');
  expect(server.starts).toEqual([{ project: 'version' }]);
  expect(server.subscriptions).toHaveLength(1);
  expect(server.stops).toEqual([]);
  server.send({ type: 'status', state: 'stopped', seq: 0 });
  await vi.waitFor(() => expect(get('[data-probe-status]').textContent).toContain('探针已停止'));
  expect(get('[data-probe]').textContent).toBe('启动探针');
}, 15000);

it('探针运行期间静态快照过期时自动恢复，保留已有请求和原订阅', async () => {
  const server = fixture();
  await mount();
  await scan();
  await choose();
  click('[data-probe]');
  await vi.waitFor(() => expect(server.subscriptions).toHaveLength(1));
  server.send(request('old'), ...calls(1, 'old', 'kept'));
  await vi.waitFor(() => expect(get<HTMLSelectElement>('[data-request]').options).toHaveLength(2));
  click('[data-switch]');
  server.handler.mockResolvedValueOnce(
    Response.json({ code: 409, message: '请重新扫描该项目' }, { status: 409 }),
  );
  await choose('POST');
  expect(server.scans).toEqual([{ project: 'version' }, { project: 'version' }]);
  click('[data-switch]');
  await choose();
  click('[data-node-id="service:14"]');
  expect(get('.cg-details').textContent).toContain('kept-out');
  expect(server.subscriptions).toHaveLength(1);
  expect(server.starts).toHaveLength(1);
  expect(server.stops).toHaveLength(0);
});

it('静态图冲突不会导致后台无限重扫，非活动探针仍由用户手动扫描', async () => {
  const server = fixture();
  await mount();
  await scan();
  server.handler.mockResolvedValueOnce(
    Response.json({ code: 409, message: '请重新扫描该项目' }, { status: 409 }),
  );
  click('.cg-route');
  await vi.waitFor(() => expect(get('[data-error]').textContent).toContain('请重新扫描'));
  expect(server.scans).toHaveLength(1);
});
