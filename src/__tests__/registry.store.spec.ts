import { expect, it, vi } from 'vitest';
import { MemoryRegistryStore, StaleRegistrationError } from '../registry-center/registry.store';

it('注册的实例可按分组发现，下线后不再响应心跳', async () => {
  const store = new MemoryRegistryStore();
  const instance = {
    bootId: 'a',
    id: 'example-1',
    name: 'example',
    group: 'test',
    host: '127.0.0.1',
    port: 3002,
    lastHeartbeat: 0,
  };

  try {
    const registered = await store.register(instance);
    expect(await store.getService('example', 'test')).toEqual([registered]);
    expect(await store.getService('example', 'other')).toEqual([]);
    expect(await store.heartbeat(instance.id, registered.leaseId!, instance.bootId)).toEqual({
      success: true,
    });
    expect(await store.unregister(instance.id, registered.leaseId!, instance.bootId)).toBe(true);
    expect(await store.getService('example')).toEqual([]);
    expect(await store.heartbeat(instance.id, registered.leaseId!, instance.bootId)).toEqual({
      success: false,
      reason: 'missing',
    });
  } finally {
    await store.destroy();
  }
});

it('手动摘除后继续续约和接受注册更新，恢复前始终不参与发现', async () => {
  const store = new MemoryRegistryStore();
  const instance = { bootId: 'a', id: 'worker-1', name: 'worker', host: 'localhost', port: 3300 };

  try {
    const registered = await store.register(instance);
    expect(await store.setAvailability(instance.id, false)).toBe(true);
    expect(await store.heartbeat(instance.id, registered.leaseId!, instance.bootId)).toEqual({
      success: true,
    });
    await store.register({ ...instance, port: 3301 });
    expect(await store.getService(instance.name)).toEqual([]);
    expect(await store.getAll()).toEqual({});
    expect(await store.getOverview()).toMatchObject({ serviceCount: 0, instanceCount: 0 });
    expect(await store.getServiceSummaries()).toMatchObject([
      { instanceCount: 0, instances: [{ id: instance.id, disabled: true }] },
    ]);

    expect(await store.setAvailability(instance.id, true)).toBe(true);
    expect(await store.getService(instance.name)).toMatchObject([{ id: instance.id, port: 3301 }]);
    await store.unregister(instance.id, registered.leaseId!, instance.bootId);
    expect(await store.setAvailability(instance.id, true)).toBe(false);
    expect(await store.heartbeat(instance.id, registered.leaseId!, instance.bootId)).toEqual({
      success: false,
      reason: 'missing',
    });
    await store.register(instance);
    expect(await store.getService(instance.name)).toHaveLength(1);
  } finally {
    await store.destroy();
  }
});

it('同一租约保留管理员权重，新租约拒绝使用旧代次的写入', async () => {
  const store = new MemoryRegistryStore();
  const worker = {
    bootId: 'a',
    id: 'worker-weight',
    name: 'worker',
    host: 'localhost',
    port: 3300,
  };
  try {
    const first = await store.register({ ...worker, metadata: { weight: 999 } });
    expect(first.weight).toBe(100);
    await store.setWeight({ id: worker.id, leaseId: first.leaseId!, weight: 1 });
    expect((await store.getService(worker.name))[0]?.weight).toBe(1);
    await store.setWeight({ id: worker.id, leaseId: first.leaseId!, weight: 0 });
    await store.heartbeat(worker.id, first.leaseId!, worker.bootId);
    await store.register(worker);
    expect((await store.getAll()).worker).toMatchObject([{ leaseId: first.leaseId, weight: 0 }]);
    expect(await store.getAuditLogs()).toContainEqual(
      expect.objectContaining({ type: 'weight', instanceId: worker.id, metadata: { weight: 0 } }),
    );
    await store.unregister(worker.id, first.leaseId!, worker.bootId);
    const next = await store.register(worker);
    expect(next.leaseId).not.toBe(first.leaseId);
    expect(next.weight).toBe(100);
    store.rememberWeight({ ...first, weight: 99, weightUpdatedAt: Date.now() });
    await expect(
      store.setWeight({ id: worker.id, leaseId: first.leaseId!, weight: 99 }),
    ).resolves.toBe('stale-lease');
    expect((await store.getService(worker.name))[0]?.weight).toBe(100);
  } finally {
    await store.destroy();
  }
});

