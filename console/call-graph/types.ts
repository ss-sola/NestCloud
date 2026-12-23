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
  service?: string;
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
  instanceId?: string;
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
    }
  | {
      type: 'request';
      captureLevel?: CaptureLevel;
      requestId: string;
      routeId?: string;
      method: string;
      path: string;
      startedAt: number;
      traceId?: string;
      instanceId?: string;
      service?: string;
      userId?: string;
      requestHeaders?: unknown;
      parameters?: RequestParameters;
    }
  | { type: 'requestParams'; requestId: string; parameters: RequestParameters }
  | {
      type: 'enter';
      requestId: string;
      callId: string;
      parentId: string | null;
      startedAt?: number;
      node: MethodNode;
      args?: unknown;
      queueAnchor?: string;
    }
  | {
      type: 'leave';
      requestId: string;
      callId: string;
      durationMs: number;
      result?: unknown;
      parameters?: RequestParameters;
      state: 'ok' | 'error';
    }
  | {
      type: 'end';
      requestId: string;
      status?: number;
      aborted?: boolean;
      incomplete?: boolean;
      durationMs?: number;
      dropped?: number;
      parameters?: RequestParameters;
      responseHeaders?: unknown;
      responseBody?: unknown;
    }
);

export interface ProjectOption {
  supportsUserFilter?: boolean;
  id: string;
  name: string;
  instances: { id: string; name: string }[];
}

export interface ProjectCatalog {
  list: ProjectOption[];
  enabled: boolean;
  activeSession?: ActiveSession;
}

export interface ServiceTarget {
  project: string;
  instanceId?: string;
}

export interface RouteTarget extends ServiceTarget {
  routeId: string;
}

export type CaptureMode = 'next' | 'continuous';
export type CaptureLevel = 'timing' | 'inputs' | 'full';

export interface ListenOptions extends RouteTarget {
  mode: CaptureMode;
  captureLevel?: CaptureLevel;
  sampleRate?: number;
  maxRequestsPerSecond?: number;
  traceId?: string;
  userId?: string;
}

export interface ActiveSession extends ListenOptions {
  sessionId: string;
  expiresAt: number;
}
