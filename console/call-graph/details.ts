import { httpEntryId } from './apiCallBranches.js';
import { formatDuration, type Invocation, type RecordedRequest } from './apiCallTrace.js';
import { button, element, httpStatus, methodSource, runningTime, updateText } from './elements.js';
import type { MethodNode, ProjectRoute } from './types.js';

const pageSize = 100;
const timingOnly = '本次仅采集调用关系和耗时。要查看参数，请在开启监听前选择采集内容。';
const inputsOnly = '本次未采集出参。';

export function historyPage(count: number, index?: number) {
  const selected = index === undefined ? count - 1 : Math.min(Math.max(0, index), count - 1);
  const start = Math.max(0, Math.floor(selected / pageSize) * pageSize);
  return { selected, start, end: Math.min(count, start + pageSize) };
}

function field(name: string, value: unknown, missing: string, empty?: string) {
  const section = element('section');
  section.append(element('h4', '', name));
  if (value === undefined) section.append(element('p', 'cg-note', missing));
  else if (
    empty &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !Object.keys(value).length
  )
    section.append(element('p', 'cg-note', empty));
  else section.append(element('pre', '', JSON.stringify(value, null, 2) ?? 'undefined'));
  return section;
}

export class MethodDetails {
  readonly panel = element('section', 'cg-overlay cg-details');
  private readonly heading = element('h3');
  private readonly source = element('code');
  private readonly info = element('div', 'cg-call-info');
  private readonly selector = element('select', 'form-select form-select-sm');
  private readonly status = element('span');
  private readonly pagination = element('div', 'cg-tools cg-pagination');
  private readonly page = element('span');
  private readonly prev: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private readonly jump = element('input');
  private readonly body = element('div', 'cg-fields');
  private readonly route: ProjectRoute;
  private requestId?: string;
  private nodeId?: string;
  private chosen?: number;
  private start = 0;
  private end = 0;
  private calls: Invocation[] = [];
  private previousCall?: Invocation;
  private wasFinished = false;
  private request?: RecordedRequest;
  private interrupted = false;
  private runningSince?: number;
  private statusText = '';

  constructor(route: ProjectRoute, close: () => void) {
    this.route = route;
    this.panel.hidden = true;
    const header = element('header');
    const name = element('div');
    name.append(this.heading, this.source);
    header.append(name, button('关闭详情', close));
    this.selector.setAttribute('aria-label', '选择方法调用次数');
    this.selector.onchange = () => {
      this.choose(this.selector.value === '' ? undefined : Number(this.selector.value));
    };
    this.info.append(this.selector, this.status);
    this.prev = button('上一页', () => this.choose(this.start - pageSize));
    this.next = button('下一页', () => this.choose(this.end));
    const form = element('form');
    const label = element('label', '', '本方法第几次调用 ');
    this.jump.type = 'number';
    this.jump.min = '1';
    this.jump.step = '1';
    this.jump.required = true;
    label.append(this.jump);
    const go = element('button', '', '跳转');
    go.type = 'submit';
    form.append(label, go);
    form.onsubmit = (event) => {
      event.preventDefault();
      const ordinal = this.jump.valueAsNumber;
      if (Number.isInteger(ordinal) && ordinal >= 1 && ordinal <= this.calls.length)
        this.choose(ordinal - 1);
    };
    this.pagination.append(this.prev, this.page, this.next, form);
    this.panel.append(header, this.info, this.pagination, this.body);
  }

  hide() {
    this.panel.hidden = true;
    this.nodeId = undefined;
    this.chosen = undefined;
    this.runningSince = undefined;
    this.previousCall = undefined;
    this.request = undefined;
    this.calls = [];
    this.heading.textContent = this.source.textContent = this.status.textContent = '';
    this.jump.value = '';
    this.selector.replaceChildren();
    this.body.replaceChildren();
  }

  get selectedIndex() {
    return this.chosen;
  }

  updateTime(now: number) {
    if (this.runningSince && !this.panel.hidden) this.showStatus(now);
  }

  private showStatus(now: number) {
    const elapsed = runningTime(this.runningSince, now);
    updateText(this.status, elapsed ? this.statusText + ' · ' + elapsed : this.statusText);
  }

  show(
    node: MethodNode,
    context: {
      request?: RecordedRequest;
      calls: Invocation[];
      interrupted: boolean;
      selectedIndex?: number;
    },
  ) {
    const { request, calls, interrupted } = context;
    const entry = node.id === httpEntryId;
    const switching = this.nodeId !== node.id || this.requestId !== request?.requestId;
    if (switching) {
      this.nodeId = node.id;
      this.requestId = request?.requestId;
      this.chosen = context.selectedIndex;
      this.start = this.end = 0;
      this.previousCall = undefined;
      this.jump.value = '';
      this.panel.scrollTop = 0;
      this.panel.setAttribute('aria-label', entry ? '入口详情' : '方法详情');
      this.heading.textContent = entry ? 'HTTP 入口' : node.name;
    }
    const http = request ?? this.route;
    const source = entry
      ? [request?.service, http.method + ' ' + http.path].filter(Boolean).join(' · ')
      : methodSource(node);
    updateText(this.source, source);
    this.panel.hidden = false;
    this.calls = calls;
    this.interrupted = interrupted;
    const previous = this.request;
    this.request = request;
    if (entry) {
      this.selector.hidden = true;
      this.pagination.hidden = true;
      if (
        switching ||
        request?.end !== previous?.end ||
        request?.parameters !== previous?.parameters ||
        interrupted !== this.wasFinished
      ) {
        this.showHttp(request);
        this.wasFinished = interrupted;
      }
    } else {
      this.showCall();
    }
  }

