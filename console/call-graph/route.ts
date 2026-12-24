import { ApiCallGraph } from './api.js';
import { element, updateText } from './elements.js';
import { message } from './probe.js';
import type {
  ProjectRoute,
  RouteTarget,
  ProjectOption,
  ActiveSession,
  RouteCatalog,
} from './types.js';

export function sameTarget(a: RouteTarget | undefined, b: RouteTarget) {
  return a?.project === b.project && a.instanceId === b.instanceId && a.routeId === b.routeId;
}

export function searchRoutes(routes: readonly ProjectRoute[], search: string) {
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return routes;
  return routes.filter(({ method, path, file }) => {
    const haystack = [method, path, file].join(' ').toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

export interface RouteSelection {
  project: ProjectOption;
  route: ProjectRoute;
  target: RouteTarget;
  warnings: string[];
}

interface PickerEvents {
  select: (selection: RouteSelection) => void;
  restore: (session: ActiveSession) => void;
}

const pageSize = 50;

/** 选择器保留独立的待选服务，关闭弹窗不改变正在监听的接口。 */
export class RoutePicker {
  private readonly projects: HTMLSelectElement;
  private readonly instances: HTMLSelectElement;
  private readonly search: HTMLInputElement;
  private readonly dialog: HTMLDialogElement;
  private readonly chooser: HTMLElement;
  private readonly holder: HTMLElement;
  private readonly root: HTMLElement;
  private readonly handlers: PickerEvents;
  private readonly trigger: HTMLButtonElement;
  private readonly loading: HTMLElement;
  private readonly feedback: HTMLElement;
  private options: ProjectOption[] = [];
  private catalog?: RouteCatalog;
  private operation?: AbortController;
  private current?: RouteTarget;
  private limit = pageSize;
  private recovery?: ActiveSession;

  constructor(
    root: HTMLElement,
    handlers: PickerEvents,
    private requestedService?: string,
  ) {
    this.root = root;
    this.handlers = handlers;
    this.projects = this.find('project');
    this.instances = this.find('instance');
    this.search = this.find('search');
    this.dialog = this.find('picker');
    this.chooser = this.find('chooser');
    this.holder = this.find('chooser-container');
    this.trigger = this.find('switch');
    this.loading = this.find('project-loading');
    this.feedback = this.find('scan-error');
    this.projects.onchange = () => {
      this.requestedService = undefined;
      this.changeService();
    };
    this.instances.onchange = () => void this.scan();
    this.search.oninput = () => {
      this.limit = pageSize;
      this.render();
    };
    this.find('more').onclick = () => {
      this.limit += pageSize;
      this.render(true);
    };
    this.find('refresh').onclick = () => void this.refresh();
    this.trigger.onclick = () => {
      this.find('picker-title').hidden = false;
      this.dialog.append(this.chooser);
      this.render();
      this.dialog.showModal();
      this.search.focus({ preventScroll: true });
      this.search.select();
    };
    this.find('close-picker').onclick = () => this.dialog.close();
    this.dialog.onclick = (event) => {
      if (event.target === this.dialog) this.dialog.close();
    };
    this.dialog.onclose = () => this.trigger.focus({ preventScroll: true });
    void this.refresh();
  }

  private find<T extends HTMLElement = HTMLElement>(key: string) {
    return this.root.querySelector<T>('[data-' + key + ']')!;
  }

  private begin(pending: string) {
    this.operation?.abort();
    this.operation = new AbortController();
    this.catalog = undefined;
    this.find('catalog').hidden = true;
    this.feedback.hidden = true;
    this.loading.hidden = false;
    this.loading.textContent = pending;
    return this.operation.signal;
  }

  private async refresh() {
    const signal = this.begin('正在加载在线服务…');
    this.projects.disabled = this.instances.disabled = true;
    const previous = this.projects.value;
    const instance = this.instances.value;
    try {
      const data = await ApiCallGraph.projects(signal);
      if (signal.aborted) return;
      this.options = data.enabled ? data.list.filter((project) => project.instances.length) : [];
      this.projects.replaceChildren(...this.options.map((item) => new Option(item.name, item.id)));
      this.instances.replaceChildren();
      if (!this.current && data.activeSession && !this.recovery) {
        this.recovery = data.activeSession;
        this.handlers.restore(this.recovery);
      }
      if (!this.options.length) {
        this.loading.textContent = data.enabled
          ? '暂无在线服务，可在服务上线后刷新。'
          : '当前未启用接口调用图。';
        return;
      }
      this.projects.disabled = false;
      const desired = this.recovery?.project ?? (this.requestedService || previous);
      if (this.options.some((item) => item.id === desired)) this.projects.value = desired;
      else if (this.requestedService && !this.recovery) {
        this.projects.selectedIndex = -1;
        this.loading.textContent =
          this.requestedService + ' 尚未接入监控或已离线，请刷新或选择其他服务。';
        return;
      }
      this.requestedService = undefined;
      this.changeService(this.recovery?.instanceId ?? instance);
    } catch (cause) {
      if (!signal.aborted) this.showError(cause);
    }
  }

  private showError(cause: unknown) {
    this.loading.hidden = true;
    this.feedback.hidden = false;
    this.feedback.textContent = message(cause);
  }

  private changeService(instance?: string) {
    const project = this.options.find((item) => item.id === this.projects.value);
    if (!project) return;
    const instances = project.instances;
    this.instances.replaceChildren(
      new Option('全部在线实例（' + instances.length + '）', ''),
      ...instances.map((item) => new Option(item.name, item.id)),
    );
    this.instances.disabled = false;
    if (instance && instances.some((item) => item.id === instance)) this.instances.value = instance;
    void this.scan();
  }

  private async scan() {
    const project = this.projects.value;
    if (!project) return;
    const instanceId = this.instances.value || undefined;
    const signal = this.begin('正在加载接口…');
    this.search.value = '';
    this.limit = pageSize;
    try {
      const catalog = await ApiCallGraph.scan({ project, instanceId }, signal);
      if (signal.aborted) return;
      this.catalog = { ...catalog, project, instanceId };
      this.loading.hidden = true;
      this.find('catalog').hidden = false;
      this.render();
      const recovery = this.recovery;
      if (recovery && recovery.project === project && recovery.instanceId === instanceId) {
        const route = catalog.routes.find((item) => item.id === recovery.routeId);
        if (route) {
          this.choose(route);
          return;
        }
        this.showError('原监听接口已不在在线列表中，请停止监听后重新选择。');
      }
    } catch (cause) {
      if (!signal.aborted) this.showError(cause);
    }
  }

  private choose(route: ProjectRoute) {
    const catalog = this.catalog;
    const project = this.options.find((item) => item.id === catalog?.project);
    if (!catalog || !project) return;
    const target = { project: project.id, instanceId: catalog.instanceId, routeId: route.id };
    if (this.dialog.open) this.dialog.close();
    this.handlers.select({ route, project, target, warnings: catalog.warnings });
  }

  commit(target: RouteTarget) {
    this.current = target;
    this.recovery = undefined;
    this.holder.hidden = true;
    this.trigger.hidden = false;
    this.trigger.focus({ preventScroll: true });
  }

  private render(append = false) {
    const catalog = this.catalog;
    if (!catalog) return;
    const matches = searchRoutes(catalog.routes, this.search.value);
    updateText(this.find('count'), matches.length + ' / ' + catalog.routes.length);
    const list = this.find('list');
    if (!append) {
      list.replaceChildren();
      list.scrollTop = 0;
    }
    const fragment = document.createDocumentFragment();
    for (const route of matches.slice(list.childElementCount, this.limit)) {
      const selected = sameTarget(this.current, {
        project: catalog.project,
        instanceId: catalog.instanceId,
        routeId: route.id,
      });
      const button = element('button', 'cg-route');
      button.type = 'button';
      button.dataset.verb = route.method;
      button.setAttribute('aria-label', route.method + ' ' + route.path);
      button.setAttribute('aria-pressed', String(selected));
      button.append(
        element('span', 'cg-verb', route.method),
        element('span', '', route.path),
        element(
          'small',
          '',
          route.file ? route.file + (route.line > 0 ? ':' + route.line : '') : '',
        ),
      );
      button.onclick = () => this.choose(route);
      fragment.append(button);
    }
    if (!matches.length)
      fragment.append(
        element(
          'p',
          'text-secondary',
          catalog.routes.length ? '没有匹配的接口。' : '当前服务未提供 HTTP 接口。',
        ),
      );
    list.append(fragment);
    this.find('more').hidden = matches.length <= this.limit;
  }

  get open() {
    return this.dialog.open;
  }
  update(active: boolean, busy: boolean) {
    this.trigger.disabled = busy;
    const hint = this.find('project-hint');
    hint.hidden = !active;
    if (active) updateText(hint, '选择其他接口会停止当前监听并清空本页的请求记录。');
  }

  destroy() {
    this.operation?.abort();
    if (this.dialog.open) this.dialog.close();
  }
}
