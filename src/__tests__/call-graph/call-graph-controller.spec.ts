import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallGraphController } from '../../call-graph/call-graph.controller';
import { EventQuery, ProjectForm, RouteForm, StartForm } from '../../call-graph/forms';
import { LiveSessionService } from '../../call-graph/live-session.service';
import {
  browser,
  createHub,
  firstInstance,
  project,
  routeId,
  secondInstance,
  selected,
  StreamRecorder,
} from './fixture';

afterEach(() => vi.unstubAllEnvs());

describe('接口调用图控制台契约', () => {
  it('校验服务 ID、可选实例、必选路由、筛选项和非负游标', () => {
    expect(validateSync(plainToInstance(ProjectForm, { project }))).toHaveLength(0);
    expect(
      validateSync(plainToInstance(RouteForm, { ...selected, instanceId: firstInstance })),
    ).toHaveLength(0);
    expect(
      validateSync(
        plainToInstance(StartForm, {
          ...selected,
          mode: 'continuous',
          traceId: 'trace-123',
          userId: 'alice',
        }),
      ),
    ).toHaveLength(0);
    for (const invalid of [
      { project: '../../src' },
      { project: 'C:/workspace' },
      { project: 'gateway-service\n' },
      { project: '' },
      { instanceId: 'worker.js' },
      { routeId: undefined },
      { routeId: '' },
      { routeId: '  ' },
      { mode: 'all' },
      { captureLevel: 'everything' },
      { sampleRate: 0 },
      { sampleRate: 0.5 },
      { sampleRate: 101 },
      { maxRequestsPerSecond: -1 },
      { maxRequestsPerSecond: 10001 },
      { traceId: 'abc 123' },
      { userId: 'a'.repeat(257) },
    ]) {
      expect(
        validateSync(plainToInstance(StartForm, { ...selected, ...invalid })).length,
      ).toBeGreaterThan(0);
    }
    const cursor = plainToInstance(EventQuery, { sessionId: firstInstance, after: '7' });
    expect(validateSync(cursor)).toHaveLength(0);
    expect(cursor.after).toBe(7);
    for (const after of ['bad', '-1', '0.5', '9007199254740992'])
      expect(
        validateSync(plainToInstance(EventQuery, { sessionId: firstInstance, after })).length,
      ).toBeGreaterThan(0);
  });

  it('读取不同实例的目录和图不影响监听，仅返回当前控制台的活动信息', async () => {
    vi.stubEnv('CallGraphEnabled', 'true');
    vi.stubEnv('CallGraphMaxCallsPerRequest', '1000');
    const { hub, methods, watches } = createHub();
    const sessions = new LiveSessionService(hub);
    const controller = new CallGraphController(hub, sessions);
    const user = browser('owner');
    try {
      expect(controller.projects(user).data).toEqual({
        enabled: true,
        list: methods.projects(),
        activeSession: undefined,
      });
      const filters = { instanceId: firstInstance, userId: 'alice', traceId: 'trace-1' };
      const body = {
        ...selected,
        ...filters,
        entry: 'ignored.js',
        directory: '/ignored',
        mode: 'continuous' as const,
        captureLevel: 'inputs' as const,
        sampleRate: 20,
        maxRequestsPerSecond: 15,
        maxCallsPerRequest: 1,
      };
      const { data } = await controller.start(body, user);
      expect(data).toEqual({
        sessionId: expect.any(String),
        mode: 'continuous',
        captureLevel: 'inputs',
        sampleRate: 20,
        maxRequestsPerSecond: 15,
        expiresAt: expect.any(Number),
      });
      const rule = watches.get(data.sessionId)!.rule;
      expect(rule).not.toHaveProperty('directory');
      expect(rule).not.toHaveProperty('entry');
      expect(rule.maxCallsPerRequest).toBe(1000);
      expect(rule).toMatchObject({
        captureLevel: 'inputs',
        sampleRate: 20,
        maxRequestsPerSecond: 15,
      });
      expect(controller.projects(user).data.activeSession).toEqual({
        ...data,
        ...selected,
        ...filters,
      });
      expect(controller.projects(browser('other')).data.activeSession).toBeUndefined();
      expect(controller.scan({ project, instanceId: secondInstance }).data).toMatchObject({
        project,
        instanceId: secondInstance,
        routes: [{ id: routeId }],
      });
      expect(methods.catalog).toHaveBeenLastCalledWith(project, secondInstance);
      expect(
        controller.graph({ ...selected, instanceId: secondInstance }).data.nodes[0].service,
      ).toBe(project);
      expect(methods.graph).toHaveBeenLastCalledWith(project, routeId, secondInstance);
      expect(methods.watch).toHaveBeenCalledOnce();
      const stream = new StreamRecorder();
      const query = { sessionId: data.sessionId, after: 1 };
      expect(() =>
        controller.events(query, browser('other'), stream as unknown as Response),
      ).toThrow('不存在');
      expect(stream.flushHeaders).not.toHaveBeenCalled();
      controller.events(query, user, stream as unknown as Response);
      expect(stream.events.map((e) => e.state)).toEqual(['listening']);
      expect(controller.stop(query, user).data).toEqual({ ok: true });
      expect(stream.events.at(-1)?.state).toBe('stopped');
      expect(controller.projects(user).data.activeSession).toBeUndefined();
    } finally {
      sessions.onModuleDestroy();
    }
  });

  it('关闭功能隐藏服务目录和会话，未验证的请求不能创建或订阅监听', async () => {
    vi.stubEnv('CallGraphEnabled', 'false');
    const { hub, methods } = createHub();
    const sessions = new LiveSessionService(hub);
    const controller = new CallGraphController(hub, sessions);
    try {
      expect(controller.projects(browser('owner')).data).toEqual({
        enabled: false,
        list: [],
        activeSession: undefined,
      });
      expect(methods.projects).not.toHaveBeenCalled();
      await expect(controller.start(selected, browser(''))).rejects.toMatchObject({ status: 403 });
      expect(() =>
        controller.events(
          { sessionId: firstInstance, after: 0 },
          browser(''),
          new StreamRecorder() as unknown as Response,
        ),
      ).toThrow('请先验证');
      expect(methods.watch).not.toHaveBeenCalled();
    } finally {
      sessions.onModuleDestroy();
    }
  });
});
