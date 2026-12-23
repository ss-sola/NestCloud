import { ProjectException } from '@nest-cloud/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveRouting } from '../../call-graph/live-routing';
import { LiveSessionService } from '../../call-graph/live-session.service';
import { CALL_GRAPH_LIMITS, DEFAULT_PROBE_LIMITS } from '../../constants/probe-limits.constants';
import {
  createHub,
  firstInstance,
  project,
  request,
  routeId,
  secondInstance,
  selected,
  StreamRecorder,
} from './fixture';

describe('原进程实时监听', () => {
  let setup: ReturnType<typeof createHub>;
  let sessions: LiveSessionService;
  const owner = 'first-browser';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('CallGraphMaxCallsPerRequest', undefined);
    vi.stubEnv('CallGraphMaxSnapshotValuesPerCall', undefined);
    vi.stubEnv('CallGraphSessionTimeoutMs', undefined);
    setup = createHub();
    sessions = new LiveSessionService(setup.hub);
  });
  afterEach(() => {
    sessions.onModuleDestroy();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  function subscribe(sessionId: string, after = 0) {
    return StreamRecorder.subscribe(sessions.owned(owner, sessionId), after);
  }

  it('默认 next 只接收首个命中实例，HTTP 结束后停止，继续保留完整回放', async () => {
    const { sessionId, mode, expiresAt } = await sessions.start(owner, selected);
    expect(mode).toBe('next');
    expect(expiresAt).toBe(Date.now() + 300000);
    expect(sessions.activeSession(owner)).toMatchObject({
      ...selected,
      sessionId,
      mode,
      expiresAt,
    });
    const { rule, emit, cancel } = setup.watches.get(sessionId)!;
    expect(rule).toMatchObject({
      id: sessionId,
      captureLevel: 'timing',
      service: project,
      routeId,
      mode,
      expiresAt,
      ...DEFAULT_PROBE_LIMITS,
    });
    const live = subscribe(sessionId);
    emit({ type: 'enter', requestId: 'a' });
    emit(
      request('a', firstInstance, {
        parameters: { body: 'secret-body' },
        requestHeaders: { x: 'secret-header' },
      }),
    );
    emit(request('a'));
    emit(request('b', secondInstance));
    emit({ type: 'requestParams', requestId: 'a', parameters: { path: { id: 'a' } } });
    emit({ type: 'enter', requestId: 'b', callId: '1' });
    emit({ type: 'end', requestId: 'b' });
    expect(cancel).not.toHaveBeenCalled();
    emit({
      type: 'enter',
      requestId: 'a',
      callId: '1',
      args: ['secret-args'],
      startedAt: Date.now(),
      node: { service: 'system-service' },
    });
    emit({
      type: 'leave',
      requestId: 'a',
      callId: '1',
      state: 'ok',
      result: 'secret-result',
      durationMs: 2,
    });
    emit({
      type: 'end',
      requestId: 'a',
      status: 200,
      responseBody: 'secret-value',
      responseHeaders: { x: 'secret-header' },
    });
    emit(request('c'));
    expect(live.events.map((e) => e.state ?? e.type)).toEqual([
      'starting',
      'listening',
      'request',
      'enter',
      'ok',
      'end',
      'stopped',
    ]);
    expect(JSON.stringify(live.events)).not.toContain('secret-');
    expect(live.events[4]).toMatchObject({ durationMs: 2 });
    expect(live.events[3]).toMatchObject({
      startedAt: Date.now(),
      node: { service: 'system-service' },
    });
    expect(live.writableEnded).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(sessions.activeSession(owner)).toBeUndefined();
    expect(subscribe(sessionId, 2).events).toEqual(live.events.slice(2));
    expect(sessions.stop(owner, sessionId)).toEqual({ ok: true });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('入参回放只提供请求快照与方法入参，忽略未申请的响应字段', async () => {
    const { sessionId } = await sessions.start(owner, { ...selected, captureLevel: 'inputs' });
    const { emit } = setup.watches.get(sessionId)!;
    emit(request('a'));
    emit({ type: 'requestParams', requestId: 'a', parameters: { body: { page: 1 } } });
    emit({ type: 'enter', requestId: 'a', callId: 'method', args: [23] });
    emit({
      type: 'leave',
      requestId: 'a',
      callId: 'method',
      durationMs: 3,
      state: 'ok',
      result: 'private-response',
    });
    emit({ type: 'end', requestId: 'a', status: 200, responseBody: 'private-response' });
    const { events } = subscribe(sessionId);
    expect(events.find((e) => e.type === 'requestParams')?.parameters).toEqual({
      body: { page: 1 },
    });
    expect(events.find((e) => e.type === 'enter')?.args).toEqual([23]);
    expect(JSON.stringify(events)).not.toContain('private-response');
  });

  async function routedSession(mode: 'next' | 'continuous' = 'next') {
    let router!: LiveRouting;
    setup.methods.watch.mockImplementationOnce(async (rule, emit) => {
      router = new LiveRouting(rule, emit);
      return vi.fn(() => router.dispose());
    });
    const { sessionId } = await sessions.start(owner, { ...selected, mode });
    const first = { service: project, instanceId: firstInstance, name: 'gateway-a' };
    const second = { ...first, instanceId: secondInstance, name: 'gateway-b' };
    return { router, sessionId, first, second, live: subscribe(sessionId) };
  }

  it('真实路由先收到下游事件时按根请求归档，多个实例命中仅回放首条链路', async () => {
    const { router, sessionId, first, second, live } = await routedSession();
    const downstream = {
      service: 'system-service',
      instanceId: 'cccccccc-cccc-4ccc-accc-cccccccccccc',
      name: 'system',
    };
    router.receive(downstream, {
      type: 'enter',
      requestId: 'a',
      callId: 'child',
      parentId: 'parent',
      node: { id: 'load', name: 'load', service: 'ignored' },
    });
    expect(live.events).toHaveLength(2);
    router.receive(first, request('a', secondInstance, { service: 'ignored' }));
    router.receive(second, request('b', secondInstance));
    router.receive(second, { type: 'end', requestId: 'b', status: 200 });
    router.receive(first, { type: 'end', requestId: 'a', status: 200, durationMs: 19, dropped: 0 });
    router.receive(downstream, {
      type: 'leave',
      requestId: 'a',
      callId: 'child',
      state: 'ok',
      durationMs: 4,
    });
    expect(live.events[2]).toMatchObject({
      type: 'request',
      service: project,
      instanceId: firstInstance,
      requestId: 'a',
    });
    expect(live.events[3]).toMatchObject({ type: 'enter', node: { service: 'system-service' } });
    expect(live.writableEnded).toBe(false);
    vi.advanceTimersByTime(250);
    expect(live.events.map((e) => e.type)).toEqual([
      'status',
      'status',
      'request',
      'enter',
      'leave',
      'end',
      'status',
    ]);
    expect(live.events.at(-2)).toMatchObject({ requestId: 'a', durationMs: 19 });
    expect(live.writableEnded).toBe(true);
    expect(subscribe(sessionId, 3).events).toEqual(live.events.slice(3));
  });

  it('单次监听的实例中断时保留未完成事件并明确提示采集不完整', async () => {
    const { router, sessionId, first, live } = await routedSession();
    router.receive(first, request('interrupted'));
    router.dropInstance(firstInstance);
    expect(live.events.at(-2)).toEqual({
      seq: 4,
      type: 'end',
      requestId: 'interrupted',
      aborted: true,
      incomplete: true,
    });
    expect(live.events.at(-1)).toMatchObject({
      state: 'error',
      message: expect.stringContaining('不完整'),
    });
    expect(live.writableEnded).toBe(true);
    expect(subscribe(sessionId).events).toEqual(live.events);
    expect(sessions.activeSession(owner)).toBeUndefined();
  });

  it('实例离线区分未完成的请求与已收到真实结束事件的请求，重排计时器不会重复结束', async () => {
    const { router, sessionId, first, second, live } = await routedSession('continuous');
    router.receive(first, request('interrupted'));
    router.receive(second, request('completed', secondInstance));
    router.receive(second, {
      type: 'end',
      requestId: 'completed',
      status: 204,
      durationMs: 7.5,
      dropped: 0,
    });
    router.dropInstance(firstInstance);
    router.dropInstance(secondInstance);
    const ends = live.events.filter((event) => event.type === 'end');
    expect(ends).toEqual([
      { seq: 5, type: 'end', requestId: 'interrupted', aborted: true, incomplete: true },
      { seq: 6, type: 'end', requestId: 'completed', status: 204, durationMs: 7.5, dropped: 0 },
    ]);
    vi.advanceTimersByTime(1000);
    expect(live.events.filter((event) => event.type === 'end')).toEqual(ends);
    sessions.stop(owner, sessionId);
    expect(subscribe(sessionId, 4).events.slice(0, 2)).toEqual(ends);
  });

  it('服务、路由、实例、用户与链路条件联合匹配，未命中的请求不会占用 next 名额', async () => {
    vi.stubEnv('CallGraphMaxCallsPerRequest', '7');
    vi.stubEnv('CallGraphMaxSnapshotValuesPerCall', '0');
    const filters = { instanceId: secondInstance, traceId: 'matching', userId: 'alice' };
    const { sessionId } = await sessions.start(owner, { ...selected, ...filters });
    const { rule, emit } = setup.watches.get(sessionId)!;
    expect(rule).toMatchObject({ ...filters, maxCallsPerRequest: 7, maxSnapshotValuesPerCall: 0 });
    expect(sessions.activeSession(owner)).toMatchObject(filters);
    const live = subscribe(sessionId);
    for (const mismatch of [
      { service: 'config-service' },
      { routeId: 'POST /orders' },
      { instanceId: firstInstance },
      { traceId: 'another' },
      { userId: 'bob' },
      { userId: undefined },
    ]) {
      emit(request('ignored', secondInstance, { ...filters, ...mismatch }));
    }
    emit({ type: 'end', requestId: 'ignored' });
    expect(live.events).toHaveLength(2);
    emit(request('selected', secondInstance, filters));
    emit({ type: 'end', requestId: 'selected', aborted: true, status: 499 });
    expect(live.events[2]).toMatchObject({ ...filters, requestId: 'selected' });
    expect(live.events[3]).toMatchObject({ aborted: true });
    expect(live.writableEnded).toBe(true);
  });

  it('连续监听可以并发接收多实例，断开读流不会停止，重连只回放剩余事件', async () => {
    const { sessionId } = await sessions.start(owner, { ...selected, mode: 'continuous' });
    const { emit, cancel } = setup.watches.get(sessionId)!;
    const reader = subscribe(sessionId);
    emit(request('a'));
    emit(request('b', secondInstance));
    emit({ type: 'enter', requestId: 'a', callId: '1' });
    reader.end();
    emit({ type: 'enter', requestId: 'b', callId: '1' });
    emit({ type: 'leave', requestId: 'b', callId: '1', state: 'error' });
    emit({ type: 'end', requestId: 'b' });
    emit({ type: 'leave', requestId: 'a', callId: '1', state: 'ok' });
    emit({ type: 'end', requestId: 'a' });
    emit({ type: 'leave', requestId: 'a', callId: 'orphan' });
    emit({ type: 'status', state: 'stopped' });
    expect(cancel).not.toHaveBeenCalled();
    const resumed = subscribe(sessionId, reader.events.at(-1)!.seq);
    expect(resumed.events.map((e) => [e.type, e.requestId])).toEqual([
      ['enter', 'b'],
      ['leave', 'b'],
      ['end', 'b'],
      ['leave', 'a'],
      ['end', 'a'],
    ]);
    emit(request('c'));
    expect(sessions.activeSession(owner)?.mode).toBe('continuous');
    sessions.stop(owner, sessionId);
    expect(resumed.events.at(-2)?.requestId).toBe('c');
    expect(resumed.events.at(-1)?.state).toBe('stopped');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('不同控制台并行监听相同接口，不能读取或停止他人会话，重开后旧 ID 不影响新会话', async () => {
    const [first, second] = await Promise.all([
      sessions.start(owner, selected),
      sessions.start('other', selected),
    ]);
    expect(first.sessionId).not.toBe(second.sessionId);
    await expect(sessions.start(owner, selected)).rejects.toMatchObject({ status: 409 });
    expect(() => sessions.owned('other', first.sessionId)).toThrow('不存在');
    expect(() => sessions.stop(owner, second.sessionId)).toThrow('不存在');
    const live = subscribe(first.sessionId);
    const another = StreamRecorder.subscribe(sessions.owned('other', second.sessionId));
    setup.watches.get(first.sessionId)!.emit(request('a'));
    expect(another.events).toHaveLength(2);
    sessions.stop(owner, first.sessionId);
    expect(() => sessions.owned('other', first.sessionId)).toThrow('不存在');
    const next = await sessions.start(owner, selected);
    sessions.stop(owner, first.sessionId);
    setup.watches.get(first.sessionId)!.lost('旧监听已关闭');
    expect(sessions.activeSession(owner)?.sessionId).toBe(next.sessionId);
    expect(sessions.activeSession('other')?.sessionId).toBe(second.sessionId);
    expect(subscribe(first.sessionId).events).toEqual(live.events);
    expect(another.writableEnded).toBe(false);
  });

  it('实例确认前已完成的真实请求仍可回放，后到的取消函数恰好执行一次', async () => {
    const cancel = vi.fn();
    setup.methods.watch.mockImplementationOnce(async (_rule, emit) => {
      emit(request('fast'));
      emit({ type: 'end', requestId: 'fast' });
      return cancel;
    });
    const { sessionId } = await sessions.start(owner, selected);
    expect(cancel).toHaveBeenCalledOnce();
    expect(subscribe(sessionId).events.map((e) => e.state ?? e.type)).toEqual([
      'starting',
      'listening',
      'request',
      'end',
      'stopped',
    ]);
    expect(sessions.activeSession(owner)).toBeUndefined();
  });

  it('在全部实例确认前已结束的请求不会因后续确认失败而被丢弃', async () => {
    setup.methods.watch.mockImplementationOnce(async (_rule, emit) => {
      emit(request('early'));
      emit({ type: 'end', requestId: 'early' });
      throw new Error('late acknowledgement failure');
    });
    const { sessionId } = await sessions.start(owner, selected);
    const events = subscribe(sessionId).events;
    expect(events.at(-2)).toMatchObject({ type: 'end', requestId: 'early' });
    expect(events.at(-1)).toMatchObject({ type: 'status', state: 'stopped' });
    expect(sessions.activeSession(owner)).toBeUndefined();
  });

  it('等待确认时立即占用本会话，停止或重开后迟到的确认不能覆盖新监听', async () => {
    const cancel = vi.fn();
    let acknowledge!: () => void;
    setup.methods.watch.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      return cancel;
    });
    const starting = sessions.start(owner, selected);
    await expect(sessions.start(owner, selected)).rejects.toMatchObject({ status: 409 });
    const previous = sessions.activeSession(owner)!;
    sessions.stop(owner, previous.sessionId);
    const next = await sessions.start(owner, selected);
    acknowledge();
    await starting;
    expect(cancel).toHaveBeenCalledOnce();
    expect(sessions.activeSession(owner)?.sessionId).toBe(next.sessionId);
    expect(subscribe(previous.sessionId).events.map((e) => e.state)).toEqual([
      'starting',
      'stopped',
    ]);
  });

  it('目标全部离线或监听授权失败会释放会话，保留终态且允许重试', async () => {
    await expect(sessions.start(owner, { ...selected, routeId: 'missing' })).rejects.toMatchObject({
      status: 404,
    });
    expect(setup.methods.watch).not.toHaveBeenCalled();
    setup.methods.watch.mockRejectedValueOnce(new ProjectException('实例不可用', 503));
    await expect(sessions.start(owner, selected)).rejects.toThrow('实例不可用');
    setup.methods.watch.mockRejectedValueOnce(new Error('internal-details'));
    await expect(sessions.start(owner, selected)).rejects.toThrow('服务暂时无法开始监听');
    expect(sessions.activeSession(owner)).toBeUndefined();
    const { sessionId } = await sessions.start(owner, selected);
    const { lost, emit, cancel } = setup.watches.get(sessionId)!;
    lost('服务已全部离线');
    lost('重复离线');
    emit(request('late'));
    expect(cancel).toHaveBeenCalledOnce();
    expect(subscribe(sessionId).events.at(-1)).toMatchObject({
      state: 'error',
      message: '服务已全部离线',
    });
    expect(sessions.activeSession(owner)).toBeUndefined();
  });

  it('会话按配置自动停止，回放到期清理，服务关闭释放所有新增监听和定时器', async () => {
    vi.stubEnv('CallGraphSessionTimeoutMs', '1500');
    const { sessionId, expiresAt } = await sessions.start(owner, selected);
    expect(expiresAt).toBe(Date.now() + 1500);
    const reader = subscribe(sessionId);
    vi.advanceTimersByTime(1499);
    expect(reader.writableEnded).toBe(false);
    vi.advanceTimersByTime(1);
    expect(reader.events.at(-1)).toMatchObject({ state: 'stopped', message: '已到达监听时限' });
    expect(setup.watches.get(sessionId)?.cancel).toHaveBeenCalledOnce();
    expect(subscribe(sessionId).events).toEqual(reader.events);
    vi.advanceTimersByTime(CALL_GRAPH_LIMITS.replayTtlMs);
    expect(() => sessions.owned(owner, sessionId)).toThrow('已过期');
    const a = await sessions.start(owner, selected);
    const b = await sessions.start('other', selected);
    const latest = subscribe(a.sessionId);
    sessions.onModuleDestroy();
    expect(latest.writableEnded).toBe(true);
    expect(setup.watches.get(a.sessionId)?.cancel).toHaveBeenCalledOnce();
    expect(setup.watches.get(b.sessionId)?.cancel).toHaveBeenCalledOnce();
    await expect(sessions.start(owner, selected)).rejects.toMatchObject({ status: 503 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('高频停止重开时按结束顺序回收最早的历史，活动监听不受影响', async () => {
    const active = await sessions.start('other', selected);
    const closed: string[] = [];
    for (let i = 0; i <= CALL_GRAPH_LIMITS.archivedSessions; i++) {
      const { sessionId } = await sessions.start(owner, selected);
      closed.push(sessionId);
      sessions.stop(owner, sessionId);
    }
    expect(() => sessions.owned(owner, closed[0])).toThrow('已过期');
    expect(subscribe(closed[1]).events.at(-1)?.state).toBe('stopped');
    expect(sessions.activeSession('other')?.sessionId).toBe(active.sessionId);
  });
});
