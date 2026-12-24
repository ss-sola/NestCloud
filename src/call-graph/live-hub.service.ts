import {
  LIVE_WIRE,
  ProjectException,
  type LiveEndpoint,
  type LiveEvent,
  type LiveIdentity,
  type LiveWatch,
} from '@nest-cloud/sdk';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { LiveTransport, type LivePeer } from './live-transport';
import { LiveRouting } from './live-routing';
import type { ServiceMonitorService } from '../registry-center/monitor/service-monitor.service';
import type { ServiceMonitorConnection } from '../registry-center/monitor/service-monitor.types';
import type { RegistryService } from '../registry-center/registry.service';
import type { RegistryInstance } from '../registry-center/registry.types';
import type { Catalog, Graph } from './types';

function boundTo(identity: LiveIdentity, instance: RegistryInstance | undefined) {
  return (
    instance?.name === identity.service &&
    (!identity.leaseId || identity.leaseId === instance.leaseId)
  );
}

function supportsUserFilter(peer: LivePeer) {
  return !peer.local && !peer.identity.proxy;
}
type Watch = {
  rule: LiveWatch;
  key: string;
  members: Set<LivePeer>;
  targets: Set<LivePeer>;
  routing: LiveRouting;
  lost: (message: string) => void;
};

function targets(peer: LivePeer, rule: LiveWatch) {
  return (
    peer.identity.service === rule.service &&
    (!rule.instanceId || peer.identity.instanceId === rule.instanceId) &&
    peer.catalog.routes.some((route) => route.id === rule.routeId)
  );
}

/** 实例目录来自各服务的在线连接。NestCloud 自身使用同一事件协议在进程内转发。 */
@Injectable()
export class LiveHubService implements OnModuleDestroy {
  private readonly peers = new Map<string, LivePeer>();
  private readonly monitors = new Map<LivePeer, ServiceMonitorConnection>();
  private monitor?: ServiceMonitorService;
  private registry?: RegistryService;
  private leaseTimer?: NodeJS.Timeout;
  private checkingLeases = false;
  private localService?: string;
  private graphEnabled = true;
  private readonly watches = new Map<string, Watch>();
  private transport?: LiveTransport;
  private destroyed = false;

  install(
    server: Server,
    options: {
      monitor: ServiceMonitorService;
      callGraphEnabled: boolean;
      registry?: RegistryService;
    },
  ) {
    if (this.transport || this.destroyed) return;
    this.monitor = options.monitor;
    this.registry = options.registry;
    this.graphEnabled = options.callGraphEnabled;
    if (this.registry) {
      this.leaseTimer = setInterval(() => void this.checkLeases(), LIVE_WIRE.heartbeatMs);
      this.leaseTimer.unref();
    }
    this.transport = new LiveTransport(server, {
      accepts: async (identity) => {
        if (!identity.registryId) return true;
        const instances = await this.registry?.activeInstances();
        return boundTo(identity, instances?.get(identity.registryId));
      },
      attach: (peer) => this.attach(peer),
      monitorIntervalMs: this.monitor.intervalMs,
      callGraphEnabled: this.graphEnabled,
    });
  }

  /** 一轮只读一次注册表。注册中心暂时不可用时保留已有连接。 */
  private async checkLeases() {
    if (!this.registry || this.checkingLeases) return;
    const peers = [...this.peers.values()].filter((peer) => peer.identity.registryId);
    if (!peers.length) return;
    this.checkingLeases = true;
    try {
      const active = await this.registry.activeInstances();
      for (const peer of peers) {
        if (this.peers.get(peer.identity.instanceId) !== peer) continue;
        if (boundTo(peer.identity, active.get(peer.identity.registryId!))) continue;
        this.detach(peer);
        peer.close();
      }
    } catch {
      // 下一次心跳重新核对，临时读失败不等同于注销。
    } finally {
      this.checkingLeases = false;
    }
  }

