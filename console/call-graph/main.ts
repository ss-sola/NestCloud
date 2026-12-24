import { ApiCallGraph } from './api.js';
import { MethodDiagram } from './diagram.js';
import { element, updateText } from './elements.js';
import { message, ProbeClient } from './probe.js';
import { RequestList } from './request-list.js';
import { RoutePicker, sameTarget, type RouteSelection } from './route.js';
import type { ActiveSession, CaptureLevel, ListenOptions } from './types.js';

const states = {
  starting: '正在开启监听',
  listening: '监听中',
  stopped: '监听已停止',
  error: '监听异常',
};

function setMessage(item: HTMLElement, content: string) {
  if (item.hidden === Boolean(content)) item.hidden = !content;
  updateText(item, content);
}

class CallGraphPage {
  private readonly lifetime = new AbortController();
  private readonly probe = new ProbeClient(() => this.schedule());
  private readonly root: HTMLElement;
  private readonly controls = new Map<string, HTMLElement>();
  private readonly picker: RoutePicker;
  private readonly requests: RequestList;
  private readonly graphHost: HTMLElement;
  private readonly probeButton: HTMLButtonElement;
  private readonly single: HTMLInputElement;
  private readonly continuous: HTMLInputElement;
  private readonly levels: HTMLInputElement[];
  private readonly rate: HTMLInputElement;
  private readonly limit: HTMLInputElement;
  private readonly trace: HTMLInputElement;
  private readonly user: HTMLInputElement;
  private selected?: RouteSelection;
  private restoring?: ActiveSession;
  private diagram?: MethodDiagram;
  private operation?: AbortController;
  private frame?: number;
  private graphWarnings: string[] = [];
  private warnings: string[] = [];
  private priorState?: string;

  constructor(root: HTMLElement, service?: string) {
    this.root = root;
    this.graphHost = this.find('graph');
    this.probeButton = this.find('probe');
    this.single = this.find('next');
    this.continuous = this.find('continuous');
    this.levels = Array.from(root.querySelectorAll<HTMLInputElement>('[data-level]'));
    this.rate = this.find('rate');
    this.limit = this.find('limit');
    for (const option of [this.single, this.continuous, ...this.levels])
      option.onchange = () => this.updateSampling();
    this.trace = this.find('trace-input');
    this.user = this.find('user-input');
    this.requests = new RequestList(root, this.probe, () => this.render());
    this.picker = new RoutePicker(
      root,
      {
        select: (selection) => void this.select(selection),
        restore: (session) => this.recover(session),
      },
      service,
    );
    this.find('listen').onsubmit = (event) => {
      event.preventDefault();
      void this.toggleListener();
    };
    this.find('reconnect').onclick = () => this.probe.connect();
    this.find('fullscreen').onclick = () => void this.toggleFullscreen();
    document.addEventListener(
      'fullscreenchange',
      () => this.fullscreen(document.fullscreenElement === root),
      { signal: this.lifetime.signal },
    );
    root.onkeydown = (event) => {
      if (event.key !== 'Escape' || this.picker.open || !root.hasAttribute('data-expanded')) return;
      event.preventDefault();
      void this.toggleFullscreen();
    };
  }

  private find<T extends HTMLElement = HTMLElement>(name: string): T {
    let control = this.controls.get(name);
    if (!control) {
      control = this.root.querySelector<HTMLElement>('[data-' + name + ']')!;
      this.controls.set(name, control);
    }
    return control as T;
  }

  private fullscreen(expanded: boolean) {
    if (this.root.hasAttribute('data-expanded') === expanded) return;
    this.root.toggleAttribute('data-expanded', expanded);
    this.requests.fullscreen(expanded);
    const button = this.find('fullscreen');
    button.setAttribute('aria-pressed', String(expanded));
    updateText(button, expanded ? '退出全屏' : '全屏');
  }

  private async toggleFullscreen() {
    const expanded = !this.root.hasAttribute('data-expanded');
    this.fullscreen(expanded);
    if (expanded) await this.root.requestFullscreen?.().catch(() => undefined);
    else if (document.fullscreenElement === this.root)
      await document.exitFullscreen().catch(() => undefined);
  }

