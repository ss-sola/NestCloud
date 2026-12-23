import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProbeSession } from '../../call-graph/probe-session';
import { CALL_GRAPH_LIMITS } from '../../constants/probe-limits.constants';
import { StreamRecorder } from './fixture';

afterEach(() => vi.useRealTimers());

describe('实时调用图事件流', () => {
  it('实时订阅发送空行与心跳，关闭连接后释放定时器', () => {
    vi.useFakeTimers();
    const session = new ProbeSession('owner', 'local');
    session.publish({ type: 'status', state: 'listening' });
    const client = StreamRecorder.subscribe(session);
    expect(client.emptyLines).toBe(1);
    expect(client.set).toHaveBeenCalledWith(
      expect.objectContaining({
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      }),
    );
    vi.advanceTimersByTime(CALL_GRAPH_LIMITS.heartbeatMs);
    expect(client.emptyLines).toBe(2);
    client.end();
    expect(vi.getTimerCount()).toBe(0);
    session.finish('stopped', '已结束');
    const replay = StreamRecorder.subscribe(session, 1);
    expect(replay.emptyLines).toBe(0);
    expect(replay.writableEnded).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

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

  it('按 UTF-8 字节数淘汰大事件，最早可用游标仍能回放且不重复事件', () => {
    const session = new ProbeSession('owner', 'local');
    const sample = '文'.repeat(Math.floor(CALL_GRAPH_LIMITS.replayBytes / 6));
    session.publish({ type: 'enter', callId: 'one', sample });
    session.publish({ type: 'enter', callId: 'two', sample });
    expect(session.replayBytes).toBeLessThan(CALL_GRAPH_LIMITS.replayBytes);
    expect(() => StreamRecorder.subscribe(session, 0)).toThrow('历史事件已过期');
    const available = StreamRecorder.subscribe(session, 1);
    expect(available.events.map((e) => e.seq)).toEqual([2]);
    session.finish('stopped', '已结束');
    expect(available.events.map((e) => e.seq)).toEqual([2, 3]);
    session.dispose();
    expect(session.replayBytes).toBe(0);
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
