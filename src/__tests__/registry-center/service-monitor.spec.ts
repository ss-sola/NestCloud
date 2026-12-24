import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegistryService } from '../../registry-center/registry.service';
import type { ServiceMonitorCacheService } from '../../registry-center/monitor/service-monitor-cache.service';
import { ServiceMonitorService } from '../../registry-center/monitor/service-monitor.service';
import type { ServiceMonitorCacheEntry } from '../../registry-center/monitor/service-monitor.types';

const identity = { service: 'system-service', instanceId: randomUUID(), name: 'worker:3200 · 99' };
const address = { host: 'worker', port: 3200 };
const metrics = {
  collectedAt: '2026-11-25T01:00:00.000Z',
  cpuPercent: 1.25,
  cpuWindowMs: 2000,
  rssBytes: 4096,
  heapUsedBytes: 1024,
  heapTotalBytes: 2048,
  uptimeSeconds: 600,
};
function setup(registry?: RegistryService) {
  const shared = {
    read: vi
      .fn<() => Promise<ServiceMonitorCacheEntry[] | undefined>>()
      .mockResolvedValue(undefined),
    write: vi.fn(),
    remove: vi.fn(),
  };
  const monitor = new ServiceMonitorService(
    shared as unknown as ServiceMonitorCacheService,
    registry,
  );
  return { monitor, shared };
}

