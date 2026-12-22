import { createRedisSession } from '@nest-cloud/sdk';
import { Controller, Get, Module, Post, Req, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlPlaneSessionController } from '../config-center/controller/control-plane-session.controller';
import { ObservabilitySessionController } from '../config-center/controller/observability-session.controller';
import {
  ControlPlaneAuthGuard,
  type ControlPlaneSessionRequest,
} from '../guards/control-plane-auth.guard';
import { ObservabilityGuard } from '../guards/observability.guard';

@Controller('call-graph')
class TestGraphController {
  @Get('projects')
  projects(@Req() req: ControlPlaneSessionRequest) {
    return { owner: req.session.observabilityOwner };
  }

  @Post('scan')
  scan() {
    return { routes: [] };
  }

  @Post('start')
  start(@Req() req: ControlPlaneSessionRequest) {
    return { owner: req.session.observabilityOwner };
  }

  @Get('events')
  events() {
    return { events: [] };
  }

  @Post('stop')
  stop() {
    return { ok: true };
  }
}

@Controller('trace-logs')
class TestLogsController {
  @Get('sources')
  sources() {
    return { jobs: [] };
  }
}

@Module({
  controllers: [
    ControlPlaneSessionController,
    ObservabilitySessionController,
    TestGraphController,
    TestLogsController,
  ],
})
class TestModule {}

describe('可观测性会话', () => {
  let app: INestApplication;
  const admin = 'a'.repeat(48);
  const probe = 'p'.repeat(48);
  const originHeader = { 'Sec-Fetch-Site': 'same-origin' };
  const authPath = '/public/api/control-plane/session';
  const probePath = '/public/api/observability/probe-session';
  const graph = '/public/api/call-graph';
  const logs = '/public/api/trace-logs/sources';

  beforeEach(async () => {
    vi.stubEnv('ControlPlaneToken', admin);
    vi.stubEnv('CallGraphProbeToken', probe);
    vi.stubEnv('CallGraphProbeEnabled', 'true');
    app = await NestFactory.create(TestModule, { logger: false });
    app.setGlobalPrefix('public/api');
    app.use(createRedisSession({ secret: 'testing-observability-sessions-only', ttlMs: 60000 }));
    app.useGlobalGuards(new ControlPlaneAuthGuard(admin), new ObservabilityGuard());
    await app.init();
  });
  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  async function signIn() {
    const client = request.agent(app.getHttpServer());
    await client
      .post(authPath)
      .set('Authorization', 'Bearer ' + admin)
      .expect(204);
    return client;
  }

  it('拒绝无会话、接入服务 Bearer 和跨站请求，日志读取支持独立关闭', async () => {
    const http = request(app.getHttpServer());
    await http.get(logs).expect(401);
    await http
      .get(logs)
      .set('Authorization', 'Bearer ' + admin)
      .expect(403);
    await http
      .post(graph + '/start')
      .set('Authorization', 'Bearer ' + admin)
      .expect(403);
    const client = await signIn();
    await client.get(logs).set('Sec-Fetch-Site', 'cross-site').expect(401);
    await client.get(logs).set(originHeader).expect('Cache-Control', 'no-store').expect(200);
    vi.stubEnv('TraceLogEnabled', 'false');
    await client.get(logs).set(originHeader).expect(403);
    await client
      .post(graph + '/scan')
      .set(originHeader)
      .expect(201);
    vi.stubEnv('CallGraphEnabled', 'false');
    await client
      .post(graph + '/scan')
      .set(originHeader)
      .expect(403);
  });

  it('校验独立探针令牌，限定当前会话，并在令牌轮换后重新授权', async () => {
    const a = await signIn();
    const b = await signIn();
    const first = await a
      .get(graph + '/projects')
      .set(originHeader)
      .expect(200);
    const second = await b
      .get(graph + '/projects')
      .set(originHeader)
      .expect(200);
    expect(first.body.owner).toBeTruthy();
    expect(second.body.owner).not.toBe(first.body.owner);
    await a
      .post(graph + '/start')
      .set(originHeader)
      .expect('X-Probe-Authorization', 'required')
      .expect(403);
    await a.post(probePath).set(originHeader).set('X-Call-Graph-Token', admin).expect(403);
    await a.post(probePath).set(originHeader).set('X-Call-Graph-Token', probe).expect(204);
    const started = await a
      .post(graph + '/start')
      .set(originHeader)
      .expect(201);
    expect(started.body.owner).toBe(first.body.owner);
    await a
      .get(graph + '/events')
      .set(originHeader)
      .expect(200);
    await b
      .get(graph + '/events')
      .set(originHeader)
      .expect(403);
    await b
      .post(graph + '/stop')
      .set(originHeader)
      .expect(403);
    vi.stubEnv('CallGraphProbeToken', 'b'.repeat(48));
    await a
      .get(graph + '/events')
      .set(originHeader)
      .expect(403);
  });

  it('探针默认关闭，拒绝复用控制面令牌', async () => {
    const client = await signIn();
    vi.stubEnv('CallGraphProbeEnabled', undefined);
    await client.post(probePath).set(originHeader).set('X-Call-Graph-Token', probe).expect(403);
    vi.stubEnv('CallGraphProbeEnabled', 'true');
    vi.stubEnv('CallGraphProbeToken', admin);
    await client.post(probePath).set(originHeader).set('X-Call-Graph-Token', admin).expect(403);
  });
});
