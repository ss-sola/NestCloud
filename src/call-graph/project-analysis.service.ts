import { getConfig, ProjectException } from '@nest-cloud/sdk';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ConfigServiceKeys } from '../config-keys';
import { CALL_GRAPH_LIMITS } from '../constants/probe-limits.constants';
import { CallGraphProjectConfig } from './project-config';
import type { Catalog, Graph, ProbeRoute, ProbeTarget } from './types';

export const runtimePath = (file: string) =>
  path.resolve(__dirname, '../../runtime/call-graph', file);

class AnalysisWorker {
  private readonly thread: Worker;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();
  private failed = false;

  constructor(readonly project: CallGraphProjectConfig) {
    this.thread = new Worker(runtimePath('analyze-worker.mjs'), {
      workerData: {
        project: project.directory,
        framework: project.framework,
        entry: project.entry,
      },
      env: {},
      execArgv: [],
    });
    this.thread.on('message', ({ id, value, error }) => {
      const task = this.pending.get(id);
      this.pending.delete(id);
      if (error) task?.reject(new ProjectException(error, 422));
      else task?.resolve(value);
    });
    this.thread.once('error', () => this.closePending());
    this.thread.once('exit', () => this.closePending());
  }

  matches(config: CallGraphProjectConfig) {
    return (
      !this.failed &&
      this.project.id === config.id &&
      this.project.directory === config.directory &&
      this.project.framework === config.framework &&
      this.project.entry === config.entry
    );
  }

  matchesScan(config: CallGraphProjectConfig) {
    const workers = this.project.workerEntries ?? [];
    return (
      this.matches(config) &&
      this.project.name === config.name &&
      this.project.nodePath === config.nodePath &&
      workers.length === (config.workerEntries?.length ?? 0) &&
      workers.every((entry, index) => entry === config.workerEntries?.[index])
    );
  }

  private closePending() {
    this.failed = true;
    for (const task of this.pending.values())
      task.reject(new ProjectException('分析线程已退出，请重新扫描', 503));
    this.pending.clear();
  }

  get busy() {
    return this.pending.size > 0;
  }

  async request<T>(routeId?: string, probeRoutes = false): Promise<T> {
    if (this.failed) throw new ProjectException('分析线程已退出，请重新扫描', 503);
    if (this.pending.size >= CALL_GRAPH_LIMITS.maxPendingAnalyses)
      throw new ProjectException('分析请求较多，请稍后重试', 429);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: (result) => resolve(result as T), reject });
      try {
        this.thread.postMessage({ id, routeId, probeRoutes });
      } catch {
        this.pending.delete(id);
        reject(new ProjectException('分析线程不可用，请重新扫描', 503));
      }
    });
  }

  close() {
    this.closePending();
    return this.thread.terminate();
  }
}

/** AST 和类型检查器仅存在于按需创建的分析线程。一个实例最多保留一个项目快照。 */
@Injectable()
export class ProjectAnalysisService implements OnModuleDestroy {
  private worker?: AnalysisWorker;
  private catalog?: Catalog;
  private scanning?: Promise<Catalog>;
  private probeRoutes?: Promise<ProbeRoute[]>;
  private readonly graphs = new Map<string, Promise<Graph>>();
  private computations = new Map<string, ReadonlySet<string>>();
  private idleTimer?: NodeJS.Timeout;
  private destroyed = false;

  private scheduleRelease() {
    clearTimeout(this.idleTimer);
    if (!this.worker || this.worker.busy) return;
    this.idleTimer = setTimeout(
      () => {
        if (!this.worker?.busy) void this.release();
      },
      getConfig(ConfigServiceKeys.CallGraphAnalysisIdleMs, CALL_GRAPH_LIMITS.analysisIdleMs),
    );
    this.idleTimer.unref();
  }

  private release() {
    clearTimeout(this.idleTimer);
    const worker = this.worker;
    this.worker = undefined;
    this.catalog = undefined;
    this.scanning = undefined;
    this.probeRoutes = undefined;
    this.graphs.clear();
    this.computations = new Map();
    return worker?.close();
  }

