import type { LiveEvent, LiveIdentity, LiveWatch } from '@nest-cloud/sdk';

const maxEarlyEvents = 256;
const maxEarlyBytes = 1024 * 1024;
const maxConcurrent = 256;
const reorderMs = 200;
const earlyLifetimeMs = 3000;
type Root = { instanceId: string; timer?: NodeJS.Timeout; end?: LiveEvent };
type Early = { events: LiveEvent[]; bytes: number; timer: NodeJS.Timeout };

/** 不同实例的传输顺序可能相反。只有经目标实例确认的根请求可写入当前会话。 */
export class LiveRouting {
  private winner?: string;
  private readonly roots = new Map<string, Root>();
  private readonly early = new Map<string, Early>();
  private earlyCount = 0;
  private earlyBytes = 0;
  private closed = false;
  private saturated = false;
  constructor(
    private readonly rule: LiveWatch,
    private readonly emit: (event: LiveEvent) => void,
    private readonly local = false,
  ) {}

  receive(identity: LiveIdentity, event: LiveEvent) {
    const { rule } = this;
    if (this.closed || Date.now() >= rule.expiresAt) return;
    const id = event.requestId;
    if (typeof id !== 'string' || !id || id.length > 128 || (this.winner && this.winner !== id))
      return;
    if (event.type === 'request') {
      if (
        this.roots.has(id) ||
        rule.service !== identity.service ||
        event.routeId !== rule.routeId ||
        (rule.instanceId && rule.instanceId !== identity.instanceId) ||
        (rule.traceId && rule.traceId !== event.traceId) ||
        (rule.userId && rule.userId !== event.userId) ||
        typeof event.path !== 'string' ||
        typeof event.method !== 'string' ||
        !Number.isFinite(event.startedAt)
      )
        return;
      if (this.roots.size >= maxConcurrent) {
        if (!this.saturated)
          this.emit({ type: 'warning', message: '并发监听达到上限，已跳过部分请求。' });
        this.saturated = true;
        return;
      }
      this.saturated = false;
      if (rule.mode === 'next') this.winner = id;
      this.roots.set(id, { instanceId: identity.instanceId });
      this.emit({ ...event, service: identity.service, instanceId: identity.instanceId });
      const queued = this.take(id);
      if (queued) for (const early of queued.events) this.emit(early);
      return;
    }
    const root = this.roots.get(id);
    if (event.type === 'enter' || event.type === 'leave') {
      if (typeof event.callId !== 'string' || !event.callId) return;
      if (event.type === 'enter') {
        const node = event.node as Record<string, unknown> | undefined;
        if (typeof node?.id !== 'string' || typeof node.name !== 'string') return;
        event = { ...event, node: { ...node, service: identity.service } };
      } else if (!Number.isFinite(event.durationMs)) return;
      if (root) this.emit(event);
      else if (identity.service !== rule.service) this.defer(id, event);
      return;
    }
    if (!root || root.instanceId !== identity.instanceId) return;
    if (event.type === 'requestParams' || event.type === 'warning') {
      this.emit(event);
    } else if (event.type === 'end' && !root.timer) {
      const finish = () => {
        if (!this.roots.delete(id)) return;
        this.emit(event);
      };
      // 网关与 RPC 的下游事件通过另一条连接到达。仅延后结束标记，其余事件即时转发。
      if (this.local) finish();
      else {
        root.end = event;
        root.timer = setTimeout(finish, reorderMs);
        root.timer.unref();
      }
    }
  }

  private defer(id: string, event: LiveEvent) {
    if (this.earlyCount >= maxEarlyEvents) return;
    const size = Buffer.byteLength(JSON.stringify(event));
    if (this.earlyBytes + size > maxEarlyBytes) return;
    let group = this.early.get(id);
    if (!group) {
      const timer = setTimeout(() => this.take(id), earlyLifetimeMs);
      timer.unref();
      group = { events: [], bytes: 0, timer };
      this.early.set(id, group);
    }
    group.events.push(event);
    group.bytes += size;
    this.earlyCount++;
    this.earlyBytes += size;
  }
  private take(id: string) {
    const group = this.early.get(id);
    if (group) {
      clearTimeout(group.timer);
      this.early.delete(id);
      this.earlyCount -= group.events.length;
      this.earlyBytes -= group.bytes;
    }
    return group;
  }

  dropInstance(instanceId: string) {
    for (const [requestId, root] of this.roots) {
      if (root.instanceId !== instanceId) continue;
      clearTimeout(root.timer);
      this.roots.delete(requestId);
      this.emit(root.end ?? { type: 'end', requestId, aborted: true, incomplete: true });
    }
  }
  dispose() {
    this.closed = true;
    for (const root of this.roots.values()) clearTimeout(root.timer);
    for (const id of this.early.keys()) this.take(id);
    this.roots.clear();
  }
}
