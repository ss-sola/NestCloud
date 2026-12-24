import {
  LIVE_WIRE,
  PROCESS_METRICS_LIMITS,
  type LiveIdentity,
  type LiveWatch,
  type LiveCatalog,
  type LiveEvent,
  type ProcessMetricsAddress,
} from '@nest-cloud/sdk';
import type { Server, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';

export interface LivePeer {
  identity: LiveIdentity;
  local?: boolean;
  catalog: LiveCatalog;
  monitorAddress?: ProcessMetricsAddress;
  arm(rule: LiveWatch, key: string): Promise<void>;
  disarm(id: string): void;
  close(): void;
}

type Receiver = (id: string, event: LiveEvent) => void;
type Attach = (peer: LivePeer) => {
  emit: Receiver;
  metrics?: (value: unknown) => void;
  detach: () => void;
};
interface LiveTransportOptions {
  attach: Attach;
  accepts: (identity: LiveIdentity) => Promise<boolean>;
  monitorIntervalMs?: number;
  callGraphEnabled: boolean;
}

type PendingAck = { done: (ok: boolean) => void; timer: NodeJS.Timeout };
const idPattern = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const maxPeers = 128;

function validIdentity(item: LiveIdentity | undefined): item is LiveIdentity {
  return (
    !!item &&
    typeof item.service === 'string' &&
    LIVE_WIRE.serviceName.test(item.service) &&
    (item.proxy === undefined || typeof item.proxy === 'boolean') &&
    (item.registryId === undefined ||
      (typeof item.registryId === 'string' && /^\P{Cc}{1,512}$/u.test(item.registryId))) &&
    (item.leaseId === undefined ||
      (item.registryId !== undefined &&
        typeof item.leaseId === 'string' &&
        /^\P{Cc}{1,128}$/u.test(item.leaseId))) &&
    typeof item.instanceId === 'string' &&
    idPattern.test(item.instanceId) &&
    typeof item.name === 'string' &&
    /^\P{Cc}{1,200}$/u.test(item.name)
  );
}

function validCatalog(catalog: LiveCatalog | undefined) {
  if (
    !catalog ||
    !Array.isArray(catalog.routes) ||
    !Array.isArray(catalog.warnings) ||
    !catalog.graphs ||
    typeof catalog.graphs !== 'object' ||
    Array.isArray(catalog.graphs)
  )
    return false;
  return (
    catalog.warnings.every((w) => typeof w === 'string') &&
    catalog.routes.every((route) => {
      if (
        !route ||
        typeof route.id !== 'string' ||
        !route.id ||
        route.id.length > 2048 ||
        !Object.hasOwn(catalog.graphs, route.id) ||
        typeof route.method !== 'string' ||
        typeof route.path !== 'string' ||
        typeof route.file !== 'string' ||
        !Number.isSafeInteger(route.line)
      )
        return false;
      const graph = catalog.graphs[route.id];
      return (
        graph &&
        Array.isArray(graph.nodes) &&
        Array.isArray(graph.edges) &&
        Array.isArray(graph.roots) &&
        Array.isArray(graph.warnings) &&
        graph.nodes.every(
          (n) =>
            n &&
            typeof n.id === 'string' &&
            typeof n.name === 'string' &&
            typeof n.file === 'string',
        ) &&
        graph.edges.every((e) => e && typeof e.from === 'string' && typeof e.to === 'string') &&
        graph.roots.every((r) => typeof r === 'string') &&
        graph.warnings.every((w) => typeof w === 'string')
      );
    })
  );
}

/** 仅支持预定义的监听消息。控制台登录 Cookie 不能用来注册服务，通道不接受浏览器来源。 */
export class LiveTransport {
  private readonly wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: LIVE_WIRE.maxPayloadBytes,
  });
  private readonly upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (req.url?.split('?', 1)[0] !== LIVE_WIRE.path) {
      if (this.http.listenerCount('upgrade') === 1) socket.destroy();
      return;
    }
    if (
      req.url !== LIVE_WIRE.path ||
      req.headers.origin ||
      req.headers.cookie ||
      this.wss.clients.size >= maxPeers
    ) {
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.connect(ws));
  };

  constructor(
    private readonly http: Server,
    private readonly options: LiveTransportOptions,
  ) {
    this.http.on('upgrade', this.upgrade);
  }

  close() {
    this.http.off('upgrade', this.upgrade);
    for (const socket of this.wss.clients) socket.terminate();
    this.wss.close();
  }

  private connect(socket: WebSocket) {
    let checking = false;
    const pending = new Map<string, PendingAck>();
    const handshake = setTimeout(() => socket.terminate(), LIVE_WIRE.handshakeMs);
    handshake.unref();
    let identity: LiveIdentity | undefined;
    let connection: ReturnType<Attach> | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let lastPong = Date.now();
    const send = (message: object) => {
      if (
        socket.readyState !== WebSocket.OPEN ||
        socket.bufferedAmount > LIVE_WIRE.maxBufferedBytes
      ) {
        socket.terminate();
        return false;
      }
      socket.send(JSON.stringify(message), (err) => {
        if (err) socket.terminate();
      });
      return true;
    };
    const settle = (id: string, ok: boolean) => {
      const ack = pending.get(id);
      if (!ack) return;
      pending.delete(id);
      clearTimeout(ack.timer);
      ack.done(ok);
    };
    socket.on('error', () => socket.terminate());
    socket.once('close', () => {
      clearTimeout(handshake);
      clearInterval(heartbeat);
      for (const id of pending.keys()) settle(id, false);
      connection?.detach();
    });
    socket.on('message', async (raw, binary) => {
      if (
        checking ||
        binary ||
        !Buffer.isBuffer(raw) ||
        (!identity && raw.length > 4096) ||
        (connection && raw.length > LIVE_WIRE.maxFrameBytes)
      ) {
        socket.terminate();
        return;
      }
      try {
        const frame = JSON.parse(raw.toString());
        if (!identity) {
          if (
            frame.type !== 'hello' ||
            frame.version !== LIVE_WIRE.version ||
            !validIdentity(frame.identity)
          )
            return socket.terminate();
          const candidate: LiveIdentity = frame.identity;
          checking = true;
          if (!(await this.options.accepts(candidate)) || socket.readyState !== WebSocket.OPEN)
            return socket.terminate();
          checking = false;
          identity = candidate;
          send({
            type: 'ready',
            version: LIVE_WIRE.version,
            monitorIntervalMs: this.options.monitorIntervalMs,
            callGraphEnabled: this.options.callGraphEnabled,
          });
          return;
        }
        if (!connection) {
          if (frame.type !== 'catalog' || !validCatalog(frame.catalog)) return socket.terminate();
          clearTimeout(handshake);
          connection = this.options.attach({
            identity,
            catalog: this.options.callGraphEnabled
              ? frame.catalog
              : { routes: [], graphs: {}, warnings: [] },
            monitorAddress: frame.monitorAddress,
            arm: (rule, key) =>
              new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => settle(rule.id, false), LIVE_WIRE.ackMs);
                timer.unref();
                pending.set(rule.id, {
                  timer,
                  done: (ok) => (ok ? resolve() : reject(new Error('监听实例未就绪'))),
                });
                if (!send({ type: 'watch', rule, key })) settle(rule.id, false);
              }),
            disarm: (id) => {
              settle(id, false);
              send({ type: 'stop', id });
            },
            close: () => socket.terminate(),
          });
          heartbeat = setInterval(() => {
            if (Date.now() - lastPong > LIVE_WIRE.heartbeatMs * 3) socket.terminate();
            else send({ type: 'ping' });
          }, LIVE_WIRE.heartbeatMs);
          heartbeat.unref();
          return;
        }
        if (frame.type === 'pong') {
          lastPong = Date.now();
          return;
        }
        // 不依赖调用图会话 ID，指标只能归属当前连接。
        if (frame.type === 'metrics') {
          if (raw.length <= PROCESS_METRICS_LIMITS.maxFrameBytes)
            connection.metrics?.(frame.metrics);
          return;
        }
        if (typeof frame.id !== 'string' || !idPattern.test(frame.id)) return socket.terminate();
        if (frame.type === 'watching' || frame.type === 'declined')
          settle(frame.id, frame.type === 'watching');
        else if (frame.type === 'event' && frame.event && typeof frame.event.type === 'string')
          connection.emit(frame.id, frame.event);
        else socket.terminate();
      } catch {
        socket.terminate();
      }
    });
  }
}
