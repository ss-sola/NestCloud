// @vitest-environment jsdom
import { File as LocalFile } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { online, type TraceLogEntry } from '../../../console/trace-log/api';

const traceId = 'c'.repeat(32);
const job = '教学 / 试用+1';
const service = 'api';
const route = '/course';
const template = readFileSync('public/html/trace-log.html', 'utf8');
const timestampNs = '1700000000123000000';
const log = (source: string, entryId: string): TraceLogEntry => ({
  job: source,
  entryId,
  service,
  instance: '1',
  instanceAddress: null,
  level: 'INFO',
  timestampNs,
  message: JSON.stringify({
    schemaVersion: 1,
    traceId,
    spanId: '1'.repeat(16),
    kind: 'http',
    name: route,
    method: 'GET',
    status: 200,
    durationMs: 1900,
    outcome: 'succeeded',
    startedAtMs: 1700000000123,
  }),
});
const data = (payload: unknown) => Response.json({ code: 200, data: payload });
const rank = {
  service,
  method: 'GET',
  route,
  count: 20,
  slowCount: 12,
  averageMs: 1488,
  p95Ms: 2480,
  maxMs: 2480,
  job,
};
const selected = { traceId, timestampNs, job, durationMs: 2480, status: 200 };

function mockApi(handler: (url: URL, signal?: AbortSignal | null) => Response | Promise<Response>) {
  const requests: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      if (input === 'html/trace-log.html') return new Response(template);
      const url = new URL(input);
      requests.push(url);
      return handler(url, init?.signal);
    }),
  );
  return requests;
}
let cleanup: (() => void) | undefined;
async function mount() {
  const module = await vi.importActual<{ initTraceLogUI(): Promise<() => void> }>(
    '../../../console/trace-log/main.ts',
  );
  cleanup = await module.initTraceLogUI();
}
function find<T extends HTMLElement = HTMLElement>(selector: string) {
  const item = document.querySelector<T>(selector);
  if (!item) throw new Error(selector + ' 缺失：' + document.body.textContent?.trim().slice(-220));
  return item;
}
function sourceOptions() {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[data-job-options] [role="option"]'),
    (item) => item.textContent,
  );
}
function press(name: string) {
  const control = Array.from(document.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === name,
  );
  if (!control) throw new Error('没有找到按钮 ' + name);
  control.click();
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
});
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('所有来源为默认项，列表和详情通过同源会话查询并原样传递含空格的来源', async () => {
  const requests = mockApi((url) => {
    if (url.pathname.endsWith('/sources'))
      return data({ configured: true, jobs: [job, 'another', job, '', '   '] });
    if (url.pathname.endsWith('/errors'))
      return data({
        list: [
          {
            traceId,
            timestampNs,
            job,
            service,
            operation: 'GET /course',
            status: 500,
            kind: 'http',
          },
        ],
        truncated: false,
      });
    return data({ list: [log(job, 'one')], truncated: false });
  });
  await mount();
  await vi.waitFor(() => expect(find('[data-list]').textContent).toContain('GET /course'));
  expect(requests.map((url) => url.pathname)).toEqual([
    '/public/api/trace-logs/sources',
    '/public/api/trace-logs/errors',
  ]);
  expect(requests[1].searchParams.has('job')).toBe(false);
  expect(requests[1].searchParams.get('kind')).toBe('http');
  const select = find<HTMLInputElement>('[data-jobs]');
  expect(select.placeholder).toBe('全部来源');
  expect(select.value).toBe('');
  expect(sourceOptions()).toEqual([job, 'another']);
  expect(document.querySelector('[data-custom-job]')).toBeNull();
  select.click();
  find('[data-job-options] [role=option]').click();
  expect(select.value).toBe(job);
  find<HTMLInputElement>('[data-search]').value = service;
  find<HTMLInputElement>('[data-status]').value = '500';
  press('查询');
  await vi.waitFor(() => expect(find('.nctl-id').textContent).toBe(traceId));
  expect(requests.at(-1)?.searchParams.get('job')).toBe(job);
  expect(requests.at(-1)?.searchParams.get('status')).toBe('500');
  find('.nctl-id').click();
  await vi.waitFor(() => expect(find('[data-export]').hidden).toBe(false));
  expect(requests.at(-1)?.pathname).toBe('/public/api/trace-logs');
  expect(requests.at(-1)?.searchParams.get('job')).toBe(job);
  press('返回错误链路');
  expect(select.value).toBe(job);
  expect(find<HTMLInputElement>('[data-search]').value).toBe(service);
});

