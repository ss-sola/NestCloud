import type { LiveEvent, LiveWatch } from '@nest-cloud/sdk';
import type { Response } from 'express';
import { EventEmitter } from 'node:events';
import { vi } from 'vitest';
import type { LiveHubService } from '../../call-graph/live-hub.service';
import type { ProbeEvent, ProbeSession } from '../../call-graph/probe-session';
import type { ControlPlaneSessionRequest } from '../../guards/control-plane-auth.guard';

export const project = 'gateway-service';
export const firstInstance = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
export const secondInstance = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
export const routeId = 'GET /orders/:id';
export const selected = { project, routeId };

export function request(
  id: string,
  instanceId = firstInstance,
  extra: Record<string, unknown> = {},
) {
  return {
    type: 'request',
    requestId: id,
    service: project,
    instanceId,
    routeId,
    traceId: 'trace-' + id,
    method: 'GET',
    path: '/orders/' + id,
    startedAt: Date.now(),
    ...extra,
  };
}

export function browser(owner: string) {
  return { session: { observabilityOwner: owner } } as ControlPlaneSessionRequest;
}

export function createHub() {
  const watches = new Map<
    string,
    {
      rule: LiveWatch;
      emit: (event: LiveEvent) => void;
      lost: (message: string) => void;
      cancel: () => void;
    }
  >();
  const targets = [
    {
      id: project,
      name: '网关',
      instances: [
        { id: firstInstance, name: '网关 1' },
        { id: secondInstance, name: '网关 2' },
      ],
    },
  ];
  const route = {
    id: routeId,
    method: 'GET',
    path: '/orders/:id',
    file: 'OrderController',
    line: 0,
  };
  const graph = {
    roots: ['handler'],
    nodes: [{ id: 'handler', name: 'handler', service: project, file: 'OrderController', line: 0 }],
    edges: [],
    warnings: [],
  };
  const methods = {
    projects: vi.fn(() => targets),
    catalog: vi.fn(() => ({
      routes: [route],
      warnings: [],
    })),
    graph: vi.fn(() => graph),
    watch: vi.fn(
      async (
        rule: LiveWatch,
        emit: (event: LiveEvent) => void,
        lost: (message: string) => void,
      ) => {
        const cancel = vi.fn();
        watches.set(rule.id, { rule, emit, lost, cancel });
        return cancel;
      },
    ),
  };
  return { hub: methods as unknown as LiveHubService, methods, watches };
}

export class StreamRecorder extends EventEmitter {
  events: (ProbeEvent & { seq: number })[] = [];
  destroyed = false;
  writableEnded = false;
  emptyLines = 0;
  set = vi.fn();
  flushHeaders = vi.fn();
  write(line: string) {
    if (line.trim()) this.events.push(JSON.parse(line));
    else this.emptyLines++;
    return true;
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
  end() {
    this.writableEnded = true;
    this.emit('close');
  }
  static subscribe(session: ProbeSession, after = 0) {
    const recorder = new StreamRecorder();
    session.stream(after, recorder as unknown as Response);
    return recorder;
  }
}
