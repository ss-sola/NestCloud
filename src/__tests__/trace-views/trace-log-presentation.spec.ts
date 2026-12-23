import { describe, expect, it } from 'vitest';
import type { TraceLogEntry } from '../../../console/trace-log/api';
import {
  buildTraceCallTree,
  buildTraceCallView,
  formatTraceRequest,
  buildUniqueTraceCallGraph,
  layoutTraceCallTree,
  listUncollectedTargets,
  numberTraceCalls,
  orderTraceLogEntries,
  parseLog,
  summarizeTraceLog,
  TRACE_NODE_SIZE,
  traceCallStatus,
  traceNodeKind,
} from '../../../console/trace-log/views/traceLogPresentation';

const log = (fields: object, context: string, spanId = 'abcd') => {
  const { service, instance, ...data } = fields as { service?: string; instance?: string };
  return JSON.stringify({
    schemaVersion: 1,
    traceId: 'a'.repeat(32),
    spanId,
    context,
    targetService: service,
    targetInstance: instance,
    ...data,
  });
};

const span = (n: number) => n.toString(16).padStart(16, '0');

it('异常父子循环在成环处断开，其余关联仍然可用', () => {
  const entries = [2, 3, 1, 1].map((parent, index) =>
    row('service', String(index), index + 1, 'ServiceRequestLog', { parentSpanId: span(parent) }),
  );
  const roots = buildTraceCallTree(entries);
  expect(roots).toHaveLength(1);
  expect(roots[0].id).toBe(span(3));
  expect(roots[0].missingParent).toBe(true);
  expect(roots[0].children[0].children[0].children[0].id).toBe(span(4));
  expect(numberTraceCalls(roots).size).toBe(4);
});

it('大链路按原顺序完成 HTTP、方法和跨服务布局，无递归深度限制', () => {
  const size = 6000;
  const entries = Array.from({ length: size }, (_, i) =>
    row('service', String(i), i + 1, 'ServiceRequestLog', {
      parentSpanId: i ? span(i) : undefined,
    }),
  );
  const roots = buildTraceCallTree(entries);
  const numbers = numberTraceCalls(roots);
  for (const grouped of [false, true]) {
    const { nodes, edges, groups } = layoutTraceCallTree(roots, { numbers, grouped });
    expect(nodes).toHaveLength(size);
    expect(edges).toHaveLength(size - 1);
    expect(nodes.at(-1)?.node.id).toBe(span(size));
    expect(groups).toHaveLength(grouped ? size : 0);
  }
  const methods = entries.map((entry, i) =>
    i === 0
      ? entry
      : row('service', String(i), i + 1, 'TraceMethod', {
          kind: 'method',
          name: 'Handler.step' + i,
          parentSpanId: span(i),
        }),
  );
  const graph = buildUniqueTraceCallGraph(
    buildTraceCallView(buildTraceCallTree(methods), new Set()),
  );
  expect(graph.groups).toHaveLength(1);
  expect(graph.nodes).toHaveLength(size);
  expect(graph.steps.at(-1)?.number).toBe(size);
});

it('builds a WZJ HTTP to method edge and preserves business failure on HTTP 200', () => {
  const traceId = 'a'.repeat(32);
  const root = row('wzj-api', 'http', 1, '', {});
  root.message = JSON.stringify({
    schemaVersion: 1,
    traceId,
    spanId: span(1),
    kind: 'http',
    method: 'GET',
    name: '/api/items',
    status: 200,
    outcome: 'failed',
    durationMs: 15,
  });
  const child = row('wzj-api', 'method', 2, '', {});
  child.message = JSON.stringify({
    schemaVersion: 1,
    traceId,
    spanId: span(2),
    parentSpanId: span(1),
    kind: 'method',
    name: 'ItemService.read',
    outcome: 'succeeded',
    durationMs: 3,
  });

  const tree = buildTraceCallTree([child, root]);
  expect(tree).toHaveLength(1);
  expect(tree[0].children.map(({ id }) => id)).toEqual([span(2)]);
  expect(formatTraceRequest(tree[0].row.parsed.fields)).toBe('GET /api/items');
  expect(traceCallStatus(tree[0].row.parsed, root.level)).toBe('failed');
  expect(tree[0].children[0].row.parsed.methodName).toBe('ItemService.read');
});

function row(
  service: string,
  entryId: string,
  spanId: number,
  context: string,
  fields: object,
): TraceLogEntry {
  return {
    entryId,
    service,
    instance: service,
    instanceAddress: null,
    level: 'INFO',
    timestampNs: '1795269821009000000',
    message: log(fields, context, span(spanId)),
  };
}

