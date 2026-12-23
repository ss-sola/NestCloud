import {
  LIVE_WIRE,
  ProjectException,
  type LiveEndpoint,
  type LiveEvent,
  type LiveWatch,
} from '@nest-cloud/sdk';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { LiveTransport, type LivePeer } from './live-transport';
import { LiveRouting } from './live-routing';
import type { ServiceMonitorService } from '../registry-center/monitor/service-monitor.service';
import type { ServiceMonitorConnection } from '../registry-center/monitor/service-monitor.types';
import type { Catalog, Graph } from './types';

const services = ['config-service', ...LIVE_WIRE.services];
const supportsUserFilter = (id: string) => id !== 'config-service' && id !== 'gateway-service';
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

/** 实例目录来自各服务已认证的在线连接。NestCloud 自身使用同一事件协议在进程内转发。 */
@Injectable()
export class LiveHubService implements OnModuleDestroy {
  private readonly peers = new Map<string, LivePeer>();
  private readonly monitors = new Map<LivePeer, ServiceMonitorConnection>();
  private monitor?: ServiceMonitorService;
  private graphEnabled = true;
  private readonly watches = new Map<string, Watch>();
  private transport?: LiveTransport;
  private destroyed = false;

  install(
    server: Server,
    token: string,
    options?: { monitor: ServiceMonitorService; callGraphEnabled: boolean },
  ) {
    if (this.transport || !token || this.destroyed) return;
    this.monitor = options?.monitor;
    this.graphEnabled = options?.callGraphEnabled ?? true;
    this.transport = new LiveTransport(server, token, {
      attach: (peer) => this.attach(peer),
      monitorIntervalMs: this.monitor?.enabled ? this.monitor.intervalMs : undefined,
      callGraphEnabled: this.graphEnabled,
    });
  }

  connectLocal(endpoint: LiveEndpoint) {
    const connection = this.attach({
      identity: endpoint.identity,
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
    if (this.destroyed || !services.includes(peer.identity.service))
      throw new ProjectException('不支持的监听服务', 403);
    const previous = this.peers.get(instanceId);
    if (previous && previous.identity.service !== peer.identity.service)
      throw new ProjectException('实例标识已用于其他服务', 409);
    this.peers.set(instanceId, peer);
    if (previous && previous !== peer) {
      previous.close();
      this.detach(previous);
    }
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
    return services.flatMap((service) => {
      const instances = this.matching(service).map(({ identity }) => ({
        id: identity.instanceId,
        name: identity.name,
      }));
      return instances.length
        ? [
            {
              id: service,
              name: service === 'config-service' ? 'NestCloud（自身）' : service,
              supportsUserFilter: supportsUserFilter(service),
              instances,
            },
          ]
        : [];
    });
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
    // 其他 SolaCloud 服务只接收经过签名的关联调用，不独立采集业务请求。
    return (
      rule.service !== 'config-service' &&
      peer.identity.service !== 'config-service' &&
      peer.identity.service !== 'gateway-service'
    );
  }

  private async join(peer: LivePeer, watch: Watch) {
    if (!this.watches.has(watch.rule.id) || watch.members.has(peer)) return;
    watch.members.add(peer);
    if (targets(peer, watch.rule)) watch.targets.add(peer);
    await peer.arm(watch.rule, watch.key);
  }

  async watch(rule: LiveWatch, emit: (event: LiveEvent) => void, lost: (message: string) => void) {
    if (!this.graphEnabled) throw new ProjectException('接口调用图已停用', 403);
    if (this.destroyed) throw new ProjectException('服务正在关闭', 503);
    if (rule.userId && !supportsUserFilter(rule.service))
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
      routing: new LiveRouting(rule, emit),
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