it('同一 traceId 跨来源时先选择，来源切换、续页、匿名来源详情可用', async () => {
  const requests = mockApi((url) => {
    if (url.pathname.endsWith('/sources')) return data({ configured: true, jobs: [job] });
    if (url.pathname.endsWith('/errors')) return data({ list: [], truncated: false });
    if (url.pathname.endsWith('/detail')) return data({ message: '{}' });
    if (url.searchParams.has('structureBeforeNs'))
      return data({ list: [log(job, 'a'), log('', 'b')], truncated: false });
    return data({
      list: [log(job, 'a')],
      truncated: true,
      nextStructureBeforeNs: '1700000000123000000',
    });
  });
  await mount();
  await vi.waitFor(() => expect(find('[data-list]').textContent).toContain('当前范围内'));
  find<HTMLInputElement>('[data-search]').value = traceId.toUpperCase();
  press('查询');
  await vi.waitFor(() => expect(document.querySelectorAll('.nctl-choice')).toHaveLength(2));
  expect(requests.at(-1)?.searchParams.get('traceId')).toBe(traceId);
  expect(requests.at(-1)?.searchParams.get('structureBeforeNs')).toBe(timestampNs);
  expect(find('[data-export]').hidden).toBe(true);
  find('.nctl-choice').click();
  expect(find('[data-trace-meta]').textContent).toContain('1 条日志');
  press('切换来源');
  expect(document.querySelectorAll('.nctl-choice')).toHaveLength(2);
  await online.detail({ traceId, entryId: 'b', scope: { job: '' } }, new AbortController().signal);
  expect(requests.at(-1)?.searchParams.get('unnamedOnly')).toBe('true');
  expect(requests.at(-1)?.searchParams.has('job')).toBe(false);
});

it('排行展开按行来源查询，进入瀑布图并保留列表位置，过期请求不会覆盖已切换的页面', async () => {
  const requests = mockApi((url) => {
    if (url.pathname.endsWith('/sources')) return data({ configured: true, jobs: [job] });
    if (url.pathname.endsWith('/errors')) return data({ list: [], truncated: false });
    if (url.pathname.endsWith('/ranking')) return data({ list: [rank] });
    if (url.pathname.endsWith('/slow')) return data({ list: [selected] });
    if (url.pathname.endsWith('/detail')) return data({ message: log(job, 'a').message });
    return data({ list: [log(job, 'a')], truncated: false });
  });
  await mount();
  await vi.waitFor(() => expect(find('[data-list]').textContent).toContain('当前范围内'));
  press('慢接口排行');
  await vi.waitFor(() => expect(find('[data-list]').textContent).toContain('60.0%'));
  find('.nctl-route').click();
  await vi.waitFor(() => expect(find('[data-list]').textContent).toContain('查看瀑布图'));
  const slow = requests.at(-1)!;
  expect(slow.searchParams.get('job')).toBe(job);
  expect(slow.searchParams.get('route')).toBe(route);
  expect(slow.searchParams.get('thresholdMs')).toBe('1000');
  press('查看瀑布图 →');
  await vi.waitFor(() => expect(find('.nct-waterfall').textContent).toContain('总耗时'));
  expect(
    requests
      .filter((url) => url.pathname.endsWith('/trace-logs') || url.pathname.endsWith('/detail'))
      .every((url) => url.searchParams.get('job') === job),
  ).toBe(true);
  press('返回慢接口排行');
  expect(find('.nctl-route').getAttribute('aria-expanded')).toBe('true');
});

