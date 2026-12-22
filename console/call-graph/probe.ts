import { ApiCallGraph, CallGraphHttpError } from './api.js';
import { applyEvents, emptyRecording, type Recording } from './apiCallTrace.js';
import { requestRouteResolver } from './route.js';
import type { AgentEvent, ProjectRoute } from './types.js';

interface Session {
  id: string;
  resolveRoute: ReturnType<typeof requestRouteResolver>;
  cursor: number;
}

const flushDelayMs = 40;
const maxBatch = 2048;

export function message(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 单个页面只有一条订阅；跨项目切换前须先停止所属会话。 */
export class ProbeClient {
  recording: Recording = emptyRecording();
  busy = false;
  error = '';
  streamError = '';
  warning = '';
  historyExpired = false;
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

  reset() {
    if (this.session) return;
    this.recording = emptyRecording();
    this.error = this.streamError = this.warning = '';
    this.historyExpired = false;
  }

  async start(project: string, routes: readonly ProjectRoute[]) {
    if (this.busy || this.session || this.disposed) return;
    this.busy = true;
    this.reset();
    this.update();
    try {
      const { sessionId } = await ApiCallGraph.start(project);
      // 请求发出后若用户切走页面，仍须回收已创建的目标进程。
      if (this.disposed) await ApiCallGraph.stop(sessionId);
      else this.attach(sessionId, routes);
    } catch (cause) {
      this.error = message(cause);
    } finally {
      this.busy = false;
      if (!this.disposed) this.update();
    }
  }

  attach(sessionId: string, routes: readonly ProjectRoute[]) {
    if (this.session || this.disposed) return;
    this.session = { id: sessionId, resolveRoute: requestRouteResolver(routes), cursor: 0 };
    this.connect();
  }

  /** 重连只消费上次已接收序号之后的事件。回放不触发实时返回动效。 */
  connect() {
    const session = this.session;
    if (!session || this.disposed || this.connection || this.historyExpired) return;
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
      this.recording = applyEvents(this.recording, batch);
      this.recording.liveReturns = liveReturns;
      batch = [];
      liveReturns = undefined;
      this.update();
    };
    this.flushPending = flush;
    const receive = (event: AgentEvent, live: boolean) => {
      if (signal.aborted || event.seq <= session.cursor || this.session !== session) return;
      if (event.seq > session.cursor + 1) this.warning = '部分探针事件缺失，调用关系可能不完整。';
      session.cursor = event.seq;
      if (event.type === 'request') {
        const routeId = session.resolveRoute(event);
        if (!routeId) return;
        event = { ...event, routeId };
      }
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
    void ApiCallGraph.events(session.id, session.cursor, signal, receive)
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
        this.streamError = message(cause);
      })
      .finally(() => {
        flush();
        if (this.connection !== controller) return;
        this.connection = undefined;
        this.flushPending = undefined;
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

  private detach() {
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
      await ApiCallGraph.stop(session.id);
      if (this.session === session) {
        // 流比停止接口晚到或已断开时，停止响应也确认了目标进程的退出。
        this.flushPending?.();
        this.recording.status = { type: 'status', seq: session.cursor, state: 'stopped' };
        if (this.streamError) this.warning = '已停止探针，断开期间的事件可能缺失。';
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
    if (session && !this.busy) void ApiCallGraph.stop(session.id).catch(() => undefined);
    this.recording = emptyRecording();
  }
}
