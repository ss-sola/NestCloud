import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  ConfigKeys,
  getConfig,
  type LiveIdentity,
  type ProcessMetricsAddress,
} from '@nest-cloud/sdk';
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

/** 已认证实例的最新资源样本，与注册租约、接口调用图的监听会话相互独立。 */
@Injectable()
export class ServiceMonitorService implements OnModuleDestroy {
  readonly enabled = Boolean(getConfig(ConfigKeys.ControlPlaneToken, '', false));
  readonly intervalMs = getConfig<number>(
    ConfigServiceKeys.ServiceMonitorIntervalMs,
    defaults.intervalMs,
  );
  private readonly instances = new Map<string, ConnectedInstance>();

  constructor(private readonly shared: ServiceMonitorCacheService) {}

  connect(
    identity: LiveIdentity,
    address: ProcessMetricsAddress,
  ): ServiceMonitorConnection | undefined {
    if (!this.enabled || !ServiceMonitorMetricsUtil.isAddress(address)) return;
    const { instanceId: id, service: name } = identity;
    const { host, port } = address;
    const previous = this.instances.get(id);
    if (previous) void this.shared.remove(previous.connectionId);
    const instance: ConnectedInstance = {
      connectionId: randomUUID(),
      connectedAt: Date.now(),
      entry: { row: { id, name, host, port, status: 'pending' } },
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
          row: { id, name, host, port, status: 'available', metrics },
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
    const shared = this.enabled ? await this.shared.read() : undefined;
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
      enabled: this.enabled,
      intervalMs: this.intervalMs,
      lastCompletedAt: last ? new Date(last).toISOString() : undefined,
      registryUnavailable: false,
      storage: shared ? 'redis' : 'memory',
      highUsageCount,
      highUsagePolicy: SERVICE_MONITOR_HIGH_USAGE,
      list,
    };
  }

  onModuleDestroy(): void {
    for (const item of this.instances.values()) void this.shared.remove(item.connectionId);
    this.instances.clear();
  }
}