  connectLocal(endpoint: LiveEndpoint) {
    this.localService = endpoint.identity.service;
    const connection = this.attach({
      identity: endpoint.identity,
      local: true,
      catalog: endpoint.catalog,
      monitorAddress: endpoint.monitor?.address,
      arm: async (rule, key) => endpoint.watch(rule, key),
      disarm: (id) => endpoint.stop(id),
      close: () => endpoint.dispose(),
    });
    if (connection.metrics && this.monitor)
      endpoint.monitor?.start(this.monitor.intervalMs, connection.metrics);
    return connection.emit;
  }

  attach(peer: LivePeer) {
    const { instanceId } = peer.identity;
    if (
      this.destroyed ||
      !LIVE_WIRE.serviceName.test(peer.identity.service) ||
      (!peer.local && peer.identity.service === this.localService)
    )
      throw new ProjectException('不支持的监听服务', 403);
    const previous = this.peers.get(instanceId);
    if (previous) throw new ProjectException('实例标识已用于其他服务或连接', 409);
    this.peers.set(instanceId, peer);
    const monitor =
      peer.monitorAddress && this.monitor?.connect(peer.identity, peer.monitorAddress);
    if (monitor) this.monitors.set(peer, monitor);
    // 实例重新上线后恢复尚在进行的监听规则。已完成的单次会话不会重发。
    for (const watch of this.watches.values()) {
      if (!this.participates(peer, watch.rule)) continue;
      void this.join(peer, watch).catch(() => this.detachWatch(peer, watch));
    }
    return {
      metrics: monitor?.publish,
      emit: (id: string, event: LiveEvent) => {
        const watch = this.watches.get(id);
        if (watch?.members.has(peer) && this.peers.get(instanceId) === peer)
          watch.routing.receive(peer.identity, event);
      },
      detach: () => this.detach(peer),
    };
  }

