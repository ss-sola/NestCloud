import type { LiveCatalog, LiveWatch } from '@nest-cloud/sdk';
import { expect, it, vi } from 'vitest';
import { LiveHubService } from '../../call-graph/live-hub.service';
import { LiveSessionService } from '../../call-graph/live-session.service';
import type { LivePeer } from '../../call-graph/live-transport';
import {
  firstInstance,
  secondInstance,
  project,
  selected,
  request,
  routeId,
  StreamRecorder,
} from './fixture';

/** 只在实例传输边界替代网络。目录、监听分发、跨服务归属、回放和清理均走实际实现。 */
it('两个用户并发监听真实 Hub，按服务实例分发、断线与恢复，用户之间不会混入对方事件', async () => {
  const hub = new LiveHubService();
  const sessions = new LiveSessionService(hub);
  const route = {
    id: routeId,
    method: 'GET',
    path: '/orders/:id',
    file: 'OrderController',
    line: 0,
  };
  const catalog: LiveCatalog = {
    routes: [route],
    warnings: [],
    graphs: {
      [routeId]: {
        roots: ['handler'],
        nodes: [{ id: 'handler', name: 'handler', service: project, file: route.file, line: 0 }],
        edges: [],
        warnings: [],
      },
    },
  };
  function attach(service: string, instanceId: string) {
    const peer: LivePeer = {
      identity: { service, instanceId, name: instanceId },
      catalog: service === project ? catalog : { routes: [], warnings: [], graphs: {} },
      arm: vi.fn(async (_rule: LiveWatch) => undefined),
      disarm: vi.fn(),
      close: vi.fn(),
    };
    return { peer, ...hub.attach(peer) };
  }
  try {
    const first = attach(project, firstInstance);
    const second = attach(project, secondInstance);
    const downstream = attach('system-service', 'cccccccc-cccc-4ccc-accc-cccccccccccc');
    expect(() => attach('system-service', firstInstance)).toThrow('实例标识已用于其他服务');
    expect(hub.catalog(project).routes).toEqual([route]);
    expect(hub.projects().find((item) => item.id === project)?.supportsUserFilter).toBe(false);
    expect(hub.projects().find((item) => item.id === 'system-service')?.supportsUserFilter).toBe(
      true,
    );
    await expect(sessions.start('unsupported', { ...selected, userId: '42' })).rejects.toThrow(
      '不读取业务登录态',
    );
    expect(hub.projects().find((p) => p.id === project)?.instances).toHaveLength(2);
    const [a, b] = await Promise.all([
      sessions.start('a', { ...selected, mode: 'continuous' }),
      sessions.start('b', { ...selected, instanceId: secondInstance }),
    ]);
    expect(first.peer.arm).toHaveBeenCalledTimes(1);
    expect(second.peer.arm).toHaveBeenCalledTimes(2);
    expect(downstream.peer.arm).toHaveBeenCalledTimes(2);
    const aStream = StreamRecorder.subscribe(sessions.owned('a', a.sessionId));
    const bStream = StreamRecorder.subscribe(sessions.owned('b', b.sessionId));
    first.emit(b.sessionId, request('unauthorized'));
    first.emit(a.sessionId, request('request-a'));
    second.emit(b.sessionId, request('request-b', secondInstance));
    downstream.emit(a.sessionId, {
      type: 'enter',
      requestId: 'request-a',
      callId: 'service-call',
      parentId: null,
      node: { id: 'select', name: 'select' },
    });
    expect(aStream.events.at(-1)).toMatchObject({ node: { service: 'system-service' } });
    expect(bStream.events.filter((e) => e.type === 'request').map((e) => e.requestId)).toEqual([
      'request-b',
    ]);
    first.detach();
    expect(aStream.events.at(-1)).toMatchObject({
      requestId: 'request-a',
      type: 'end',
      incomplete: true,
    });
    expect(aStream.writableEnded).toBe(false);
    expect(bStream.writableEnded).toBe(false);

    const returned = attach(project, firstInstance);
    expect(returned.peer.arm).toHaveBeenCalledTimes(1);
    returned.emit(a.sessionId, request('request-a2'));
    second.emit(b.sessionId, {
      type: 'end',
      requestId: 'request-b',
      status: 200,
      durationMs: 7,
      dropped: 0,
    });
    second.detach();
    expect(bStream.events.at(-2)).toMatchObject({
      requestId: 'request-b',
      status: 200,
      durationMs: 7,
    });
    expect(bStream.events.at(-1)).toMatchObject({ type: 'status', state: 'stopped' });
    expect(aStream.events.at(-1)).toMatchObject({ type: 'request', requestId: 'request-a2' });
    returned.detach();
    expect(aStream.events.at(-1)).toMatchObject({ type: 'status', state: 'error' });
    expect(sessions.activeSession('a')).toBeUndefined();
    expect(sessions.activeSession('b')).toBeUndefined();
    expect(StreamRecorder.subscribe(sessions.owned('b', b.sessionId), 2).events).toEqual(
      bStream.events.slice(2),
    );
    expect(() => sessions.owned('a', b.sessionId)).toThrow('不存在');
    expect(downstream.peer.disarm).toHaveBeenCalledWith(a.sessionId);
    expect(downstream.peer.disarm).toHaveBeenCalledWith(b.sessionId);
  } finally {
    hub.onModuleDestroy();
    sessions.onModuleDestroy();
  }
});
