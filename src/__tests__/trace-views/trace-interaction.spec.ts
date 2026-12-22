// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TraceLogEntry } from '../../../console/trace-log/api';
import { mountTraceViews, type TraceViewOptions } from '../../../console/trace-log/views/main';

const traceId = 'a'.repeat(32);
const span = (i: number) => i.toString(16).padStart(16, '0');
const host = document.createElement('section');
const start = 1_795_269_821_000;
let dispose: (() => void) | undefined;

function event(index: number, fields: object, service = 'system-service'): TraceLogEntry {
  const payload = {
    schemaVersion: 1,
    traceId,
    spanId: span(index),
    startedAtMs: start + index,
    kind: 'method',
    name: 'FileService.load',
    durationMs: 10,
    outcome: 'succeeded',
    ...fields,
  };
  return {
    entryId: 'entry-' + index,
    service,
    instance: service + '-127.0.0.1-3200',
    instanceAddress: '127.0.0.1:3200',
    timestampNs: String(payload.startedAtMs) + '000000',
    level: 'INFO',
    message: JSON.stringify(payload),
  };
}
function mount(entries: TraceLogEntry[], options: Partial<TraceViewOptions> = {}) {
  const detail = vi.fn(async (entryId: string, _signal: AbortSignal) => ({
    message: entries.find((entry) => entry.entryId === entryId)!.message,
  }));
  dispose = mountTraceViews(host, {
    traceId,
    entries,
    truncated: false,
    incompleteStructure: false,
    detail,
    ...options,
  });
  return detail;
}
function get<T extends Element = HTMLElement>(selector: string): T {
  const result = host.querySelector<T>(selector);
  if (!result) throw new Error('未找到元素 ' + selector);
  return result;
}
function click(selector: string) {
  get(selector).dispatchEvent(new MouseEvent('click', { bubbles: true }));
}
function action(label: string) {
  const target = Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent === label && !button.closest('[hidden]'),
  );
  if (!target) throw new Error('未找到按钮 ' + label);
  target.click();
}
function enter(selector: string, value: string) {
  const field = get<HTMLInputElement>(selector);
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  document.body.append(host);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    fn(performance.now() + 1000);
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  // jsdom 尚未实现原生 dialog 的显示和关闭。
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    },
  });
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  host.remove();
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('点击方法才读原文，展示调用编号、入参、截断标记、关联日志和失败重试', async () => {
  const payload = {
    schemaVersion: 1,
    kind: 'method',
    name: 'FileService.load',
    methodDetails: {
      input: { state: 'captured', value: { item: '<img src=x onerror=alert(1)>' } },
      output: { state: 'truncated', value: { found: true } },
    },
  };
  const detail = vi
    .fn()
    .mockRejectedValueOnce(new Error('连接中断'))
    .mockResolvedValue({ message: JSON.stringify(payload) });
  mount(
    [
      event(1, {}),
      {
        ...event(1, { context: 'GlobalExceptionFilter', kind: 'http', status: 500 }),
        entryId: 'problem',
      },
    ],
    { detail },
  );
  expect(detail).not.toHaveBeenCalled();
  click('[data-node-kind=method]');
  expect(get('dialog').getAttribute('aria-label')).toBe('方法详情 FileService.load');
  expect(get('dialog .nct-dialog-context').textContent).toContain('#1');
  await vi.waitFor(() => expect(get('dialog').textContent).toContain('连接中断'));
  action('重试');
  await vi.waitFor(() => expect(get('dialog').textContent).toContain('已截断'));
  expect(get('.nct-payload').textContent).toContain('<img src=x onerror=alert(1)>');
  expect(host.querySelector('img')).toBeNull();
  expect(get('.nct-payload').textContent).toContain('"found": true');
  const raw = get<HTMLDetailsElement>('.nct-raw');
  raw.open = true;
  await vi.waitFor(() =>
    expect(raw.querySelector('code')?.textContent).toBe(JSON.stringify(payload, null, 2)),
  );
  expect(detail).toHaveBeenCalledTimes(2);
  get<HTMLDetailsElement>('.nct-related details').open = true;
  await vi.waitFor(() =>
    expect(detail).toHaveBeenLastCalledWith('problem', expect.any(AbortSignal)),
  );
  const signal = detail.mock.lastCall![1] as AbortSignal;
  action('关闭');
  expect(signal.aborted).toBe(true);
  expect(host.querySelector('dialog')).toBeNull();
});

