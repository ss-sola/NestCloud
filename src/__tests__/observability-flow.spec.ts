import { createRedisSession } from '@nest-cloud/sdk';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { consumeEvents } from '../../console/call-graph/api';
import type { AgentEvent } from '../../console/call-graph/types';
import { CallGraphController } from '../call-graph/call-graph.controller';
import { EventQuery } from '../call-graph/forms';
import { ProbeProcessService } from '../call-graph/probe-process.service';
import { ProjectAnalysisService } from '../call-graph/project-analysis.service';
import { ControlPlaneSessionController } from '../config-center/controller/control-plane-session.controller';
import { ObservabilitySessionController } from '../config-center/controller/observability-session.controller';
import { ControlPlaneAuthGuard } from '../guards/control-plane-auth.guard';
import { ObservabilityGuard } from '../guards/observability.guard';
import { createProject } from './call-graph/fixture';

// Vitest 的转换器未启用 tsc 的装饰器元数据。保留真实控制器、依赖注入和事件游标转换。
Reflect.defineMetadata(
  'design:paramtypes',
  [ProjectAnalysisService, ProbeProcessService],
  CallGraphController,
);
Reflect.defineMetadata(
  'design:paramtypes',
  [EventQuery, Object, Object],
  CallGraphController.prototype,
  'events',
);

@Module({
  controllers: [ControlPlaneSessionController, ObservabilitySessionController, CallGraphController],
  providers: [ProjectAnalysisService, ProbeProcessService],
})
class ProbeTestModule {}

it('通过同源控制台登录，静态解析、独立授权、实际请求、读取和续读探针事件，最后回收目标进程', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'nestcloud-flow-'));
  const admin = randomBytes(32).toString('hex');
  const probe = randomBytes(32).toString('hex');
  const controller = new AbortController();
  const app = await NestFactory.create(ProbeTestModule, { logger: false, abortOnError: false });
  try {
    await createProject(directory);
    vi.stubEnv('ControlPlaneToken', admin);
    vi.stubEnv('CallGraphProbeToken', probe);
    vi.stubEnv('CallGraphProbeEnabled', 'true');
    vi.stubEnv(
      'CallGraphProjects',
      JSON.stringify([{ id: 'local', directory, entry: 'src/index.ts' }]),
    );
    vi.stubEnv('PROBE_TEST_SECRET', 'must-not-reach-the-child');
    app.setGlobalPrefix('public/api');
    app.use(createRedisSession({ secret: randomBytes(32).toString('hex'), ttlMs: 60000 }));
    app.useGlobalGuards(new ControlPlaneAuthGuard(admin), new ObservabilityGuard());
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.listen(0, '127.0.0.1');
    const origin = await app.getUrl();
    const prefix = origin + '/public/api/';
    const auth = await fetch(prefix + 'control-plane/session', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + admin },
    });
    expect(auth.status).toBe(204);
    const headers = { Origin: origin, Cookie: auth.headers.getSetCookie()[0].split(';')[0] };
    const project = { project: 'local' };
    async function post(action: string, body: object, status = 201) {
      const response = await fetch(prefix + 'call-graph/' + action, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(status);
      const envelope = await response.json();
      return envelope.data;
    }
    const scan = await post('scan', project);
    expect(scan.routes).toHaveLength(1);
    const routeId = scan.routes[0].id;
    const graph = await post('graph', { ...project, routeId });
    expect(graph.nodes.length).toBeGreaterThan(1);
    await post('start', project, 403);
    const grant = await fetch(prefix + 'observability/probe-session', {
      method: 'POST',
      headers: { ...headers, 'X-Call-Graph-Token': probe },
    });
    expect(grant.status).toBe(204);
    const { sessionId } = await post('start', project);
    const eventsUrl = prefix + 'call-graph/events?sessionId=' + sessionId;
    const stream = await fetch(eventsUrl, { headers, signal: controller.signal });
    expect(stream.headers.get('content-type')).toContain('application/x-ndjson');
    const events: AgentEvent[] = [];
    const task = consumeEvents(stream.body!, controller.signal, (event) => events.push(event));
    const listening = () => events.find((e) => e.type === 'status' && e.state === 'listening');
    await vi.waitFor(() => expect(listening()).toBeDefined(), { timeout: 10000 });
    const ready = listening();
    if (ready?.type !== 'status' || !ready.port) throw new Error('探针未绑定端口');
    const response = await fetch('http://127.0.0.1:' + ready.port + '/math/double');
    expect(await response.json()).toEqual({ value: 12, inherited: false });
    await vi.waitFor(() => expect(events.some((e) => e.type === 'end')).toBe(true), {
      timeout: 5000,
    });
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['request', 'enter', 'leave', 'end']),
    );
    expect(await post('stop', { sessionId })).toEqual({ ok: true });
    await task;
    expect(events.at(-1)).toMatchObject({ type: 'status', state: 'stopped' });
    const replay = await fetch(eventsUrl + '&after=' + ready.seq, { headers });
    const tail: AgentEvent[] = [];
    await consumeEvents(replay.body!, controller.signal, (event) => tail.push(event));
    expect(tail).toEqual(events.filter((event) => event.seq > ready.seq));
    const catalog = await fetch(prefix + 'call-graph/projects', { headers });
    expect((await catalog.json()).data.activeSession).toBeUndefined();
  } finally {
    controller.abort();
    await app.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
}, 30000);