  private recover(session: ActiveSession) {
    this.restoring = session;
    this.setCapture(session);
    this.trace.value = session.traceId ?? '';
    this.user.value = session.userId ?? '';
    this.probe.attach(session);
    this.find('listen').hidden = false;
    this.render();
  }

  private get captureLevel(): CaptureLevel {
    const level = this.levels.find((option) => option.checked)?.dataset.level;
    return level === 'inputs' || level === 'full' ? level : 'timing';
  }

  private setCapture(session?: ActiveSession) {
    this.continuous.checked = session?.mode === 'continuous';
    this.single.checked = !this.continuous.checked;
    for (const option of this.levels)
      option.checked = option.dataset.level === (session?.captureLevel ?? 'timing');
    this.rate.value = String(session?.sampleRate ?? 100);
    this.limit.value = session?.maxRequestsPerSecond ? String(session.maxRequestsPerSecond) : '';
    this.updateSampling();
  }

  private updateSampling() {
    const continuous = this.continuous.checked;
    this.find('sampling').hidden = !continuous;
    this.find('level-note').hidden = this.captureLevel === 'timing';
    this.rate.disabled = this.limit.disabled = !continuous || this.probe.active || this.probe.busy;
  }

  private async toggleListener() {
    if (this.probe.busy || this.probeButton.disabled) return;
    if (this.probe.active) {
      await this.probe.stop();
      return;
    }
    if (!this.selected || !this.diagram) return;
    const options: ListenOptions = {
      ...this.selected.target,
      mode: this.continuous.checked ? 'continuous' : 'next',
      captureLevel: this.captureLevel,
      ...(this.continuous.checked && {
        sampleRate: this.rate.valueAsNumber,
        maxRequestsPerSecond: this.limit.value ? this.limit.valueAsNumber : 0,
      }),
      traceId: this.trace.value.trim().toLowerCase() || undefined,
      userId: this.user.hidden ? undefined : this.user.value.trim() || undefined,
    };
    const started = await this.probe.start(options);
    if (this.lifetime.signal.aborted) return;
    if (started) {
      // 开启失败时保留上一次结果，确认新监听后再清空当前图及请求状态。
      this.diagram.update(undefined, false);
      this.diagram.syncRequests(this.probe.recording.requests);
      this.requests.reset(this.selected.project);
    }
    this.render();
  }

  private async select(selection: RouteSelection) {
    const { target, project, route } = selection;
    const same = sameTarget(this.selected?.target, target);
    if ((same && this.diagram) || this.probe.busy) return;
    const restoring = sameTarget(this.restoring, target);
    if (!same && !restoring && this.probe.active) {
      await this.probe.stop();
      if (this.lifetime.signal.aborted || this.probe.active) return;
    }
    if (!same && !restoring) {
      this.probe.reset();
      this.trace.value = this.user.value = '';
      this.setCapture();
    }
    this.restoring = undefined;
    this.operation?.abort();
    this.diagram?.destroy();
    this.diagram = undefined;
    this.operation = new AbortController();
    const { signal } = this.operation;
    this.selected = selection;
    this.user.hidden = project.supportsUserFilter === false;
    this.picker.commit(target);
    this.requests.reset(project);
    this.graphWarnings = [];
    this.find('listen').hidden = false;
    this.find('workspace').hidden = false;
    this.find('route-description').hidden = false;
    const instance = project.instances.find((item) => item.id === target.instanceId);
    updateText(
      this.find('project-name'),
      project.name + ' · ' + (instance?.name ?? '全部在线实例'),
    );
    updateText(this.find('route-method'), route.method);
    updateText(this.find('route-path'), route.path);
    this.find('route-path').title = [route.method, route.path, route.file, route.line || '']
      .filter(Boolean)
      .join(' ');
    this.find('analysis').hidden = false;
    this.graphHost.hidden = true;
    setMessage(this.find('error'), '');
    this.render();
    try {
      const graph = await ApiCallGraph.graph(target, signal);
      if (signal.aborted) return;
      this.graphWarnings = graph.warnings;
      this.graphHost.hidden = false;
      this.diagram = new MethodDiagram(this.graphHost, route, graph);
    } catch (cause) {
      if (!signal.aborted) setMessage(this.find('error'), message(cause));
    } finally {
      if (!signal.aborted) {
        this.find('analysis').hidden = true;
        this.render();
      }
    }
  }

