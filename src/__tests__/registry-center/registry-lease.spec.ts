import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisRegistryStore, StaleRegistrationError } from '../../registry-center/registry.store';
import {
  EXPIRE_REGISTRY_LEASE,
  WRITE_REGISTRY_LEASE,
} from '../../constants/registry-lease.constants';

const redis = vi.hoisted(() => ({
  connect: vi.fn(),
  on: vi.fn(),
  hGet: vi.fn(),
  hVals: vi.fn(),
  sRem: vi.fn(),
  sAdd: vi.fn(),
  eval: vi.fn(),
  hIncrBy: vi.fn(),
  lPush: vi.fn(),
  lTrim: vi.fn(),
  isOpen: false,
}));
vi.mock('@redis/client', () => ({ createClient: () => redis }));

const lease = {
  bootId: 'a',
  leaseId: 'legacy',
  id: 'worker-1',
  name: 'worker',
  host: 'localhost',
  port: 3400,
  lastHeartbeat: 1000,
};
const observed = JSON.stringify(lease);

describe('Redis registry leases', () => {
  let store: RedisRegistryStore;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(61_001);
    store = new RedisRegistryStore({ redisUrl: 'redis://localhost', keyPrefix: 'test' });
  });

  afterEach(async () => {
    await store.destroy();
    vi.useRealTimers();
  });

  it('skips a renewed snapshot without changing the index, metric or audit', async () => {
    const atBoundary = JSON.stringify({ ...lease, id: 'worker-2', lastHeartbeat: 1001 });
    redis.hVals.mockResolvedValue([observed, atBoundary]);
    redis.eval.mockResolvedValue(0); // The observed instance renewed before deletion.

    await store.cleanup(60_000);

    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(redis.eval).toHaveBeenCalledWith(EXPIRE_REGISTRY_LEASE, {
      keys: ['test:instances'],
      arguments: [lease.id, observed],
    });
    expect(redis.sRem).not.toHaveBeenCalled();
    expect(redis.hIncrBy).not.toHaveBeenCalled();
    expect(redis.lPush).not.toHaveBeenCalled();
  });

  it('reports a miss when cleanup wins the race with a heartbeat', async () => {
    redis.hGet.mockResolvedValueOnce(observed).mockResolvedValueOnce(null);
    redis.eval.mockResolvedValueOnce(0);

    await expect(store.heartbeat(lease.id, lease.leaseId, lease.bootId)).resolves.toEqual({
      success: false,
      reason: 'missing',
    });
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(redis.hIncrBy).toHaveBeenCalledWith('test:metrics', 'heartbeatFailureCount', 1);
  });

  it('retries against the latest registration and preserves its advertised address', async () => {
    const updated = {
      ...lease,
      baseUrl: 'https://worker.example.com/api',
      metadata: { tags: [] },
      heartbeatSuccessStreak: 3,
    };
    redis.hGet.mockResolvedValueOnce(observed).mockResolvedValueOnce(JSON.stringify(updated));
    redis.eval.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

    await expect(store.heartbeat(lease.id, lease.leaseId, lease.bootId)).resolves.toEqual({
      success: true,
    });
    expect(redis.eval).toHaveBeenLastCalledWith(WRITE_REGISTRY_LEASE, {
      keys: ['test:instances'],
      arguments: [
        lease.id,
        JSON.stringify(updated),
        JSON.stringify({ ...updated, lastHeartbeat: 61_001, heartbeatSuccessStreak: 1 }),
      ],
    });
    expect(redis.hIncrBy).toHaveBeenCalledExactlyOnceWith(
      'test:metrics',
      'heartbeatSuccessCount',
      1,
    );
  });

  it('uses the server interval for a legacy lease and drops its custom interval on renewal', async () => {
    vi.setSystemTime(92_000);
    const historical = JSON.stringify({
      ...lease,
      heartbeatInterval: 120_000,
      heartbeatSuccessStreak: 3,
    });
    redis.hVals.mockResolvedValue([historical]);
    redis.hGet.mockResolvedValue(historical);
    redis.eval.mockResolvedValueOnce(1);

    const [summary] = await store.getServiceSummaries();
    expect(summary.instances[0]).toMatchObject({
      health: 'critical',
      leaseId: 'legacy',
      weight: 100,
    });
    expect(summary.instances[0]).not.toHaveProperty('heartbeatInterval');
    await expect(store.heartbeat(lease.id, lease.leaseId, lease.bootId)).resolves.toEqual({
      success: true,
    });
    expect(redis.eval).toHaveBeenCalledExactlyOnceWith(WRITE_REGISTRY_LEASE, {
      keys: ['test:instances'],
      arguments: [
        lease.id,
        historical,
        JSON.stringify({ ...lease, heartbeatSuccessStreak: 1, lastHeartbeat: 92_000 }),
      ],
    });
  });

  it('多个中心恢复时合并心跳和流量开关，下线后忽略迟到的旧注册', async () => {
    let row: string | null = null;
    redis.hGet.mockImplementation(async () => row);
    redis.hVals.mockImplementation(async () => (row ? [row] : []));
    redis.eval.mockImplementation(async (_script, { arguments: args }) => {
      if ((row ?? '') !== args[1]) return 0;
      row = args[2];
      return 1;
    });
    const renewed = { ...lease, lastHeartbeat: 60_000 };
    const stopped = { ...lease, disabled: true as const, availabilityUpdatedAt: 40_000 };
    await Promise.all([
      store.reconcile({ kind: 'update', instance: renewed, availabilityChanged: false }),
      store.reconcile({ kind: 'update', instance: stopped, availabilityChanged: true }),
    ]);
    expect(await store.getAllInstances()).toMatchObject([
      { disabled: true, lastHeartbeat: 60_000 },
    ]);
    expect(await store.getService(lease.name)).toEqual([]);
    await store.reconcile({ kind: 'remove', instance: lease, cutoff: 61_000 });
    await store.reconcile({
      kind: 'update',
      instance: renewed,
      registeredAt: 50_000,
      availabilityChanged: false,
    });
    expect(await store.getAllInstances()).toEqual([]);
    await store.reconcile({
      kind: 'update',
      instance: { ...lease, lastHeartbeat: 61_001 },
      registeredAt: 61_001,
      availabilityChanged: false,
    });
    expect(await store.getService(lease.name)).toMatchObject([{ id: lease.id }]);
  });

  it('counts the winning cleanup once and preserves discovery and the index when the same ID re-registers', async () => {
    let row: string | null = observed;
    const members = new Set([lease.id]);
    const updated = { ...lease, baseUrl: 'https://worker.example.com/api' };
    redis.hVals.mockImplementation(async () => (row ? [row] : []));
    redis.hGet.mockImplementation(async () => row);
    redis.sAdd.mockImplementation(async (_key, id: string) => members.add(id));
    redis.eval.mockImplementation(async (script, { keys, arguments: args }) => {
      expect(keys).toEqual(['test:instances']);
      if ((row ?? '') !== args[1]) return 0;
      row = script === WRITE_REGISTRY_LEASE ? args[2] : null;
      return 1;
    });
    redis.sRem.mockImplementationOnce(async (_key, id: string) => {
      // 过期租约已删除；新注册成功之后，旧清理任务才开始修改分属另一槽的索引。
      await store.register(updated);
      members.delete(id);
      expect(await store.getService(lease.name)).toMatchObject([{ id, baseUrl: updated.baseUrl }]);
    });

    await Promise.all([store.cleanup(60_000), store.cleanup(60_000)]);
    expect(members.has(lease.id)).toBe(true);
    expect(redis.sRem).toHaveBeenCalledTimes(1);
    const expirations = redis.hIncrBy.mock.calls.filter((args) => args[1] === 'expireCount');
    expect(expirations).toEqual([['test:metrics', 'expireCount', 1]]);
    const audits = redis.lPush.mock.calls.map(([, item]) => JSON.parse(item));
    expect(audits.filter((event) => event.type === 'expire')).toHaveLength(1);
  });

  it('keeps a manual removal through an overlapping registration and heartbeat until restored', async () => {
    let row = observed;
    redis.hGet.mockImplementation(async () => row);
    redis.hVals.mockImplementation(async () => [row]);
    redis.eval.mockImplementation(async (script, { keys, arguments: args }) => {
      expect(script).toBe(WRITE_REGISTRY_LEASE);
      expect(keys).toEqual(['test:instances']);
      if (row !== args[1]) return 0;
      row = args[2];
      return 1;
    });

    await Promise.all([
      store.setAvailability(lease.id, false),
      store.register({ ...lease, port: 3401 }),
    ]);

    expect(await store.heartbeat(lease.id, lease.leaseId, lease.bootId)).toEqual({ success: true });
    expect(await store.getService(lease.name)).toEqual([]);
    expect(await store.getAll()).toEqual({});
    expect(await store.getServiceSummaries()).toMatchObject([
      { instanceCount: 0, instances: [{ id: lease.id, port: 3401, disabled: true }] },
    ]);
    expect(redis.sAdd).not.toHaveBeenCalled();
    expect(await store.setAvailability(lease.id, false)).toBe(true);

    expect(await store.setAvailability(lease.id, true)).toBe(true);
    expect(await store.getService(lease.name)).toMatchObject([{ id: lease.id, port: 3401 }]);
    expect(redis.sAdd).toHaveBeenCalledWith('test:service:worker', lease.id);
    const auditTypes = redis.lPush.mock.calls.map(([, item]) => JSON.parse(item).type);
    expect(auditTypes.filter((type) => type === 'disable')).toHaveLength(1);
    expect(auditTypes.filter((type) => type === 'enable')).toHaveLength(1);
  });

  it('同步中只合并同代次的更新，Redis 中的较新权重胜出', async () => {
    vi.setSystemTime(1_100);
    const current = { ...lease, leaseId: 'current-lease', weight: 20, weightUpdatedAt: 1_005 };
    let row = JSON.stringify(current);
    redis.hGet.mockImplementation(async () => row);
    redis.hVals.mockImplementation(async () => [row]);
    redis.eval.mockImplementation(async (_script, { arguments: args }) => {
      if (row !== args[1]) return 0;
      row = args[2];
      return 1;
    });
    const restore = async (leaseId: string, weight: number, weightUpdatedAt: number) =>
      store.reconcile({
        kind: 'update',
        instance: { ...lease, leaseId, weight, weightUpdatedAt },
        availabilityChanged: false,
      });
    await restore('different-lease', 80, 1_020);
    await restore('current-lease', 80, 1_001);
    expect((await store.getService(lease.name))[0]).toMatchObject({ weight: 20 });
    await restore('current-lease', 80, 1_020);
    await store.register(lease);
    expect((await store.getService(lease.name))[0]).toMatchObject({
      leaseId: 'current-lease',
      weight: 80,
    });
    const result = await store.setWeight({ id: lease.id, leaseId: 'current-lease', weight: 0 });
    expect(result).toMatchObject({ weight: 0 });
    await expect(
      store.setWeight({ id: lease.id, leaseId: 'different-lease', weight: 1 }),
    ).resolves.toBe('stale-lease');
  });

  it('CAS 冲突重读后，旧心跳、注销和恢复写入都不能覆盖接管者', async () => {
    const next = JSON.stringify({ ...lease, bootId: 'b', leaseId: 'other' });
    redis.hGet.mockResolvedValueOnce(observed).mockResolvedValue(next);
    redis.eval.mockResolvedValue(0);
    expect(await store.heartbeat(lease.id, lease.leaseId, lease.bootId)).toEqual({
      success: false,
      reason: 'stale-lease',
    });
    expect(await store.unregister(lease.id, lease.leaseId, lease.bootId)).toBe(false);
    const local = {
      ...lease,
      lastHeartbeat: 61000,
      disabled: true as const,
      availabilityUpdatedAt: 61000,
    };
    for (const registeredAt of [undefined, 61000]) {
      await store.reconcile({
        kind: 'update',
        instance: local,
        registeredAt,
        availabilityChanged: true,
      });
    }
    await expect(store.register(lease)).rejects.toThrow(StaleRegistrationError);
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });

  it('超时未清理时 Redis 拒绝续约和发现', async () => {
    vi.setSystemTime(181001);
    redis.hGet.mockResolvedValue(observed);
    redis.hVals.mockResolvedValue([observed]);
    expect(await store.heartbeat(lease.id, lease.leaseId, lease.bootId)).toEqual({
      success: false,
      reason: 'expired',
    });
    expect(await store.getAll()).toEqual({});
    expect(await store.getService(lease.name)).toEqual([]);
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('两份降级注册按启动顺序收敛，新进程不继承旧租约的流量状态', async () => {
    let row = JSON.stringify({ ...lease, disabled: true, weight: 0, lastHeartbeat: 61000 });
    redis.hGet.mockImplementation(async () => row);
    redis.eval.mockImplementation(async (_script, { arguments: args }) => {
      if (row !== args[1]) return 0;
      row = args[2];
      return 1;
    });
    const next = { ...lease, bootId: 'b', leaseId: 'new', lastHeartbeat: 60000, weight: 100 };
    await store.reconcile({
      kind: 'update',
      instance: next,
      registeredAt: 60000,
      availabilityChanged: false,
    });
    await store.reconcile({
      kind: 'update',
      instance: lease,
      registeredAt: 61000,
      availabilityChanged: false,
    });
    expect(JSON.parse(row)).toEqual(next);
  });
});
