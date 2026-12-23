import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiCallGraph, consumeEvents } from '../../../console/call-graph/api';
import { ProbeClient } from '../../../console/call-graph/probe';
import type { AgentEvent, ProjectRoute } from '../../../console/call-graph/types';

const route: ProjectRoute = { id: 'r', method: 'GET', path: '/v', file: 'routes.ts', line: 1 };
const encoder = new TextEncoder();
const client = () => new ProbeClient(vi.fn());
const options = { project: 'gateway-service', routeId: route.id, mode: 'continuous' as const };
const session = (sessionId: string) => ({ ...options, sessionId, expiresAt: Date.now() + 60000 });
const request: AgentEvent = {
  type: 'request',
  requestId: 'one',
  seq: 2,
  routeId: route.id,
  method: 'GET',
  path: '/v',
  startedAt: 0,
};
const json = (event: AgentEvent) => JSON.stringify(event) + '\n';
function frames(content: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = encoder.encode(content);
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
      controller.close();
    },
  });
}
beforeEach(() => {
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('location', { origin: 'http://localhost' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('拆分的中文和 CRLF 能正确解码，回放与实时以空行分隔，支持没有尾换行的最后一行', async () => {
  const history: AgentEvent = { seq: 1, type: 'warning', message: '正在等待响应' };
  const live: AgentEvent = { seq: 2, type: 'warning', message: '监听已开始' };
  const received = vi.fn();
  await consumeEvents(
    frames(JSON.stringify(history) + '\r\n\r\n' + JSON.stringify(live)),
    new AbortController().signal,
    received,
  );
  expect(received.mock.calls).toEqual([
    [history, false],
    [live, true],
  ]);
});

it('下游取消订阅时清除空闲流，并拒绝无序号或不完整的帧', async () => {
  const cancel = vi.fn(),
    controller = new AbortController();
  const reading = consumeEvents(new ReadableStream({ cancel }), controller.signal, vi.fn());
  controller.abort();
  await reading;
  expect(cancel).toHaveBeenCalledOnce();
  await expect(consumeEvents(frames('{}'), new AbortController().signal, vi.fn())).rejects.toThrow(
    '序号无效',
  );
  await expect(
    consumeEvents(frames('{"seq":2'), new AbortController().signal, vi.fn()),
  ).rejects.toThrow('内容不完整');
});

it('重连从最后一条已接收事件继续，重复响应不覆盖，只有实时成功返回才触发动效', async () => {
  const events = vi.spyOn(ApiCallGraph, 'events');
  const enter: AgentEvent = {
    type: 'enter',
    requestId: 'one',
    seq: 3,
    callId: 'fn',
    parentId: null,
    node: { id: 'fn', name: '方法', file: 'f.ts', line: 1 },
    args: [],
  };
  const leave: AgentEvent = {
    type: 'leave',
    requestId: 'one',
    seq: 4,
    callId: 'fn',
    result: 1,
    state: 'ok',
    durationMs: 2,
  };
  const data =
    json({ type: 'status', state: 'listening', seq: 1 }) +
    json(request) +
    json(enter) +
    json(leave);
  const next =
    json({ ...leave, result: 999 }) +
    '\n' +
    json({ ...enter, seq: 5, callId: 'second' }) +
    json({ ...leave, seq: 6, callId: 'second' });
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(new Response(frames(data)))
      .mockResolvedValueOnce(new Response(frames(next))),
  );
  const probe = client();
  probe.attach(session('session'));
  await vi.waitFor(() => expect(probe.streamError).toContain('已断开'));
  expect(probe.recording.liveReturns).toBeUndefined();
  probe.connect();
  probe.connect();
  await vi.waitFor(() => expect(probe.streamError).toContain('已断开'));
  expect(events.mock.calls.map(([{ after }]) => after)).toEqual([0, 4]);
  expect(probe.recording.requests.get('one')?.calls.get('fn')?.exit?.result).toBe(1);
  expect(probe.recording.liveReturns?.sequences).toEqual(new Set([6]));
  expect(probe.recording.liveReturns?.requestIds).toEqual(new Set(['one']));
  expect(probe.warning).toBe('');
  vi.spyOn(ApiCallGraph, 'stop').mockResolvedValue({ ok: true });
  await probe.stop();
  expect(probe.active).toBe(false);
  expect(probe.recording.status?.state).toBe('stopped');
  expect(probe.warning).toContain('可能缺失');
});

it('历史窗口过期仍能停止监听，服务端已清理的会话结束监听', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ code: 410 }, { status: 410 }))
    .mockResolvedValueOnce(Response.json({ code: 404, message: '会话已过期' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ code: 404, message: '会话已清理' }, { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  const probe = client();
  probe.attach(session('old'));
  await vi.waitFor(() => expect(probe.streamError).toContain('请停止监听'));
  expect(probe.historyExpired).toBe(true);
  expect(probe.active).toBe(true);
  probe.connect();
  expect(fetch).toHaveBeenCalledOnce();
  await probe.stop();
  expect(probe.active).toBe(false);
  expect(probe.recording.status?.message).toContain('会话已过期');
  probe.reset();
  probe.attach(session('missing'));
  await vi.waitFor(() => expect(probe.active).toBe(false));
  expect(probe.recording.status?.message).toBe('会话已清理');
});

it('开启监听未返回时离开页面，回收稍后创建的会话，重复点击不再开启', async () => {
  let resolve!: (result: Awaited<ReturnType<typeof ApiCallGraph.start>>) => void;
  const start = vi.spyOn(ApiCallGraph, 'start').mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const stop = vi.spyOn(ApiCallGraph, 'stop').mockResolvedValue({ ok: true });
  const events = vi.spyOn(ApiCallGraph, 'events');
  const probe = client();
  const starting = probe.start(options);
  await probe.start(options);
  probe.dispose();
  resolve(session('late'));
  await starting;
  expect(start).toHaveBeenCalledOnce();
  expect(events).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledWith('late');
  expect(probe.active).toBe(false);
});

it('临时断线按游标自动续读，已有锁定项继续接收返回，新的请求单独计数', async () => {
  vi.useFakeTimers();
  try {
    const events = vi.spyOn(ApiCallGraph, 'events').mockImplementation(({ after }, receive) => {
      if (after === 0) {
        receive({ type: 'status', state: 'listening', seq: 1 }, false);
        receive(request, false);
      } else {
        receive({ ...request, requestId: 'other', seq: 3 }, true);
        receive(
          { type: 'end', requestId: 'one', seq: 4, status: 200, durationMs: 12, dropped: 0 },
          true,
        );
        receive({ type: 'status', state: 'stopped', seq: 5 }, true);
      }
      return Promise.resolve();
    });
    const probe = client();
    probe.attach(session('watch'));
    await vi.advanceTimersByTimeAsync(0);
    expect(probe.streamError).toContain('已断开');
    probe.select('one');
    await vi.advanceTimersByTimeAsync(1000);
    expect(events.mock.calls.map(([{ after }]) => after)).toEqual([0, 2]);
    expect(probe.selected?.requestId).toBe('one');
    expect(probe.selected?.end?.durationMs).toBe(12);
    expect(probe.unread).toBe(1);
    expect(probe.active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('下一次只接受匹配服务、实例、接口、traceId 和用户的根请求，允许跨服务调用事件', async () => {
  const correct = {
    ...request,
    service: 'gateway-service',
    instanceId: 'app',
    traceId: 'trace',
    userId: '1',
  };
  vi.spyOn(ApiCallGraph, 'events').mockImplementation((_, receive) => {
    let seq = 0;
    for (const mismatch of [
      { routeId: 'another' },
      { userId: '2' },
      { traceId: 'other' },
      { instanceId: 'backup' },
      { service: 'other' },
    ]) {
      receive({ ...correct, ...mismatch, requestId: 'wrong-' + seq, seq: ++seq }, true);
    }
    receive({ ...correct, seq: ++seq }, true);
    receive({ ...correct, seq: ++seq, requestId: 'next' }, true);
    receive(
      {
        type: 'enter',
        seq: ++seq,
        requestId: 'one',
        callId: 'first',
        node: { id: 'name', name: 'child', service: 'system-service', file: 'child.ts', line: 1 },
        args: [],
        parentId: null,
      },
      true,
    );
    receive({ type: 'status', state: 'stopped', seq: ++seq }, true);
    return Promise.resolve();
  });
  const probe = client();
  probe.attach({
    ...session('next'),
    mode: 'next',
    instanceId: 'app',
    traceId: 'trace',
    userId: '1',
  });
  await vi.waitFor(() => expect(probe.active).toBe(false));
  expect(probe.recording.requestCount).toBe(1);
  expect(probe.selected?.requestId).toBe('one');
  expect(probe.selected?.calls.get('first')?.node.service).toBe('system-service');
  expect(probe.unread).toBe(0);
});