it('HTTP 200 业务失败仍可见，按需展开请求头并显示空响应', async () => {
  const detail = mount([
    event(1, {
      kind: 'http',
      method: 'GET',
      name: '/api/file?private=yes',
      status: 200,
      outcome: 'failed',
      httpDetails: {
        requestHeaders: { state: 'captured', value: { cookie: '[REDACTED]' } },
        query: { state: 'captured', value: { active: false } },
        params: { state: 'captured', value: {} },
        responseBody: { state: 'empty' },
      },
    }),
  ]);
  expect(get('[data-node-kind=service]').dataset.status).toBe('failed');
  click('[data-node-kind=service]');
  await vi.waitFor(() => expect(get('dialog').textContent).toContain('无正文'));
  expect(get('dialog h3').textContent).toBe('GET /api/file');
  expect(get('dialog .nct-status').textContent).toBe('HTTP 200 · 失败');
  expect(get('dialog').textContent).not.toContain('路径参数');
  expect(get('dialog').textContent).toContain('"active": false');
  expect(get<HTMLDetailsElement>('dialog details.nct-field').open).toBe(false);
  expect(detail).toHaveBeenCalledTimes(1);
});

it('回放保留 Worker 的重试序号，点击合并节点打开当前执行', () => {
  const queue = { kind: 'queue', name: 'indexAttachment', queue: 'files', jobId: 'job-9' };
  const detail = mount([
    event(1, { ...queue, phase: 'enqueue' }),
    event(
      2,
      { ...queue, phase: 'process', attempt: 1, parentSpanId: span(1), outcome: 'failed' },
      'file-worker',
    ),
    event(3, { ...queue, phase: 'process', attempt: 2, parentSpanId: span(1) }, 'file-worker'),
  ]);
  expect(get('[data-node-kind=worker]').dataset.repeatCount).toBe('2');
  expect(get('[data-node-kind=worker]').getAttribute('aria-label')).toContain('1 次失败');
  action('下一步');
  action('下一步');
  action('下一步');
  expect(get('.nc-graph-step').textContent).toBe('#3 Worker indexAttachment · 第 2 次');
  expect(get('[data-node-kind=worker]').dataset.playbackState).toBe('running');
  expect(get('[data-node-kind=worker] .nc-graph-running-meteors')).toBeTruthy();
  click('[data-node-kind=worker]');
  expect(get('.nct-detail h4').textContent).toBe('执行 #3 · 第 2 次尝试');
  expect(detail).toHaveBeenLastCalledWith('entry-3', expect.any(AbortSignal));
  click('[aria-label="查看 #2 · 失败"]');
  expect(detail).toHaveBeenLastCalledWith('entry-2', expect.any(AbortSignal));
  action('关闭');
  action('重置');
  expect(host.querySelector('.nc-graph-running-meteors')).toBeNull();
});

it('重复方法按次展开，键盘点击方法边只联动两端，按名称过滤后可恢复', async () => {
  mount([
    event(1, { kind: 'http', name: '/root', method: 'GET' }),
    event(2, { parentSpanId: span(1) }),
    event(3, { parentSpanId: span(1) }),
    event(4, { parentSpanId: span(1), name: 'FileService.save' }),
  ]);
  const edge = get('[aria-label="方法连线 #1 → #2"]');
  edge.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(edge.getAttribute('aria-pressed')).toBe('true');
  expect(
    [...host.querySelectorAll('[data-edge-linked=true]')].map((item) =>
      item.getAttribute('data-call-number'),
    ),
  ).toEqual(['1', '2']);
  click('[data-repeat-count="2"]');
  expect(get('.nct-detail h4').textContent).toBe('调用 #2');
  click('[aria-label="查看 #3 · 成功"]');
  expect(get('.nct-detail h4').textContent).toBe('调用 #3');
  action('关闭');
  action('过滤方法');
  enter('.nct-filter input[type=search]', 'save');
  expect(host.querySelectorAll('.nct-method')).toHaveLength(1);
  get<HTMLInputElement>('.nct-method input').click();
  expect(host.querySelector('[data-call-number="4"]')).toBeNull();
  action('清除过滤');
  expect(get('[data-call-number="4"]')).toBeTruthy();
  click('[aria-label="缩小"]');
  expect(get('output').textContent).toBe('80%');
  click('[aria-label="定位 FileService.save"]');
  expect(get('output').textContent).toBe('100%');
  expect(get('[data-call-number="4"]').dataset.selected).toBe('true');
  expect(host.querySelectorAll('[data-highlight=true]')).toHaveLength(1);
  expect(get('.nct-filter').hidden).toBe(true);
  expect(document.activeElement).toBe(get('.nct-viewport'));
  action('全屏');
  expect(host.querySelector('.nct-fullscreen')).not.toBeNull();
  action('退出全屏');
});

