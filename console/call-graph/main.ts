import { ApiCallGraph, CallGraphHttpError } from './api.js';
import { formatDuration, maxVisibleRequests, type RecordedRequest } from './apiCallTrace.js';
import { MethodDiagram } from './diagram.js';
import { updateText } from './elements.js';
import { message, ProbeClient } from './probe.js';
import { searchRoutes } from './route.js';
import type { ProjectCatalog, ProjectRoute, RouteCatalog } from './types.js';

const pageSize = 50;
const states = {
  starting: '正在启动目标项目',
  listening: '目标项目已监听',
  stopped: '探针已停止',
  error: '探针异常',
};

function setMessage(element: HTMLElement, content: string) {
  const hidden = !content;
  if (element.hidden !== hidden) element.hidden = hidden;
  updateText(element, content);
}

class CallGraphPage {
  private readonly lifetime = new AbortController();
  private readonly probe = new ProbeClient(() => this.schedule());
  private readonly chosenRequests = new Map<string, string>();
  private readonly root: HTMLElement;
  private readonly controls = new Map<string, HTMLElement>();
  private readonly chooser: HTMLElement;
  private readonly holder: HTMLElement;
  private readonly picker: HTMLDialogElement;
  private readonly projects: HTMLSelectElement;
  private readonly search: HTMLInputElement;
  private readonly request: HTMLSelectElement;
  private readonly probeButton: HTMLButtonElement;
  private readonly graphHost: HTMLElement;
  private options?: ProjectCatalog;
  private catalog?: RouteCatalog;
  private selected?: ProjectRoute;
  private diagram?: MethodDiagram;
  private operation?: AbortController;
  private scanning = false;
  private frame?: number;
  private limit = pageSize;
  private previousRequests: string[] = [];
  private warnings: string[] = [];
  private graphWarnings: string[] = [];
  private probeState?: Pick<ProbeClient, 'active' | 'busy'>;

  constructor(root: HTMLElement) {
    this.root = root;
    this.chooser = this.find('chooser');
    this.holder = this.find('chooser-container');
    this.picker = this.find('picker');
    this.projects = this.find('project');
    this.search = this.find('search');
    this.request = this.find('request');
    this.probeButton = this.find('probe');
    this.graphHost = this.find('graph');
    this.find('retry').onclick = () => void this.loadProjects();

    this.find('scan').onsubmit = (event) => {
      event.preventDefault();
      void this.scan();
    };
    this.projects.onchange = () => this.updateProject();
    this.search.oninput = () => {
      this.limit = pageSize;
      this.renderRoutes();
    };
    this.find('more').onclick = () => {
      this.limit += pageSize;
      this.renderRoutes(true);
    };
    this.request.onchange = () => {
      if (!this.selected) return;
      this.chosenRequests.set(this.selected.id, this.request.value);
      this.render();
    };
    this.probeButton.onclick = () => {
      if (this.probe.active) void this.probe.stop();
      else if (this.catalog && !this.probeButton.disabled) {
        this.chosenRequests.clear();
        void this.probe.start(this.catalog.project, this.catalog.routes);
      }
    };
    this.find('reconnect').onclick = () => this.probe.connect();
    this.find('switch').onclick = () => this.openPicker();
    this.find('close-picker').onclick = () => this.picker.close();
    this.picker.onclick = (event) => {
      if (event.target === this.picker) this.picker.close();
    };
    this.picker.onclose = () => {
      if (!this.selected || !this.catalog) return;
      this.projects.value = this.catalog.project;
      this.updateProject();
      this.find('switch').focus({ preventScroll: true });
    };

    this.find('fullscreen').onclick = () => void this.toggleFullscreen();
    const { signal } = this.lifetime;
    document.addEventListener(
      'fullscreenchange',
      () => {
        this.fullscreen(document.fullscreenElement === this.root);
      },
      { signal },
    );
    root.onkeydown = (event) => {
      if (event.key !== 'Escape' || this.picker.open || !this.root.hasAttribute('data-expanded'))
        return;
      event.preventDefault();
      void this.toggleFullscreen();
    };
    window.addEventListener(
      'pagehide',
      (event) => {
        // 返回缓存会保留当前 DOM。恢复页面后仍应能查看历史、重新启动。
        if (event.persisted) void this.probe.stop();
        else this.dispose();
      },
      { signal },
    );
    void this.loadProjects();
  }

  private find<T extends HTMLElement = HTMLElement>(name: string): T {
    // 主模板固定，选择器移动到弹窗后仍复用原节点，避免事件批次反复遍历大图。
    let control = this.controls.get(name);
    if (!control) {
      control = this.root.querySelector<HTMLElement>('[data-' + name + ']')!;
      this.controls.set(name, control);
    }
    return control as T;
  }

