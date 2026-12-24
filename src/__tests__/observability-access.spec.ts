import { createRedisSession } from '@nest-cloud/sdk';
import { Controller, Get, Module, Post, Req, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlPlaneSessionController } from '../config-center/controller/control-plane-session.controller';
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

@Controller('registry')
class TestMonitorController {
  @Get('monitor')
  monitor() {
    return { list: [] };
  }
}

@Module({
  controllers: [
    ControlPlaneSessionController,
    TestGraphController,
    TestLogsController,
    TestMonitorController,
  ],
})
class TestModule {}

describe('可观测性会话', () => {
  let app: INestApplication;
  const admin = 'a'.repeat(48);
  const originHeader = { 'Sec-Fetch-Site': 'same-origin' };
  const authPath = '/public/api/control-plane/session';
  const graph = '/public/api/call-graph';
  const logs = '/public/api/trace-logs/sources';

  beforeEach(async () => {
    vi.stubEnv('ControlPlaneToken', admin);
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

  it('监控通道无需认证，读取监控仍校验已登录会话或原有 API 凭据', async () => {
    const path = '/public/api/registry/monitor';
    const http = request(app.getHttpServer());
    await http.get(path).expect(401);
    const client = await signIn();
    await client.get(path).set(originHeader).expect('Cache-Control', 'no-store').expect(200);
    await client.get(path).set('Sec-Fetch-Site', 'cross-site').expect(401);
    await http
      .get(path)
      .set('Authorization', 'Bearer ' + admin)
      .expect(200);
    const noToken = await NestFactory.create(TestModule, { logger: false });
    try {
      noToken.useGlobalGuards(new ObservabilityGuard());
      await noToken.init();
      await request(noToken.getHttpServer()).get('/registry/monitor').expect(403);
      await request(noToken.getHttpServer()).get('/call-graph/projects').expect(403);
    } finally {
      await noToken.close();
    }
  });

  it('已登录的控制台直接监听，两个独立会话的归属不同', async () => {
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
    const started = await a
      .post(graph + '/start')
      .set(originHeader)
      .expect(201);
    expect(started.body.owner).toBe(first.body.owner);
    await a
      .get(graph + '/events')
      .set(originHeader)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    await a
      .post(graph + '/stop')
      .set(originHeader)
      .expect(201);
    await b
      .post(graph + '/start')
      .set('Sec-Fetch-Site', 'cross-site')
      .expect(401);
    vi.stubEnv('CallGraphEnabled', 'false');
    await a
      .post(graph + '/start')
      .set(originHeader)
      .expect(403);
  });
});