  private updateControls() {
    const { active, busy } = this.probe;
    const key = [active, busy, Boolean(this.diagram)].join('/');
    if (this.priorState === key) return;
    this.priorState = key;
    this.picker.update(active, busy);
    for (const field of [this.single, this.continuous, this.trace, this.user, ...this.levels])
      field.disabled = active || busy;
    this.updateSampling();
    this.probeButton.disabled = busy || (!this.diagram && !active);
    this.probeButton.classList.toggle('btn-outline-danger', active);
    this.probeButton.classList.toggle('btn-primary', !active);
    updateText(this.probeButton, busy ? '处理中…' : active ? '停止监听' : '开启监听');
  }

  private schedule() {
    if (this.frame !== undefined || this.lifetime.signal.aborted) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      this.render(true);
    });
  }

  private render(received = false) {
    this.updateControls();
    const { recording, active, selected, mode, error, streamError, warning, expiresAt } =
      this.probe;
    const status = recording.status;
    const terminal = status?.state === 'stopped' || status?.state === 'error';
    const interrupted = terminal || Boolean(streamError);
    const info: string[] = [];
    if (streamError) info.push('连接中断');
    else if (status?.state === 'stopped' && mode === 'next' && selected?.end)
      info.push(status.message || '已捕获 1 条请求');
    else if (status) info.push(states[status.state]);
    else if (active) info.push('正在连接');
    else info.push('尚未开启');
    if (status?.message && !info.includes(status.message)) info.push(status.message);
    if (active && expiresAt && !streamError)
      info.push(new Date(expiresAt).toLocaleTimeString('zh-CN', { hour12: false }) + ' 到期');
    const summary = this.find('probe-status');
    const tone = streamError || status?.state === 'error' ? 'error' : active ? 'active' : 'idle';
    if (summary.dataset.state !== tone) summary.dataset.state = tone;
    updateText(summary, info.join(' · '));
    setMessage(this.find('probe-message'), [error, streamError, warning].filter(Boolean).join(' '));
    this.find('probe-errors').hidden = !(error || streamError || warning);
    this.find('reconnect').hidden = !streamError || this.probe.historyExpired;
    this.renderWarnings();
    this.requests.render(interrupted);
    const live =
      received && selected && recording.liveReturns?.requestIds?.has(selected.requestId)
        ? recording.liveReturns
        : undefined;
    this.diagram?.update(selected, interrupted, live);
    this.diagram?.syncRequests(recording.requests);
  }

  private renderWarnings() {
    const warnings = [
      ...(this.selected?.warnings ?? []),
      ...this.graphWarnings,
      ...(this.probe.recording.warnings ?? []),
    ];
    if (
      warnings.length === this.warnings.length &&
      warnings.every((text, i) => text === this.warnings[i])
    )
      return;
    const box = this.find('warnings');
    box.hidden = !warnings.length;
    box.querySelector('summary')!.textContent = '接口与监听提示（' + warnings.length + '）';
    box.querySelector('ul')!.replaceChildren(...warnings.map((text) => element('li', '', text)));
    this.warnings = warnings;
  }

  dispose() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.operation?.abort();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.probe.dispose();
    this.requests.destroy();
    this.diagram?.destroy();
    this.picker.destroy();
    if (document.fullscreenElement === this.root)
      void document.exitFullscreen().catch(() => undefined);
    this.root.remove();
  }
}

export async function initCallGraphUI(service?: string): Promise<() => void> {
  const response = await fetch('./html/call-graph.html');
  if (!response.ok) throw new Error('无法加载接口调用图');
  const template = document.createElement('template');
  template.innerHTML = await response.text();
  const container = document.querySelector<HTMLElement>('.main-content')!;
  container.replaceChildren(template.content);
  const page = new CallGraphPage(container.querySelector<HTMLElement>('.nc-call-graph')!, service);
  return () => page.dispose();
}