it('按当前租约统计心跳正常和超时的实例，重复续约只计一个实例', async () => {
  vi.useFakeTimers();
  const timeout = 180_000;
  const store = new MemoryRegistryStore();
  const instance = { bootId: 'a', id: 'one', name: 'worker', host: 'localhost', port: 3300 };
  const start = 1_000;

  try {
    vi.setSystemTime(start);
    const registered = await store.register(instance);
    await store.register({ ...instance, id: 'two', port: 3301 });
    await store.setAvailability(instance.id, false);

    vi.setSystemTime(start + timeout);
    await store.heartbeat(instance.id, registered.leaseId!, instance.bootId);
    await store.heartbeat(instance.id, registered.leaseId!, instance.bootId);
    await store.heartbeat('unknown', 'x', 'a');
    expect(await store.getOverview()).toMatchObject({
      instanceCount: 1,
      heartbeat: { healthyInstanceCount: 2, timedOutInstanceCount: 0 },
      metrics: { heartbeatSuccessCount: 2, heartbeatFailureCount: 1 },
    });

    vi.setSystemTime(start + timeout + 1);
    expect((await store.getOverview()).heartbeat).toEqual({
      healthyInstanceCount: 1,
      timedOutInstanceCount: 1,
    });

    await store.cleanup(timeout);
    expect((await store.getOverview()).heartbeat).toEqual({
      healthyInstanceCount: 1,
      timedOutInstanceCount: 0,
    });
  } finally {
    await store.destroy();
    vi.useRealTimers();
  }
});

it('超过租约时限后再次注册时使用新代次，即使清理计时器还未运行', async () => {
  vi.useFakeTimers();
  const store = new MemoryRegistryStore({ clearTimeout: 100 });
  const worker = { bootId: 'a', id: 'worker-ttl', name: 'worker', host: 'localhost', port: 3300 };
  try {
    vi.setSystemTime(1_000);
    const first = await store.register(worker);
    await store.setWeight({ id: worker.id, leaseId: first.leaseId!, weight: 80 });
    vi.setSystemTime(1_101);
    await expect(
      store.setWeight({ id: worker.id, leaseId: first.leaseId!, weight: 20 }),
    ).resolves.toBe('missing');
    const next = await store.register(worker);
    expect(next.leaseId).not.toBe(first.leaseId);
    expect(next.weight).toBe(100);
  } finally {
    await store.destroy();
    vi.useRealTimers();
  }
});

it('实例健康状态反映连续心跳结果，恢复后重新累计三次成功', async () => {
  vi.useFakeTimers();
  const store = new MemoryRegistryStore();
  const interval = 30_000;
  const instance = { bootId: 'a', id: 'health-1', name: 'worker', host: 'localhost', port: 3300 };
  const start = 10_000;
  const readHealth = async () => (await store.getServiceSummaries())[0].instances[0].health;

  try {
    vi.setSystemTime(start);
    const registered = await store.register(instance);
    expect(await readHealth()).toBe('warning');

    for (let beat = 1; beat <= 3; beat += 1) {
      vi.setSystemTime(start + beat * interval);
      await store.heartbeat(instance.id, registered.leaseId!, instance.bootId);
      expect(await readHealth()).toBe(beat === 3 ? 'healthy' : 'warning');
    }

    const lastHeartbeat = start + 3 * interval;
    vi.setSystemTime(lastHeartbeat + 30_999);
    expect(await readHealth()).toBe('healthy');
    vi.setSystemTime(lastHeartbeat + 31_000);
    expect(await readHealth()).toBe('warning');
    vi.setSystemTime(lastHeartbeat + 90_999);
    expect(await readHealth()).toBe('warning');
    vi.setSystemTime(lastHeartbeat + 91_000);
    expect(await readHealth()).toBe('critical');

    for (let beat = 1; beat <= 3; beat += 1) {
      vi.setSystemTime(lastHeartbeat + 91_000 + (beat - 1) * interval);
      await store.heartbeat(instance.id, registered.leaseId!, instance.bootId);
      expect(await readHealth()).toBe(beat === 3 ? 'healthy' : 'warning');
    }

    await store.setAvailability(instance.id, false);
    expect(await readHealth()).toBe('healthy');
  } finally {
    await store.destroy();
    vi.useRealTimers();
  }
});