it('connects BullMQ enqueue, Worker attempts, method and downstream RPC by their recorded spans', () => {
  const start = 1795269822000;
  const job = { kind: 'queue', name: 'indexAttachment', queue: 'attachments', jobId: 'job-7' };
  const enqueue = row('api', 'enqueue', 2, 'BullMQTrace', {
    ...job,
    phase: 'enqueue',
    parentSpanId: span(1),
    startedAtMs: start + 1,
    durationMs: 3,
    outcome: 'succeeded',
  });
  const first = row('worker-service', 'worker-1', 3, 'BullMQTrace', {
    ...job,
    phase: 'process',
    attempt: 1,
    parentSpanId: span(2),
    startedAtMs: start + 70,
    durationMs: 20,
    outcome: 'failed',
  });
  const second = row('worker-service', 'worker-2', 4, 'BullMQTrace', {
    ...job,
    phase: 'process',
    attempt: 2,
    parentSpanId: span(2),
    startedAtMs: start + 100,
    durationMs: 32,
    outcome: 'succeeded',
  });
  const entries = [
    row('api', 'request', 1, 'ServiceRequestLog', {
      method: 'POST',
      path: '/start',
      startedAtMs: start,
    }),
    enqueue,
    // The completion log is ranked ahead of ordinary logs from the same Worker span.
    row('worker-service', 'worker-log', 3, 'WorkerService', { message: 'start' }),
    first,
    second,
    row('worker-service', 'method', 5, 'TraceMethod', {
      kind: 'method',
      name: 'FileIndex.run',
      parentSpanId: span(4),
      startedAtMs: start + 101,
    }),
    row('worker-service', 'rpc', 6, 'RemoteClientBase', {
      spanId: span(6),
      parentSpanId: span(5),
      traceMethodRpc: true,
      service: 'file-api',
      method: 'GET',
      path: '/file',
      startedAtMs: start + 102,
    }),
    row('file-api', 'file-http', 7, 'ServiceRequestLog', {
      parentSpanId: span(6),
      method: 'GET',
      path: '/file',
      startedAtMs: start + 103,
    }),
  ];
  const roots = buildTraceCallTree(entries);
  expect(roots[0].children[0].children.map(({ id }) => id)).toEqual([span(3), span(4)]);
  expect(roots[0].children[0].children[0].row.entry).toBe(first);
  const graph = buildUniqueTraceCallGraph(buildTraceCallView(roots, new Set()));
  expect(graph.nodes.map(({ node }) => traceNodeKind(node))).toEqual([
    'service',
    'enqueue',
    'worker',
    'method',
    'rpc',
    'service',
  ]);
  expect(graph.callsByNode.get(span(3))?.map(({ row }) => row.parsed.queueEvent?.attempt)).toEqual([
    1, 2,
  ]);
  expect(
    graph.steps
      .filter(({ visualId }) => visualId === span(3))
      .map(({ node }) => traceCallStatus(node.row.parsed, 'INFO')),
  ).toEqual(['failed', 'succeeded']);
  expect(graph.edges.map(({ parentId, targetId }) => [parentId, targetId])).toEqual(
    expect.arrayContaining([
      [span(1), span(2)],
      [span(2), span(3)],
      [span(3), span(5)],
      [span(5), span(6)],
      [span(6), span(7)],
    ]),
  );
  expect(graph.edges.find(({ targetId }) => targetId === span(3))).toMatchObject({
    kind: 'between',
    failed: true,
  });
  expect(graph.groups.map(({ label }) => label)).toContain('worker-service · Worker');
  expect(
    graph.steps
      .filter(({ node }) => node.row.parsed.queueEvent)
      .map(({ node }) => node.row.hasStartTime),
  ).toEqual([true, true, true]);
});

it('keeps independent jobs and unverified worker attempts separate', () => {
  const job = { kind: 'queue', name: 'indexAttachment', queue: 'attachments', jobId: 'job-7' };
  const entries = [
    row('api', 'enqueue-a', 1, 'BullMQTrace', { ...job, phase: 'enqueue' }),
    row('api', 'enqueue-b', 2, 'BullMQTrace', { ...job, phase: 'enqueue' }),
    row('api', 'enqueue-failed', 3, 'BullMQTrace', {
      ...job,
      phase: 'enqueue',
      jobId: '',
      outcome: 'failed',
    }),
    row('worker-service', 'worker-a', 4, 'BullMQTrace', {
      ...job,
      phase: 'process',
      parentSpanId: span(1),
      attempt: 1,
    }),
    row('worker-service', 'worker-b', 5, 'BullMQTrace', {
      ...job,
      phase: 'process',
      parentSpanId: span(2),
      attempt: 1,
    }),
    row('worker-service', 'worker-unknown', 6, 'BullMQTrace', {
      ...job,
      phase: 'process',
      parentSpanId: span(99),
      attempt: 1,
    }),
    row('worker-service', 'worker-other-job', 7, 'BullMQTrace', {
      ...job,
      jobId: 'job-8',
      phase: 'process',
      parentSpanId: span(1),
      attempt: 1,
    }),
    row('worker-service', 'worker-no-attempt', 8, 'BullMQTrace', {
      ...job,
      phase: 'process',
      parentSpanId: span(1),
    }),
  ];
  const roots = buildTraceCallTree(entries);
  const graph = buildUniqueTraceCallGraph(buildTraceCallView(roots, new Set()));
  expect(graph.nodes).toHaveLength(entries.length);
  const failedEnqueue = graph.nodes.find(({ node }) => node.id === span(3))!.node;
  expect(traceNodeKind(failedEnqueue)).toBe('enqueue');
  expect(failedEnqueue.row.parsed.queueEvent?.jobId).toBeUndefined();
  expect(traceCallStatus(failedEnqueue.row.parsed, 'INFO')).toBe('failed');
  const unlinked = roots.find(({ id }) => id === span(6))!;
  expect(traceNodeKind(unlinked)).toBe('worker');
  expect(unlinked.missingParent).toBe(true);
});

