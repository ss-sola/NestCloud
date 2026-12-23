import type {
  ErrorResult,
  RankedRoute,
  RankingFilters,
  SlowRequest,
  TraceLogScope,
  TraceSource,
} from './api.js';
import type { FilePage } from './file-index.js';
import { button, el, formatDuration, formatTraceLogTime } from './views/dom.js';

export type OpenTrace = (
  traceId: string,
  scope: TraceLogScope,
  view?: 'graph' | 'waterfall',
) => void;
export const filePageSize = 20;
const rankingPageSize = 10;

export function jobLabel(job: string) {
  return job.trim() ? job : '—';
}

function table(caption: string, headers: string[]) {
  const grid = el('table', 'table align-middle mb-0 nctl-table');
  grid.setAttribute('aria-label', caption);
  const row = grid.createTHead().insertRow();
  for (const title of headers) {
    const heading = el('th', '', title);
    heading.scope = 'col';
    row.append(heading);
  }
  return { grid, body: grid.createTBody() };
}

function badge(status?: number | null, failed = false) {
  const label = status ? 'HTTP ' + status : '请求失败';
  return el(
    'span',
    failed || (status && status >= 400) ? 'nctl-badge nctl-failure' : 'nctl-badge',
    label,
  );
}

function traceButton(id: string, open: () => void) {
  const control = button(id, open, 'nctl-link nctl-id');
  control.title = id;
  control.setAttribute('aria-label', '查看链路 ' + id);
  return control;
}

function rowAction(row: HTMLTableRowElement, open: () => void) {
  row.className = 'nctl-clickable';
  row.onclick = (event) => {
    if (
      event.target instanceof Element &&
      !event.target.closest('button') &&
      !window.getSelection()?.toString()
    )
      open();
  };
}

interface PageNavigation {
  page: number;
  go: (page: number) => void;
}

interface Pagination extends PageNavigation {
  count: number;
  size: number;
}

interface SampleQuery {
  row: RankedRoute;
  filters: RankingFilters;
  source: TraceSource;
}

function pageNavigation(host: HTMLElement, { count, size, page, go }: Pagination) {
  const pages = Math.ceil(count / size);
  host.hidden = pages <= 1;
  if (host.hidden) return;
  const previous = button('上一页', () => go(page - 1), 'btn btn-sm btn-outline-secondary');
  const next = button('下一页', () => go(page + 1), 'btn btn-sm btn-outline-secondary');
  previous.disabled = page === 0;
  next.disabled = page >= pages - 1;
  host.replaceChildren(
    el('span', '', '共 ' + count.toLocaleString('zh-CN') + ' 条'),
    previous,
    el('span', '', page + 1 + ' / ' + pages),
    next,
  );
}

function sampleTable(samples: SlowRequest[], filters: RankingFilters, openTrace: OpenTrace) {
  const { grid, body } = table('最近慢请求', ['请求时间', 'traceId', '状态', '耗时', '操作']);
  for (const item of samples) {
    const row = body.insertRow();
    const open = () => openTrace(item.traceId, { ...filters, job: item.job }, 'waterfall');
    rowAction(row, open);
    row.insertCell().textContent = formatTraceLogTime(item.timestampNs);
    row.insertCell().append(traceButton(item.traceId, open));
    row.insertCell().append(item.status ? badge(item.status) : '—');
    row.insertCell().textContent = formatDuration(item.durationMs);
    row.insertCell().append(button('查看瀑布图 →', open, 'nctl-link'));
  }
  return grid;
}

export class TraceTables {
  private readonly list: HTMLElement;
  private readonly pagination: HTMLElement;
  private readonly title: HTMLElement;
  private readonly openTrace: OpenTrace;
  private sampleRequest?: AbortController;

  constructor(root: HTMLElement, openTrace: OpenTrace) {
    this.list = root.querySelector<HTMLElement>('[data-list]')!;
    this.pagination = root.querySelector<HTMLElement>('[data-pagination]')!;
    this.title = root.querySelector<HTMLElement>('[data-title]')!;
    this.openTrace = openTrace;
  }

  clear() {
    this.sampleRequest?.abort();
    this.list.replaceChildren();
    this.list.scrollTop = 0;
    this.pagination.replaceChildren();
    this.pagination.hidden = true;
  }

  message(title: string, text: string, error = false) {
    this.clear();
    this.title.textContent = title;
    const message = el('p', error ? 'nctl-feedback nctl-error' : 'nctl-feedback', text);
    message.setAttribute('role', error ? 'alert' : 'status');
    this.list.append(message);
  }

  errors(result: ErrorResult, scope: TraceLogScope) {
    const title = '最近错误链路';
    if (!result.list.length) {
      this.message(title, '当前范围内没有失败的 HTTP 请求');
      return;
    }
    this.clear();
    this.title.textContent = title;
    const { grid, body } = table(title, [
      '错误接口',
      '服务',
      '日志来源',
      '最近出错时间',
      'traceId',
    ]);
    for (const item of result.list) {
      const row = body.insertRow();
      const open = () => this.openTrace(item.traceId, { ...scope, job: item.job });
      rowAction(row, open);
      const info = row.insertCell();
      info.className = 'nctl-operation';
      info.append(badge(item.status, true));
      if (item.operation) info.append(el('code', '', item.operation));
      row.insertCell().textContent = item.service || '—';
      row.insertCell().textContent = jobLabel(item.job);
      row.insertCell().textContent = formatTraceLogTime(item.timestampNs);
      row.insertCell().append(traceButton(item.traceId, open));
    }
    this.list.append(grid);
    if (result.truncated) this.list.append(el('p', 'nctl-feedback', '仅显示最近的部分错误链路'));
  }

