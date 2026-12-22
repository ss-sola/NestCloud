import { buildCallBranches, httpEntryId } from './apiCallBranches.js';
import { isAnonymousMethod, projectMethodGraph } from './apiCallProjection.js';
import { describeCalls, edgeKey, layoutMethods, type RecordedRequest } from './apiCallTrace.js';
import type { MethodGraph, MethodNode } from './types.js';

export const entry: MethodNode = { id: httpEntryId, name: 'HTTP 入口', file: '', line: 0 };
export type Topology = Pick<MethodGraph, 'roots' | 'nodes' | 'edges'>;
export type DiagramView = ReturnType<MethodModel['project']>;
export type MethodLayout = ReturnType<typeof layoutMethods>;
export type Position = MethodLayout['positions'] extends Map<string, infer P> ? P : never;

export function sameMethods(a: MethodNode[], b: MethodNode[]) {
  return (
    a.length === b.length &&
    a.every((node, i) => {
      const other = b[i];
      return (
        node === other ||
        (node.id === other.id &&
          node.name === other.name &&
          node.file === other.file &&
          node.line === other.line &&
          node.kind === other.kind)
      );
    })
  );
}

export function sameTopology(a: Topology, b: Topology) {
  return (
    a === b ||
    (a.edges.length === b.edges.length &&
      a.roots.length === b.roots.length &&
      sameMethods(a.nodes, b.nodes) &&
      a.edges.every((edge, i) => edge.from === b.edges[i].from && edge.to === b.edges[i].to) &&
      a.roots.every((id, i) => id === b.roots[i]))
  );
}

export interface MethodFilters {
  hideStatic: boolean;
  hideUnexecuted: boolean;
  minimumSeconds: string;
  excluded: Set<string>;
}

export function defaultFilters(): MethodFilters {
  return { hideStatic: true, hideUnexecuted: false, minimumSeconds: '', excluded: new Set() };
}

/** 先按真实调用实例还原关系，再将隐藏节点投影到最近的可见方法。 */
export class MethodModel {
  readonly graph: MethodGraph;
  readonly known: Set<string>;
  private readonly named: MethodNode[];
  private projection?: { ids: Set<string>; graph: MethodGraph; staticEdges: Set<string> };
  showExtras = false;
  filters = defaultFilters();

  constructor(graph: MethodGraph) {
    this.graph = graph;
    this.known = new Set(graph.nodes.map((node) => node.id));
    this.named = graph.nodes.filter((node) => !isAnonymousMethod(node));
  }

  private projectedStatic(visible: Set<string>) {
    const ids = new Set(this.named.filter((node) => visible.has(node.id)).map((node) => node.id));
    const cached = this.projection;
    if (cached && ids.size === cached.ids.size && [...ids].every((id) => cached.ids.has(id)))
      return cached;
    const graph = projectMethodGraph(this.graph, ids);
    const staticEdges = new Set(buildCallBranches(graph, entry, new Set()).edges.map(edgeKey));
    this.projection = { ids, graph, staticEdges };
    return this.projection;
  }

  project(request?: RecordedRequest, interrupted = false) {
    const { hideStatic, hideUnexecuted, minimumSeconds, excluded } = this.filters;
    const durations = new Map<string, number>();
    const threshold = Number(minimumSeconds) * 1000;
    const runtimeFilter = request && (hideUnexecuted || threshold > 0);
    const supplemental = new Map<string, MethodNode>();
    const queue = new Map<string, MethodNode>();
    for (const { node, exit, queueAnchor } of request?.calls.values() ?? []) {
      if (runtimeFilter)
        durations.set(node.id, Math.max(durations.get(node.id) ?? 0, exit?.durationMs ?? Infinity));
      if (this.known.has(node.id) || isAnonymousMethod(node)) continue;
      if (node.kind || queueAnchor) queue.set(node.id, node);
      else supplemental.set(node.id, node);
    }
    for (const id of queue.keys()) supplemental.delete(id);
    const extras = this.named.length ? supplemental.size : 0;
    const additional = [...queue.values()];
    if (this.showExtras || !this.named.length) additional.push(...supplemental.values());
    const candidates = [...this.named, ...additional];
    const automatic = new Set<string>();
    const visible = new Set<string>();
    for (const node of candidates) {
      const duration = durations.get(node.id);
      const hiddenByRuntime =
        runtimeFilter && (duration === undefined ? hideUnexecuted : duration < threshold);
      if ((hideStatic && node.computationOnly) || hiddenByRuntime) automatic.add(node.id);
      else if (!excluded.has(node.id)) visible.add(node.id);
    }
    const { graph, staticEdges } = this.projectedStatic(visible);
    const observed = describeCalls(this.graph, request, visible, interrupted);
    const edges = new Map(graph.edges.map((edge) => [edgeKey(edge), edge]));
    for (const [key, edge] of observed.observedEdges) if (!edges.has(key)) edges.set(key, edge);
    const roots = new Set([...graph.roots, ...observed.entryStates.keys()]);
    const topology: Topology = {
      nodes: [...graph.nodes, ...additional.filter((node) => visible.has(node.id))],
      edges: [...edges.values()],
      roots: [...roots],
    };
    return {
      candidates,
      visible,
      automatic,
      extras,
      observed,
      topology,
      staticEdges,
      filteredCount: candidates.length - visible.size,
    };
  }
}

export function layoutView(
  view: DiagramView,
  collapsed: ReadonlySet<string>,
  compactWidth?: number,
) {
  const branches = buildCallBranches(view.topology, entry, collapsed);
  // 真实请求可能跨过静态中间节点，已有父级的位置仍按静态结构排列。
  const preferred = branches.edges.filter((edge) => view.staticEdges.has(edgeKey(edge)));
  const placed = new Set(preferred.map((edge) => edge.to));
  const connections = [...preferred, ...branches.edges.filter((edge) => !placed.has(edge.to))];
  const layout = layoutMethods(branches.nodes, connections, branches.roots, compactWidth);
  return { branches, layout };
}