describe('trace log presentation', () => {
  it.each([true, false])(
    'puts ingress ahead of downstream completion (start timestamps: %s)',
    (withStart) => {
      const base = { entryId: 'row', instanceAddress: null, level: 'INFO' };
      const downstream = {
        ...base,
        service: 'system-service',
        instance: 'system-3200',
        timestampNs: '1795269821000000000',
        message: log(withStart ? { startedAtMs: 1795269821002 } : {}, 'SystemRequestLog'),
      };
      const gateway = {
        ...base,
        service: 'gateway-service',
        instance: 'gateway-3100',
        timestampNs: '1795269821000000001',
        message: log(withStart ? { startedAtMs: 1795269821001 } : {}, 'GatewayProxyService'),
      };
      const rows = orderTraceLogEntries([downstream, gateway]);
      expect(rows.map(({ entry }) => entry.service)).toEqual(['gateway-service', 'system-service']);
      expect(rows[0].timestampNs).toBe(withStart ? '1795269821001000000' : gateway.timestampNs);
      expect(rows[0].hasStartTime).toBe(withStart);
    },
  );

  it('summarizes successful HTTP logs and removes detail lines and query strings', () => {
    const line = log(
      { method: 'GET', path: '/api/system/auth/current?filter=x', status: 200, durationMs: 12 },
      'SystemRequestLog',
    );
    expect(summarizeTraceLog(line)).toBe('GET /api/system/auth/current · HTTP 200 · 12 ms');
  });

  it('keeps arbitrary JSON logs readable when HTTP and span fields have other types', () => {
    const fields = { method: 'internal', path: ['not', 'http'], spanId: 1234567890123456 };
    const message = log(fields, 'RemoteClientBase');
    expect(formatTraceRequest(parseLog(message).fields)).toBeUndefined();
    expect(summarizeTraceLog(message)).toBe(message);
    const entry = {
      message,
      entryId: 'unstructured',
      timestampNs: '1000000000',
      service: 'system-service',
      level: 'INFO',
      instance: 'system',
      instanceAddress: null,
    };
    expect(buildTraceCallTree([entry]).map((node) => node.id)).toEqual([entry.entryId]);
  });

  it('only shows a missing target if the gateway recorded the target and its log is absent', () => {
    const gateway: TraceLogEntry = {
      entryId: 'gateway',
      service: 'gateway-service',
      instance: 'gateway-service-127.0.0.1-3100',
      instanceAddress: '127.0.0.1:3100',
      timestampNs: '1795269821000000000',
      level: 'INFO',
      message: log(
        {
          instance: 'system-service-127.0.0.1-3201',
          service: 'system-service',
        },
        'GatewayProxyService',
      ),
    };
    expect(listUncollectedTargets([gateway])).toEqual(['127.0.0.1:3201']);
    expect(
      listUncollectedTargets([
        gateway,
        { ...gateway, service: 'system-service', instance: 'system-service-127.0.0.1-3201' },
      ]),
    ).toEqual([]);
  });

  it('matches a static gateway target by service and address when it has no registry ID', () => {
    const gateway: TraceLogEntry = {
      entryId: 'gateway',
      service: 'gateway-service',
      instance: 'gateway',
      instanceAddress: '127.0.0.1:3100',
      timestampNs: '1795269821000000000',
      level: 'INFO',
      message: log(
        { service: 'system-service', upstreamAddress: '127.0.0.1:3201' },
        'GatewayProxyService',
      ),
    };
    expect(listUncollectedTargets([gateway])).toEqual(['127.0.0.1:3201']);
    expect(
      listUncollectedTargets([
        gateway,
        {
          ...gateway,
          service: 'system-service',
          instanceAddress: '127.0.0.1:3201',
        },
      ]),
    ).toEqual([]);
  });
});

