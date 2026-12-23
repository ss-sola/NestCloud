import { type LiveEvent, ProjectException } from '@nest-cloud/sdk';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';

import { CALL_GRAPH_LIMITS } from '../constants/probe-limits.constants';
export type ProbeEvent = LiveEvent;
type StreamEntry = { seq: number; line: string; size: number; offset: number; next?: StreamEntry };
type Subscriber = {
  response: Response;
  cursor: StreamEntry;
  replayThrough: number;
  live: boolean;
  blocked: boolean;
};

/** 新订阅从有界历史中回放，已连接的订阅保留其尚未送达的事件。 */
export class ProbeSession {
  readonly id = randomUUID();
  private readonly clients = new Set<Subscriber>();
  private readonly history = new Map<number, StreamEntry>();
  private tail: StreamEntry = { seq: 0, line: '', size: 0, offset: 0 };
  private firstSeq = 1;
  private bytes = 0;
  closed = false;
  get replayBytes() {
    return this.bytes;
  }
  constructor(
    readonly owner: string,
    readonly project: string,
  ) {}

  publish(event: ProbeEvent) {
    if (this.closed) return;
    const seq = this.tail.seq + 1;
    const line = JSON.stringify({ ...event, seq }) + '\n';
    const size = Buffer.byteLength(line);
    const entry = { seq, line, size, offset: this.tail.offset + size };
    this.tail.next = entry;
    this.tail = entry;
    this.history.set(seq, entry);
    this.bytes += size;
    while (
      this.history.size > 1 &&
      (this.bytes > CALL_GRAPH_LIMITS.replayBytes ||
        this.history.size > CALL_GRAPH_LIMITS.replayEvents)
    ) {
      this.bytes -= this.history.get(this.firstSeq)!.size;
      this.history.delete(this.firstSeq++);
    }
    for (const client of this.clients) this.flush(client);
  }

  /** write(false) 已接收当前行。drain 后沿游标继续，多个浏览器共享一份历史事件。 */
  private flush(client: Subscriber) {
    const res = client.response;
    if (res.destroyed || res.writableEnded) return;
    // 已连接的读取游标仍然引用待发送记录，淘汰回放记录本身无法释放这部分内存。
    if (
      client.blocked &&
      this.tail.offset - client.cursor.offset > CALL_GRAPH_LIMITS.maxSubscriberBacklogBytes
    ) {
      res.destroy();
      return;
    }
    while (!client.blocked) {
      if (!client.live && client.cursor.seq === client.replayThrough && !this.closed) {
        client.live = true;
        client.blocked = !res.write('\n');
        continue;
      }
      const entry = client.cursor.next;
      if (!entry) break;
      client.cursor = entry;
      client.blocked = !res.write(entry.line);
    }
    if (this.closed && client.cursor === this.tail) res.end();
  }

  stream(after: number, res: Response) {
    if (after < this.firstSeq - 1)
      throw new ProjectException('历史事件已过期，请重新开始监听', 410);
    if (after > this.tail.seq) throw new ProjectException('事件游标无效', 400);
    if (this.clients.size >= CALL_GRAPH_LIMITS.streams)
      throw new ProjectException('会话连接数达到上限', 429);
    res.set({
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const client = {
      response: res,
      cursor:
        after === this.tail.seq
          ? this.tail
          : (this.history.get(after) ?? {
              seq: after,
              line: '',
              size: 0,
              offset: this.tail.offset - this.bytes,
              next: this.history.get(after + 1),
            }),
      replayThrough: this.tail.seq,
      live: false,
      blocked: false,
    };
    this.clients.add(client);
    const drain = () => {
      client.blocked = false;
      this.flush(client);
    };
    res.on('drain', drain);
    const heartbeat = setInterval(() => {
      if (client.live && !client.blocked && !res.writableEnded && !res.destroyed)
        client.blocked = !res.write('\n');
    }, CALL_GRAPH_LIMITS.heartbeatMs);
    heartbeat.unref();
    const cleanup = () => {
      clearInterval(heartbeat);
      res.off('drain', drain);
      res.off('close', cleanup);
      res.off('finish', cleanup);
      this.clients.delete(client);
    };
    res.once('close', cleanup);
    res.once('finish', cleanup);
    this.flush(client);
  }

  /** 回放期限结束、容量不足或服务关闭时释放仍在等待的连接。 */
  dispose() {
    for (const { response } of this.clients) {
      if (!response.destroyed && !response.writableEnded) response.destroy();
    }
    this.history.clear();
    this.bytes = 0;
    this.tail = { seq: this.tail.seq, line: '', size: 0, offset: 0 };
  }

  finish(state: 'stopped' | 'error', message: string) {
    if (this.closed) return;
    this.publish({ type: 'status', state, message });
    this.closed = true;
    for (const client of this.clients) this.flush(client);
  }
}
