import { button, el, formatDuration, formatTraceLogTime, type TraceViewContext } from './dom.js';
import {
  formatTraceRequest,
  methodOutcomeLabels,
  parseLog,
  queuePhaseLabels,
  summarizeTraceLog,
  traceCallStatus,
  traceNodeKind,
  type TraceCallNode,
} from './traceLogPresentation.js';

type Section = NonNullable<
  NonNullable<ReturnType<typeof parseLog>['fields']>['httpDetails']
>[string];
type ReadDetail = TraceViewContext['detail'];

const sectionLabels = {
  captured: '',
  truncated: '已截断',
  omitted: '内容未采集',
  empty: '无正文',
  skipped: '按规则跳过正文',
};
const requestFields = {
  params: '路径参数',
  query: '查询参数',
  requestBody: '请求正文',
  requestHeaders: '请求头',
};
const responseFields = { responseBody: '响应内容', responseHeaders: '响应头' };
const kindLabels = {
  method: '方法详情',
  rpc: 'RPC 调用详情',
  enqueue: '入队详情',
  worker: 'Worker 执行详情',
  gateway: '网关调用详情',
  service: '服务调用详情',
};

function code(text: string) {
  const pre = el('pre', 'nct-code');
  pre.append(el('code', '', text));
  return pre;
}

function populated(section: Section) {
  if (section.state === 'empty') return false;
  if (section.state !== 'captured') return true;
  const value = section.value;
  if (value == null) return false;
  if (typeof value === 'string') return Boolean(value.trim());
  return typeof value !== 'object' || Object.keys(value).length > 0;
}

function payload(label: string, section: Section | undefined, collapsible = false) {
  const block = collapsible ? el('details', 'nct-field') : el('section', 'nct-field');
  const heading = el(collapsible ? 'summary' : 'h5', '', label);
  const state = sectionLabels[section?.state ?? 'omitted'];
  block.append(heading);
  if (section?.value === undefined) {
    block.append(el('p', 'nct-feedback', state || '暂无内容'));
  } else {
    if (state) heading.append(el('small', 'nct-warning', state));
    block.append(code(JSON.stringify(section.value, null, 2)));
  }
  return block;
}

function httpData(request: boolean, sections: Record<string, Section>) {
  const group = el('section', 'nct-data-group');
  group.setAttribute('aria-label', request ? '请求' : '响应');
  for (const [key, label] of Object.entries(request ? requestFields : responseFields)) {
    const section = sections[key];
    if (section && (!request || populated(section))) {
      group.append(payload(label, section, key.endsWith('Headers')));
    }
  }
  if (!group.childElementCount) group.append(el('p', 'nct-feedback', '内容未采集'));
  return group;
}

function renderPayload(host: HTMLElement, message: string, tabbed: boolean) {
  const { fields, methodName } = parseLog(message);
  const raw = () => code(fields ? JSON.stringify(fields, null, 2) : message);
  const hasPayload = Boolean(methodName || fields?.methodDetails || fields?.httpDetails);
  if (!tabbed && !hasPayload) {
    host.replaceChildren(raw());
    return;
  }
  const sections = fields?.httpDetails;
  const input = () =>
    sections ? httpData(true, sections) : payload('入参', fields?.methodDetails?.input);
  const output = () =>
    sections ? httpData(false, sections) : payload('出参', fields?.methodDetails?.output);
  if (tabbed) {
    const tabs = el('nav', 'nct-tabs');
    tabs.setAttribute('aria-label', '节点详情');
    const target = el('div', 'nct-tab-content');
    const panels = [input, output, raw];
    const buttons = ['入参', '出参', '日志原文'].map((label, index) =>
      button(label, () => select(index)),
    );
    function select(index: number) {
      buttons.forEach((item, i) => item.setAttribute('aria-pressed', String(i === index)));
      target.replaceChildren(panels[index]());
    }
    tabs.append(...buttons);
    host.replaceChildren(tabs, target);
    select(hasPayload ? 0 : 2);
    return;
  }
  const grid = el('div', 'nct-payload-grid');
  const left = input();
  const right = output();
  if (sections) {
    left.prepend(el('h4', '', '请求'));
    right.prepend(el('h4', '', '响应'));
  }
  grid.append(left, right);
  const original = el('details', 'nct-raw');
  const content = el('div');
  original.append(el('summary', '', '日志原文'), content);
  original.ontoggle = () => content.replaceChildren(...(original.open ? [raw()] : []));
  host.replaceChildren(grid, original);
}