it('draws parallel calls under the recorded parent and groups exception logs into the service node', () => {
  const roots = buildTraceCallTree([
    row('rag-service', 'leaf', 5, 'ServiceRequestLog', { parentSpanId: span(4), priority: 'high' }),
    row('system-service', 'exception', 3, 'GlobalExceptionFilter', {}),
    row('system-service', 'remote', 4, 'RemoteClientBase', { parentSpanId: span(3), status: 200 }),
    row('system-service', 'request', 3, 'SystemRequestLog', { parentSpanId: span(2) }),
    row('middleware-service', 'parallel', 6, 'ServiceRequestLog', {
      parentSpanId: span(3),
      status: 503,
    }),
    row('gateway-service', 'gateway', 1, 'GatewayProxyService', { callSpanId: span(2) }),
  ]);
  expect(roots.map((root) => root.id)).toEqual([span(1)]);
  const system = roots[0].children[0];
  expect(system.row.entry.entryId).toBe('request');
  expect(system.logs.map((entry) => entry.entryId)).toEqual(['exception', 'request']);
  expect(system.children.map((branch) => branch.id)).toEqual([span(4), span(6)]);
  expect(system.children[0].children[0].id).toBe(span(5));

  const layout = layoutTraceCallTree(roots);
  const positions = new Map(layout.nodes.map(({ node, x, y }) => [node.id, { x, y }]));
  const gateway = positions.get(span(1))!;
  const parent = positions.get(span(3))!;
  const left = positions.get(span(4))!;
  const right = positions.get(span(6))!;
  expect(gateway.y).toBeLessThan(parent.y);
  expect(parent.y).toBeLessThan(left.y);
  expect(left.y).toBe(right.y);
  expect(right.x - left.x).toBeGreaterThan(TRACE_NODE_SIZE.width);
  expect(parent.x).toBe((left.x + right.x) / 2);
  expect(layout.edges).toHaveLength(layout.nodes.length - 1);
  expect(layout.edges.filter((edge) => edge.highPriority).map((edge) => edge.id)).toEqual([
    span(5),
  ]);
  expect(layout.edges.filter((edge) => edge.failed)).toMatchObject([
    { id: span(6), parentId: span(3), depth: 1 },
  ]);
  expect(layout.edges.every((edge) => /^M [\d.]+ [\d.]+ C /.test(edge.path))).toBe(true);
  // The gateway and system cards share a center. Their ports and handles still form an S.
  expect(gateway.x).toBe(parent.x);
  const serial = layout.edges.find((edge) => edge.id === span(3))!;
  expect(serial.from.x - serial.to.x).toBe(34);
  expect(serial.from.y).toBe(gateway.y + TRACE_NODE_SIZE.height);
  expect(serial.to.y).toBe(parent.y);
  const [, , firstX, firstY, lastX, lastY] = serial.path.match(/-?[\d.]+/g)!.map(Number);
  expect(firstX).toBe(serial.from.x);
  expect(lastX).toBe(serial.to.x);
  expect(firstY).toBeGreaterThan(serial.from.y);
  expect(lastY).toBeLessThan(serial.to.y);
  const branches = layout.edges.filter((edge) => edge.parentId === span(3));
  expect(branches[0].from.x).toBeLessThan(branches[1].from.x);
  expect(branches[0].to.x).toBeLessThan(branches[1].to.x);

  const fanout = layoutTraceCallTree([
    {
      ...system,
      children: Array.from({ length: 30 }, (_, index) => ({
        ...system.children[1],
        id: 'branch-' + index,
      })),
    },
  ]);
  const ports = [...new Set(fanout.edges.map((edge) => edge.from.x))];
  expect(ports).toHaveLength(30);
  expect(ports[0] - 7).toBeGreaterThan(fanout.nodes[0].x);
  expect(ports.at(-1)! + 7).toBeLessThan(fanout.nodes[0].x + TRACE_NODE_SIZE.width);
  expect(ports.slice(1).every((x, index) => x - ports[index] > 8)).toBe(true);
});

it('shows nested and parallel methods from summaries and keeps cross-service span ancestry', () => {
  const system = 'system-service';
  const downstream = 'middleware-service';
  const startedAt = 1795269821000;
  const method = { kind: 'method', outcome: 'succeeded', durationMs: 4 };
  const request = row(system, 'request', 1, 'SystemRequestLog', { startedAtMs: startedAt });
  const outer = row(system, 'parent-method', 2, 'TraceMethod', {
    ...method,
    name: 'FileService.lookup',
    parentSpanId: span(1),
    startedAtMs: startedAt + 1,
  });
  const earlier = row(system, 'earlier-method', 3, 'TraceMethod', {
    ...method,
    name: 'FileService.load',
    parentSpanId: span(2),
    startedAtMs: startedAt + 2,
  });
  const later = row(system, 'later-method', 4, 'TraceMethod', {
    ...method,
    name: 'FileService.map',
    outcome: 'failed',
    parentSpanId: span(2),
    startedAtMs: startedAt + 3,
  });
  const rpcStart = row(system, 'rpc-start', 3, 'RemoteClientBase', { spanId: span(5) });
  const rpcFinish = row(system, 'rpc-finish', 1, 'RemoteClientBase', {
    spanId: span(5),
    parentSpanId: span(3),
    durationMs: 5,
  });
  const downstreamRequest = row(downstream, 'downstream', 6, 'ServiceRequestLog', {
    parentSpanId: span(5),
  });
  const roots = buildTraceCallTree([
    later,
    outer,
    request,
    earlier,
    rpcStart,
    rpcFinish,
    downstreamRequest,
    row(system, 'ordinary', 2, 'FileService', { parentSpanId: span(6) }),
  ]);

  expect(roots.map(({ id }) => id)).toEqual([span(1)]);
  const parent = roots[0].children[0];
  expect(parent.row.entry).toBe(outer);
  expect(parent.children.map(({ id }) => id)).toEqual([span(3), span(4)]);
  const [firstMethod, failedMethod] = parent.children;
  expect(firstMethod.row.parsed.methodName).toBe('FileService.load');
  expect(firstMethod.row.timestampNs).toBe(`${startedAt + 2}000000`);
  expect(traceCallStatus(failedMethod.row.parsed, failedMethod.row.entry.level)).toBe('failed');
  expect(summarizeTraceLog(later.message)).toBe('FileService.map · 失败 · 4 ms');
  expect(firstMethod.children[0].row.entry).toBe(rpcFinish);
  expect(firstMethod.children[0].children[0].row.entry).toBe(downstreamRequest);
  const grouped = layoutTraceCallTree(roots);
  expect(grouped.groups.map(({ id }) => id)).toEqual([span(1), span(6)]);
  expect(grouped.edges.find(({ id }) => id === span(4))).toMatchObject({
    kind: 'inside',
    failed: true,
  });
  expect(grouped.edges.find(({ id }) => id === span(6))).toMatchObject({
    kind: 'between',
    parentId: span(5),
  });
  expect(grouped.nodes.find(({ node }) => node.id === span(5))?.groupId).toBe(span(1));
  const branchPositions = grouped.nodes.filter(({ node }) => [span(3), span(4)].includes(node.id));
  expect(branchPositions[0].y).toBe(branchPositions[1].y);
  expect(branchPositions[0].x + branchPositions[0].width).toBeLessThan(branchPositions[1].x);
  const failedRpc = row(system, 'failed-rpc', 3, 'RemoteClientBase', {
    spanId: span(7),
    traceMethodRpc: true,
    outcome: 'failed',
  });
  expect(traceCallStatus(parseLog(failedRpc.message), 'WARN')).toBe('failed');
});