  private fullscreen(expanded: boolean) {
    this.root.toggleAttribute('data-expanded', expanded);
    const button = this.find('fullscreen');
    button.setAttribute('aria-pressed', String(expanded));
    button.textContent = expanded ? '退出全屏' : '全屏';
  }

  private async toggleFullscreen() {
    const expanded = !this.root.hasAttribute('data-expanded');
    this.fullscreen(expanded);
    // 内嵌环境可拒绝原生全屏，视图仍能铺满当前标签页。
    if (expanded) await this.root.requestFullscreen?.().catch(() => undefined);
    else if (document.fullscreenElement === this.root)
      await document.exitFullscreen().catch(() => undefined);
  }

  private async loadProjects() {
    const { signal } = this.lifetime;
    this.find('retry').hidden = true;
    this.find('project-loading').hidden = false;
    setMessage(this.find('error'), '');
    try {
      const options = await ApiCallGraph.projects(signal);
      if (signal.aborted) return;
      this.options = options;
      const list = options.enabled ? options.list : [];
      this.projects.replaceChildren(...list.map((item) => new Option(item.name, item.id)));
      if (!list.length) {
        this.find('scan').hidden = true;
        this.probeButton.hidden = true;
        setMessage(
          this.find('project-hint'),
          options.enabled ? '当前未配置可分析的项目。' : '当前实例未启用接口调用图。',
        );
        return;
      }
      if (options.activeSession) {
        this.projects.value = options.activeSession.project;
        await this.scan(options.activeSession.sessionId);
      } else this.updateProject();
    } catch (cause) {
      if (!signal.aborted) {
        this.find('retry').hidden = false;
        setMessage(this.find('error'), message(cause));
      }
    } finally {
      this.find('project-loading').hidden = true;
    }
  }

  private updateProject() {
    this.probeState = { active: this.probe.active, busy: this.probe.busy };
    const locked = this.probe.active || this.probe.busy;
    const project = this.options?.list.find((item) => item.id === this.projects.value);
    const ready = project && this.catalog?.project === project.id;
    this.projects.disabled = locked || this.scanning || !this.options?.list.length;
    const scan = this.find<HTMLButtonElement>('scan-button');
    scan.disabled = locked || this.scanning || !project;
    updateText(this.find('scan-label'), this.scanning ? '扫描中…' : '扫描接口');
    this.find('catalog').hidden = !ready;
    this.probeButton.disabled =
      this.probe.busy ||
      (!this.probe.active &&
        (!ready ||
          !this.options?.probeEnabled ||
          !project?.probeEnabled ||
          !this.catalog?.routes.length));
    this.probeButton.classList.toggle('btn-outline-danger', this.probe.active);
    this.probeButton.classList.toggle('btn-primary', !this.probe.active);
    updateText(
      this.probeButton,
      this.probe.busy ? '处理中…' : this.probe.active ? '停止探针' : '启动探针',
    );
    if (!project) return;
    const hint = locked
      ? '运行期间可切换同一项目内的接口。停止探针后可更换项目。'
      : !this.options?.probeEnabled
        ? '当前实例仅开放静态分析，探针未启用。'
        : !project.probeEnabled
          ? '此项目仅支持静态分析。'
          : '';
    setMessage(this.find('project-hint'), hint);
    this.probeButton.title = locked ? '停止当前项目的探针' : hint;
    updateText(this.find('project-name'), project.name);
  }

  private openPicker() {
    this.find('picker-title').hidden = false;
    this.picker.append(this.chooser);
    this.updateProject();
    this.renderRoutes();
    this.picker.showModal();
    this.search.focus({ preventScroll: true });
    this.search.select();
  }

  private async scan(recoverSession?: string) {
    if (this.scanning || this.probe.active || this.probe.busy || !this.projects.value) return;
    this.scanning = true;
    this.operation?.abort();
    const controller = new AbortController();
    this.operation = controller;
    if (this.picker.open) this.picker.close();
    this.diagram?.destroy();
    this.diagram = undefined;
    this.catalog = undefined;
    this.selected = undefined;
    this.graphWarnings = [];
    this.probe.reset();
    this.chosenRequests.clear();
    this.search.value = '';
    this.limit = pageSize;
    this.holder.append(this.chooser);
    this.holder.hidden = false;
    this.find('picker-title').hidden = true;
    this.find('switch').hidden = true;
    this.find('route-description').hidden = true;
    this.find('analysis').hidden = true;
    this.graphHost.hidden = true;
    setMessage(this.find('error'), '');
    this.render();
    const project = this.projects.value;
    try {
      const catalog = await ApiCallGraph.scan(project, controller.signal);
      if (controller.signal.aborted) return;
      this.catalog = { ...catalog, project };
      this.renderRoutes();
      this.search.focus();
    } catch (cause) {
      if (!controller.signal.aborted) setMessage(this.find('error'), message(cause));
    } finally {
      if (!controller.signal.aborted) {
        this.scanning = false;
        if (recoverSession) this.probe.attach(recoverSession, this.catalog?.routes ?? []);
        this.render();
      }
    }
  }

