import { createProject } from './fixture';
import type { Response } from 'express';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ControlPlaneSessionRequest } from '../../guards/control-plane-auth.guard';
import { CALL_GRAPH_LIMITS, DEFAULT_PROBE_LIMITS } from '../../constants/probe-limits.constants';
import { CallGraphController } from '../../call-graph/call-graph.controller';
import { parseCallGraphProjects } from '../../call-graph/project-config';
import { ProbeProcessService } from '../../call-graph/probe-process.service';
import { ProbeQueueRelay } from '../../call-graph/probe-queue-relay';
import { ProjectAnalysisService } from '../../call-graph/project-analysis.service';
import { ProbeSession, type ProbeEvent } from '../../call-graph/probe-session';

class StreamRecorder extends EventEmitter {
  events: (ProbeEvent & { seq: number })[] = [];
  destroyed = false;
  writableEnded = false;
  writableLength = 0;
  set = vi.fn();
  flushHeaders = vi.fn();
  write(line: string) {
    if (line.trim()) this.events.push(JSON.parse(line));
    return true;
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
  end() {
    this.writableEnded = true;
    this.emit('close');
  }
  static subscribe(session: ProbeSession, after = 0) {
    const recorder = new StreamRecorder();
    session.stream(after, recorder as unknown as Response);
    return recorder;
  }
}

const routeId = 'GET /math/double';
function configure(directory: string, entry = 'src/index.ts', workerEntries: string[] = []) {
  vi.stubEnv(
    'CallGraphProjects',
    JSON.stringify([{ id: 'local', directory, entry, workerEntries }]),
  );
}
afterEach(() => vi.unstubAllEnvs());

describe('接口调用图服务', () => {
  it('跨进程消息先到达时依次等待入队节点，并保留嵌套队列的父子关系', () => {
    const published: ProbeEvent[] = [];
    const relay = new ProbeQueueRelay((event) => published.push(event));
    const requestId = 'request';
    relay.accept({ type: 'end', requestId });
    relay.accept({ type: 'enter', requestId, callId: 'nested-worker', queueAnchor: 'nested' });
    relay.accept({ type: 'enter', requestId, callId: 'worker', queueAnchor: 'queue' });
    relay.accept({
      type: 'enter',
      requestId,
      callId: 'nested',
      queueAnchor: 'queue',
      node: { kind: 'queue' },
    });
    relay.accept({ type: 'enter', requestId: 'another', callId: 'queue', node: { kind: 'queue' } });
    expect(published).toHaveLength(2);
    relay.accept({ type: 'enter', requestId, callId: 'queue', node: { kind: 'queue' } });
    expect(published.slice(2).map((event) => event.callId)).toEqual([
      'queue',
      'worker',
      'nested',
      'nested-worker',
    ]);
  });

  it('仅接受唯一项目 ID、明确目录和受限运行入口', () => {
    const project = { id: 'local', directory: os.tmpdir() };
    expect(parseCallGraphProjects(undefined)).toEqual([]);
    expect(parseCallGraphProjects(JSON.stringify([project]))[0]).toMatchObject({
      ...project,
      name: 'local',
      workerEntries: [],
    });
    for (const value of [
      '{',
      {},
      [project, project],
      [{ ...project, id: '../app' }],
      [{ ...project, directory: 'relative' }],
      [{ ...project, entry: '../outside.js' }],
      [{ ...project, entry: './node_modules/start.js' }],
      [{ ...project, workerEntries: ['worker.js'] }],
      [{ ...project, entry: 'src/index.ts', framework: 'nestjs' }],
      [{ ...project, nodePath: 'node' }],
      [{ ...project, entry: 'index.js', workerEntries: ['index.js'] }],
    ])
      expect(() => parseCallGraphProjects(value)).toThrow('CallGraphProjects');
  });

  it('从控制台会话启动，调用和快照使用部署配置的独立限额', async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), 'call-graph-limits-'));
    const analysis = new ProjectAnalysisService();
    const probes = new ProbeProcessService();
    const controller = new CallGraphController(analysis, probes);
    const request = { session: { observabilityOwner: 'session' } } as ControlPlaneSessionRequest;
    vi.stubEnv('CallGraphMaxCallsPerRequest', '2');
    vi.stubEnv('CallGraphMaxSnapshotValuesPerCall', '1');
    try {
      configure(project);
      await createProject(project);
      const { data } = await controller.start({ project: 'local' }, request);
      expect(probes.activeSession('session')).toMatchObject({
        sessionId: data.sessionId,
        project: 'local',
      });
      expect(probes.activeSession('other')).toBeUndefined();
      const events = StreamRecorder.subscribe(probes.owned('session', data.sessionId)).events;
      const listening = () => events.find((e) => e.state === 'listening');
      await vi.waitFor(() => expect(listening()).toBeDefined(), { timeout: 6000 });
      const response = await fetch('http://127.0.0.1:' + listening()!.port + '/math/double');
      expect((await response.json()).value).toBe(12);
      await vi.waitFor(() =>
        expect(events.find((e) => e.type === 'end')).toMatchObject({ dropped: 1 }),
      );
      expect(events.filter((e) => e.type === 'enter')).toHaveLength(2);
      expect(events.filter((e) => e.type === 'leave').map((e) => e.result)).toEqual([
        '[已截断：本次方法调用达到 1 个值]',
        '[已截断：本次方法调用达到 1 个值]',
      ]);
    } finally {
      await probes.onModuleDestroy();
      await analysis.onModuleDestroy();
      await rm(project, { recursive: true, force: true });
    }
  }, 15000);

  it('只返回配置项目的标识，静态项目没有启动权限，过期的分析线程可以重新创建', async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), 'graph-allowlist-'));
    const analysis = new ProjectAnalysisService();
    const probes = new ProbeProcessService();
    const controller = new CallGraphController(analysis, probes);
    try {
      configure(project);
      await createProject(project);
      vi.stubEnv(
        'CallGraphProjects',
        JSON.stringify([{ id: 'readonly', name: '分析项目', directory: project }]),
      );
      vi.stubEnv('CallGraphAnalysisIdleMs', '1000');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const request = {
        session: { observabilityOwner: 'readonly-session' },
      } as ControlPlaneSessionRequest;
      expect(controller.projects(request).data.list).toEqual([
        { id: 'readonly', name: '分析项目', probeEnabled: false },
      ]);
      await expect(controller.start({ project: 'readonly' }, request)).rejects.toThrow(
        '仅允许静态分析',
      );
      const result = await controller.scan({ project: 'readonly' });
      expect(result.data.project).toBe('readonly');
      expect(JSON.stringify(result.data)).not.toContain(project);
      expect(result.data.routes[0].id).toBe(routeId);
      vi.advanceTimersByTime(1001);
      expect(() => analysis.graph('readonly', routeId)).toThrow('重新扫描');
      expect((await controller.scan({ project: 'readonly' })).data.routes[0].id).toBe(routeId);
      expect(probes.activeSession('readonly-session')).toBeUndefined();
    } finally {
      vi.useRealTimers();
      await probes.onModuleDestroy();
      await analysis.onModuleDestroy();
      await rm(project, { recursive: true, force: true });
    }
  }, 20000);

  it('同项目同配置并发扫描共用结果，其他项目或变更的配置不会复用，显式重扫读取最新源码', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'graph-scan-shared-'));
    const analysis = new ProjectAnalysisService();
    const project = { id: 'local', directory, entry: 'src/index.ts' };
    try {
      await createProject(directory);
      vi.stubEnv('CallGraphProjects', JSON.stringify([project, { ...project, id: 'other' }]));
      const first = analysis.scan('local');
      expect(analysis.scan('local')).toBe(first);
      const starting = analysis.target('local');
      const other = analysis.scan('other');
      configure(directory, 'src/index.ts', ['src/worker.js']);
      const changed = analysis.scan('local');
      configure(directory);
      await expect(other).rejects.toMatchObject({ status: 409 });
      await expect(changed).rejects.toMatchObject({ status: 409 });
      const [catalog, target] = await Promise.all([first, starting]);
      expect(catalog.routes.map((route) => route.id)).toEqual([routeId]);
      expect(target.routes.map((route) => route.id)).toEqual([routeId]);
      await writeFile(
        path.join(directory, 'src', 'second.ts'),
        "import Router from '@koa/router'; const router = new Router(); router.get('/new', () => 1);",
      );
      const refreshed = analysis.scan('local');
      expect(refreshed).not.toBe(first);
      expect(analysis.scan('local')).toBe(refreshed);
      expect((await refreshed).routes.map((route) => route.id).sort()).toEqual([
        routeId,
        'GET /new',
      ]);
    } finally {
      await analysis.onModuleDestroy();
      await rm(directory, { recursive: true, force: true });
    }
  }, 20000);

  it('同项目并发扫描遇到相同失败，修正源码目录后可立即重试', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'graph-scan-retry-'));
    const analysis = new ProjectAnalysisService();
    try {
      configure(directory);
      await createProject(directory);
      const config = path.join(directory, 'nest-cli.json');
      await writeFile(config, JSON.stringify({ sourceRoot: '../outside' }));
      const first = analysis.scan('local');
      const second = analysis.scan('local');
      expect(second).toBe(first);
      await Promise.all(
        [first, second].map((task) => expect(task).rejects.toMatchObject({ status: 422 })),
      );
      await writeFile(config, JSON.stringify({ sourceRoot: 'src' }));
      const next = analysis.scan('local');
      expect(next).not.toBe(first);
      expect(analysis.scan('local')).toBe(next);
      expect((await next).routes[0]?.id).toBe(routeId);
    } finally {
      await analysis.onModuleDestroy();
      await rm(directory, { recursive: true, force: true });
    }
  }, 20000);

  it('拒绝过期配置的目标，Worker 入口默认关闭且只能使用扫描已确认的路径', async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), 'graph-project-'));
    const analysis = new ProjectAnalysisService();
    const probes = new ProbeProcessService();
    try {
      configure(project);
      await createProject(project);
      const target = await analysis.target('local');
      expect(target.workerEntries).toEqual([]);
      expect(() =>
        probes.start(
          'session',
          { ...target, workerEntries: ['src/index.ts'] },
          DEFAULT_PROBE_LIMITS,
        ),
      ).toThrow('未授权');
      configure(project, 'src/alternate.ts');
      expect(() => probes.start('session', target, DEFAULT_PROBE_LIMITS)).toThrow('未授权');
      configure(project, 'src/index.ts', ['src/not-a-worker.ts']);
      expect((await analysis.target('local')).workerEntries).toEqual([]);
      expect(probes.activeSession('session')).toBeUndefined();
    } finally {
      await probes.onModuleDestroy();
      await analysis.onModuleDestroy();
      await rm(project, { recursive: true, force: true });
    }
  }, 20000);

  it('按项目 ID 准备目标，按需读取计算标记并支持单个接口', async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), 'call-graph-catalog-'));
    const analysis = new ProjectAnalysisService();
    try {
      configure(project);
      await createProject(project);
      await writeFile(
        path.join(project, 'src/second.ts'),
        "import Router from '@koa/router'; const router = new Router(); router.get('/check/:id', () => 1);",
      );
      const target = await analysis.target('local');
      expect(target.routes.map((r) => r.id).sort()).toEqual(['GET /check/:id', routeId]);
      expect(target.computations(routeId)).toBeUndefined();
      const graph = await analysis.graph('local', routeId);
      expect(target.computations(routeId)?.has(graph.roots[0])).toBe(true);
      expect(target.computations('GET /check/:id')).toBeUndefined();
      const legacy = await analysis.target('local', routeId);
      expect(legacy.routes.map((r) => r.id)).toEqual([routeId]);
      await expect(analysis.target('local', 'GET /missing')).rejects.toThrow('接口不存在');
    } finally {
      await analysis.onModuleDestroy();
      await rm(project, { recursive: true, force: true });
    }
  });

  it('仅登记的项目可扫描和启动，扫描结果与子进程事件使用同一节点，并按会话控制启停和回放', async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), 'call-graph-service-'));
    const analysis = new ProjectAnalysisService();
    const probes = new ProbeProcessService();
    const owner = 'session';
    vi.stubEnv('PROBE_TEST_SECRET', 'unavailable-to-target');
    try {
      configure(project);
      await createProject(project);
      await writeFile(
        path.join(project, 'package.json'),
        JSON.stringify({
          type: 'module',
          scripts: { 'start:first': 'node src/first.cjs', 'start:second': 'node src/second.cjs' },
        }),
      );
      const bullmq = path.join(project, 'node_modules/bullmq');
      await mkdir(bullmq);
      await writeFile(path.join(bullmq, 'index.js'), 'exports.Worker = class Worker {};');
      for (const name of ['first', 'second']) {
        await writeFile(
          path.join(project, 'src', name + '.cjs'),
          `
          const { Worker } = require('bullmq');
          new Worker();
          process.send({ type: 'warning', message: '${name} ready' });
          setInterval(() => {}, 1000);
        `,
        );
      }
      await expect(analysis.scan(project)).rejects.toThrow('项目未配置');
      await expect(analysis.scan('unknown')).rejects.toThrow('项目未配置');
      configure(path.join(project, 'missing'));
      await expect(analysis.scan('local')).rejects.toThrow('项目目录');
      configure(path.join(project, 'package.json'));
      await expect(analysis.scan('local')).rejects.toThrow('项目目录');
      configure(project, 'src/index.ts', ['src/first.cjs', 'src/second.cjs']);
      expect(() => analysis.graph('local', routeId)).toThrow('重新扫描');
      const catalog = await analysis.scan('local');
      expect(catalog).toMatchObject({
        framework: 'koa',
        entry: 'src/index.ts',
        workerEntries: ['src/first.cjs', 'src/second.cjs'],
      });
      expect(catalog.routes.map((route) => route.id)).toEqual([routeId]);
      expect(() => analysis.graph('local', 'GET /unknown')).toThrow('接口不存在');
      const graph = await analysis.graph('local', routeId);
      const method = graph.nodes.find((node) => node.name === 'double');
      expect(method?.anonymous).toBe(false);
      expect(method?.computationOnly).toBe(true);
      const wrapper = graph.nodes.find((node) => node.name === 'MathLogic.apply');
      expect(wrapper?.computationOnly).toBe(true);
      expect(graph.nodes.find((node) => node.id === graph.roots[0])?.anonymous).toBe(true);
      const target = await analysis.target('local', routeId);
      const { sessionId } = probes.start(owner, target, DEFAULT_PROBE_LIMITS);
      expect(() => probes.start(owner, target, DEFAULT_PROBE_LIMITS)).toThrow('已有探针');
      expect(() => probes.owned('another', sessionId)).toThrow('会话不存在');
      await expect(probes.stop('another', sessionId)).rejects.toThrow('会话不存在');
      const session = probes.owned(owner, sessionId);
      const live = StreamRecorder.subscribe(session);
      const listening = () => live.events.find((e) => e.state === 'listening');
      await vi.waitFor(() => expect(listening()).toBeDefined(), { timeout: 6000 });
      await vi.waitFor(
        () =>
          expect(live.events).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ type: 'warning', message: 'first ready' }),
              expect.objectContaining({ type: 'warning', message: 'second ready' }),
            ]),
          ),
        { timeout: 6000 },
      );
      const origin = 'http://127.0.0.1:' + listening()!.port;
      const response = await fetch(origin + '/math/double');
      expect(await response.json()).toEqual({ value: 12, inherited: false });
      await vi.waitFor(() => expect(live.events.some((e) => e.type === 'end')).toBe(true));
      const trace = live.events.filter((e) => e.type === 'enter');
      expect(trace.map((e) => e.node)).toEqual([
        expect.objectContaining({ id: graph.roots[0], anonymous: true, computationOnly: true }),
        expect.objectContaining({ id: wrapper!.id, anonymous: false, computationOnly: true }),
        expect.objectContaining({ id: method!.id, anonymous: false, computationOnly: true }),
      ]);
      expect(trace[1].parentId).toBe(trace[0].callId);
      expect(trace[1].args).toEqual([{ name: 'n', value: 6 }]);
      expect(live.events).toContainEqual(
        expect.objectContaining({
          type: 'leave',
          callId: trace[1].callId,
          requestId: trace[1].requestId,
          result: 12,
          durationMs: expect.any(Number),
        }),
      );
      await probes.stop(owner, sessionId);
      expect(live.events.at(-1)).toMatchObject({ state: 'stopped' });
      expect(live.writableEnded).toBe(true);
      await expect(fetch(origin + '/math/double')).rejects.toThrow('fetch failed');
      const replay = StreamRecorder.subscribe(probes.owned(owner, sessionId), trace[0].seq);
      expect(replay.events).toEqual(live.events.filter((e) => e.seq > trace[0].seq));
      expect(replay.writableEnded).toBe(true);
      // Abnormal target exit frees the slot and keeps the failure visible on reconnect.
      await writeFile(path.join(project, 'src/index.ts'), 'process.exit(23)');
      const next = probes.start(owner, target, DEFAULT_PROBE_LIMITS);
      const failed = StreamRecorder.subscribe(probes.owned(owner, next.sessionId));
      await vi.waitFor(
        () =>
          expect(failed.events.at(-1)).toMatchObject({
            state: 'error',
            message: expect.stringContaining('23'),
          }),
        { timeout: 6000 },
      );
    } finally {
      await probes.onModuleDestroy();
      await analysis.onModuleDestroy();
      await rm(project, { recursive: true, force: true });
    }
  }, 20000);

  it('目标进程启动时退出，事件显示可定位的原因且不携带原始日志', async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), 'call-graph-startup-'));
    const probes = new ProbeProcessService();
    try {
      await writeFile(
        path.join(project, 'index.cjs'),
        "process.stderr.write('Error: connect ECONNREFUSED (synthetic-test-value)', () => process.exit(23));",
      );
      configure(project, 'index.cjs');
      const { sessionId } = probes.start(
        'session',
        {
          project: await realpath(project),
          projectId: 'local',
          framework: 'koa',
          entry: 'index.cjs',
          routes: [],
          computations: () => undefined,
        },
        DEFAULT_PROBE_LIMITS,
      );
      const stream = StreamRecorder.subscribe(probes.owned('session', sessionId));
      await vi.waitFor(() => expect(stream.writableEnded).toBe(true), { timeout: 6000 });
      expect(stream.events.at(-1)).toMatchObject({
        state: 'error',
        message: expect.stringMatching(/23.*ECONNREFUSED/),
      });
      expect(stream.events.at(-1)?.message).not.toContain('synthetic-test-value');
    } finally {
      await probes.onModuleDestroy();
      await rm(project, { recursive: true, force: true });
    }
  }, 10000);

  it('进程未监听时按启动时限结束会话并释放探针', async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), 'call-graph-startup-timeout-'));
    const probes = new ProbeProcessService();
    try {
      await writeFile(path.join(project, 'index.cjs'), 'setInterval(() => {}, 1000);');
      configure(project, 'index.cjs');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const target = {
        project: await realpath(project),
        projectId: 'local',
        framework: 'koa' as const,
        entry: 'index.cjs',
        routes: [],
        computations: () => undefined,
      };
      const { sessionId } = probes.start('session', target, DEFAULT_PROBE_LIMITS);
      const stream = StreamRecorder.subscribe(probes.owned('session', sessionId));
      vi.advanceTimersByTime(59_999);
      expect(stream.events.at(-1)).toMatchObject({ state: 'starting' });
      vi.advanceTimersByTime(1);
      expect(stream.events.at(-1)).toMatchObject({
        state: 'error',
        message: expect.stringContaining('60 秒内未监听 HTTP 端口'),
      });
      expect(stream.writableEnded).toBe(true);
      await vi.waitFor(() => {
        expect(() => probes.start('session', target, DEFAULT_PROBE_LIMITS)).not.toThrow();
      });
    } finally {
      vi.useRealTimers();
      await probes.onModuleDestroy();
      await rm(project, { recursive: true, force: true });
    }
  }, 10000);

  it('按部署配置限制探针时长，到期释放会话和重放记录', async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), 'call-graph-expiration-'));
    const probes = new ProbeProcessService();
    try {
      await writeFile(path.join(project, 'index.cjs'), 'setInterval(() => {}, 1000);');
      configure(project, 'index.cjs');
      vi.stubEnv('CallGraphSessionTimeoutMs', '1500');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { sessionId } = probes.start(
        'session',
        {
          project: await realpath(project),
          projectId: 'local',
          framework: 'koa',
          entry: 'index.cjs',
          routes: [],
          computations: () => undefined,
        },
        DEFAULT_PROBE_LIMITS,
      );
      const stream = StreamRecorder.subscribe(probes.owned('session', sessionId));
      vi.advanceTimersByTime(1499);
      expect(probes.activeSession('session')?.sessionId).toBe(sessionId);
      vi.advanceTimersByTime(1);
      expect(stream.events.at(-1)).toMatchObject({ state: 'stopped', message: '已到达会话时限' });
      await probes.stop('session', sessionId);
      expect(probes.activeSession('session')).toBeUndefined();
      expect(StreamRecorder.subscribe(probes.owned('session', sessionId)).events).toEqual(
        stream.events,
      );
      vi.advanceTimersByTime(CALL_GRAPH_LIMITS.replayTtlMs);
      expect(() => probes.owned('session', sessionId)).toThrow('会话不存在或已过期');
    } finally {
      vi.useRealTimers();
      await probes.onModuleDestroy();
      await rm(project, { recursive: true, force: true });
    }
  }, 10000);

  it('回放窗口淘汰旧游标，已断开的订阅释放连接名额', () => {
    const session = new ProbeSession('session', 'local');
    for (let i = 0; i < 12002; i++) session.publish({ type: 'enter' });
    expect(() => StreamRecorder.subscribe(session, 0)).toThrow('历史事件已过期');
    expect(() => StreamRecorder.subscribe(session, 13000)).toThrow('游标无效');
    const readers = Array.from({ length: 4 }, () => StreamRecorder.subscribe(session, 12001));
    try {
      expect(() => StreamRecorder.subscribe(session, 12001)).toThrow('连接数达到上限');
      readers[0].end();
      const latest = StreamRecorder.subscribe(session, 12001);
      session.finish('stopped', '已停止');
      expect(latest.events.map((e) => e.seq)).toEqual([12002, 12003]);
      expect(latest.writableEnded).toBe(true);
    } finally {
      session.finish('stopped', '已停止');
    }
  });

  it('释放长期积压的连接，其他订阅继续接收，回放清理后结束残余连接', () => {
    const session = new ProbeSession('session', 'local');
    const stalled = StreamRecorder.subscribe(session);
    const current = StreamRecorder.subscribe(session);
    vi.spyOn(stalled, 'write').mockReturnValue(false);
    vi.spyOn(current, 'write').mockReturnValue(true);
    const payload = 'a'.repeat(1024 * 1024);
    for (let index = 0; index < 18; index++) session.publish({ type: 'enter', payload });
    expect(stalled.destroyed).toBe(true);
    expect(stalled.listenerCount('drain')).toBe(0);
    expect(current.destroyed).toBe(false);
    expect(current.write).toHaveBeenCalledTimes(18);
    vi.mocked(current.write).mockReturnValue(false);
    session.publish({ type: 'enter' });
    session.finish('stopped', '已停止');
    session.dispose();
    expect(current.destroyed).toBe(true);
    expect(current.listenerCount('drain')).toBe(0);
  });

  it('在线订阅背压跨过回放窗口时仍可依序读完，包括最终停止状态', () => {
    const session = new ProbeSession('session', 'local');
    const client = StreamRecorder.subscribe(session);
    const write = client.write.bind(client);
    vi.spyOn(client, 'write').mockImplementationOnce((line: string) => {
      write(line);
      return false;
    });
    for (let i = 1; i <= 16002; i++) session.publish({ type: 'enter', callId: String(i) });
    session.finish('stopped', '已停止');
    expect(client.events.map((e) => e.seq)).toEqual([1]);
    expect(client.writableEnded).toBe(false);
    expect(() => StreamRecorder.subscribe(session, 1)).toThrow('历史事件已过期');
    client.emit('drain');
    expect(client.events.length).toBe(16003);
    expect(client.events.every((e, index) => e.seq === index + 1)).toBe(true);
    expect(client.events.at(-2)).toMatchObject({ type: 'enter', callId: '16002' });
    expect(client.events.at(-1)).toMatchObject({ type: 'status', state: 'stopped' });
    expect(client.writableEnded).toBe(true);
  });
});