it('keeps separate service invocations in separate non-overlapping background areas', () => {
  const service = 'middleware-service';
  const roots = buildTraceCallTree([
    row(service, 'first-request', 1, 'ServiceRequestLog', {}),
    row(service, 'first-method', 2, 'TraceMethod', {
      kind: 'method',
      name: 'FileService.lookup',
      parentSpanId: span(1),
    }),
    row(service, 'parallel-http', 3, 'ServiceRequestLog', { parentSpanId: span(2) }),
    row('rag-service', 'another-http', 4, 'ServiceRequestLog', { parentSpanId: span(2) }),
    row(service, 'second-method', 5, 'TraceMethod', {
      kind: 'method',
      name: 'FileService.lookup',
      parentSpanId: span(3),
    }),
  ]);
  const { groups, nodes } = layoutTraceCallTree(roots);
  const [first, reentered, other] = groups;
  expect(groups.map(({ id }) => id)).toEqual([span(1), span(3), span(4)]);
  expect(first.y + first.height).toBeLessThan(reentered.y);
  expect(reentered.x + reentered.width).toBeLessThan(other.x);
  expect(nodes.find(({ node }) => node.id === span(5))?.groupId).toBe(span(3));
});

it('numbers nodes by recorded starts across branches and uses parent-first order for ties or clock skew', () => {
  const service = 'system-service';
  const start = 1795269821000;
  function method(id: number, parent: number, offset: number) {
    return row(service, `method-${id}`, id, 'TraceMethod', {
      kind: 'method',
      name: `FileService.step${id}`,
      parentSpanId: span(parent),
      startedAtMs: start + offset,
    });
  }
  const graph = buildTraceCallTree([
    method(6, 4, 2), // Downstream clock places the child before its parent.
    method(5, 3, 9),
    method(4, 2, 4),
    method(3, 2, 4),
    method(2, 1, 1),
    row(service, 'request', 1, 'SystemRequestLog', { startedAtMs: start }),
  ]);
  const numbers = [...numberTraceCalls(graph)];
  expect(numbers).toEqual([1, 2, 3, 4, 6, 5].map((id, index) => [span(id), index + 1]));
});

it('keeps a method with an uncollected parent separate from historical gateway targets', () => {
  const gateway = row('gateway-service', 'legacy-gateway', 1, 'GatewayProxyService', {
    service: 'system-service',
    instance: 'system-service',
  });
  const method = row('system-service', 'method', 2, 'TraceMethod', {
    kind: 'method',
    name: 'FileService.lookup',
    parentSpanId: span(3),
  });
  const roots = buildTraceCallTree([method, gateway]);
  expect(roots.map(({ id }) => id)).toEqual([span(1), span(2)]);
  expect(roots[1].missingParent).toBe(true);
  expect(roots[0].children).toEqual([]);
});

function callViewFixture() {
  const source = 'rag-service';
  const downstream = 'middleware-service';
  return buildTraceCallTree([
    row(source, 'ingress', 1, 'ServiceRequestLog', {}),
    row(source, 'outer', 2, 'TraceMethod', {
      kind: 'method',
      outcome: 'failed',
      name: 'KnowledgeService.ingestAttachments',
      parentSpanId: span(1),
    }),
    row(source, 'lookup', 3, 'TraceMethod', {
      kind: 'method',
      name: 'KnowledgeService.resolveAttachment',
      parentSpanId: span(2),
    }),
    row(source, 'rpc', 3, 'RemoteClientBase', {
      spanId: span(4),
      parentSpanId: span(3),
      traceMethodRpc: true,
    }),
    row(downstream, 'downstream', 5, 'ServiceRequestLog', { parentSpanId: span(4) }),
    row(downstream, 'file', 6, 'TraceMethod', {
      kind: 'method',
      name: 'FileService.getDetail',
      parentSpanId: span(5),
    }),
  ]);
}

it('filters selected full method names and preserves original execution numbers and downstream branches', () => {
  const roots = callViewFixture();
  const view = buildTraceCallView(
    roots,
    new Set(['KnowledgeService.ingestAttachments', 'KnowledgeService.resolveAttachment']),
  );
  const graph = layoutTraceCallTree(view.roots, view);
  expect(graph.nodes.map(({ node }) => node.id)).toEqual([1, 4, 5, 6].map(span));
  expect([...graph.numbers]).toEqual([...numberTraceCalls(roots)]);
  expect(roots[0].children[0].id).toBe(span(2));
  expect(view.methodCount).toBe(3);
  expect(view.visibleMethodCount).toBe(1);
  expect(view.methods).toEqual([
    { name: 'KnowledgeService.ingestAttachments', count: 1 },
    { name: 'KnowledgeService.resolveAttachment', count: 1 },
    { name: 'FileService.getDetail', count: 1, visibleId: span(6) },
  ]);
  expect(graph.edges.find(({ id }) => id === span(4))).toMatchObject({
    parentId: span(1),
    viaHidden: 2,
    failed: true,
  });
  expect(graph.edges.find(({ id }) => id === span(5))?.viaHidden).toBeUndefined();
});