  projects() {
    if (!this.graphEnabled) return [];
    const groups = new Map<string, LivePeer[]>();
    for (const peer of this.peers.values()) {
      const service = peer.identity.service;
      const peers = groups.get(service);
      if (peers) peers.push(peer);
      else groups.set(service, [peer]);
    }
    return [...groups]
      .map(([service, peers]) => ({
        id: service,
        name: service === this.localService ? 'NestCloud（自身）' : service,
        supportsUserFilter: peers.every(supportsUserFilter),
        instances: peers
          .map(({ identity }) => ({
            id: identity.instanceId,
            name: identity.name,
            ...(identity.registryId && { registryId: identity.registryId }),
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      }))
      .sort(
        (a, b) =>
          Number(b.id === this.localService) - Number(a.id === this.localService) ||
          a.id.localeCompare(b.id),
      );
  }

  private matching(project: string, instanceId?: string) {
    return [...this.peers.values()]
      .filter(
        (p) =>
          p.identity.service === project && (!instanceId || p.identity.instanceId === instanceId),
      )
      .sort((a, b) => a.identity.instanceId.localeCompare(b.identity.instanceId));
  }

  catalog(project: string, instanceId?: string): Catalog {
    const peers = this.matching(project, instanceId);
    if (!peers.length) throw new ProjectException('服务或实例不在线，请刷新服务列表', 404);
    const routes = new Map<string, Catalog['routes'][number]>();
    const warnings = new Set<string>();
    for (const peer of peers) {
      for (const route of peer.catalog.routes) routes.set(route.id, route);
      for (const warning of peer.catalog.warnings) warnings.add(warning);
    }
    if (peers.some((p) => p.catalog.routes.length !== routes.size))
      warnings.add('实例的接口清单有差异，只监听提供所选接口的实例。');
    return {
      routes: [...routes.values()].sort(
        (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
      ),
      warnings: [...warnings],
    };
  }

  graph(project: string, routeId: string, instanceId?: string): Graph {
    const peer = this.matching(project, instanceId).find((p) =>
      p.catalog.routes.some((route) => route.id === routeId),
    );
    const graph = peer?.catalog.graphs[routeId];
    if (!graph) throw new ProjectException('在线实例未提供所选接口，请刷新接口列表', 404);
    return graph;
  }

  private participates(peer: LivePeer, rule: LiveWatch) {
    if (peer.identity.service === rule.service) return targets(peer, rule);
    // 本地中心和网关是外部入口，不接收下游监听规则。
    return rule.service !== this.localService && supportsUserFilter(peer);
  }

  private async join(peer: LivePeer, watch: Watch) {
    if (!this.watches.has(watch.rule.id) || watch.members.has(peer)) return;
    watch.members.add(peer);
    if (targets(peer, watch.rule)) watch.targets.add(peer);
    // 下游仅凭签名接续请求，不向它广播入口用户、链路筛选值或路由名称。
    const rule = watch.targets.has(peer)
      ? watch.rule
      : {
          ...watch.rule,
          instanceId: undefined,
          routeId: 'downstream',
          traceId: undefined,
          userId: undefined,
        };
    await peer.arm(rule, watch.key);
  }

  async watch(rule: LiveWatch, emit: (event: LiveEvent) => void, lost: (message: string) => void) {
    if (!this.graphEnabled) throw new ProjectException('接口调用图已停用', 403);
    if (this.destroyed) throw new ProjectException('服务正在关闭', 503);
    if (rule.userId && !this.matching(rule.service, rule.instanceId).every(supportsUserFilter))
      throw new ProjectException('此服务不读取业务登录态，请选择下游业务服务按用户筛选', 400);
    if (this.watches.size >= LIVE_WIRE.maxWatches)
      throw new ProjectException('同时监听的会话已达上限', 429);
    const peers = [...this.peers.values()].filter((p) => this.participates(p, rule));
    const roots = peers.filter((p) => targets(p, rule));
    if (!roots.length) throw new ProjectException('当前接口没有可监听的在线实例', 404);
    const watch: Watch = {
      rule,
      key: randomBytes(32).toString('hex'),
      members: new Set(),
      targets: new Set(),
      routing: new LiveRouting(rule, emit, rule.service === this.localService),
      lost,
    };
    this.watches.set(rule.id, watch);
    const cancel = () => this.cancel(watch);
    try {
      // 先通知关联的下游，再启用采集入口，避免首条调用早于传播上下文。
      await Promise.all(
        peers
          .filter((p) => !roots.includes(p))
          .map(async (p) => {
            try {
              await this.join(p, watch);
            } catch {
              this.detachWatch(p, watch);
              emit({ type: 'warning', message: '部分下游实例暂未就绪，跨服务节点可能缺失。' });
            }
          }),
      );
      await Promise.all(roots.map((p) => this.join(p, watch)));
      if (!watch.targets.size || !this.watches.has(rule.id)) throw new Error('目标离线');
      return cancel;
    } catch {
      cancel();
      throw new ProjectException('监听实例未能确认，请刷新后重试', 503);
    }
  }

  private cancel(watch: Watch) {
    if (!this.watches.delete(watch.rule.id)) return;
    watch.routing.dispose();
    for (const peer of watch.members) peer.disarm(watch.rule.id);
    watch.members.clear();
    watch.targets.clear();
  }

  private detachWatch(peer: LivePeer, watch: Watch) {
    if (!watch.members.delete(peer)) return;
    peer.disarm(watch.rule.id);
    if (!watch.targets.delete(peer)) return;
    watch.routing.dropInstance(peer.identity.instanceId);
    if (!watch.targets.size && this.watches.has(watch.rule.id)) {
      this.cancel(watch);
      watch.lost('监听目标已离线，请在恢复连接后重新开启监听。');
    }
  }

  private detach(peer: LivePeer) {
    this.monitors.get(peer)?.disconnect();
    this.monitors.delete(peer);
    if (this.peers.get(peer.identity.instanceId) === peer)
      this.peers.delete(peer.identity.instanceId);
    for (const watch of this.watches.values()) this.detachWatch(peer, watch);
  }

  onModuleDestroy() {
    this.destroyed = true;
    clearInterval(this.leaseTimer);
    for (const watch of this.watches.values()) {
      this.cancel(watch);
      watch.lost('服务正在关闭。');
    }
    this.transport?.close();
    for (const peer of this.peers.values()) {
      this.detach(peer);
      peer.close();
    }
    this.peers.clear();
  }
}
