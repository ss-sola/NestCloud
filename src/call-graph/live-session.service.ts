import {
  getConfig,
  LIVE_WIRE,
  type LiveEvent,
  type LiveWatch,
  ProjectException,
} from '@nest-cloud/sdk';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ConfigServiceKeys } from '../config-keys';
import {
  CALL_GRAPH_LIMITS,
  DEFAULT_PROBE_LIMITS,
  LIVE_REQUEST_EVENTS,
} from '../constants/probe-limits.constants';
import type { StartForm } from './forms';
import { LiveHubService } from './live-hub.service';
import { ProbeSession } from './probe-session';

interface Listener {
  rule: LiveWatch;
  stream: ProbeSession;
  requests: Set<string>;
  listening: boolean;
  timeout: NodeJS.Timeout;
  cancel?: () => void;
}

/** 活动监听按控制台会话归属，结束后只保留可重放的事件，不保留订阅和请求集合。 */
@Injectable()
export class LiveSessionService implements OnModuleDestroy {
  private readonly active = new Map<string, Listener>();
  private readonly archived = new Map<string, { stream: ProbeSession; timeout: NodeJS.Timeout }>();
  private archivedBytes = 0;
  private destroyed = false;

  constructor(private readonly hub: LiveHubService) {}

  private settings(rule: LiveWatch) {
    const { id, mode, expiresAt, captureLevel, sampleRate, maxRequestsPerSecond } = rule;
    return {
      sessionId: id,
      mode,
      expiresAt,
      captureLevel,
      ...(mode === 'continuous' && { sampleRate, maxRequestsPerSecond }),
    };
  }

  activeSession(owner: string) {
    const listener = this.active.get(owner);
    if (!listener) return;
    const { service, routeId, instanceId, traceId, userId } = listener.rule;
    return {
      ...this.settings(listener.rule),
      project: service,
      routeId,
      instanceId,
      traceId,
      userId,
    };
  }

  async start(owner: string, form: StartForm) {
    if (this.destroyed) throw new ProjectException('服务正在关闭', 503);
    if (this.active.has(owner)) throw new ProjectException('当前会话已有监听，请先停止', 409);
    const catalog = this.hub.catalog(form.project, form.instanceId);
    if (!catalog.routes.some((route) => route.id === form.routeId))
      throw new ProjectException('该服务实例未提供所选接口，请刷新接口清单', 404);
    const stream = new ProbeSession(owner, form.project);
    const duration = getConfig(
      ConfigServiceKeys.CallGraphSessionTimeoutMs,
      CALL_GRAPH_LIMITS.sessionTimeoutMs,
    );
    // 显式构造 SDK 规则，控制台不能自行指定服务地址、会话 ID、过期时间或采集预算。
    const rule: LiveWatch = {
      id: stream.id,
      service: form.project,
      routeId: form.routeId,
      instanceId: form.instanceId ?? undefined,
      mode: form.mode ?? 'next',
      captureLevel: form.captureLevel ?? 'timing',
      ...(form.mode === 'continuous' && {
        sampleRate: form.sampleRate ?? LIVE_WIRE.maxSampleRate,
        maxRequestsPerSecond: form.maxRequestsPerSecond ?? 0,
      }),
      expiresAt: Date.now() + duration,
      traceId: form.traceId?.toLowerCase(),
      userId: form.userId ?? undefined,
      maxCallsPerRequest: getConfig(
        ConfigServiceKeys.CallGraphMaxCallsPerRequest,
        DEFAULT_PROBE_LIMITS.maxCallsPerRequest,
      ),
      maxSnapshotValuesPerCall: getConfig(
        ConfigServiceKeys.CallGraphMaxSnapshotValuesPerCall,
        DEFAULT_PROBE_LIMITS.maxSnapshotValuesPerCall,
      ),
    };
    const listener: Listener = {
      stream,
      rule,
      requests: new Set(),
      listening: false,
      timeout: setTimeout(() => this.finish(listener, 'stopped', '已到达监听时限'), duration),
    };
    listener.timeout.unref();
    // 在等待实例确认之前占用当前浏览器会话，另一位用户仍可监听同一接口。
    this.active.set(owner, listener);
    stream.publish({ type: 'status', state: 'starting' });
    try {
      const cancel = await this.hub.watch(
        rule,
        (event) => this.receive(listener, event),
        (message) => this.finish(listener, 'error', message),
      );
      if (stream.closed) cancel();
      else {
        listener.cancel = cancel;
        this.listening(listener);
      }
    } catch (error) {
      this.finish(listener, 'error', '服务暂时无法开始监听');
      // 实例确认之前，可能已经收到并完成首个请求。仍然返回 ID 供控制台读取事件。
      if (!listener.listening) {
        if (error instanceof ProjectException) throw error;
        throw new ProjectException('服务暂时无法开始监听', 503);
      }
    }
    return this.settings(rule);
  }

  owned(owner: string, sessionId: string) {
    const current = this.active.get(owner)?.stream;
    const stream = current?.id === sessionId ? current : this.archived.get(sessionId)?.stream;
    if (!stream || stream.owner !== owner)
      throw new ProjectException('监听会话不存在或已过期', 404);
    return stream;
  }