it('preserves a downstream service when filtering its orphan method ancestor', () => {
  const roots = buildTraceCallTree([
    row('rag-service', 'orphan', 1, 'TraceMethod', {
      kind: 'method',
      name: 'KnowledgeService.lookup',
      parentSpanId: span(99),
    }),
    row('middleware-service', 'downstream', 2, 'ServiceRequestLog', { parentSpanId: span(1) }),
  ]);
  const view = buildTraceCallView(roots, new Set(['KnowledgeService.lookup']));
  expect(view.roots).toMatchObject([{ id: span(2), viaHidden: 1, missingParent: true }]);
  expect(buildTraceCallView(roots, new Set()).visibleMethodCount).toBe(1);
});

function repeatedMethod(id: number, parent: number, name: string, failed = false) {
  return row('rag-service', `method-${id}`, id, 'TraceMethod', {
    kind: 'method',
    name,
    outcome: failed ? 'failed' : 'succeeded',
    parentSpanId: span(parent),
    startedAtMs: 1795269822000 + id,
  });
}

it('shows one node per method while keeping all 50 invocations and their downstream work', () => {
  const lookup = 'KnowledgeService.lookup';
  const roots = buildTraceCallTree([
    row('rag-service', 'entry', 1, 'ServiceRequestLog', {}),
    ...Array.from({ length: 50 }, (_, index) => {
      const id = index + 2;
      return [
        repeatedMethod(id, 1, lookup, index === 10),
        repeatedMethod(id + 50, id, 'KnowledgeService.validate'),
      ];
    }).flat(),
    row('middleware-service', 'downstream', 102, 'ServiceRequestLog', {
      parentSpanId: span(46),
      startedAtMs: 1795269822102,
    }),
  ]);
  const view = buildTraceCallView(roots, new Set());
  const graph = buildUniqueTraceCallGraph(view);
  expect(graph.nodes.map(({ node }) => node.id)).toEqual([1, 2, 52, 102].map(span));
  expect(graph.callsByNode.get(span(2))).toHaveLength(50);
  expect(graph.callsByNode.get(span(52))).toHaveLength(50);
  expect(graph.callsByNode.get(span(2))?.[0].row.parsed.fields?.outcome).toBe('succeeded');
  expect(graph.nodes[1].node.row.parsed.fields?.outcome).toBe('failed');
  expect(graph.edges.find(({ targetId }) => targetId === span(2))?.failed).toBe(true);
  expect(
    graph.edges.some(({ parentId, targetId }) => parentId === span(2) && targetId === span(102)),
  ).toBe(true);
  expect(graph.steps).toHaveLength(102);
  expect(
    graph.steps.filter(({ visualId }) => visualId === span(2)).map(({ number }) => number),
  ).toEqual(Array.from({ length: 50 }, (_, index) => index + 2));
  expect(graph.steps.find(({ node }) => node.id === span(46))).toMatchObject({
    number: 46,
    visualId: span(2),
    edgeId: span(2),
  });
  expect(roots[0].children).toHaveLength(50);
  expect(graph.numbers).toEqual(view.numbers);
});

it('retains different real callers and recursive edges when method nodes are deduplicated', () => {
  const roots = buildTraceCallTree([
    row('rag-service', 'entry', 1, 'ServiceRequestLog', {}),
    repeatedMethod(2, 1, 'KnowledgeService.outer'),
    repeatedMethod(3, 2, 'KnowledgeService.inner'),
    repeatedMethod(4, 3, 'KnowledgeService.outer'),
    repeatedMethod(5, 4, 'KnowledgeService.outer'),
    repeatedMethod(6, 1, 'KnowledgeService.inner'),
  ]);
  const graph = buildUniqueTraceCallGraph(buildTraceCallView(roots, new Set()));
  expect(graph.nodes.map(({ node }) => node.id)).toEqual([1, 2, 3].map(span));
  expect(graph.edges.map(({ parentId, targetId }) => [parentId, targetId])).toEqual(
    [
      [1, 2],
      [2, 3],
      [3, 2],
      [2, 2],
      [1, 3],
    ].map((pair) => pair.map(span)),
  );
  expect(new Set(graph.edges.map(({ id }) => id)).size).toBe(5);
  for (const id of [4, 5, 6]) {
    const step = graph.steps.find(({ node }) => node.id === span(id))!;
    const edge = graph.edges.find(({ id }) => id === step.edgeId)!;
    expect(edge.path).toMatch(/^M /);
    expect(edge.bounds).toBeDefined();
    expect(edge.targetId).toBe(step.visualId);
    expect(edge.from).not.toEqual(edge.to);
  }
});