  // 仅合并尚未完成的同项目扫描。完成后再次扫描必须读取最新源码。
  scan(input: string): Promise<Catalog> {
    try {
      if (this.destroyed) throw new ProjectException('服务正在关闭', 503);
      const project = CallGraphProjectConfig.resolve(input);
      if (this.scanning && this.worker?.matchesScan(project)) return this.scanning;
      if (this.scanning || this.worker?.busy)
        throw new ProjectException('正在分析项目，请稍后再扫描', 409);
      void this.release();
      this.worker = new AnalysisWorker(project);
      this.scanning = this.readCatalog(this.worker);
      return this.scanning;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private async readCatalog(worker: AnalysisWorker): Promise<Catalog> {
    try {
      const catalog = await worker.request<Catalog>();
      if (this.worker !== worker) throw new ProjectException('项目已切换，请重新扫描', 409);
      this.scanning = undefined;
      this.catalog = catalog;
      this.scheduleRelease();
      return catalog;
    } catch (error) {
      if (this.worker === worker) void this.release();
      throw error;
    }
  }

  graph(input: string, routeId: string): Promise<Graph> {
    const project = CallGraphProjectConfig.resolve(input);
    const worker = this.worker;
    if (!worker?.matches(project) || !this.catalog)
      throw new ProjectException('请重新扫描该项目', 409);
    if (!this.catalog.routes.some((route) => route.id === routeId))
      throw new ProjectException('接口不存在，请重新扫描', 404);
    const cached = this.graphs.get(routeId);
    if (cached) {
      this.scheduleRelease();
      return cached;
    }
    if (this.graphs.size >= CALL_GRAPH_LIMITS.cachedGraphs) {
      const oldest = this.graphs.keys().next().value!;
      this.graphs.delete(oldest);
      this.computations.delete(oldest);
    }
    const result = worker
      .request<Graph>(routeId)
      .then((graph) => {
        if (this.worker !== worker) throw new ProjectException('项目已切换，请重新扫描', 409);
        if (this.graphs.get(routeId) === result) {
          this.computations.set(
            routeId,
            new Set(graph.nodes.filter((n) => n.computationOnly).map((n) => n.id)),
          );
        }
        return graph;
      })
      .finally(() => this.scheduleRelease());
    this.graphs.set(routeId, result);
    void result.catch(() => {
      if (this.graphs.get(routeId) === result) this.graphs.delete(routeId);
    });
    return result;
  }

  async target(input: string, routeId?: string): Promise<ProbeTarget> {
    const project = CallGraphProjectConfig.resolve(input);
    if (!project.entry) throw new ProjectException('项目仅允许静态分析，请先配置探针入口', 403);
    if (!this.worker?.matches(project) || !this.catalog) await this.scan(input);
    const worker = this.worker;
    if (!worker?.matches(project) || !this.catalog)
      throw new ProjectException('项目已切换，请重新扫描', 409);
    const { framework, workerEntries } = this.catalog;
    if (framework !== 'koa' && framework !== 'nestjs')
      throw new ProjectException('无法识别项目框架。当前探针支持 Koa 和 NestJS HTTP 项目。', 422);
    if (!this.catalog.routes.length) throw new ProjectException('项目没有可跟踪的接口', 422);
    let routes: ProbeRoute[];
    if (routeId) {
      const route = this.catalog.routes.find((item) => item.id === routeId);
      if (!route) throw new ProjectException('接口不存在，请重新扫描', 404);
      const graph = await this.graph(input, routeId);
      routes = [{ id: route.id, method: route.method, path: route.path, roots: graph.roots }];
    } else {
      const pending = (this.probeRoutes ??= worker.request<ProbeRoute[]>(undefined, true));
      try {
        routes = await pending;
      } catch (error) {
        if (this.probeRoutes === pending) this.probeRoutes = undefined;
        throw error;
      } finally {
        this.scheduleRelease();
      }
    }
    if (this.worker !== worker) throw new ProjectException('项目已切换，请重新扫描', 409);
    const snapshot = this.computations;
    return {
      projectId: project.id,
      project: project.directory,
      framework,
      entry: project.entry,
      workerEntries: workerEntries.filter((item) => project.workerEntries?.includes(item)),
      routes,
      computations: (id: string) =>
        (this.worker?.matches(project) ? this.computations : snapshot).get(id),
    };
  }

  async onModuleDestroy() {
    this.destroyed = true;
    await this.release();
  }
}