  files(result: FilePage, scope: TraceLogScope, navigation: PageNavigation) {
    const title = '文件链路';
    if (!result.list.length) {
      this.message(title, '文件中没有符合条件的链路');
      return;
    }
    this.clear();
    this.title.textContent = title;
    const { grid, body } = table(title, [
      '链路入口',
      '日志来源',
      '开始时间',
      '事件数',
      'traceId',
      '操作',
    ]);
    for (const item of result.list) {
      const row = body.insertRow();
      const open = () => this.openTrace(item.traceId, { ...scope, job: item.job });
      rowAction(row, open);
      const info = row.insertCell();
      info.className = 'nctl-operation';
      info.append(el('code', '', item.operation), el('small', '', item.service));
      row.insertCell().textContent = jobLabel(item.job);
      row.insertCell().textContent = formatTraceLogTime(
        String(BigInt(item.startedAtMs) * 1_000_000n),
      );
      row.insertCell().textContent = item.count.toLocaleString('zh-CN');
      row.insertCell().append(traceButton(item.traceId, open));
      row.insertCell().append(button('查看链路', open, 'nctl-link'));
    }
    this.list.append(grid);
    pageNavigation(this.pagination, { count: result.total, size: filePageSize, ...navigation });
  }

  ranking(rows: RankedRoute[], filters: RankingFilters, source: TraceSource) {
    const title = '慢接口排行榜';
    if (!rows.length) {
      this.message(title, '当前范围内暂无 HTTP 请求');
      return;
    }
    this.title.textContent = title;
    const render = (page: number) => {
      this.clear();
      const { grid, body } = table(title, [
        '排名',
        '接口',
        '日志来源',
        '请求量',
        '平均耗时',
        'P95 耗时 ↓',
        '最大耗时',
        '慢请求占比',
      ]);
      grid.classList.add('nctl-ranking');
      const p95 = grid.tHead!.rows[0].cells[5];
      p95.setAttribute('aria-sort', 'descending');
      p95.title = '95% 的请求耗时在该值以内';
      const start = page * rankingPageSize;
      let expanded: HTMLTableRowElement | undefined;
      for (const [i, item] of rows.slice(start, start + rankingPageSize).entries()) {
        const row = body.insertRow();
        const toggle = () => {
          this.sampleRequest?.abort();
          const wasOpen = expanded === row;
          if (expanded) {
            expanded.removeAttribute('data-expanded');
            expanded.querySelector('button')?.setAttribute('aria-expanded', 'false');
            expanded.nextElementSibling?.remove();
            expanded = undefined;
          }
          if (wasOpen) return;
          expanded = row;
          row.dataset.expanded = 'true';
          control.setAttribute('aria-expanded', 'true');
          const detail = el('tr', 'nctl-samples');
          row.after(detail);
          const cell = detail.insertCell();
          cell.colSpan = 8;
          const samples = el('section');
          cell.append(samples);
          this.sampleRequest = new AbortController();
          void this.loadSamples(samples, { row: item, filters, source }, this.sampleRequest.signal);
        };
        rowAction(row, toggle);
        const rank = start + i + 1;
        row.insertCell().append(el('span', 'nctl-rank', rank));
        const info = row.insertCell();
        info.className = 'nctl-operation';
        const control = button('', toggle, 'nctl-route');
        control.setAttribute('aria-expanded', 'false');
        control.append(
          el('span', item.method === 'GET' ? 'nctl-badge' : 'nctl-badge nctl-post', item.method),
          el('code', '', item.route),
        );
        info.append(control, el('small', '', item.service));
        row.insertCell().textContent = jobLabel(item.job);
        row.insertCell().textContent = item.count.toLocaleString('zh-CN');
        row.insertCell().textContent = formatDuration(item.averageMs);
        const metric = el('div', 'nctl-metric');
        const bar = el('progress');
        bar.max = rows[0].p95Ms || 1;
        bar.value = item.p95Ms;
        bar.setAttribute('aria-hidden', 'true');
        metric.append(bar, formatDuration(item.p95Ms));
        row.insertCell().append(metric);
        row.insertCell().textContent = formatDuration(item.maxMs);
        const ratio = row.insertCell();
        ratio.title = item.slowCount + ' / ' + item.count;
        ratio.textContent = ((100 * item.slowCount) / item.count).toFixed(1) + '%';
      }
      this.list.append(grid);
      pageNavigation(this.pagination, {
        count: rows.length,
        size: rankingPageSize,
        page,
        go: render,
      });
    };
    render(0);
  }

  private async loadSamples(
    host: HTMLElement,
    { row, filters, source }: SampleQuery,
    signal: AbortSignal,
  ) {
    const message = el('p', 'nctl-feedback', '正在加载慢请求…');
    message.setAttribute('role', 'status');
    host.append(el('h3', '', '最近慢请求'), message);
    try {
      const list = await source.slow(filters, row, signal);
      if (signal.aborted) return;
      if (!list.length) message.textContent = '该时间范围内没有达到阈值的请求';
      else message.replaceWith(sampleTable(list, filters, this.openTrace));
    } catch (error) {
      if (signal.aborted) return;
      message.classList.add('nctl-error');
      message.textContent = error instanceof Error ? error.message : '慢请求查询失败。';
    }
  }
}