describe('已连接实例上报指标', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('ControlPlaneToken', 'test-control-plane');
    vi.stubEnv('ServiceMonitorIntervalMs', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('未配置控制面凭据时仍接收真实实例上报', async () => {
    vi.stubEnv('ControlPlaneToken', '');
    const { monitor, shared } = setup();
    monitor.connect(identity, address)!.publish(metrics);
    expect(await monitor.snapshot()).toMatchObject({
      enabled: true,
      list: [{ status: 'available', metrics }],
    });
    expect(shared.read).toHaveBeenCalledOnce();
  });

  it('登记与运行 UUID 通过租约关联，未接入实例不伪造指标，旧租约不覆盖新实例', async () => {
    const active = [{ id: 'worker', name: identity.service, leaseId: 'a', ...address }];
    const registry = {
      activeInstances: vi.fn(async () => new Map(active.map((item) => [item.id, item]))),
    };
    const { monitor } = setup(registry as unknown as RegistryService);
    expect((await monitor.snapshot()).list).toEqual([
      {
        ...address,
        name: identity.service,
        id: 'worker',
        registryId: 'worker',
        status: 'unmonitored',
      },
    ]);
    const first = monitor.connect({ ...identity, registryId: 'worker', leaseId: 'a' }, address)!;
    first.publish(metrics);
    expect((await monitor.snapshot()).list).toMatchObject([
      { id: identity.instanceId, registryId: 'worker', status: 'available' },
    ]);
    active[0].leaseId = 'b';
    const replacement = await monitor.snapshot();
    expect(replacement.list).toHaveLength(1);
    expect(replacement.list[0].status).toBe('unmonitored');
    expect(replacement.list[0].metrics).toBeUndefined();
    const next = monitor.connect(
      { ...identity, instanceId: randomUUID(), registryId: 'worker', leaseId: 'b' },
      address,
    )!;
    next.publish(metrics);
    first.disconnect();
    expect((await monitor.snapshot()).list).toMatchObject([{ leaseId: 'b', status: 'available' }]);
    registry.activeInstances.mockRejectedValueOnce(new Error('unavailable'));
    expect(await monitor.snapshot()).toMatchObject({
      registryUnavailable: true,
      list: [{ status: 'available' }],
    });
    active.splice(0);
    expect((await monitor.snapshot()).list).toEqual([]);
  });

  it('按连接身份登记、忽略畸形与过频上报，过期后允许恢复', async () => {
    const { monitor, shared } = setup();
    const instance = monitor.connect(identity, address)!;
    expect(await monitor.snapshot()).toMatchObject({
      enabled: true,
      intervalMs: 10000,
      storage: 'memory',
      list: [{ status: 'pending' }],
    });
    instance.publish({ ...metrics, rssBytes: -1 });
    expect(shared.write).not.toHaveBeenCalled();
    instance.publish({
      ...metrics,
      id: 'other',
      name: 'ignore',
      host: 'other',
      port: 1,
      resourceName: 'ignore',
    });
    instance.publish({ ...metrics, rssBytes: 9999 });
    const first = await monitor.snapshot();
    expect(first.list).toEqual([
      { id: identity.instanceId, name: identity.service, ...address, status: 'available', metrics },
    ]);
    expect(shared.write).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(20001);
    expect((await monitor.snapshot()).list[0].status).toBe('stale');
    instance.publish({ ...metrics, rssBytes: 5000 });
    expect((await monitor.snapshot()).list[0]).toMatchObject({
      status: 'available',
      metrics: { rssBytes: 5000 },
    });
    instance.disconnect();
    instance.publish(metrics);
    expect((await monitor.snapshot()).list).toEqual([]);
    expect(shared.remove).toHaveBeenCalledOnce();
  });

  it('替换连接时旧帧和迟到的关闭事件不能覆盖新连接，同名实例独立显示', async () => {
    const { monitor, shared } = setup();
    const old = monitor.connect(identity, address)!;
    old.publish(metrics);
    const next = monitor.connect(identity, address)!;
    next.publish({ ...metrics, rssBytes: 72 });
    old.disconnect();
    old.publish(metrics);
    const second = monitor.connect({ ...identity, instanceId: randomUUID() }, address)!;
    second.publish(metrics);
    expect((await monitor.snapshot()).list.map((row) => row.metrics?.rssBytes)).toEqual([72, 4096]);
    expect(shared.write.mock.calls[0][0]).not.toBe(shared.write.mock.calls[1][0]);
    expect(shared.remove).toHaveBeenCalledExactlyOnceWith(shared.write.mock.calls[0][0]);
    monitor.onModuleDestroy();
    expect((await monitor.snapshot()).list).toHaveLength(0);
  });

  it('合并多个副本的实例，按最近的采样去重，Redis 中断时仍显示本地实例', async () => {
    const { monitor, shared } = setup();
    const now = Date.now();
    const entry: ServiceMonitorCacheEntry = {
      row: { id: 'remote', name: 'gateway-service', ...address, status: 'available', metrics },
      receivedAt: now,
      highUsageSince: { cpu: now - 60000 },
    };
    shared.read.mockResolvedValue([
      entry,
      { ...entry, receivedAt: now - 21000 },
      { ...entry, row: { ...entry.row, id: 'stale' }, receivedAt: now - 21000 },
    ]);
    monitor.connect(identity, address)!.publish(metrics);
    expect(await monitor.snapshot()).toMatchObject({
      storage: 'redis',
      highUsageCount: 1,
      list: [
        { id: 'remote', highUsage: ['cpu'] },
        { id: 'stale', status: 'stale' },
        { id: identity.instanceId },
      ],
    });
    shared.read.mockResolvedValue(undefined);
    expect(await monitor.snapshot()).toMatchObject({
      storage: 'memory',
      list: [{ id: identity.instanceId, status: 'available' }],
    });
  });

  it('同一进程重连其他节点后，原连接的旧样本不覆盖较新的共享样本', async () => {
    const { monitor, shared } = setup();
    monitor.connect(identity, address)!.publish(metrics);
    vi.advanceTimersByTime(22000);
    shared.read.mockResolvedValue([
      {
        row: {
          id: identity.instanceId,
          name: identity.service,
          ...address,
          status: 'available',
          metrics: { ...metrics, rssBytes: 8192 },
        },
        receivedAt: Date.now(),
      },
    ]);
    const { list } = await monitor.snapshot();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ status: 'available', metrics: { rssBytes: 8192 } });
  });

  it('持续高占用按每个新样本计时，连接中断或长间隔后清零', async () => {
    const { monitor } = setup();
    const watch = monitor.connect(identity, address)!;
    for (let i = 0; i <= 6; i++) {
      watch.publish({ ...metrics, cpuPercent: 95 });
      vi.advanceTimersByTime(10000);
    }
    expect(await monitor.snapshot()).toMatchObject({
      highUsageCount: 1,
      list: [{ highUsage: ['cpu'] }],
    });
    vi.advanceTimersByTime(12000);
    expect((await monitor.snapshot()).highUsageCount).toBe(0);
    watch.publish({ ...metrics, cpuPercent: 95 });
    expect((await monitor.snapshot()).highUsageCount).toBe(0);
  });
});