  private renderRoutes(append = false) {
    const catalog = this.catalog;
    if (!catalog) return;
    const matches = searchRoutes(catalog.routes, this.search.value);
    const framework =
      catalog.framework &&
      { koa: 'Koa', nestjs: 'NestJS', unknown: '未识别框架' }[catalog.framework];
    this.find('count').textContent = [framework, matches.length + ' / ' + catalog.routes.length]
      .filter(Boolean)
      .join(' · ');
    const list = this.find('list');
    if (!append) {
      list.replaceChildren();
      list.scrollTop = 0;
    }
    const fragment = document.createDocumentFragment();
    for (const route of matches.slice(list.childElementCount, this.limit)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cg-route';
      button.dataset.verb = route.method;
      button.setAttribute('aria-pressed', String(route.id === this.selected?.id));
      button.setAttribute('aria-label', route.method + ' ' + route.path);
      const verb = document.createElement('span');
      verb.className = 'cg-verb';
      verb.textContent = route.method;
      const path = document.createElement('span');
      path.textContent = route.path;
      const file = document.createElement('small');
      file.textContent = route.file + ':' + route.line;
      button.append(verb, path, file);
      button.onclick = () => void this.select(route);
      fragment.append(button);
    }
    if (!matches.length) {
      const empty = document.createElement('p');
      empty.className = 'text-secondary small py-3';
      empty.textContent = catalog.routes.length ? '没有匹配的接口。' : '未发现可识别的 HTTP 接口。';
      fragment.append(empty);
    }
    list.append(fragment);
    this.find('more').hidden = matches.length <= this.limit;
  }

  private async loadGraph(project: string, routeId: string, signal: AbortSignal) {
    try {
      return await ApiCallGraph.graph(project, routeId, signal);
    } catch (error) {
      if (!this.probe.active || !(error instanceof CallGraphHttpError) || error.status !== 409)
        throw error;
    }
    // 探针运行期间不能手动扫描。静态快照空闲释放或被切换后，仅恢复一次，不清空订阅和请求记录。
    signal.throwIfAborted();
    const catalog = await ApiCallGraph.scan(project, signal);
    signal.throwIfAborted();
    if (!catalog.routes.some((route) => route.id === routeId))
      throw new Error('源码中的接口已变化，请停止探针后重新扫描。');
    return ApiCallGraph.graph(project, routeId, signal);
  }

  private async select(route: ProjectRoute) {
    if (!this.catalog) return;
    if (this.picker.open) this.picker.close();
    if (this.selected?.id === route.id && this.diagram) return;
    this.operation?.abort();
    this.diagram?.destroy();
    this.diagram = undefined;
    const controller = new AbortController();
    this.operation = controller;
    this.selected = route;
    this.previousRequests = [];
    this.graphWarnings = [];
    this.holder.hidden = true;
    this.find('switch').hidden = false;
    this.find('route-description').hidden = false;
    this.find('route-method').textContent = route.method;
    this.find('route-path').textContent = route.path;
    this.find('route-path').title = route.method + ' ' + route.path;
    this.find('route-file').textContent = route.file + ':' + route.line;
    this.find('switch').focus({ preventScroll: true });
    this.find('analysis').hidden = false;
    this.graphHost.hidden = true;
    setMessage(this.find('error'), '');
    this.render();
    try {
      const graph = await this.loadGraph(this.catalog.project, route.id, controller.signal);
      if (controller.signal.aborted) return;
      this.graphWarnings = graph.warnings;
      this.graphHost.hidden = false;
      this.diagram = new MethodDiagram(this.graphHost, route, graph);
    } catch (cause) {
      if (!controller.signal.aborted) setMessage(this.find('error'), message(cause));
    } finally {
      if (!controller.signal.aborted) {
        this.find('analysis').hidden = true;
        this.render();
      }
    }
  }