it('瀑布图切换 HTTP 请求、响应和日志原文时复用当前详情', async () => {
  const detail = mount(
    [
      event(1, {
        kind: 'http',
        method: 'POST',
        name: '/orders',
        httpDetails: {
          query: { state: 'captured', value: { show: false } },
          requestBody: { state: 'captured', value: { amount: 0 } },
          responseBody: { state: 'truncated', value: { detail: 'ok' } },
        },
      }),
    ],
    { initialView: 'waterfall' },
  );
  await vi.waitFor(() => expect(get('.nct-inspector').textContent).toContain('查询参数'));
  expect(get('.nct-inspector').textContent).toContain('"amount": 0');
  action('出参');
  expect(get('.nct-inspector').textContent).toContain('已截断');
  expect(get('.nct-inspector').textContent).not.toContain('查询参数');
  action('日志原文');
  expect(get('.nct-inspector code').textContent).toContain('"httpDetails"');
  expect(detail).toHaveBeenCalledTimes(1);
});

it('两种视图共用最低耗时，隐藏中间节点后保留完整时间轴、下游和入参', async () => {
  mount([
    event(1, { kind: 'http', name: '/course', method: 'GET', durationMs: 100, startedAtMs: start }),
    event(2, { parentSpanId: span(1), durationMs: 0.1 }),
    event(3, {
      parentSpanId: span(2),
      durationMs: 80,
      startedAtMs: start + 8,
      name: 'CourseService.find',
      methodDetails: { input: { state: 'captured', value: { courseId: 21764 } } },
    }),
  ]);
  enter('.nct-duration input', '0.2');
  expect(host.querySelectorAll('[data-call-id]')).toHaveLength(2);
  expect(get('[data-via-hidden=true]')).toBeTruthy();
  action('瀑布图');
  expect(get('.nct-metrics').textContent).toContain('80.0%');
  expect(get('.nct-stat-heading').textContent).toContain('总耗时 100 ms');
  await vi.waitFor(() => expect(get('.nct-inspector').textContent).toContain('21764'));
  expect(get('.nct-line[data-longest=true] .nct-track i').style.width).toBe('80%');
  action('收起全部');
  expect(host.querySelectorAll('.nct-line')).toHaveLength(1);
  action('展开全部');
  enter('.nct-duration input', '100.1');
  expect(host.querySelectorAll('.nct-line')).toHaveLength(0);
  action('调用图');
  expect(get('.nct-no-calls').hidden).toBe(false);
  click('[aria-label="清除耗时筛选"]');
  expect(host.querySelectorAll('[data-call-id]')).toHaveLength(3);
});

it('切换瀑布节点后取消旧详情，迟到响应不能覆盖当前节点', async () => {
  let resolveOld!: (response: { message: string }) => void;
  const pending = new Promise<{ message: string }>((resolve) => {
    resolveOld = resolve;
  });
  const detail = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ message: 'current' });
  mount([event(1, { name: 'First' }), event(2, { name: 'Second' })], {
    detail,
    initialView: 'waterfall',
  });
  const firstSignal = detail.mock.calls[0][1] as AbortSignal;
  action('Second');
  expect(firstSignal.aborted).toBe(true);
  resolveOld({ message: 'old' });
  await vi.waitFor(() => expect(get('.nct-inspector').textContent).toContain('current'));
  expect(get('.nct-inspector').textContent).not.toContain('old');
  const lastSignal = detail.mock.lastCall![1] as AbortSignal;
  dispose?.();
  dispose = undefined;
  expect(lastSignal.aborted).toBe(true);
  expect(host.childElementCount).toBe(0);
});

it('长链路仅创建可见行和缓冲区，滚动至末尾仍可选择最后一条记录', () => {
  const count = 3000;
  const entries = Array.from({ length: count }, (_, index) =>
    event(index + 1, { name: 'Service.read' + index, parentSpanId: index ? span(1) : undefined }),
  );
  const detail = mount(entries, { initialView: 'waterfall' });
  expect(host.querySelectorAll('.nct-line').length).toBeLessThan(30);
  expect(detail).toHaveBeenCalledTimes(1);
  const chart = get('.nct-chart');
  chart.scrollTop = Number.parseFloat(get('.nct-rows').style.height) - 420;
  chart.dispatchEvent(new Event('scroll'));
  expect(host.querySelectorAll('.nct-line').length).toBeLessThan(30);
  expect(detail).toHaveBeenCalledTimes(1);
  action('Service.read2999');
  expect(detail).toHaveBeenLastCalledWith('entry-3000', expect.any(AbortSignal));
  expect(get('.nct-inspector strong').textContent).toBe('Service.read2999');
});