export function callName({ row }: TraceCallNode) {
  const { methodName, queueEvent, fields, context } = row.parsed;
  return (
    methodName ??
    queueEvent?.name ??
    formatTraceRequest(fields) ??
    fields?.name ??
    context ??
    row.entry.service
  );
}

export function traceNodeTitle({ row: { entry, parsed } }: TraceCallNode) {
  const { methodName, fields, context, queueEvent } = parsed;
  if (methodName) return methodName;
  if (queueEvent) {
    const { name, phase, queue, jobId } = queueEvent;
    return [queuePhaseLabels[phase], name, queue, jobId && 'ID ' + jobId]
      .filter(Boolean)
      .join(' · ');
  }
  const service =
    context === 'RemoteClientBase' ? (fields?.targetService ?? entry.service) : entry.service;
  return [service, formatTraceRequest(fields)].filter(Boolean).join(' · ') || '调用记录';
}

export function statusTag(node: TraceCallNode) {
  const { parsed, entry } = node.row;
  const status = traceCallStatus(parsed, entry.level);
  const code = parsed.fields?.status;
  const outcome = parsed.fields?.outcome === 'aborted' ? '已中止' : methodOutcomeLabels[status];
  const label =
    typeof code === 'number'
      ? 'HTTP ' + code + (status === 'failed' && code < 400 ? ' · 失败' : '')
      : outcome;
  const result = el('span', 'nct-status', label);
  result.dataset.status = status;
  return result;
}

/** 同一弹窗/面板只保留当前调用的请求。切换节点、退出页面后丢弃迟到的响应。 */
export class TraceDetails {
  private request?: AbortController;
  private readonly read: ReadDetail;
  constructor(read: ReadDetail) {
    this.read = read;
  }
  destroy() {
    this.request?.abort();
  }

  private async load(host: HTMLElement, entryId: string, signal: AbortSignal, tabbed: boolean) {
    if (signal.aborted) return;
    const pending = el('p', 'nct-feedback', '正在加载详情…');
    pending.setAttribute('role', 'status');
    host.replaceChildren(pending);
    try {
      const { message } = await this.read(entryId, signal);
      if (!signal.aborted) renderPayload(host, message, tabbed);
    } catch (error) {
      if (signal.aborted) return;
      const alert = el(
        'span',
        'text-danger',
        error instanceof Error ? error.message : '详情加载失败',
      );
      alert.setAttribute('role', 'alert');
      host.replaceChildren(
        alert,
        button('重试', () => void this.load(host, entryId, signal, tabbed)),
      );
    }
  }

  show(host: HTMLElement, node: TraceCallNode, tabbed = false) {
    this.destroy();
    this.request = new AbortController();
    const { signal } = this.request;
    const { entry } = node.row;
    const main = el('div', 'nct-payload');
    host.replaceChildren(main);
    void this.load(main, entry.entryId, signal, tabbed);
    const other = node.logs.filter((log) => log !== entry);
    if (!other.length) return;
    const section = el('details', 'nct-related');
    section.append(el('summary', '', '关联日志 · ' + other.length));
    for (const log of other) {
      const detail = el('details');
      const target = el('div');
      detail.append(el('summary', '', summarizeTraceLog(log.message)), target);
      detail.ontoggle = () => {
        if (detail.open && !target.childElementCount)
          void this.load(target, log.entryId, signal, false);
      };
      section.append(detail);
    }
    host.append(section);
  }
}

