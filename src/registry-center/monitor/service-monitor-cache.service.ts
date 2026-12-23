import { Injectable, Logger, type BeforeApplicationShutdown } from '@nestjs/common';
import { createClient, type RedisClientType } from '@redis/client';
import { ConfigKeys, getConfig } from '@nest-cloud/sdk';
import { ConfigServiceKeys } from '../../config-keys';
import { SERVICE_MONITOR_DEFAULTS as defaults } from '../../constants/service-monitor.constants';
import {
  READ_MONITOR_SAMPLES,
  REMOVE_MONITOR_SAMPLE,
  SAVE_MONITOR_SAMPLE,
} from '../../constants/service-monitor-redis.constants';
import { DEFAULT_REDIS_PREFIX, REGISTRY_REDIS_RESILIENCE_OPTIONS } from '../registry.constants';
import type { ServiceMonitorCacheEntry } from './service-monitor.types';
import { ServiceMonitorMetricsUtil } from './service-monitor-metrics.util';

@Injectable()
export class ServiceMonitorCacheService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(ServiceMonitorCacheService.name);
  private readonly client?: RedisClientType;
  private readonly keys: string[];

  constructor() {
    const prefix = getConfig(ConfigServiceKeys.RegistryRedisKeyPrefix, DEFAULT_REDIS_PREFIX, false);
    this.keys = [prefix + ':{service-monitor}:samples', prefix + ':{service-monitor}:expires'];
    const redisUrl = getConfig(ConfigServiceKeys.RegistryRedisUrl, '', false);
    if (!redisUrl || !getConfig(ConfigKeys.ControlPlaneToken, '', false)) return;
    this.client = createClient({
      url: redisUrl,
      ...REGISTRY_REDIS_RESILIENCE_OPTIONS,
      commandsQueueMaxLength: 256,
    });
    this.client.on('error', () => this.logger.debug('指标 Redis 连接暂不可用'));
    void this.client.connect().catch(() => undefined);
  }

  async read(): Promise<ServiceMonitorCacheEntry[] | undefined> {
    if (!this.client?.isReady) return;
    try {
      const values = await this.client.eval(READ_MONITOR_SAMPLES, { keys: this.keys });
      if (!Array.isArray(values)) return;
      const entries: ServiceMonitorCacheEntry[] = [];
      for (const raw of values) {
        if (typeof raw !== 'string') continue;
        try {
          const entry = JSON.parse(raw) as ServiceMonitorCacheEntry;
          const row = entry?.row;
          if (
            !row ||
            row.status !== 'available' ||
            !Number.isSafeInteger(entry.receivedAt) ||
            typeof row.id !== 'string' ||
            typeof row.name !== 'string' ||
            !ServiceMonitorMetricsUtil.isAddress(row)
          )
            continue;
          row.metrics = ServiceMonitorMetricsUtil.parse(row.metrics);
          entries.push(entry);
        } catch {
          // 单条损坏的缓存不影响其他实例。
        }
      }
      return entries;
    } catch {
      return undefined;
    }
  }

  async write(connectionId: string, entry: ServiceMonitorCacheEntry, intervalMs: number) {
    if (!this.client?.isReady) return;
    const ttl = Math.max(defaults.minCacheTtlMs, intervalMs * defaults.cacheTtlIntervals);
    try {
      await this.client.eval(SAVE_MONITOR_SAMPLE, {
        keys: this.keys,
        arguments: [connectionId, JSON.stringify(entry), String(ttl)],
      });
    } catch {
      // 内存已保留最新值。连接恢复后下一次上报会更新共享快照。
    }
  }

  async remove(connectionId: string) {
    if (!this.client?.isReady) return;
    try {
      await this.client.eval(REMOVE_MONITOR_SAMPLE, { keys: this.keys, arguments: [connectionId] });
    } catch {
      // 断开时 Redis 不可达，由该连接自己的到期时间回收。
    }
  }

  // 实例在 onModuleDestroy 中注销。等其清理命令入队后再排空连接。
  async beforeApplicationShutdown(): Promise<void> {
    const client = this.client;
    if (!client?.isOpen) return;
    if (!client.isReady) {
      client.destroy();
      return;
    }
    try {
      await client.close();
    } catch {
      if (client.isOpen) client.destroy();
    }
  }
}