it('combines one service method across instances while keeping another service and indirect links separate', () => {
  const name = 'KnowledgeService.lookup';
  const roots = buildTraceCallTree([
    row('rag-service', 'entry', 1, 'ServiceRequestLog', {}),
    repeatedMethod(2, 1, name),
    { ...repeatedMethod(3, 1, name), instance: 'different-instance' },
    repeatedMethod(4, 1, 'KnowledgeService.parent'),
    repeatedMethod(5, 4, name),
    repeatedMethod(6, 1, 'KnowledgeService.hiddenOnly'),
    repeatedMethod(7, 6, 'KnowledgeService.visibleChild'),
    {
      ...repeatedMethod(8, 1, name),
      service: 'middleware-service',
      instance: 'middleware-local',
    },
  ]);
  const view = buildTraceCallView(
    roots,
    new Set(['KnowledgeService.parent', 'KnowledgeService.hiddenOnly']),
  );
  const graph = buildUniqueTraceCallGraph(view);
  expect(graph.callsByNode.get(span(2))?.map(({ id }) => id)).toEqual([2, 3, 5].map(span));
  expect(graph.nodeByCall.get(span(8))).toBe(span(8));
  expect(graph.edges.find(({ targetId }) => targetId === span(2))?.viaHidden).toBeUndefined();
  expect(graph.edges.find(({ targetId }) => targetId === span(7))).toMatchObject({
    parentId: span(1),
    viaHidden: 1,
  });
  expect(graph.steps.find(({ node }) => node.id === span(5))?.node.viaHidden).toBe(1);
  expect(graph.steps.map(({ number }) => number)).toEqual([1, 2, 3, 5, 7, 8]);
});

it('combines repeated RPC and service interface nodes while preserving each attempt and outcome', () => {
  const rpc = { method: 'GET', route: '/file/detail', service: 'middleware-service' };
  const http = { method: 'GET', path: '/api/file/detail' };
  const roots = buildTraceCallTree([
    row('rag-service', 'first-rpc', 1, 'RemoteClientBase', {
      ...rpc,
      spanId: span(1),
      startedAtMs: 1795269822001,
      status: 200,
    }),
    row('middleware-service', 'first-http', 2, 'ServiceRequestLog', {
      ...http,
      parentSpanId: span(1),
      startedAtMs: 1795269822002,
      status: 200,
    }),
    row('rag-service', 'second-rpc', 3, 'RemoteClientBase', {
      ...rpc,
      route: '/file/detail?id=2',
      spanId: span(3),
      startedAtMs: 1795269822003,
      status: 500,
    }),
    {
      ...row('middleware-service', 'second-http', 4, 'SystemRequestLog', {
        ...http,
        method: 'get',
        path: '/api/file/detail?id=2',
        parentSpanId: span(3),
        startedAtMs: 1795269822004,
        status: 500,
      }),
      instance: 'middleware-service-replica',
    },
  ]);
  const graph = buildUniqueTraceCallGraph(buildTraceCallView(roots, new Set()));
  expect(graph.nodes.map(({ node }) => node.id)).toEqual([span(1), span(2)]);
  expect(graph.edges).toMatchObject([{ parentId: span(1), targetId: span(2), failed: true }]);
  expect(graph.steps.map(({ number, visualId, edgeId }) => [number, visualId, edgeId])).toEqual([
    [1, span(1), undefined],
    [2, span(2), span(2)],
    [3, span(1), undefined],
    [4, span(2), span(2)],
  ]);
  for (const id of [span(1), span(2)]) {
    expect(graph.callsByNode.get(id)?.map(({ row }) => row.parsed.fields?.status)).toEqual([
      200, 500,
    ]);
  }
});

it('keeps different RPC callers and destinations, HTTP verbs, and service endpoints separate', () => {
  const rpc = { method: 'GET', route: '/file/:id' };
  const http = { method: 'GET', routePath: '/api/file/:id' };
  const roots = buildTraceCallTree([
    row('rag-service', 'named-rpc', 1, 'RemoteClientBase', {
      ...rpc,
      service: 'middleware-service',
      spanId: span(1),
    }),
    row('system-service', 'another-caller', 2, 'RemoteClientBase', {
      ...rpc,
      service: 'middleware-service',
      spanId: span(2),
    }),
    row('rag-service', 'another-destination', 3, 'RemoteClientBase', {
      ...rpc,
      service: 'files-service',
      spanId: span(3),
    }),
    row('rag-service', 'another-rpc-verb', 4, 'RemoteClientBase', {
      ...rpc,
      method: 'POST',
      service: 'middleware-service',
      spanId: span(4),
    }),
    row('rag-service', 'first-address', 5, 'RemoteClientBase', {
      ...rpc,
      target: 'http://example.test:3300/api',
      spanId: span(5),
    }),
    row('rag-service', 'same-address', 6, 'RemoteClientBase', {
      ...rpc,
      target: 'http://example.test:3300/api',
      spanId: span(6),
    }),
    row('rag-service', 'another-address', 7, 'RemoteClientBase', {
      ...rpc,
      target: 'http://example.test:3400/api',
      spanId: span(7),
    }),
    row('middleware-service', 'first-http', 8, 'ServiceRequestLog', {
      ...http,
      path: '/api/file/1',
    }),
    row('middleware-service', 'same-route-template', 9, 'ServiceRequestLog', {
      ...http,
      path: '/api/file/2',
    }),
    row('middleware-service', 'another-http-verb', 10, 'ServiceRequestLog', {
      ...http,
      method: 'POST',
    }),
    row('files-service', 'another-http-service', 11, 'ServiceRequestLog', http),
    row('middleware-service', 'another-http-route', 12, 'ServiceRequestLog', {
      ...http,
      routePath: '/api/file/:id/history',
    }),
    row('gateway-service', 'gateway-first', 13, 'GatewayProxyService', http),
    row('gateway-service', 'gateway-second', 14, 'GatewayProxyService', http),
  ]);
  const graph = buildUniqueTraceCallGraph(buildTraceCallView(roots, new Set()));
  expect(graph.nodes).toHaveLength(12);
  expect(graph.nodeByCall.get(span(6))).toBe(span(5));
  expect(graph.nodeByCall.get(span(9))).toBe(span(8));
  expect(graph.steps).toHaveLength(14);
});

