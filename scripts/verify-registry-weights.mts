import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Logger } from '@nestjs/common';

const require = createRequire(import.meta.url);
const sdk = require('@nest-cloud/sdk') as typeof import('@nest-cloud/sdk');
const defaultWeight = 100;
const sampleCount = 1_000;
const registryPath = '/api/registry';

type Instance = { id: string; leaseId: string; weight: number };
type Service = { name: string; instances: Instance[] };
type Label = 'A' | 'B';

async function run() {
  Logger.overrideLogger(['warn', 'error']);
  const center = new URL(required('NESTCLOUD_WEIGHT_TEST_URL'));
  assert.equal(
    center.origin,
    `http://127.0.0.1:${center.port}`,
    'Use an isolated loopback registry',
  );
  const token = required('NESTCLOUD_WEIGHT_TEST_TOKEN');
  const content = { 'Content-Type': 'application/json' };
  const headers = { ...content, Authorization: `Bearer ${token}` };
  const name = `registry-weight-test-${randomUUID().slice(0, 8)}`;
  const registry = new sdk.RegistryClientService({
    registryUrl: center.origin,
    controlPlaneToken: token,
    serviceName: `${name}-caller`,
    serviceHost: '127.0.0.1',
    servicePort: 0,
    syncInterval: 300,
    discoveryOnly: true,
  });

  const send = (path: string, method = 'GET', body?: object, authenticated = true) =>
    fetch(new URL(`${registryPath}/${path}`, center), {
      method,
      headers: authenticated ? headers : content,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5_000),
    });

  async function request<T>(path: string, method = 'GET', body?: object): Promise<T> {
    const response = await send(path, method, body);
    const payload = (await response.json()) as { code: number; data: T };
    assert.ok(
      response.ok && payload.code === 200,
      `${method} ${path}: ${response.status}/${payload.code}`,
    );
    return payload.data;
  }

  const id = (label: Label) => `${name}-${label}`;
  const register = (label: Label, port: number) =>
    request('register', 'POST', {
      id: id(label),
      name,
      port,
      host: '127.0.0.1',
      metadata: { weight: 0 },
    });
  const unregister = (label: Label) => request(`unregister/${id(label)}`, 'POST');

  async function instances() {
    const services = await request<Service[]>(`services?search=${encodeURIComponent(name)}`);
    const match = services.find((item) => item.name === name);
    assert.ok(match, 'Test service missing from the registry instance details');
    return match.instances;
  }

  async function changeWeight(instance: Instance, weight: number) {
    assert.equal(
      await request('instance-weight', 'PUT', {
        id: instance.id,
        leaseId: instance.leaseId,
        weight,
      }),
      true,
    );
  }

  async function waitWeights(weightA: number, weightB: number) {
    const deadline = Date.now() + 10_000;
    do {
      const found = registry.getInstances(name);
      if (
        found.find(({ id: candidate }) => candidate === id('A'))?.weight === weightA &&
        found.find(({ id: candidate }) => candidate === id('B'))?.weight === weightB
      )
        return;
      await delay(100);
    } while (Date.now() < deadline);
    assert.fail(`SDK did not refresh weights ${weightA}:${weightB}`);
  }

  const registered: Label[] = [];
  const targets: Awaited<ReturnType<typeof startTarget>>[] = [];
  try {
    const options = await request<{ storageType: string }>('overview');
    assert.equal(options.storageType, 'redis');
    for (const label of ['A', 'B'] as const) {
      const target = await startTarget(label);
      targets.push(target);
      await register(label, target.port);
      registered.push(label);
    }
    const list = await instances();
    const instanceA = list.find((item) => item.id === id('A'));
    const instanceB = list.find((item) => item.id === id('B'));
    assert.ok(instanceA && instanceB);
    assert.deepEqual([instanceA.weight, instanceB.weight], [defaultWeight, defaultWeight]);
    const denied = await send(
      'instance-weight',
      'PUT',
      { id: instanceA.id, leaseId: instanceA.leaseId, weight: 80 },
      false,
    );
    assert.equal(denied.status, 401);

    class TargetRpc extends sdk.RemoteClientBase {
      who(): Promise<{ instance: Label }> {
        throw new Error('RemoteCall did not dispatch');
      }
    }
    sdk.RemoteService({ name })(TargetRpc);
    sdk.RemoteCall('/who', 'GET')(
      TargetRpc.prototype,
      'who',
      Object.getOwnPropertyDescriptor(TargetRpc.prototype, 'who')!,
    );
    const target = new TargetRpc();
    Object.defineProperty(target, 'registryClient', { value: registry });
    const rpc = target.self;
    await registry.afterApplicationBootstrap();
    await waitWeights(defaultWeight, defaultWeight);
    await sample('initial 100:100', () => rpc.who(), sampleCount, 450, 550);

    await changeWeight(instanceA, 80);
    await changeWeight(instanceB, 20);
    await register('A', targets[0].port);
    const registeredAgain = (await instances()).find((item) => item.id === id('A'));
    assert.deepEqual([registeredAgain?.weight, registeredAgain?.leaseId], [80, instanceA.leaseId]);
    await waitWeights(80, 20);
    await sample('80:20', () => rpc.who(), sampleCount, 750, 850);

    await changeWeight(instanceA, defaultWeight);
    await changeWeight(instanceB, defaultWeight);
    await waitWeights(defaultWeight, defaultWeight);
    await sample('restored 100:100', () => rpc.who(), sampleCount, 450, 550);

    await changeWeight(instanceA, 0);
    await waitWeights(0, defaultWeight);
    await sample('zero weight on A', () => rpc.who(), 100, 0, 0);
    assert.equal(registry.getInstance(name)?.id, id('B'));
    await changeWeight(instanceB, 0);
    await waitWeights(0, 0);
    const delivered = targets.map((item) => item.count());
    assert.equal(registry.getInstance(name), null);
    await assert.rejects(() => rpc.who());
    assert.deepEqual(
      targets.map((item) => item.count()),
      delivered,
    );

    await unregister('A');
    await register('A', targets[0].port);
    const replacement = (await instances()).find((item) => item.id === id('A'));
    assert.equal(replacement?.weight, defaultWeight);
    assert.notEqual(replacement?.leaseId, instanceA.leaseId);
    const stale = await send('instance-weight', 'PUT', {
      id: instanceA.id,
      leaseId: instanceA.leaseId,
      weight: 80,
    });
    assert.equal(stale.status, 409);
    console.log(
      'Redis lease lifecycle, zero-weight routing, and registry write authorization verified.',
    );
  } finally {
    await registry.onModuleDestroy();
    await Promise.all([
      ...targets.map((item) => item.close()),
      ...registered.map((label) => unregister(label)),
    ]);
  }
}

async function sample(
  label: string,
  request: () => Promise<{ instance: Label }>,
  count: number,
  minA: number,
  maxA: number,
) {
  const totals = { A: 0, B: 0 };
  for (let index = 0; index < count; index += 1) {
    const { instance } = await request();
    assert.ok(instance === 'A' || instance === 'B');
    totals[instance] += 1;
  }
  assert.ok(totals.A >= minA && totals.A <= maxA, `${label}: ${JSON.stringify(totals)}`);
  console.log(`${label}: A=${totals.A}, B=${totals.B}, failures=0`);
}

async function startTarget(instance: Label) {
  let count = 0;
  const server = createServer((_request, response) => {
    count += 1;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ instance }));
  });
  await new Promise<void>((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  return {
    port: (server.address() as AddressInfo).port,
    count: () => count,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

function required(key: string) {
  const value = process.env[key];
  assert.ok(value, `Missing ${key}`);
  return value;
}

await run();