  private choose(index?: number) {
    this.chosen = index;
    this.showCall();
  }

  private showCall() {
    const { calls, chosen } = this;
    const count = calls.length;
    const { selected, start, end } = historyPage(count, chosen);
    const call = calls[selected];
    this.selector.hidden = count <= 1;
    this.pagination.hidden = count <= pageSize;
    if (!call) {
      this.runningSince = undefined;
      this.status.textContent = '当前没有该方法的调用记录。';
      this.body.replaceChildren();
      return;
    }
    if (count > 1 && (start !== this.start || end !== this.end)) {
      this.selector.replaceChildren(
        new Option('跟随最近一次', ''),
        ...calls
          .slice(start, end)
          .map(
            (item, i) =>
              new Option(
                '第 ' + (start + i + 1) + ' 次调用 · 请求 #' + item.requestOrder,
                String(start + i),
              ),
          ),
      );
      this.start = start;
      this.end = end;
    }
    this.selector.value = chosen === undefined ? '' : String(selected);
    if (count > pageSize) {
      this.prev.disabled = start === 0;
      this.next.disabled = end === count;
      this.page.textContent = start + 1 + '–' + end + ' / ' + count;
      this.jump.max = String(count);
    }
    const terminal =
      this.interrupted ||
      Boolean(this.request?.end && !call.queueAnchor && call.node.kind !== 'queue');
    const result = call.exit
      ? (call.exit.state === 'error' ? '抛出异常' : '已返回') +
        ' · ' +
        formatDuration(call.exit.durationMs)
      : terminal
        ? '未记录返回'
        : '执行中';
    this.runningSince = !terminal && !call.exit ? call.startedAt : undefined;
    this.statusText =
      (chosen === undefined ? '请求内顺序 #' + call.requestOrder + ' · ' : '') + result;
    this.showStatus(Date.now());
    if (call !== this.previousCall || this.wasFinished !== terminal) {
      this.previousCall = call;
      this.wasFinished = terminal;
      const level = this.request?.captureLevel;
      if (level === 'timing') {
        this.body.replaceChildren(element('p', 'cg-note', timingOnly));
        return;
      }
      const args =
        call.exit?.parameters && call.args && typeof call.args === 'object'
          ? { ...call.args, parameters: call.exit.parameters }
          : call.args;
      this.body.replaceChildren(
        field('入参', args, '未记录入参'),
        level === 'inputs'
          ? element('p', 'cg-note', inputsOnly)
          : field(
              call.exit?.state === 'error' ? '异常' : '出参',
              call.exit?.result,
              call.exit ? 'undefined' : terminal ? '未记录返回' : '等待返回…',
            ),
      );
    }
  }

  private showHttp(request?: RecordedRequest) {
    const end = request?.end;
    const note =
      end?.aborted || end?.incomplete
        ? '连接已中断'
        : end
          ? '未记录'
          : this.interrupted
            ? '未收到响应结束记录'
            : '等待响应…';
    const pending = end || this.interrupted ? '未记录' : '尚未采集';
    const info = httpStatus(request, this.interrupted);
    this.runningSince = info.state === 'running' ? request?.startedAt : undefined;
    const status = [info.label];
    if (info.status !== undefined) status.push('HTTP ' + info.status);
    if (info.durationMs !== undefined) status.push(formatDuration(info.durationMs));
    this.statusText = status.join(' · ');
    this.showStatus(Date.now());
    if (!request) {
      this.body.replaceChildren(element('p', 'cg-note', '尚无请求记录。'));
      return;
    }
    if (request.captureLevel === 'timing') {
      this.body.replaceChildren(element('p', 'cg-note', timingOnly));
      return;
    }
    if (
      !request.parameters &&
      request.requestHeaders === undefined &&
      end?.responseHeaders === undefined &&
      end?.responseBody === undefined &&
      (end || this.interrupted)
    ) {
      this.body.replaceChildren(element('p', 'cg-note', '该记录未包含 HTTP 详情。'));
      return;
    }
    const params = element('section');
    params.append(
      element('h4', '', '请求参数'),
      field('路径参数', request.parameters?.path, pending, '无路径参数'),
      field('查询参数', request.parameters?.query, pending, '无查询参数'),
      field('请求体', request.parameters?.body, pending),
    );
    this.body.replaceChildren(
      field('请求头', request.requestHeaders, '未记录请求头', '无请求头'),
      params,
      ...(request.captureLevel === 'inputs'
        ? [element('p', 'cg-note', inputsOnly)]
        : [
            field('响应头', end?.responseHeaders, note, '无响应头'),
            field('返回值', end?.responseBody, note),
          ]),
    );
  }
}