it('选定日期包含结束日，来源发现与查询一致，再次查询可取消未完成的请求', async () => {
  let pendingSignal: AbortSignal | null | undefined;
  const requests = mockApi((url, signal) => {
    if (url.pathname.endsWith('/sources')) return data({ configured: true, jobs: [] });
    if (!url.searchParams.has('startAtMs')) {
      pendingSignal = signal;
      return new Promise<Response>((_, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason)),
      );
    }
    return data({ list: [], truncated: false });
  });
  await mount();
  await vi.waitFor(() => expect(pendingSignal).toBeDefined());
  find('[data-date]').click();
  const date = find('[data-day][aria-current="date"]').dataset.day!;
  find('[data-day][aria-current="date"]').click();
  find('[data-day][aria-current="date"]').click();
  press('查询');
  await vi.waitFor(() => expect(pendingSignal?.aborted).toBe(true));
  const start = new Date(date + 'T00:00:00');
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  for (const url of requests.slice(-2)) {
    expect(url.searchParams.get('startAtMs')).toBe(String(start.getTime()));
    expect(url.searchParams.get('endAtMs')).toBe(String(end.getTime()));
  }
});

it('未配置 Loki 时只读取一次来源，文件入口仍可用', async () => {
  const requests = mockApi(() => data({ configured: false, jobs: [] }));
  await mount();
  await vi.waitFor(() => expect(find('[data-source-info]').hidden).toBe(false));
  expect(requests).toHaveLength(1);
  expect(find<HTMLButtonElement>('[data-import]').disabled).toBe(false);
  press('慢接口排行');
  expect(requests).toHaveLength(1);
});

it('会话无在线日志权限时不重复发起查询，仍允许导入文件', async () => {
  const requests = mockApi(() =>
    Response.json({ code: 403, message: '在线日志查询已停用' }, { status: 403 }),
  );
  await mount();
  await vi.waitFor(() => expect(find('[data-source-text]').textContent).toBe('在线日志查询已停用'));
  press('慢接口排行');
  press('查询');
  expect(requests).toHaveLength(1);
  expect(find<HTMLButtonElement>('[data-import]').disabled).toBe(false);
});

it('首次来源列表延迟返回时不会覆盖手动链路查询或重复加载', async () => {
  let complete!: (response: Response) => void;
  const requests = mockApi((url) => {
    if (url.pathname.endsWith('/sources'))
      return new Promise<Response>((resolve) => {
        complete = resolve;
      });
    if (url.pathname.endsWith('/errors')) return data({ list: [], truncated: false });
    return data({ list: [log(job, 'one')], truncated: false });
  });
  await mount();
  find<HTMLInputElement>('[data-search]').value = traceId;
  press('查询');
  await vi.waitFor(() => expect(find('[data-export]').hidden).toBe(false));
  complete(data({ configured: true, jobs: [job] }));
  await vi.waitFor(() => expect(find('[data-job-options]').textContent).toContain(job));
  expect(requests.filter((request) => request.pathname.endsWith('/trace-logs'))).toHaveLength(1);
  expect(find('[data-detail]').hidden).toBe(false);
  press('返回错误链路');
  await vi.waitFor(() => expect(find('[data-list]').textContent).toContain('当前范围内'));
});

it('来源建议不可用时仍可在原输入框精确查询，清空恢复所有来源', async () => {
  const requests = mockApi((url) => {
    if (url.pathname.endsWith('/sources'))
      return Response.json({ code: 503, message: '来源查询暂不可用' }, { status: 503 });
    return data({ list: [], truncated: false });
  });
  await mount();
  await vi.waitFor(() => expect(find('[data-list]').textContent).toContain('当前范围内'));
  expect(find('[data-source-text]').textContent).toContain('来源查询暂不可用');
  const input = find<HTMLInputElement>('[data-jobs]');
  expect(sourceOptions()).toHaveLength(0);
  input.value = ' ' + job + ' ';
  press('查询');
  expect(requests.at(-1)?.searchParams.get('job')).toBe(' ' + job + ' ');
  input.value = '';
  press('查询');
  expect(requests.at(-1)?.searchParams.has('job')).toBe(false);
  expect(requests.at(-1)?.searchParams.has('unnamedOnly')).toBe(false);
});