it('remaps work done by another instance into the merged HTTP node’s service area', () => {
  const endpoint = { method: 'GET', path: '/api/file/detail' };
  const roots = buildTraceCallTree([
    row('middleware-service', 'first-http', 1, 'ServiceRequestLog', endpoint),
    row('middleware-service', 'second-http', 2, 'ServiceRequestLog', endpoint),
    row('middleware-service', 'second-handler', 3, 'TraceMethod', {
      kind: 'method',
      name: 'FileService.lookup',
      parentSpanId: span(2),
    }),
  ]);
  const graph = buildUniqueTraceCallGraph(buildTraceCallView(roots, new Set()));
  expect(graph.groups).toHaveLength(1);
  expect(graph.nodes.find(({ node }) => node.id === span(3))?.groupId).toBe(span(1));
  expect(graph.edges).toMatchObject([{ parentId: span(1), targetId: span(3), kind: 'inside' }]);
  expect(graph.steps.map(({ number }) => number)).toEqual([1, 2, 3]);
});

it('fans out method and cross-service connectors with separate ports and detour tracks', () => {
  const source = 'rag-service';
  const roots = buildTraceCallTree([
    row(source, 'entry', 1, 'ServiceRequestLog', {}),
    row(source, 'method-a', 2, 'TraceMethod', {
      kind: 'method',
      name: 'KnowledgeService.stepA',
      parentSpanId: span(1),
    }),
    row(source, 'method-b', 3, 'TraceMethod', {
      kind: 'method',
      name: 'KnowledgeService.stepB',
      parentSpanId: span(1),
    }),
    ...[4, 5, 6, 7].map((id) =>
      row('middleware-service', `child-${id}`, id, 'ServiceRequestLog', {
        parentSpanId: span(1),
      }),
    ),
  ]);
  const graph = layoutTraceCallTree(roots);
  const fanout = graph.edges.filter(({ parentId }) => parentId === span(1));
  expect(new Set(fanout.map(({ from }) => from.x)).size).toBe(6);
  const detours = fanout.filter(({ gutterX }) => gutterX !== undefined);
  expect(detours).toHaveLength(4);
  expect(new Set(detours.map(({ gutterX }) => gutterX)).size).toBe(4);
  const departureHeights = detours.map(({ path }) => / V ([\d.]+) H /.exec(path)?.[1]);
  expect(new Set(departureHeights).size).toBe(4);
  expect(detours.every(({ path, to }) => path.endsWith(`${to.x} ${to.y}`))).toBe(true);
});

it('uses individual departure stems for parallel service branches after filtering', () => {
  const source = 'rag-service';
  const roots = buildTraceCallTree([
    row(source, 'entry', 1, 'ServiceRequestLog', {}),
    row(source, 'method', 2, 'TraceMethod', {
      kind: 'method',
      name: 'KnowledgeService.lookup',
      parentSpanId: span(1),
    }),
    ...[3, 4, 5].map((id) =>
      row('middleware-service', `child-${id}`, id, 'ServiceRequestLog', {
        parentSpanId: span(2),
      }),
    ),
  ]);
  const filtered = buildTraceCallView(roots, new Set(['KnowledgeService.lookup']));
  const layout = layoutTraceCallTree(filtered.roots, filtered);
  const branches = layout.edges.filter(({ parentId }) => parentId === span(1));
  expect(branches.map(({ id, viaHidden }) => ({ id, viaHidden }))).toEqual(
    [3, 4, 5].map((id) => ({ id: span(id), viaHidden: 1 })),
  );
  expect(new Set(branches.map(({ from }) => from.x)).size).toBe(3);
  expect(branches.every(({ gutterX }) => gutterX === undefined)).toBe(true);
  expect(branches[0].from.x).toBeLessThan(branches[1].from.x);
  expect(branches[1].from.x).toBeLessThan(branches[2].from.x);
});

it('filters each call before grouping and keeps slower descendants and unknown durations', () => {
  const roots = buildTraceCallTree([
    row('api', 'root', 1, 'ServiceRequestLog', {}),
    row('api', 'fast', 2, 'TraceMethod', {
      kind: 'method',
      name: 'A.read',
      durationMs: 0.4,
      parentSpanId: span(1),
    }),
    row('api', 'slow', 3, 'TraceMethod', {
      kind: 'method',
      name: 'A.read',
      durationMs: 0.5,
      parentSpanId: span(2),
    }),
    row('api', 'rpc', 4, 'RemoteClientBase', { durationMs: 0.1, parentSpanId: span(3) }),
    row('other', 'service', 5, 'ServiceRequestLog', { durationMs: 2, parentSpanId: span(4) }),
  ]);
  const view = buildTraceCallView(roots, new Set(), 0.5);
  expect(view.roots[0].children[0]).toMatchObject({
    id: span(3),
    viaHidden: 1,
    children: [{ id: span(5), viaHidden: 1 }],
  });
  expect(buildUniqueTraceCallGraph(view).steps.map((step) => step.number)).toEqual([1, 3, 5]);
  expect(buildTraceCallView(roots, new Set(['A.read']), 0.5).roots[0].children[0]).toMatchObject({
    id: span(5),
    viaHidden: 3,
  });
  expect(buildTraceCallView(roots, new Set(), 0).visibleMethodCount).toBe(2);
});
