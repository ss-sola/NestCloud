export interface ProjectRoute {
  id: string;
  method: string;
  path: string;
  file: string;
  line: number;
}

export interface MethodNode {
  id: string;
  name: string;
  file: string;
  line: number;
  anonymous?: boolean;
  computationOnly?: boolean;
  kind?: 'queue' | 'worker';
}

export interface MethodGraph {
  nodes: MethodNode[];
  roots: string[];
  edges: { from: string; to: string }[];
  warnings: string[];
}

export interface RouteCatalog {
  project: string;
  framework?: 'koa' | 'nestjs' | 'unknown';
  entry?: string;
  workerEntries?: string[];
  routes: ProjectRoute[];
  warnings: string[];
}

export interface RequestParameters {
  path?: unknown;
  query?: unknown;
  body?: unknown;
}

export type AgentEvent = { seq: number } & (
  | { type: 'warning'; message: string }
  | {
      type: 'status';
      state: 'starting' | 'listening' | 'stopped' | 'error';
      message?: string;
      port?: number;
    }
  | {
      type: 'request';
      requestId: string;
      routeId?: string;
      method: string;
      path: string;
      startedAt: number;
      requestHeaders?: unknown;
      parameters?: RequestParameters;
    }
  | { type: 'requestParams'; requestId: string; parameters: RequestParameters }
  | {
      type: 'enter';
      requestId: string;
      callId: string;
      parentId: string | null;
      node: MethodNode;
      args: unknown;
      queueAnchor?: string;
    }
  | {
      type: 'leave';
      requestId: string;
      callId: string;
      durationMs: number;
      result: unknown;
      state: 'ok' | 'error';
    }
  | {
      type: 'end';
      requestId: string;
      status: number;
      durationMs: number;
      dropped: number;
      parameters?: RequestParameters;
      responseHeaders?: unknown;
      responseBody?: unknown;
    }
);

export interface ProjectOption {
  id: string;
  name: string;
  probeEnabled: boolean;
}

export interface ProjectCatalog {
  list: ProjectOption[];
  enabled: boolean;
  probeEnabled: boolean;
  activeSession?: { project: string; sessionId: string; port?: number };
}
