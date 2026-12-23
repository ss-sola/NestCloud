import { fetchObservability } from '../observability.js';
import type {
  ActiveSession,
  AgentEvent,
  ListenOptions,
  MethodGraph,
  ProjectCatalog,
  RouteCatalog,
  RouteTarget,
  ServiceTarget,
} from './types.js';

const prefix = '/api/call-graph';

export class CallGraphHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, options: RequestInit): Promise<T> {
  const response = await fetchObservability(prefix + path, { cache: 'no-store', ...options });
  const envelope: { code: number; message?: string; data: T } | null = await response
    .json()
    .catch(() => null);
  if (!response.ok || envelope?.code !== 200) {
    throw new CallGraphHttpError(
      response.ok ? (envelope?.code ?? response.status) : response.status,
      envelope?.message || '接口调用图请求失败，HTTP ' + response.status,
    );
  }
  return envelope.data;
}

function post<T>(path: string, body: object, signal?: AbortSignal) {
  return request<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
    keepalive: path === '/stop',
  });
}

type EventListener = (event: AgentEvent, live: boolean) => void;

/** 空行是回放与实时流的分界，也用作心跳。按字节分片解码，避免汉字被截断。 */
export async function consumeEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onEvent: EventListener,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let live = false;
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (signal.aborted) break;
      pending += decoder.decode(chunk.value, { stream: !chunk.done });
      const lines = pending.split('\n');
      pending = chunk.done ? '' : (lines.pop() ?? '');
      for (const line of lines) {
        if (signal.aborted) break;
        if (!line.trim()) {
          live = true;
          continue;
        }
        let event: AgentEvent;
        try {
          event = JSON.parse(line) as AgentEvent;
        } catch {
          throw new Error('监听事件内容不完整，可重连后继续读取。');
        }
        if (!Number.isSafeInteger(event?.seq) || event.seq <= 0)
          throw new Error('监听事件序号无效');
        onEvent(event, live);
      }
      if (chunk.done) break;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export const ApiCallGraph = {
  projects: (signal: AbortSignal) => request<ProjectCatalog>('/projects', { signal }),
  scan: (target: ServiceTarget, signal: AbortSignal) => post<RouteCatalog>('/scan', target, signal),
  graph: (target: RouteTarget, signal: AbortSignal) => post<MethodGraph>('/graph', target, signal),
  start: (options: ListenOptions) =>
    post<
      Pick<
        ActiveSession,
        'sessionId' | 'mode' | 'expiresAt' | 'captureLevel' | 'sampleRate' | 'maxRequestsPerSecond'
      >
    >('/start', options),
  stop: (sessionId: string) => post<{ ok: true }>('/stop', { sessionId }),
  async events(
    { sessionId, after, signal }: { sessionId: string; after: number; signal: AbortSignal },
    onEvent: EventListener,
  ) {
    const query = new URLSearchParams({ sessionId, after: String(after) });
    const response = await fetchObservability(prefix + '/events?' + query, {
      signal,
      cache: 'no-store',
    });
    if (!response.ok || response.headers.get('Content-Type')?.includes('application/json')) {
      const body = await response.json().catch(() => null);
      const status = response.ok ? (body?.code ?? response.status) : response.status;
      throw new CallGraphHttpError(
        status,
        status === 410
          ? '较早的监听事件已过期，请停止监听并重新开启。'
          : body?.message || '无法读取监听事件，HTTP ' + response.status,
      );
    }
    if (!response.body) throw new Error('浏览器未取得监听事件流。');
    await consumeEvents(response.body, signal, onEvent);
  },
};