function facts(node: TraceCallNode) {
  const { entry, parsed, timestampNs, hasStartTime } = node.row;
  const queue = parsed.queueEvent;
  const list = el('dl', 'nct-facts');
  function add(label: string, value?: number | string | HTMLElement | null) {
    if (value == null || value === '') return;
    const field = el('div');
    const content = el('dd');
    content.append(value instanceof HTMLElement ? value : String(value));
    field.append(el('dt', '', label), content);
    list.append(field);
  }
  add('状态', statusTag(node));
  add('服务', entry.service);
  add('实例', entry.instanceAddress ?? entry.instance);
  add('队列', queue?.queue);
  add('任务 ID', queue?.jobId);
  add('尝试次数', queue?.attempt);
  add('耗时', formatDuration(parsed.fields?.durationMs));
  add(hasStartTime ? '开始时间' : '记录时间', formatTraceLogTime(timestampNs));
  return list;
}

export class TraceDialog {
  private readonly dialog = el('dialog', 'nct-dialog');
  private readonly details: TraceDetails;
  private readonly host: HTMLElement;
  constructor(host: HTMLElement, read: ReadDetail) {
    this.host = host;
    this.details = new TraceDetails(read);
    this.dialog.onclose = () => {
      if (!this.dialog.open) this.destroy();
    };
  }

  open(calls: readonly TraceCallNode[], numbers: ReadonlyMap<string, number>, initialId?: string) {
    if (!calls.length) return;
    const repeated = calls.length > 1;
    const title = repeated ? traceNodeTitle(calls[0]) : callName(calls[0]);
    const label = repeated ? '按次调用详情' : kindLabels[traceNodeKind(calls[0])];
    const header = el('header');
    const heading = el('div');
    const context = el('div', 'nct-dialog-context', label);
    if (!repeated) context.append(el('b', '', '#' + numbers.get(calls[0].id)));
    heading.append(context, el('h3', '', title));
    header.append(
      heading,
      button('关闭', () => this.dialog.close()),
    );
    this.dialog.setAttribute('aria-label', label + ' ' + title);
    const body = el('div', 'nct-dialog-body');
    const panel = el('section', 'nct-detail');
    const payloadHost = el('div');
    let selected: HTMLButtonElement | undefined;
    const inspect = (node: TraceCallNode, choice?: HTMLButtonElement) => {
      selected?.setAttribute('aria-pressed', 'false');
      selected = choice;
      selected?.setAttribute('aria-pressed', 'true');
      const queue = node.row.parsed.queueEvent;
      panel.replaceChildren();
      if (repeated) {
        const text =
          (queue ? '执行' : '调用') +
          ' #' +
          numbers.get(node.id) +
          (queue?.attempt ? ' · 第 ' + queue.attempt + ' 次尝试' : '');
        panel.append(el('h4', '', text));
      }
      panel.append(facts(node), payloadHost);
      this.details.show(payloadHost, node);
    };
    if (repeated) {
      const summary = el('div', 'nct-summary', calls.length + ' 次调用');
      const failed = calls.filter(
        (call) => traceCallStatus(call.row.parsed, call.row.entry.level) === 'failed',
      ).length;
      if (failed) summary.append(el('span', 'text-danger', failed + ' 次失败'));
      const list = el('div', 'nct-calls');
      list.setAttribute('role', 'group');
      list.setAttribute('aria-label', '调用记录');
      const first = calls.find((call) => call.id === initialId) ?? calls[0];
      for (const node of calls) {
        const status = statusTag(node);
        const order = '#' + numbers.get(node.id);
        const choice = button('', () => inspect(node, choice), 'nct-call');
        choice.setAttribute('aria-label', '查看 ' + order + ' · ' + status.textContent);
        choice.setAttribute('aria-pressed', 'false');
        choice.append(
          el('b', '', order),
          status,
          el('time', '', formatTraceLogTime(node.row.timestampNs)),
          el('span', '', formatDuration(node.row.parsed.fields?.durationMs)),
        );
        list.append(choice);
        if (node === first) inspect(node, choice);
      }
      const split = el('div', 'nct-split');
      split.append(list, panel);
      body.append(summary, split);
    } else {
      inspect(calls[0]);
      body.append(panel);
    }
    this.dialog.replaceChildren(header, body);
    this.host.append(this.dialog);
    this.dialog.showModal();
    if (selected) selected.scrollIntoView?.({ block: 'nearest' });
  }

  destroy() {
    this.details.destroy();
    if (this.dialog.open) this.dialog.close();
    this.dialog.replaceChildren();
    this.dialog.remove();
  }
}