it('按启用的实例计算健康均分，明细仍显示摘除实例的心跳状态', async () => {
  vi.useFakeTimers();
  const store = new MemoryRegistryStore();
  const interval = 30_000;
  const start = 10_000;
  const primary = { bootId: 'a', id: 'health-1', name: 'worker', host: 'localhost', port: 3300 };
  const peer = { ...primary, id: 'health-2', port: 3301 };
  const readSummary = async () => (await store.getServiceSummaries())[0];

  try {
    vi.setSystemTime(start);
    const registered = await store.register(primary);
    await store.register(peer);
    for (let beat = 1; beat <= 3; beat += 1) {
      vi.setSystemTime(start + beat * interval);
      await store.heartbeat(primary.id, registered.leaseId!, primary.bootId);
    }
    expect(await readSummary()).toMatchObject({ health: 'healthy', healthScore: 75 });

    vi.setSystemTime(start + 4 * interval);
    await store.heartbeat(primary.id, registered.leaseId!, primary.bootId);
    expect(await readSummary()).toMatchObject({
      health: 'warning',
      healthScore: 50,
      instances: [
        { id: primary.id, health: 'healthy' },
        { id: peer.id, health: 'critical' },
      ],
    });

    await store.setAvailability(peer.id, false);
    expect(await readSummary()).toMatchObject({
      health: 'healthy',
      healthScore: 100,
      instances: [{ id: primary.id }, { id: peer.id, disabled: true, health: 'critical' }],
    });
    await store.setAvailability(peer.id, true);

    vi.setSystemTime(start + 5 * interval + 1000);
    expect(await readSummary()).toMatchObject({ health: 'warning', healthScore: 25 });
    vi.setSystemTime(start + 7 * interval + 1000);
    expect(await readSummary()).toMatchObject({ health: 'critical', healthScore: 0 });

    await store.setAvailability(primary.id, false);
    expect(await store.setAvailability(peer.id, false)).toBe(false);
    expect(await readSummary()).toMatchObject({ health: 'unavailable', healthScore: null });
  } finally {
    await store.destroy();
    vi.useRealTimers();
  }
});

it('同一进程重复注册保留租约，新进程接管后拒绝旧注册、续约和注销', async () => {
  const store = new MemoryRegistryStore();
  const worker = { id: 'a', name: 'files', host: 'localhost', port: 3000, bootId: '01' };
  try {
    const first = await store.register(worker);
    await store.setAvailability(worker.id, false);
    expect(await store.register(worker)).toMatchObject({ leaseId: first.leaseId, disabled: true });
    const second = await store.register({ ...worker, bootId: '02' });
    expect(second.leaseId).not.toBe(first.leaseId);
    expect(await store.heartbeat(worker.id, first.leaseId!, worker.bootId)).toEqual({
      success: false,
      reason: 'stale-lease',
    });
    expect(await store.unregister(worker.id, first.leaseId!, worker.bootId)).toBe(false);
    await expect(store.register(worker)).rejects.toThrow(StaleRegistrationError);
    expect(await store.getService(worker.name)).toMatchObject([{ leaseId: second.leaseId }]);
    expect(await store.unregister(worker.id, second.leaseId!, '02')).toBe(true);
    await expect(store.register(worker)).rejects.toThrow(StaleRegistrationError);
  } finally {
    await store.destroy();
  }
});

it('到期边界仍有效，超过一毫秒后停止发现和续约，管理明细仍可查', async () => {
  vi.useFakeTimers();
  const store = new MemoryRegistryStore();
  try {
    const instance = await store.register({
      bootId: 'a',
      id: 'a',
      name: 'worker',
      host: 'localhost',
      port: 3000,
    });
    vi.setSystemTime(instance.lastHeartbeat + 180000);
    expect(await store.getService(instance.name)).toHaveLength(1);
    vi.setSystemTime(instance.lastHeartbeat + 180001);
    expect(await store.getService(instance.name)).toEqual([]);
    expect(await store.getAll()).toEqual({});
    expect(await store.heartbeat(instance.id, instance.leaseId!, 'a')).toEqual({
      success: false,
      reason: 'expired',
    });
    expect(await store.getServiceSummaries()).toMatchObject([
      { instanceCount: 0, instances: [{ id: 'a' }] },
    ]);
  } finally {
    await store.destroy();
    vi.useRealTimers();
  }
});
