import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { getConfig, type LiveIdentity, type ProcessMetricsAddress } from '@nest-cloud/sdk';
import { RegistryService } from '../registry.service';
import { ConfigServiceKeys } from '../../config-keys';
import {
  SERVICE_MONITOR_DEFAULTS as defaults,
  SERVICE_MONITOR_HIGH_USAGE,
} from '../../constants/service-monitor.constants';
import { ServiceMonitorCacheService } from './service-monitor-cache.service';
import { ServiceMonitorUsageUtil } from './service-monitor-usage.util';
import { ServiceMonitorMetricsUtil } from './service-monitor-metrics.util';
import type {
  ServiceMonitorCacheEntry,
  ServiceMonitorConnection,
  ServiceMonitorRow,
} from './service-monitor.types';

interface ConnectedInstance {
  connectionId: string;
  connectedAt: number;
  entry: ServiceMonitorCacheEntry;
}

/** 按运行实例保存最新资源样本，不依赖控制台凭据和调用图监听会话。 */
@Injectable()
export class ServiceMonitorService implements OnModuleDestroy {
  readonly intervalMs = getConfig<number>(
    ConfigServiceKeys.ServiceMonitorIntervalMs,
    defaults.intervalMs,
  );
  private readonly instances = new Map<string, ConnectedInstance>();

  constructor(
    private readonly shared: ServiceMonitorCacheService,
    private readonly registry?: RegistryService,
  ) {}

  connect(
    identity: LiveIdentity,
    address: ProcessMetricsAddress,
  ): ServiceMonitorConnection | undefined {
    if (!ServiceMonitorMetricsUtil.isAddress(address)) return;
    const { instanceId: id, service: name } = identity;
    const { host, port } = address;
    const target = {
      id,
      name,
      host,
      port,
      ...(identity.registryId && { registryId: identity.registryId, leaseId: identity.leaseId }),
    };
    const previous = this.instances.get(id);
    if (previous) void this.shared.remove(previous.connectionId);
    const instance: ConnectedInstance = {
      connectionId: randomUUID(),
      connectedAt: Date.now(),
      entry: { row: { ...target, status: 'pending' } },
    };
    this.instances.set(id, instance);
    return {
      publish: (value) => {
        if (this.instances.get(id) !== instance) return;
        const now = Date.now();
        const previous = instance.entry;
        // 容忍正常网络抖动，同时阻止单个连接高频写入共享缓存。
        if (
          previous.receivedAt !== undefined &&
          now >= previous.receivedAt &&
          now - previous.receivedAt < this.intervalMs / 2
        )
          return;
        let metrics;
        try {
          metrics = ServiceMonitorMetricsUtil.parse(value);
        } catch {
          return;
        }
        instance.entry = {
          row: { ...target, status: 'available', metrics },
          receivedAt: now,
          highUsageSince: ServiceMonitorUsageUtil.track(metrics, now, {
            previous,
            maxGapMs: this.intervalMs * defaults.staleAfterIntervals,
          }),
        };
        void this.shared.write(instance.connectionId, instance.entry, this.intervalMs);
      },
      disconnect: () => {
        if (this.instances.get(id) !== instance) return;
        this.instances.delete(id);
        void this.shared.remove(instance.connectionId);
      },
    };
  }

  async snapshot() {
    const [shared, registered] = await Promise.all([
      this.shared.read(),
      this.registry?.activeInstances().catch(() => undefined),
    ]);
    const entries = new Map<string, ServiceMonitorCacheEntry>();
    // 跨节点重连时可能短暂存在旧连接，始终以实例为单位合并。
    for (const item of shared ?? []) {
      const previous = entries.get(item.row.id);
      if (!previous || (item.receivedAt ?? 0) > (previous.receivedAt ?? 0))
        entries.set(item.row.id, item);
    }
    for (const [id, { entry, connectedAt }] of this.instances) {
      const other = entries.get(id);
      if (!other || (entry.receivedAt ?? connectedAt) >= (other.receivedAt ?? 0))
        entries.set(id, entry);
    }
    const missing: ServiceMonitorRow[] = [];
    if (registered) {
      const connected = new Set<string>();
      for (const [id, { row }] of entries) {
        if (!row.registryId) continue;
        const current = registered.get(row.registryId);
        if (current?.name !== row.name || (row.leaseId && current.leaseId !== row.leaseId))
          entries.delete(id);
        else connected.add(row.registryId);
      }
      for (const { id, name, host, port } of registered.values()) {
        if (!connected.has(id))
          missing.push({ id, registryId: id, name, host, port, status: 'unmonitored' });
      }
    }
    const cutoff = Date.now() - this.intervalMs * defaults.staleAfterIntervals;
    let highUsageCount = 0;
    let last = 0;
    const list = Array.from(entries.values(), (entry): ServiceMonitorRow => {
      const { row, receivedAt } = entry;
      if (receivedAt !== undefined) last = Math.max(last, receivedAt);
      const lastSeen = receivedAt ?? this.instances.get(row.id)?.connectedAt;
      if (lastSeen !== undefined && lastSeen < cutoff) return { ...row, status: 'stale' };
      const highUsage = ServiceMonitorUsageUtil.sustainedResources(entry, cutoff);
      if (highUsage.length) {
        highUsageCount++;
        return { ...row, highUsage };
      }
      return row;
    });
    return {
      enabled: true,
      intervalMs: this.intervalMs,
      lastCompletedAt: last ? new Date(last).toISOString() : undefined,
      registryUnavailable: !!this.registry && !registered,
      storage: shared ? 'redis' : 'memory',
      highUsageCount,
      highUsagePolicy: SERVICE_MONITOR_HIGH_USAGE,
      list: list.concat(missing),
    };
  }

  onModuleDestroy(): void {
    for (const item of this.instances.values()) void this.shared.remove(item.connectionId);
    this.instances.clear();
  }
}
