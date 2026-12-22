import { dateWindow } from './time.js';
import { fetchObservability } from '../observability.js';

export interface TraceDateRange {
  startDate?: string;
  endDate?: string;
}

export interface TraceLogScope extends TraceDateRange {
  /** 省略时跨全部来源，空字符串只匹配没有 job 标签的事件。 */
  job?: string;
}

export interface TraceLogEntry {
  entryId: string;
  job?: string;
  timestampNs: string;
  service: string;
  instance: string;
  instanceAddress: string | null;
  level: string | null;
  message: string;
}

export interface TraceErrorItem {
  traceId: string;
  timestampNs: string;
  job: string;
  service: string;
  kind: 'http';
  operation?: string;
  status?: number;
}

export interface ErrorFilters extends TraceLogScope {
  service?: string;
  status?: number;
}

export interface RankingFilters extends TraceLogScope {
  service?: string;
  thresholdMs: number;
}

export interface RankedRoute {
  job: string;
  service: string;
  method: string;
  route: string;
  count: number;
  slowCount: number;
  averageMs: number;
  p95Ms: number;
  maxMs: number;
}

export interface SlowRequest {
  job: string;
  timestampNs: string;
  traceId: string;
  durationMs: number;
  status: number | null;
}

export interface TraceResult {
  list: TraceLogEntry[];
  truncated: boolean;
  incompleteStructure: boolean;
}

export interface ErrorResult {
  list: TraceErrorItem[];
  truncated: boolean;
}

export interface DetailQuery {
  traceId: string;
  entryId: string;
  scope: TraceLogScope;
}

export interface TraceSource {
  errors(filters: ErrorFilters, signal: AbortSignal): Promise<ErrorResult>;
  ranking(filters: RankingFilters, signal: AbortSignal): Promise<RankedRoute[]>;
  slow(filters: RankingFilters, row: RankedRoute, signal: AbortSignal): Promise<SlowRequest[]>;
  query(traceId: string, range: TraceLogScope, signal: AbortSignal): Promise<TraceResult>;
  detail(query: DetailQuery, signal: AbortSignal): Promise<{ message: string }>;
}

interface TraceLogPage {
  list: TraceLogEntry[];
  truncated: boolean;
  nextStructureBeforeNs?: string;
}

export interface Sources {
  jobs: string[];
  configured: boolean;
}

type Query = Record<string, string | number | boolean | undefined>;

export class TraceAccessError extends Error {}

function traceWindow(range: TraceLogScope): Query {
  return {
    ...dateWindow(range),
    ...(range.job === '' ? { unnamedOnly: true } : { job: range.job }),
  };
}

async function read<T>(path: string, query: Query, signal: AbortSignal): Promise<T> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const target = '/api/trace-logs' + path + (params.size ? '?' + params.toString() : '');
  const response = await fetchObservability(target, { signal, cache: 'no-store' });
  const data: { code: number; message?: string; data: T } = await response.json();
  if (response.status === 403 || data.code === 403)
    throw new TraceAccessError(data.message || '当前未开放在线日志查询。');
  if (!response.ok || data.code !== 200)
    throw new Error(data.message || '日志查询失败，请稍后重试。');
  return data.data;
}

function compareEntries(left: TraceLogEntry, right: TraceLogEntry) {
  const delta = BigInt(left.timestampNs) - BigInt(right.timestampNs);
  if (delta !== 0n) return delta < 0n ? -1 : 1;
  if (left.entryId === right.entryId) return 0;
  return left.entryId < right.entryId ? -1 : 1;
}

/** 跨来源搜索时先分组，避免同名 traceId 的节点误连。 */
export function splitByJob(rows: TraceLogEntry[]): Map<string, TraceLogEntry[]> {
  const groups = new Map<string, TraceLogEntry[]>();
  for (const entry of rows) {
    const job = entry.job ?? '';
    const list = groups.get(job);
    if (list) list.push(entry);
    else groups.set(job, [entry]);
  }
  return groups;
}

export const online: TraceSource & {
  sources(range: TraceDateRange, signal: AbortSignal): Promise<Sources>;
} = {
  sources(range, signal) {
    return read<Sources>('/sources', dateWindow(range), signal);
  },

  errors(filters, signal) {
    return read<ErrorResult>(
      '/errors',
      {
        ...traceWindow(filters),
        service: filters.service,
        status: filters.status,
        kind: 'http',
      },
      signal,
    );
  },

  async ranking(filters, signal) {
    const page = await read<{ list: RankedRoute[] }>(
      '/ranking',
      {
        ...traceWindow(filters),
        service: filters.service,
        thresholdMs: filters.thresholdMs,
      },
      signal,
    );
    return page.list;
  },

  async slow(filters, row, signal) {
    const page = await read<{ list: SlowRequest[] }>(
      '/slow',
      {
        ...traceWindow({ ...filters, job: row.job }),
        service: row.service,
        method: row.method,
        route: row.route,
        thresholdMs: filters.thresholdMs,
      },
      signal,
    );
    return page.list;
  },

  async query(traceId, range, signal) {
    const window = traceWindow(range);
    const first = await read<TraceLogPage>('', { traceId, ...window }, signal);
    const entries = new Map(first.list.map((entry) => [entry.entryId, entry]));
    let cursor = first.nextStructureBeforeNs;
    let previous: bigint | undefined;
    let incompleteStructure = first.truncated && cursor === undefined;
    while (cursor !== undefined) {
      if (!/^[0-9]{1,19}$/.test(cursor) || (previous !== undefined && BigInt(cursor) >= previous)) {
        incompleteStructure = true;
        break;
      }
      try {
        const page = await read<TraceLogPage>(
          '',
          {
            traceId,
            ...window,
            structureBeforeNs: cursor,
          },
          signal,
        );
        for (const entry of page.list) {
          if (!entries.has(entry.entryId)) entries.set(entry.entryId, entry);
        }
        previous = BigInt(cursor);
        cursor = page.nextStructureBeforeNs;
        if (page.truncated && cursor === undefined) incompleteStructure = true;
      } catch (error) {
        if (signal.aborted) throw error;
        incompleteStructure = true;
        break;
      }
    }
    return {
      list: [...entries.values()].sort(compareEntries),
      truncated: first.truncated,
      incompleteStructure,
    };
  },

  detail({ traceId, entryId, scope }, signal) {
    return read<{ message: string }>(
      '/detail',
      { traceId, entryId, ...traceWindow(scope) },
      signal,
    );
  },
};