  private renderRequests(terminal: boolean): RecordedRequest | undefined {
    const route = this.selected;
    const requests = route
      ? [...this.probe.recording.requests.values()]
          .filter((item) => item.routeId === route.id)
          .reverse()
      : [];
    this.find('requests').hidden = !requests.length;
    if (!route || !requests.length) {
      this.previousRequests = [];
      return;
    }
    if (
      requests.length !== this.previousRequests.length ||
      requests.some((item, index) => item.requestId !== this.previousRequests[index])
    ) {
      this.previousRequests = requests.map((item) => item.requestId);
      this.request.replaceChildren(
        new Option('跟随最新请求', ''),
        ...requests.map(
          (item) =>
            new Option(
              [
                new Date(item.startedAt).toLocaleTimeString(),
                item.method + ' ' + item.path,
                item.requestId.slice(-8),
              ].join(' · '),
              item.requestId,
            ),
        ),
      );
    }
    const chosen = this.chosenRequests.get(route.id);
    const selected = requests.find((item) => item.requestId === chosen);
    const selectedId = selected?.requestId ?? '';
    if (this.request.value !== selectedId) this.request.value = selectedId;
    const request = selected ?? requests[0];
    const summary = [
      request.method + ' ' + request.path,
      request.end
        ? 'HTTP ' + request.end.status + ' · ' + formatDuration(request.end.durationMs)
        : terminal
          ? '未记录结束'
          : '运行中',
    ];
    if (request.end?.dropped) summary.push('已省略 ' + request.end.dropped + ' 次调用');
    if (requests.length >= maxVisibleRequests)
      summary.push('仅保留最近 ' + maxVisibleRequests + ' 个请求');
    setMessage(this.find('request-info'), summary.join(' · '));
    return request;
  }

  private schedule() {
    if (this.frame !== undefined || this.lifetime.signal.aborted) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      this.render(true);
    });
  }

  private render(received = false) {
    const { recording, active, busy, error, streamError, warning } = this.probe;
    if (!received || this.probeState?.active !== active || this.probeState.busy !== busy)
      this.updateProject();
    const status = recording.status;
    const terminal = status?.state === 'stopped' || status?.state === 'error';
    const request = this.renderRequests(terminal);
    const info: string[] = [];
    if (status) info.push(states[status.state]);
    else if (active) info.push('正在连接探针');
    if (status?.port) info.push('目标端口 ' + status.port);
    if (status?.message && !info.includes(status.message)) info.push(status.message);
    if (status?.state === 'listening' && !request)
      info.push(this.selected ? '等待调用目标接口…' : '选择接口可查看该接口的请求记录。');
    setMessage(this.find('probe-status'), info.join(' · '));
    setMessage(this.find('probe-message'), [error, streamError, warning].filter(Boolean).join(' '));
    this.find('probe-errors').hidden = !(error || streamError || warning);
    this.find('reconnect').hidden = !streamError || this.probe.historyExpired;
    const warnings = [
      ...(this.catalog?.warnings ?? []),
      ...this.graphWarnings,
      ...(recording.warnings ?? []),
    ];
    if (this.catalog?.workerEntries?.length)
      warnings.push('检测到独立 Worker 入口：' + this.catalog.workerEntries.join('、'));
    if (
      warnings.length !== this.warnings.length ||
      warnings.some((line, i) => line !== this.warnings[i])
    ) {
      const box = this.find('warnings');
      box.hidden = !warnings.length;
      box.querySelector('summary')!.textContent = '分析与探针提示（' + warnings.length + '）';
      box.querySelector('ul')!.replaceChildren(
        ...warnings.map((line) => {
          const li = document.createElement('li');
          li.textContent = line;
          return li;
        }),
      );
      this.warnings = warnings;
    }
    const live =
      received && request && recording.liveReturns?.requestIds?.has(request.requestId)
        ? recording.liveReturns
        : undefined;
    this.diagram?.update(request, terminal || Boolean(streamError), live);
  }

  dispose() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.operation?.abort();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.probe.dispose();
    this.diagram?.destroy();
    if (this.picker.open) this.picker.close();
    if (document.fullscreenElement === this.root)
      void document.exitFullscreen().catch(() => undefined);
    this.root.remove();
  }
}

export async function initCallGraphUI(): Promise<() => void> {
  const response = await fetch('./html/call-graph.html');
  if (!response.ok) throw new Error('无法加载接口调用图');
  const template = document.createElement('template');
  template.innerHTML = await response.text();
  const container = document.querySelector<HTMLElement>('.main-content')!;
  container.replaceChildren(template.content);
  const page = new CallGraphPage(container.querySelector<HTMLElement>('.nc-call-graph')!);
  return () => page.dispose();
}
