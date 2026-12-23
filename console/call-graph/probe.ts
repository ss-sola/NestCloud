import { ApiCallGraph, CallGraphHttpError } from './api.js';
import { applyEvents, emptyRecording, type Recording } from './apiCallTrace.js';
import type { ActiveSession, AgentEvent, CaptureMode, ListenOptions } from './types.js';

interface Session extends ActiveSession {
  cursor: number;
  captured?: string;
}

const flushDelayMs = 40;
const maxBatch = 2048;
const retryDelays = [1000, 2500, 5000];

export function message(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 每次监听只有一个接口。HTTP 请求和方法事件按 requestId、callId 两级隔离。 */
export class ProbeClient {
  recording: Recording = emptyRecording();
  busy = false;
  error = '';
  streamError = '';
  warning = '';
  historyExpired = false;
  mode: CaptureMode = 'next';
  private pinnedId?: string;
  private seen = 0;
  private retryTimer?: number;
  private attempts = 0;
  private session?: Session;
  private connection?: AbortController;
  private disposed = false;
  private flushPending?: () => void;
  private update: () => void;

  constructor(update: () => void) {
    this.update = update;
  }

  get active() {
    return Boolean(this.session);
  }

  get expiresAt() {
    return this.session?.expiresAt;
  }
  get following() {
    return this.mode === 'continuous' && !this.pinnedId;
  }
  get selected() {
    const id = this.pinnedId ?? this.recording.latestRequestId;
    return id ? this.recording.requests.get(id) : undefined;
  }
  get unread() {
    return this.pinnedId ? Math.max(0, this.recording.requestCount - this.seen) : 0;
  }

  select(requestId: string) {
    if (!this.recording.requests.has(requestId)) return;
    this.pinnedId = requestId;
    this.seen = this.recording.requestCount;
  }

  follow() {
    if (this.mode === 'continuous') this.pinnedId = undefined;
  }

  reset() {
    if (this.session) return;
    this.recording = emptyRecording();
    this.mode = 'next';
    this.seen = 0;
    this.attempts = 0;
    this.pinnedId = undefined;
    this.error = this.streamError = this.warning = '';
    this.historyExpired = false;
  }

  async start(options: ListenOptions) {
    if (this.busy || this.session || this.disposed) return;
    this.busy = true;
    this.error = '';
    this.update();
    try {
      const session = await ApiCallGraph.start(options);
      // 离开页面时仍可能有未返回的开启请求，此时只结束监听，业务进程继续运行。
      if (this.disposed) await ApiCallGraph.stop(session.sessionId);
      else {
        this.attach({ ...options, ...session });
        return true;
      }
    } catch (cause) {
      this.error = message(cause);
    } finally {
      this.busy = false;
      if (!this.disposed) this.update();
    }
  }

  attach(options: ActiveSession) {
    if (this.session || this.disposed) return;
    this.reset();
    this.mode = options.mode;
    this.session = { ...options, cursor: 0 };
    this.connect();
  }

  /** 重连只消费上次已接收序号之后的事件。回放不触发实时返回动效。 */
  connect() {
    const session = this.session;
    if (!session || this.disposed || this.connection || this.historyExpired) return;
    this.clearRetry();
    const controller = new AbortController();
    const { signal } = controller;
    this.connection = controller;
    this.streamError = '';
    this.update();

    let batch: AgentEvent[] = [];
    let liveReturns:
      | { sequences: Set<number>; receivedAt: number; requestIds: Set<string> }
      | undefined;
    let timer: number | undefined;
    const flush = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      if (!batch.length || this.disposed || this.session !== session) return;
      this.recording = applyEvents(this.recording, batch, this.pinnedId);
      if (session.mode === 'next' && session.captured && !this.pinnedId)
        this.select(session.captured);
      this.recording.liveReturns = liveReturns;
      batch = [];
      liveReturns = undefined;
      this.update();
    };
    this.flushPending = flush;
    const receive = (event: AgentEvent, live: boolean) => {
      if (signal.aborted || event.seq <= session.cursor || this.session !== session) return;
      if (event.seq > session.cursor + 1) this.warning = '部分监听事件缺失，调用关系可能不完整。';
      session.cursor = event.seq;
      this.attempts = 0;
      if (event.type === 'request') {
        // 只在根请求上匹配监听条件。下游方法可以来自另一服务或实例。
        if (
          event.routeId !== session.routeId ||
          (event.service && event.service !== session.project) ||
          (session.instanceId && session.instanceId !== event.instanceId) ||
          (session.traceId && event.traceId !== session.traceId) ||
          (session.userId && event.userId !== session.userId)
        )
          return;
        // 详情使用采集时的选项。停止后调整下一次监听不改变已显示的记录。
        event = { ...event, captureLevel: session.captureLevel ?? 'timing' };
        if (session.mode === 'next') session.captured ??= event.requestId;
      }
      if (session.captured && 'requestId' in event && event.requestId !== session.captured) return;
      batch.push(event);
      if (live && event.type === 'leave' && event.state === 'ok') {
        liveReturns ??= { sequences: new Set(), receivedAt: 0, requestIds: new Set() };
        liveReturns.sequences.add(event.seq);
        liveReturns.requestIds.add(event.requestId);
        liveReturns.receivedAt = performance.now();
      }
      if (event.type === 'status' && (event.state === 'stopped' || event.state === 'error')) {
        flush();
        this.detach();
        this.update();
      } else if (batch.length >= maxBatch) flush();
      else timer ??= window.setTimeout(flush, flushDelayMs);
    };
    let transient = true;
    void ApiCallGraph.events(
      { sessionId: session.sessionId, after: session.cursor, signal },
      receive,
    )
      .then(() => {
        if (!signal.aborted) this.streamError = '实时连接已断开，可从上次收到的事件继续。';
      })
      .catch((cause: unknown) => {
        if (signal.aborted || this.session !== session) return;
        if (cause instanceof CallGraphHttpError && cause.status === 404) {
          this.expire(session, cause.message);
          return;
        }
        this.historyExpired = cause instanceof CallGraphHttpError && cause.status === 410;
        transient = !(cause instanceof CallGraphHttpError) || cause.status >= 500;
        this.streamError = message(cause);
      })
      .finally(() => {
        flush();
        if (this.connection !== controller) return;
        this.connection = undefined;
        this.flushPending = undefined;
        if (transient && this.streamError && !this.disposed && this.attempts < retryDelays.length) {
          this.retryTimer = window.setTimeout(() => this.connect(), retryDelays[this.attempts++]);
        }
        if (!this.disposed) this.update();
      });
  }

  private expire(session: Session, reason: string) {
    this.detach();
    this.recording.status = {
      type: 'status',
      seq: session.cursor,
      state: 'error',
      message: reason,
    };
    if (!this.disposed) this.update();
  }

  private clearRetry() {
    if (this.retryTimer !== undefined) window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private detach() {
    this.clearRetry();
    this.flushPending?.();
    this.flushPending = undefined;
    this.connection?.abort();
    this.connection = undefined;
    this.session = undefined;
    this.streamError = '';
  }

  async stop() {
    const session = this.session;
    if (!session || this.busy || this.disposed) return;
    this.busy = true;
    this.error = '';
    this.update();
    try {
      await ApiCallGraph.stop(session.sessionId);
      if (this.session === session) {
        // 断线时不能依赖最终状态帧，停止接口确认后再释放本地会话。
        this.flushPending?.();
        this.recording.status = { type: 'status', seq: session.cursor, state: 'stopped' };
        if (this.streamError) this.warning = '已停止监听，断开期间的事件可能缺失。';
        this.detach();
      }
    } catch (cause) {
      if (this.session === session) {
        if (cause instanceof CallGraphHttpError && cause.status === 404)
          this.expire(session, cause.message);
        else this.error = message(cause);
      }
    } finally {
      this.busy = false;
      if (!this.disposed) this.update();
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const session = this.session;
    this.detach();
    if (session && !this.busy) void ApiCallGraph.stop(session.sessionId).catch(() => undefined);
    this.recording = emptyRecording();
  }
}
