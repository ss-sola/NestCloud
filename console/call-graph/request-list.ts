import { formatDuration, maxVisibleRequests, type RecordedRequest } from './apiCallTrace.js';
import { element, httpStatus, runningTime, updateText } from './elements.js';
import type { ProbeClient } from './probe.js';
import type { ProjectOption } from './types.js';

const refreshMs = 500;
const pad = (value: number) => String(value).padStart(2, '0');
function timestamp(epoch: number) {
  const date = new Date(epoch);
  return (
    [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join(':') +
    '.' +
    String(date.getMilliseconds()).padStart(3, '0')
  );
}

function identity(request: RecordedRequest) {
  return [
    request.traceId ? 'traceId ' + request.traceId : '请求 ' + request.requestId,
    request.userId ? '用户 ' + request.userId : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function requestState(request: RecordedRequest, interrupted: boolean, now: number) {
  const status = httpStatus(request, interrupted);
  const running = status.state === 'running';
  const durationMs =
    running && request.startedAt <= now ? now - request.startedAt : status.durationMs;
  const timing = running
    ? runningTime(request.startedAt, now)
    : durationMs === undefined
      ? ''
      : formatDuration(durationMs);
  const label = running
    ? '运行中'
    : status.status !== undefined
      ? 'HTTP ' + status.status
      : status.label;
  const failed =
    status.state === 'error' || Boolean(request.end?.aborted || request.end?.incomplete);
  return { state: status.state, label, timing, durationMs, failed };
}

interface Filters {
  text: string;
  failed: boolean;
  minimum: number;
}

class RequestRow {
  readonly button = element('button', 'cg-request');
  private readonly status = element('span', 'cg-request-status');
  private readonly timing = element('span', 'cg-timing');
  private readonly haystack: string;
  private prior?: RecordedRequest['end'];
  private interrupted?: boolean;
  private snapshot?: ReturnType<typeof requestState>;

  constructor(request: RecordedRequest, instance: string, select: (id: string) => void) {
    const { requestId } = request;
    const row = element('span', 'cg-request-line');
    const time = element('time', '', timestamp(request.startedAt));
    time.dateTime = new Date(request.startedAt).toISOString();
    row.append(time, this.status, this.timing);
    const where = element('span', 'cg-request-instance', instance);
    where.title = [instance, request.instanceId].filter(Boolean).join(' · ');
    const trace = element('span', 'cg-request-trace', identity(request));
    trace.title = trace.textContent!;
    this.haystack = [requestId, request.traceId, request.userId, request.instanceId, instance]
      .join(' ')
      .toLowerCase();
    this.button.append(row, where, trace);
    this.button.dataset.requestId = requestId;
    this.button.type = 'button';
    this.button.onclick = () => select(requestId);
  }

  update(request: RecordedRequest, interrupted: boolean, now: number) {
    if (
      this.snapshot &&
      this.prior === request.end &&
      this.interrupted === interrupted &&
      this.snapshot.state !== 'running'
    )
      return;
    this.prior = request.end;
    this.interrupted = interrupted;
    const status = requestState(request, interrupted, now);
    this.snapshot = status;
    if (this.button.dataset.state !== status.state) this.button.dataset.state = status.state;
    updateText(this.status, status.label);
    updateText(this.timing, status.timing);
    if (this.status.title !== status.label) this.status.title = status.label;
  }

  matches({ text, failed, minimum }: Filters) {
    const status = this.snapshot!;
    return (
      (!failed || status.failed) &&
      (!text || this.haystack.includes(text)) &&
      (!minimum || (status.durationMs !== undefined && status.durationMs >= minimum))
    );
  }
}

/** 保留同一请求的按钮节点、焦点和滚动位置。新事件只更新其所属行。 */
export class RequestList {
  private readonly rows = new Map<string, RequestRow>();
  private readonly probe: ProbeClient;
  private readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly query: HTMLInputElement;
  private readonly minimum: HTMLInputElement;
  private readonly failed: HTMLInputElement;
  private readonly follow: HTMLInputElement;
  private readonly empty = element('p', 'cg-requests-empty');
  private readonly controls = new Map<string, HTMLElement>();
  private readonly instances = new Map<string, string>();
  private readonly changed: () => void;
  private timer?: number;
  private interrupted = false;
  private collapsed = false;

  constructor(root: HTMLElement, probe: ProbeClient, changed: () => void) {
    this.root = root;
    this.probe = probe;
    this.changed = changed;
    this.list = this.find('request-list');
    this.query = this.find('request-query');
    this.minimum = this.find('minimum');
    this.failed = this.find('failed');
    this.follow = this.find('follow');
    this.find('list-toggle').onclick = () => this.setCollapsed(!this.collapsed);
    const filter = () => {
      this.list.scrollTop = 0;
      this.render(this.interrupted);
    };
    this.query.oninput = this.minimum.oninput = filter;
    this.failed.onchange = filter;
    this.follow.onchange = () => {
      if (this.follow.checked) this.resume();
      else if (probe.selected) this.lock(probe.selected.requestId);
    };
    this.find('arrivals').onclick = () => this.resume();
  }

  private beforeFullscreen = false;

  fullscreen(expanded: boolean) {
    if (expanded) this.beforeFullscreen = this.collapsed;
    this.setCollapsed(expanded || this.beforeFullscreen);
  }

  private setCollapsed(collapsed: boolean) {
    if (collapsed === this.collapsed) return;
    this.collapsed = collapsed;
    this.find('workspace').classList.toggle('cg-collapsed', collapsed);
    this.find('request-body').hidden = collapsed;
    const toggle = this.find('list-toggle');
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.title = collapsed ? '展开请求列表' : '收起请求列表';
    toggle.setAttribute('aria-label', toggle.title);
    this.render(this.interrupted);
  }

  private find<T extends HTMLElement = HTMLElement>(name: string) {
    let item = this.controls.get(name);
    if (!item) {
      item = this.root.querySelector<HTMLElement>('[data-' + name + ']')!;
      this.controls.set(name, item);
    }
    return item as T;
  }

  private lock = (id: string) => {
    this.probe.select(id);
    this.changed();
  };

  private resume() {
    this.probe.follow();
    this.list.scrollTop = 0;
    this.changed();
  }

  reset(project?: ProjectOption) {
    this.destroy();
    this.list.replaceChildren();
    this.rows.clear();
    this.instances.clear();
    for (const item of project?.instances ?? []) this.instances.set(item.id, item.name);
    this.query.value = this.minimum.value = '';
    this.failed.checked = false;
    this.list.scrollTop = 0;
  }

  private instance(request: RecordedRequest) {
    return request.instanceId
      ? (this.instances.get(request.instanceId) ?? request.instanceId)
      : (request.service ?? '实例未上报');
  }

  private summary(now: number) {
    const { selected, following, mode, unread, active } = this.probe;
    const info = this.find('request-info');
    const meta = this.find('request-meta');
    this.find('follow-label').hidden = mode !== 'continuous';
    this.follow.checked = following;
    this.follow.disabled = !selected;
    const arrivals = this.find('arrivals');
    arrivals.hidden = !unread;
    if (unread) updateText(arrivals, unread + ' 条新请求');
    meta.hidden = !selected;
    if (!selected) {
      updateText(info, active ? '等待匹配的真实请求…' : '尚无请求记录');
      return;
    }
    const { label, timing } = requestState(selected, this.interrupted, now);
    const dropped = selected.end?.dropped;
    const text = [
      following ? '跟随最新' : '已锁定',
      timestamp(selected.startedAt),
      selected.method + ' ' + selected.path,
      label,
      timing,
      dropped ? '已省略 ' + dropped + ' 次调用' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const metadata = [this.instance(selected), identity(selected)].join(' · ');
    updateText(info, text);
    updateText(meta, metadata);
    if (info.title !== text) info.title = text;
    if (meta.title !== metadata) meta.title = metadata;
  }

  render(interrupted: boolean) {
    this.interrupted = interrupted;
    const now = Date.now();
    const { recording, selected, active, following } = this.probe;
    const { requests, requestCount, discardedRunning } = recording;
    this.summary(now);
    const filters = {
      text: this.query.value.trim().toLowerCase(),
      failed: this.failed.checked,
      minimum: Math.max(0, this.minimum.valueAsNumber || 0),
    };
    const visible: HTMLElement[] = [];
    let running = false;
    for (const [id, request] of requests) {
      running ||= !interrupted && !request.end && (!this.collapsed || id === selected?.requestId);
      if (this.collapsed) continue;
      let row = this.rows.get(id);
      if (!row) {
        row = new RequestRow(request, this.instance(request), this.lock);
        this.rows.set(id, row);
      }
      row.update(request, interrupted, now);
      const pressed = String(id === selected?.requestId);
      if (row.button.getAttribute('aria-pressed') !== pressed)
        row.button.setAttribute('aria-pressed', pressed);
      if (row.matches(filters)) visible.push(row.button);
    }
    for (const id of this.rows.keys()) if (!requests.has(id)) this.rows.delete(id);
    if (!this.collapsed) {
      updateText(this.find('request-count'), visible.length + ' / ' + requests.size);
      if (!visible.length) {
        updateText(
          this.empty,
          requests.size
            ? '没有符合筛选条件的请求'
            : active
              ? '正在等待请求'
              : '开启监听后，请求将显示在这里',
        );
        visible.push(this.empty);
      }
      this.reconcile(visible.reverse(), !following);
      const limit = this.find('request-limit');
      limit.hidden = requestCount <= maxVisibleRequests;
      if (!limit.hidden)
        updateText(
          limit,
          '已接收 ' +
            requestCount +
            ' 条，保留 ' +
            maxVisibleRequests +
            ' 条' +
            (discardedRunning ? '，已移出 ' + discardedRunning + ' 条未完成记录' : ''),
        );
    }
    if (running && this.timer === undefined)
      this.timer = window.setInterval(() => this.render(this.interrupted), refreshMs);
    else if (!running) this.destroy();
  }

  private reconcile(ordered: HTMLElement[], pinned: boolean) {
    if (
      ordered.length === this.list.childElementCount &&
      ordered.every((el, index) => this.list.children[index] === el)
    )
      return;
    const top = this.list.scrollTop;
    const anchor =
      pinned && top > 0
        ? (Array.from(this.list.children).find((el) => {
            const row = el as HTMLElement;
            return row.offsetTop + row.offsetHeight > top;
          }) as HTMLElement | undefined)
        : undefined;
    const before = anchor?.offsetTop;
    const kept = new Set(ordered);
    for (const item of Array.from(this.list.children))
      if (!kept.has(item as HTMLElement)) item.remove();
    let cursor = this.list.firstElementChild;
    for (const row of ordered) {
      if (row !== cursor) this.list.insertBefore(row, cursor);
      else cursor = cursor.nextElementSibling;
    }
    if (anchor?.parentElement === this.list && before !== undefined)
      this.list.scrollTop = top + anchor.offsetTop - before;
    if (!pinned && top === 0) this.list.scrollTop = 0;
  }

  destroy() {
    if (this.timer !== undefined) window.clearInterval(this.timer);
    this.timer = undefined;
  }
}
