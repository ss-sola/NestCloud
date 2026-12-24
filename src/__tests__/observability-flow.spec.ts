import { ContextService, createRedisSession } from '@nest-cloud/sdk';
import { prepareLiveRuntime, recordLiveType } from '@nest-cloud/sdk/testing';
import { Controller, Get, Header, Module, Query, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { RequestHandler } from 'express';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { isIPv4 } from 'node:net';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { expect, it, vi } from 'vitest';
import { consumeEvents } from '../../console/call-graph/api';
import type { AgentEvent } from '../../console/call-graph/types';
import { CallGraphController } from '../call-graph/call-graph.controller';
import { EventQuery, StartForm } from '../call-graph/forms';
import { ServiceMonitorService } from '../registry-center/monitor/service-monitor.service';
import { ServiceMonitorCacheService } from '../registry-center/monitor/service-monitor-cache.service';
import { LiveHubService } from '../call-graph/live-hub.service';
import { LiveSessionService } from '../call-graph/live-session.service';
import { ControlPlaneSessionController } from '../config-center/controller/control-plane-session.controller';
import { ControlPlaneAuthGuard } from '../guards/control-plane-auth.guard';
import { ObservabilityGuard } from '../guards/observability.guard';

Reflect.defineMetadata(
  'design:paramtypes',
  [LiveHubService, LiveSessionService],
  CallGraphController,
);
Reflect.defineMetadata('design:paramtypes', [LiveHubService], LiveSessionService);
Reflect.defineMetadata(
  'design:paramtypes',
  [EventQuery, Object, Object],
  CallGraphController.prototype,
  'events',
);
Reflect.defineMetadata(
  'design:paramtypes',
  [StartForm, Object],
  CallGraphController.prototype,
  'start',
);

@Module({
  controllers: [ControlPlaneSessionController, CallGraphController],
  providers: [LiveHubService, LiveSessionService],
})
class HubApp {}

let release: () => void;
let gate: Promise<void>;
@Controller('sample')
class SampleController {
  @Get('read')
  @Header('x-result-source', 'sample')
  @Header('Set-Cookie', 'sid=hidden-response; HttpOnly')
  async read(@Query('tag') tag: string) {
    return this.process(tag, 'hidden-internal');
  }
  async process(tag: string, apiKey: string) {
    if (apiKey !== 'hidden-internal') throw new Error('业务参数不应被修改');
    if (tag === 'first') await gate;
    return { tag };
  }
}
@Module({ controllers: [SampleController] })
class SampleApp {}
recordLiveType(SampleController, resolve('dist/sample.controller.js'));

it('真实 WebSocket 和 HTTP 事件流支持运行中回显、单次竞争、两会话隔离、并发逆序完成和续读', async () => {
  const token = randomBytes(32).toString('hex');
  const app = await NestFactory.create(HubApp, { logger: false, abortOnError: false });
  const service = await NestFactory.create(SampleApp, { logger: false, abortOnError: false });
  const abort = new AbortController();
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const consumers: Promise<void>[] = [];
  try {
    app.use(createRedisSession({ secret: randomBytes(32).toString('hex'), ttlMs: 60000 }));
    app.setGlobalPrefix('public/api');
    app.useGlobalGuards(new ControlPlaneAuthGuard(token), new ObservabilityGuard());
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    const hub = app.get(LiveHubService);
    vi.stubEnv('ControlPlaneToken', '');
    vi.stubEnv('RegistryRedisUrl', '');
    const monitor = new ServiceMonitorService(new ServiceMonitorCacheService());
    hub.install(app.getHttpServer(), { monitor, callGraphEnabled: true });
    await app.listen(0, '127.0.0.1');
    const origin = await app.getUrl();
    const base = origin + '/public/api/';
    const badSocket = new WebSocket(
      origin.replace('http://', 'ws://') + '/_internal/live-call-graph',
    );
    badSocket.on('open', () => badSocket.send(JSON.stringify({ type: 'hello', version: -1 })));
    await once(badSocket, 'close');
    expect(hub.projects()).toHaveLength(0);

    expect((await monitor.snapshot()).list).toEqual([]);
    vi.stubEnv('RegistryUrl', origin);
    vi.stubEnv('ServiceHost', 'orders.internal');
    service.setGlobalPrefix('api');
    const context: RequestHandler = (req, res, next) => ContextService.setStore({ req, res }, next);
    service.use(context);
    const publish = prepareLiveRuntime(
      service,
      { mode: 'client', service: 'order-service' },
      'api',
      0,
    );
    await service.listen(0, '127.0.0.1');
    publish!();
    const target = (await service.getUrl()) + '/api/sample/read?tag=';
    await vi.waitFor(() => expect(hub.projects()).toHaveLength(1), { timeout: 5000 });
    expect(hub.projects()[0].instances[0].name).toBe(
      `orders.internal:${new URL(target).port} · ${process.pid}`,
    );
    await vi.waitFor(
      async () =>
        expect((await monitor.snapshot()).list).toMatchObject([
          {
            name: 'order-service',
            host: 'orders.internal',
            status: 'available',
            port: Number(new URL(target).port),
            metrics: { rssBytes: expect.any(Number) },
          },
        ]),
      { timeout: 5000 },
    );
    const login = async () => {
      const result = await fetch(base + 'control-plane/session', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token },
      });
      expect(result.status).toBe(204);
      return { Origin: origin, Cookie: result.headers.getSetCookie()[0].split(';')[0] };
    };
    const a = await login(),
      b = await login();
    async function post(headers: typeof a, path: string, body: object) {
      const response = await fetch(base + 'call-graph/' + path, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(201);
      return (await response.json()).data;
    }
    async function watch(headers: typeof a, sessionId: string, after = 0) {
      const response = await fetch(
        base + 'call-graph/events?sessionId=' + sessionId + '&after=' + after,
        { headers, signal: abort.signal },
      );
      expect(response.headers.get('content-type')).toContain('application/x-ndjson');
      const records: AgentEvent[] = [];
      const task = consumeEvents(response.body!, abort.signal, (event) => records.push(event));
      consumers.push(task);
      return { records, task };
    }
    const project = 'order-service';
    const scan = await post(a, 'scan', { project });
    expect(scan.routes).toHaveLength(1);
    const selection = { project, routeId: scan.routes[0].id };
    const graph = await post(a, 'graph', selection);
    expect(graph.nodes.map((node: { name: string }) => node.name)).toContain(
      'SampleController.process',
    );
    const next = await post(a, 'start', selection);
    const continuous = await post(b, 'start', {
      ...selection,
      mode: 'continuous',
      captureLevel: 'full',
    });
    expect(next.mode).toBe('next');
    expect(next.captureLevel).toBe('timing');
    expect(continuous.captureLevel).toBe('full');
    const single = await watch(a, next.sessionId);
    const ongoing = await watch(b, continuous.sessionId);
    const first = fetch(target + 'first');
    await vi.waitFor(
      () =>
        expect(
          single.records.some(
            (e) => e.type === 'enter' && e.node.name === 'SampleController.process',
          ),
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(single.records.some((e) => e.type === 'end')).toBe(false);
    const second = await fetch(target + 'second', {
      headers: {
        'x-region': 'west',
        authorization: 'Bearer hidden-request',
        cookie: 'sid=hidden-cookie',
      },
    });
    expect(await second.json()).toEqual({ tag: 'second' });
    await vi.waitFor(() => expect(ongoing.records.some((e) => e.type === 'end')).toBe(true), {
      timeout: 5000,
    });
    release();
    expect(await (await first).json()).toEqual({ tag: 'first' });
    await single.task;
    expect(single.records.some((e) => e.type === 'requestParams')).toBe(false);
    expect(single.records.filter((e) => e.type === 'leave')).toHaveLength(2);
    for (const e of single.records) {
      for (const field of [
        'parameters',
        'requestHeaders',
        'args',
        'result',
        'responseBody',
        'responseHeaders',
      ])
        expect(e).not.toHaveProperty(field);
    }
    expect(single.records.filter((e) => e.type === 'request')).toHaveLength(1);
    expect(single.records.at(-1)).toMatchObject({ type: 'status', state: 'stopped' });
    await vi.waitFor(
      () => expect(ongoing.records.filter((e) => e.type === 'end')).toHaveLength(2),
      { timeout: 5000 },
    );
    expect(await post(b, 'stop', { sessionId: continuous.sessionId })).toEqual({ ok: true });
    await ongoing.task;
    const requests = ongoing.records.filter((e) => e.type === 'request');
    expect(requests).toHaveLength(2);
    expect(requests[0].requestId).not.toBe(requests[1].requestId);
    const ends = ongoing.records.filter((e) => e.type === 'end');
    expect(ends.map((e) => e.requestId)).toEqual([requests[1].requestId, requests[0].requestId]);
    expect(requests[1].requestHeaders).toMatchObject({
      'x-region': 'west',
      authorization: '[REDACTED]',
      cookie: '[REDACTED]',
    });
    expect(ends[0].responseHeaders).toMatchObject({
      'x-result-source': 'sample',
      'set-cookie': '[REDACTED]',
    });
    expect(JSON.stringify(ongoing.records)).not.toContain('hidden-');
    expect(ends.map((e) => e.responseBody)).toEqual([{ tag: 'second' }, { tag: 'first' }]);
    for (const req of requests) {
      const events = ongoing.records.filter(
        (e) => 'requestId' in e && e.requestId === req.requestId,
      );
      const enter = events.filter((e) => e.type === 'enter');
      expect(enter).toHaveLength(2);
      expect(enter[1].parentId).toBe(enter[0].callId);
      expect(events.filter((e) => e.type === 'leave').map((e) => e.callId)).toEqual([
        enter[1].callId,
        enter[0].callId,
      ]);
    }
    const replay = await watch(b, continuous.sessionId, 2);
    await replay.task;
    expect(replay.records).toEqual(ongoing.records.filter((e) => e.seq > 2));
    expect((await monitor.snapshot()).list[0].status).toBe('available');
  } finally {
    release();
    abort.abort();
    await Promise.allSettled(consumers);
    await service.close();
    await app.close();
    vi.unstubAllEnvs();
  }
}, 25000);

it('调用图关闭后，NestCloud 自身和同一连接上的网关仍上报，断线后仅移除对应实例', async () => {
  vi.stubEnv('ControlPlaneToken', '');
  vi.stubEnv('RegistryRedisUrl', '');
  const app = await NestFactory.create(HubApp, { logger: false, abortOnError: false });
  const gateway = await NestFactory.create(SampleApp, { logger: false, abortOnError: false });
  const shared = new ServiceMonitorCacheService();
  const monitor = new ServiceMonitorService(shared);
  let gatewayClosed = false;
  try {
    const hub = app.get(LiveHubService);
    hub.install(app.getHttpServer(), { monitor, callGraphEnabled: false });
    vi.stubEnv('ServiceHost', '  ');
    const publishHere = prepareLiveRuntime(
      app,
      { mode: 'local', service: 'NestCloud', connect: (ep) => hub.connectLocal(ep) },
      'api',
      0,
    );
    await app.listen(0, '127.0.0.1');
    publishHere!();
    vi.stubEnv('RegistryUrl', await app.getUrl());
    vi.stubEnv('ServiceHost', undefined);
    const publishGateway = prepareLiveRuntime(
      gateway,
      { mode: 'client', service: 'gateway-service' },
      '',
      0,
    );
    await gateway.listen(0, '127.0.0.1');
    publishGateway!();
    await vi.waitFor(
      async () => {
        const { list } = await monitor.snapshot();
        expect(list.map((row) => row.name).sort()).toEqual(['NestCloud', 'gateway-service']);
        expect(list.every((row) => isIPv4(row.host))).toBe(true);
        expect(list[0].host).toBe(list[1].host);
        expect(list.every((row) => row.status === 'available' && row.metrics?.rssBytes)).toBe(true);
      },
      { timeout: 5000 },
    );
    expect(hub.projects()).toEqual([]);
    const response = await fetch((await gateway.getUrl()) + '/_internal/process-metrics');
    expect(response.status).toBe(404);
    await response.arrayBuffer();
    await gateway.close();
    gatewayClosed = true;
    await vi.waitFor(
      async () =>
        expect((await monitor.snapshot()).list.map((row) => row.name)).toEqual(['NestCloud']),
      { timeout: 5000 },
    );
  } finally {
    if (!gatewayClosed) await gateway.close();
    await app.close();
    monitor.onModuleDestroy();
    await shared.beforeApplicationShutdown();
    vi.unstubAllEnvs();
  }
}, 15000);