it('更换日期移除无记录的旧来源，迟到的建议不覆盖直接输入的名称', async () => {
  let complete!: (response: Response) => void;
  const requests = mockApi((url) => {
    if (!url.pathname.endsWith('/sources')) return data({ list: [], truncated: false });
    if (!url.searchParams.has('startAtMs')) return data({ configured: true, jobs: ['old'] });
    return new Promise<Response>((resolve) => {
      complete = resolve;
    });
  });
  await mount();
  const input = find<HTMLInputElement>('[data-jobs]');
  const chooseToday = () => {
    find('[data-date]').click();
    find('[data-day][aria-current="date"]').click();
    find('[data-day][aria-current="date"]').click();
  };
  await vi.waitFor(() => expect(sourceOptions()).toHaveLength(1));
  input.value = 'old';
  chooseToday();
  complete(data({ configured: true, jobs: ['new'] }));
  await vi.waitFor(() => expect(input.value).toBe(''));
  expect(sourceOptions()).toEqual(['new']);
  input.value = 'new';
  chooseToday();
  input.value = 'manual/研发';
  complete(data({ configured: true, jobs: [] }));
  await vi.waitFor(() => expect(sourceOptions()).toHaveLength(0));
  expect(input.value).toBe('manual/研发');
  press('查询');
  expect(requests.at(-1)?.searchParams.get('job')).toBe(input.value);
});

it('结构分页遇到重复游标、未提供下一页或中途失败时保留可展示的部分并提示', async () => {
  const signal = new AbortController().signal;
  for (const failure of ['repeated', 'missing', 'failed']) {
    const requests = mockApi((url) => {
      if (url.searchParams.has('structureBeforeNs') && failure === 'failed')
        return Response.json({ code: 503 }, { status: 503 });
      return data({
        list: [log(job, 'a')],
        truncated: true,
        nextStructureBeforeNs: failure === 'missing' ? undefined : timestampNs,
      });
    });
    const page = await online.query(traceId, { job }, signal);
    expect(page.incompleteStructure).toBe(true);
    expect(page.list).toHaveLength(1);
    expect(requests).toHaveLength(failure === 'missing' ? 1 : 2);
  }
});

it('本地导入通过 Worker 读取，浏览列表、展开详情、统计排行都不请求服务器', async () => {
  const requests = mockApi(() => data({ configured: false, jobs: [] }));
  // jsdom 没有 Worker，通过消息桥运行实际的 worker 入口和索引逻辑。
  await vi.importActual('../../../console/trace-log/file-worker.ts');
  const dispatch = window.onmessage!;
  window.onmessage = null;
  const terminated = vi.fn();
  vi.stubGlobal(
    'Worker',
    class {
      constructor() {
        vi.stubGlobal('postMessage', (data: unknown) =>
          this.onmessage(new MessageEvent('message', { data })),
        );
      }
      onmessage!: (event: MessageEvent) => void;
      postMessage(data: unknown) {
        dispatch.call(window, new MessageEvent('message', { data }));
      }
      terminate = terminated;
    },
  );
  await mount();
  await vi.waitFor(() => expect(find('[data-source-info]').hidden).toBe(false));
  const original = JSON.stringify({
    ...JSON.parse(log(job, 'a').message),
    service,
    instance: '1',
    job,
  });
  const file = new LocalFile([original, '\nbroken'], 'offline.jsonl');
  const input = find<HTMLInputElement>('[data-picker]');
  Object.defineProperty(input, 'files', { value: [file] });
  input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(find('[data-list]').textContent).toContain(traceId));
  expect(find('[data-file-info]').textContent).toContain('已跳过 1 条无效记录');
  expect(find('[data-date]').textContent).toBe('文件全部日期');
  const field = find<HTMLInputElement>('[data-jobs]');
  expect(sourceOptions()).toEqual([job]);
  expect(field.value).toBe('');
  press('查看链路');
  await vi.waitFor(() => expect(find('[data-export]').hidden).toBe(false));
  expect(find('[data-trace-meta]').textContent).toContain(job);
  press('返回文件链路');
  press('慢接口排行');
  await vi.waitFor(() => expect(find('[data-list]').textContent).toContain('100.0%'));
  expect(requests).toHaveLength(1);
  find('[data-online]').click();
  expect(terminated).toHaveBeenCalledOnce();
  expect(find('[data-file-info]').hidden).toBe(true);
  expect(find('[data-date]').textContent).toBe('最近 24 小时');
});
