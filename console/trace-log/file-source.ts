import type {
  DetailQuery,
  ErrorFilters,
  ErrorResult,
  RankingFilters,
  RankedRoute,
  SlowRequest,
  TraceDateRange,
  TraceLogScope,
  TraceSource,
  TraceResult,
} from './api.js';
import type { FileSummary, FilePage } from './file-index.js';

interface PageQuery {
  page: number;
  size: number;
  scope: TraceLogScope;
}

export type FileCommand =
  | { action: 'load'; files: File[] }
  | { action: 'sources'; range: TraceDateRange }
  | ({ action: 'page' } & PageQuery)
  | { action: 'errors'; filters: ErrorFilters }
  | { action: 'ranking'; filters: RankingFilters }
  | { action: 'slow'; filters: RankingFilters; route: RankedRoute }
  | { action: 'query'; traceId: string; scope: TraceLogScope }
  | ({ action: 'detail' } & DetailQuery);

interface Reply {
  id: number;
  percent?: number;
  error?: string;
  result?: unknown;
}

/** 每次导入使用独立 Worker；只有新索引建好后页面才释放前一个。 */
export class FileSource implements TraceSource {
  private readonly worker = new Worker(new URL('./file-worker.js', import.meta.url), {
    type: 'module',
  });
  private readonly pending = new Map<number, (reply: Reply) => void>();
  private sequence = 0;
  private closed = false;

  constructor() {
    this.worker.onmessage = (event: MessageEvent<Reply>) => {
      const reply = event.data;
      this.pending.get(reply.id)?.(reply);
    };
    this.worker.onerror = this.worker.onmessageerror = () => this.close();
  }

  private request<T>(
    command: FileCommand,
    signal: AbortSignal,
    onProgress?: (percent: number) => void,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      if (this.closed) throw new Error('日志文件读取已中断，请重新导入。');
      const id = ++this.sequence;
      const cleanup = () => {
        signal.removeEventListener('abort', abort);
        this.pending.delete(id);
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.pending.set(id, (reply) => {
        if (reply.percent !== undefined) {
          onProgress?.(reply.percent);
          return;
        }
        cleanup();
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result as T);
      });
      try {
        this.worker.postMessage({ id, command });
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  load(files: File[], signal: AbortSignal, onProgress: (percent: number) => void) {
    return this.request<FileSummary>({ action: 'load', files }, signal, onProgress);
  }

  sources(range: TraceDateRange, signal: AbortSignal) {
    return this.request<string[]>({ action: 'sources', range }, signal);
  }

  page(query: PageQuery, signal: AbortSignal) {
    return this.request<FilePage>({ action: 'page', ...query }, signal);
  }

  errors(filters: ErrorFilters, signal: AbortSignal) {
    return this.request<ErrorResult>({ action: 'errors', filters }, signal);
  }

  ranking(filters: RankingFilters, signal: AbortSignal) {
    return this.request<RankedRoute[]>({ action: 'ranking', filters }, signal);
  }

  slow(filters: RankingFilters, route: RankedRoute, signal: AbortSignal) {
    return this.request<SlowRequest[]>({ action: 'slow', filters, route }, signal);
  }

  query(traceId: string, scope: TraceLogScope, signal: AbortSignal) {
    return this.request<TraceResult>({ action: 'query', traceId, scope }, signal);
  }

  detail(query: DetailQuery, signal: AbortSignal) {
    return this.request<{ message: string }>({ action: 'detail', ...query }, signal);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    for (const [id, complete] of this.pending)
      complete({ id, error: '日志文件读取已中断，请重新导入。' });
  }
}
