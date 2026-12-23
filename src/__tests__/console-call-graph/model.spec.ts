import { expect, it } from 'vitest';
import { applyEvents, edgeKey, emptyRecording } from '../../../console/call-graph/apiCallTrace';
import { httpEntryId } from '../../../console/call-graph/apiCallBranches';
import { layoutView, MethodModel, sameTopology } from '../../../console/call-graph/model';
import type { AgentEvent, MethodGraph, MethodNode } from '../../../console/call-graph/types';

const method = (id: string, extra: Partial<MethodNode> = {}): MethodNode => ({
  id,
  name: id,
  file: 'src/service.ts',
  line: 1,
  ...extra,
});
const root = method('root'),
  helper = method('helper', { computationOnly: true }),
  leaf = method('leaf'),
  fast = method('fast'),
  pending = method('pending');
const graph: MethodGraph = {
  roots: ['root'],
  nodes: [root, helper, leaf, fast, pending],
  warnings: [],
  edges: [
    { from: 'root', to: 'helper' },
    { from: 'helper', to: 'leaf' },
    { from: 'root', to: 'fast' },
    { from: 'root', to: 'pending' },
  ],
};

const request: AgentEvent = {
  seq: 1,
  type: 'request',
  requestId: 'r',
  startedAt: 0,
  method: 'GET',
  path: '/',
};
const enter = (
  seq: number,
  node: MethodNode,
  parentId: string | null,
  queueAnchor?: string,
): AgentEvent => ({
  seq,
  type: 'enter',
  requestId: 'r',
  callId: String(seq),
  node,
  parentId,
  queueAnchor,
  args: [seq],
});
const leave = (
  seq: number,
  id: number,
  durationMs: number,
  state: 'ok' | 'error' = 'ok',
): AgentEvent => ({
  seq,
  type: 'leave',
  requestId: 'r',
  callId: String(id),
  durationMs,
  state,
  result: seq,
});

it('按当前请求的最大单次耗时过滤，包含等于阈值的调用和仍在执行的方法', () => {
  const recording = applyEvents(emptyRecording(), [
    request,
    enter(2, root, null),
    leave(3, 2, 250),
    enter(4, root, null),
    leave(5, 4, 5),
    enter(6, fast, '4'),
    leave(7, 6, 249),
    enter(8, helper, '4'),
    enter(9, pending, '8'),
  ]);
  const model = new MethodModel(graph);
  model.filters.minimumSeconds = '0.25';
  const selected = recording.requests.get('r');
  const view = model.project(selected);
  expect(view.visible).toEqual(new Set(['root', 'leaf', 'pending']));
  expect(view.observed.observedEdges.get(edgeKey({ from: 'root', to: 'pending' }))).toEqual({
    from: 'root',
    to: 'pending',
  });
  expect(view.observed.nodeStates.get('pending')?.state).toBe('running');
  model.filters.hideUnexecuted = true;
  expect(model.project(selected).visible).toEqual(new Set(['root', 'pending']));
  model.filters.excluded.add('helper');
  expect(model.project(selected).filteredCount).toBe(3);
  model.filters.hideStatic = false;
  expect(model.project(selected).visible.has('helper')).toBe(false);
  expect(model.project().visible).toEqual(new Set(['root', 'leaf', 'fast', 'pending']));
  expect(
    model.project(applyEvents(emptyRecording(), [request]).requests.get('r')).visible.size,
  ).toBe(0);
});

it('HTTP 返回后继续展示队列、Worker 重试与下游，按真实调用实例关联和计数', () => {
  const queue = method('queue', { kind: 'queue' }),
    worker = method('worker', { kind: 'worker' }),
    job = method('job');
  const recording = applyEvents(emptyRecording(), [
    request,
    enter(2, root, null),
    enter(3, queue, '2'),
    leave(4, 3, 2),
    leave(5, 2, 3),
    { type: 'end', requestId: 'r', seq: 6, status: 200, durationMs: 4, dropped: 0 },
    enter(7, worker, '3', '3'),
    leave(8, 7, 5, 'error'),
    enter(9, worker, '3', '3'),
    enter(10, job, '9', '3'),
  ]);
  const model = new MethodModel(graph);
  const current = recording.requests.get('r');
  const view = model.project(current);
  expect(view.extras).toBe(0);
  expect(view.observed.nodeStates.get('worker')).toMatchObject({
    state: 'running',
    errors: 1,
    count: 2,
  });
  expect(view.observed.nodeStates.get('job')?.state).toBe('running');
  expect(model.project(current, true).observed.nodeStates.get('job')?.state).toBe('incomplete');
  const { branches } = layoutView(view, new Set());
  expect(branches.edges).toContainEqual({ from: 'queue', to: 'worker' });
  expect(branches.edges).toContainEqual({ from: 'worker', to: 'job' });
  const finished = applyEvents(recording, [leave(11, 10, 3), leave(12, 9, 8)]);
  const result = model.project(finished.requests.get('r'));
  expect(result.observed.nodeStates.get('worker')).toMatchObject({
    state: 'error',
    errors: 1,
    completed: 1,
    count: 2,
    lastSuccessSeq: 12,
  });
  expect(result.observed.byNode.get('worker')?.map((item) => item.requestOrder)).toEqual([3, 4]);
  expect(sameTopology(view.topology, result.topology)).toBe(true);
});

it('运行时新增方法默认展开，关闭后沿最近可见父级连接，静态图为空时仍展示真实调用', () => {
  const recording = applyEvents(emptyRecording(), [
    request,
    enter(2, root, null),
    enter(3, method('hidden', { anonymous: true }), '2'),
    enter(4, method('dynamic'), '3'),
    enter(5, leaf, '4'),
  ]);
  const current = recording.requests.get('r');
  const model = new MethodModel(graph);
  const before = model.project(current);
  expect(before.extras).toBe(1);
  expect(before.visible.has('dynamic')).toBe(true);
  expect(before.visible.has('hidden')).toBe(false);
  expect(before.observed.observedEdges.has(edgeKey({ from: 'root', to: 'dynamic' }))).toBe(true);
  expect(before.observed.observedEdges.has(edgeKey({ from: 'dynamic', to: 'leaf' }))).toBe(true);
  model.showExtras = false;
  const after = model.project(current);
  expect(after.visible.has('dynamic')).toBe(false);
  expect(after.visible.has('hidden')).toBe(false);
  expect(after.observed.observedEdges.has(edgeKey({ from: 'root', to: 'leaf' }))).toBe(true);
  const empty = new MethodModel({ nodes: [], edges: [], roots: [], warnings: [] });
  const httpOnly = layoutView(empty.project(), new Set());
  expect([...httpOnly.layout.positions.keys()]).toEqual([httpEntryId]);
  expect(empty.project(current).visible).toEqual(new Set(['root', 'dynamic', 'leaf']));
});

it('窄屏布局折行且不重复绘制共享方法与递归节点', () => {
  const model = new MethodModel({
    ...graph,
    edges: [...graph.edges, { from: 'fast', to: 'leaf' }, { from: 'leaf', to: 'root' }],
  });
  const { layout, branches } = layoutView(model.project(), new Set(), 390);
  expect(layout.compact).toBe(true);
  expect(layout.width).toBeLessThanOrEqual(390);
  expect(layout.positions.size).toBe(5);
  expect(branches.edges).toContainEqual({ from: 'leaf', to: 'root' });
  expect(branches.edges).toContainEqual({ from: 'fast', to: 'leaf' });
});