  stop(owner: string, sessionId: string) {
    const stream = this.owned(owner, sessionId);
    const listener = this.active.get(owner);
    if (listener?.stream === stream) this.finish(listener, 'stopped', '监听已停止');
    return { ok: true };
  }

  private listening(listener: Listener) {
    if (listener.listening) return;
    listener.listening = true;
    listener.stream.publish({ type: 'status', state: 'listening' });
  }

  private receive(listener: Listener, event: LiveEvent) {
    const { stream, requests, rule } = listener;
    if (stream.closed) return;
    if (Date.now() >= rule.expiresAt) {
      this.finish(listener, 'stopped', '已到达监听时限');
      return;
    }
    const id = event.requestId;
    if (event.type === 'warning' && typeof event.message === 'string') {
      if (id === undefined || (typeof id === 'string' && requests.has(id)))
        stream.publish({ type: 'warning', message: event.message });
      return;
    }
    if (typeof id !== 'string' || !id) return;
    if (event.type === 'request') {
      // 以根请求锁定一次性监听，避免多个实例同时命中时混入第二条链路。
      if (
        requests.has(id) ||
        (rule.mode === 'next' && requests.size > 0) ||
        event.service !== rule.service ||
        event.routeId !== rule.routeId ||
        (rule.instanceId && rule.instanceId !== event.instanceId) ||
        (rule.traceId && rule.traceId !== event.traceId) ||
        (rule.userId && rule.userId !== event.userId)
      )
        return;
      requests.add(id);
      this.listening(listener);
    } else {
      // 下游方法可能来自不同的服务，仅按本次监听已经接受的根请求归档。
      if (!requests.has(id) || !LIVE_REQUEST_EVENTS.has(event.type)) return;
    }
    // 事件在写入内存回放和发送给浏览器前再次按本会话的采集范围筛选。
    const visible = this.visibleEvent(rule, event);
    if (visible) stream.publish(visible);
    if (event.type === 'end') {
      requests.delete(id);
      if (rule.mode === 'next') {
        if (event.incomplete === true)
          this.finish(listener, 'error', '目标连接中断，本次请求采集不完整');
        else this.finish(listener, 'stopped', '已捕获一次请求');
      }
    }
  }

  private visibleEvent(rule: LiveWatch, event: LiveEvent): LiveEvent | undefined {
    const { type, requestId, callId, startedAt, durationMs, state, parameters } = event;
    const captureLevel = rule.captureLevel ?? 'timing';
    const inputs = captureLevel === 'inputs' || captureLevel === 'full';
    if (type === 'request') {
      const { routeId, method, path, service, instanceId, traceId, userId, requestHeaders } = event;
      return {
        type,
        requestId,
        startedAt,
        routeId,
        method,
        path,
        service,
        instanceId,
        traceId,
        userId,
        captureLevel,
        ...(inputs && { requestHeaders, parameters }),
      };
    }
    if (type === 'requestParams') return inputs ? { type, requestId, parameters } : undefined;
    if (type === 'enter') {
      const { node, parentId, args } = event;
      return { type, requestId, callId, startedAt, node, parentId, ...(inputs && { args }) };
    }
    if (type === 'leave') {
      return {
        type,
        requestId,
        callId,
        durationMs,
        state,
        ...(inputs && parameters !== undefined && { parameters }),
        ...(captureLevel === 'full' && { result: event.result }),
      };
    }
    if (type === 'end') {
      const { status, aborted, incomplete, dropped, responseHeaders, responseBody } = event;
      return {
        type,
        requestId,
        durationMs,
        status,
        aborted,
        incomplete,
        dropped,
        ...(inputs && { parameters }),
        ...(captureLevel === 'full' && { responseHeaders, responseBody }),
      };
    }
  }

  private finish(listener: Listener, state: 'stopped' | 'error', message: string) {
    const { stream } = listener;
    if (stream.closed) return;
    clearTimeout(listener.timeout);
    stream.finish(state, message);
    this.active.delete(stream.owner);
    listener.requests.clear();
    if (this.destroyed) stream.dispose();
    else this.archive(stream);
    listener.cancel?.();
  }

  private archive(stream: ProbeSession) {
    const timeout = setTimeout(() => this.evict(stream.id), CALL_GRAPH_LIMITS.replayTtlMs);
    timeout.unref();
    this.archived.set(stream.id, { stream, timeout });
    this.archivedBytes += stream.replayBytes;
    while (
      this.archived.size > 1 &&
      (this.archived.size > CALL_GRAPH_LIMITS.archivedSessions ||
        this.archivedBytes > CALL_GRAPH_LIMITS.archivedBytes)
    ) {
      this.evict(this.archived.keys().next().value!);
    }
  }

  private evict(id: string) {
    const record = this.archived.get(id);
    if (!record) return;
    this.archived.delete(id);
    clearTimeout(record.timeout);
    this.archivedBytes -= record.stream.replayBytes;
    record.stream.dispose();
  }

  onModuleDestroy() {
    this.destroyed = true;
    for (const listener of this.active.values()) this.finish(listener, 'stopped', '服务已关闭');
    for (const id of this.archived.keys()) this.evict(id);
  }
}
