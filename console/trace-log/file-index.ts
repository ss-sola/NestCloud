import type {
  ErrorFilters,
  ErrorResult,
  RankedRoute,
  RankingFilters,
  SlowRequest,
  TraceDateRange,
  TraceLogEntry,
  TraceLogScope,
  TraceResult,
} from './api.js';
import { dateWindow } from './time.js';

export const maxImportBytes = 500 * 1024 * 1024;
const chunkBytes = 2 * 1024 * 1024;
const tracePattern = /^(?!0{32}$)[a-f0-9]{32}$/i;
const spanPattern = /^(?!0{16}$)[a-f0-9]{16}$/i;
const optionalStrings = [
  'job',
  'context',
  'targetService',
  'targetInstance',
  'upstreamAddress',
  'path',
  'route',
  'routePath',
  'url',
  'method',
  'callSpanId',
  'queue',
  'phase',
  'jobId',
];

interface Event {
  schemaVersion: number;
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  job?: string;
  kind: 'http' | 'rpc' | 'method' | 'queue';
  name: string;
  service: string;
  instance: string;
  durationMs: number;
  startedAtMs: number;
  outcome: string;
  method?: string;
  context?: string;
  status?: number;
  httpDetails?: object;
  methodDetails?: object;
}
interface Location {
  file: number;
  start: number;
  end: number;
  at: number;
}
interface TraceInfo {
  traceId: string;
  job: string;
  operation: string;
  service: string;
  startedAtMs: number;
  count: number;
}
interface IndexedTrace extends TraceInfo {
  hasRoot: boolean;
  locations: Location[];
}
interface RequestRow {
  group: IndexedTrace;
  service: string;
  route: string;
  method: string;
  at: number;
  elapsed: number;
  failed: boolean;
  status?: number;
  exception: boolean;
}
export interface FileSummary {
  jobs: string[];
  events: number;
  traces: number;
  skipped: number;
}
export interface FilePage {
  list: TraceInfo[];
  total: number;
}

function valid(data: Event) {
  return (
    data?.schemaVersion === 1 &&
    typeof data.traceId === 'string' &&
    tracePattern.test(data.traceId) &&
    typeof data.spanId === 'string' &&
    spanPattern.test(data.spanId) &&
    (data.parentSpanId === null ||
      data.parentSpanId === undefined ||
      (typeof data.parentSpanId === 'string' && spanPattern.test(data.parentSpanId))) &&
    ['method', 'http', 'queue', 'rpc'].includes(data.kind) &&
    ['succeeded', 'failed', 'aborted'].includes(data.outcome) &&
    [data.service, data.name, data.instance].every((v) => typeof v === 'string' && v.length > 0) &&
    optionalStrings.every((key) => {
      const value = Reflect.get(data, key);
      return value === undefined || typeof value === 'string';
    }) &&
    Number.isSafeInteger(data.startedAtMs) &&
    data.startedAtMs >= 0 &&
    Number.isFinite(data.durationMs) &&
    data.durationMs >= 0 &&
    data.startedAtMs + data.durationMs < 8640000000000000 &&
    (data.status === undefined || Number.isInteger(data.status))
  );
}

function timestamp(at: number, elapsed: number) {
  return String(BigInt(at) * 1_000_000n + BigInt(Math.round(elapsed * 1_000_000)));
}

function routeOf(event: Event) {
  const route = event.name.split(/[?#]/, 1)[0];
  return event.method && route.startsWith(event.method + ' ')
    ? route.slice(event.method.length + 1)
    : route;
}

// 按字节记录位置。整行跨多个块或一个汉字跨块时，解码器均保留前一段状态。
async function readLines(
  file: File,
  onLine: (text: string, start: number, end: number) => void,
  onProgress: (completed: number) => void,
) {
  const decoder = new TextDecoder();
  let start = 0;
  let pending = '';
  for (let offset = 0; offset < file.size; offset += chunkBytes) {
    const bytes = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer());
    let from = 0;
    for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, from)) {
      const raw = pending + decoder.decode(bytes.subarray(from, i));
      const end = offset + i;
      const cr = raw.endsWith('\r');
      onLine(cr ? raw.slice(0, -1) : raw, start, cr ? end - 1 : end);
      pending = '';
      start = end + 1;
      from = i + 1;
    }
    pending += decoder.decode(bytes.subarray(from), { stream: true });
    onProgress(offset + bytes.byteLength);
  }
  if (start < file.size) onLine(pending + decoder.decode(), start, file.size);
}

function inScope(scope: TraceLogScope) {
  const { startAtMs = 0, endAtMs = Infinity } = dateWindow(scope);
  return (job: string, at: number) =>
    (scope.job === undefined || scope.job === job) && at >= startAtMs && at < endAtMs;
}

function projectTrace({
  job,
  traceId,
  service,
  startedAtMs,
  operation,
  count,
}: IndexedTrace): TraceInfo {
  return { job, traceId, service, startedAtMs, operation, count };
}

// 带入文件和偏移，避免在不同来源或不同 traceId 下误取相同序号的原文。
function positionId(index: number, position: Location) {
  return [index, position.file, position.start].join(':');
}

/** 索引只保存偏移及列表需要的字段。原文和参数始终保留在浏览器选择的文件中。 */
export class FileTraceIndex {
  private readonly groups = new Map<string, Map<string, IndexedTrace>>();
  private readonly traces: IndexedTrace[] = [];
  private readonly requests: RequestRow[] = [];
  private events = 0;
  private skipped = 0;

  private constructor(private readonly files: File[]) {}

  static async load(files: File[], progress?: (percent: number) => void) {
    const size = files.reduce((sum, file) => sum + file.size, 0);
    if (size > maxImportBytes) throw new Error('单次导入上限为 500 MiB，请分批选择。');
    const index = new FileTraceIndex(files);
    let done = 0;
    for (const [fileNumber, file] of files.entries()) {
      await readLines(
        file,
        (raw, start, end) => {
          if (!raw.trim()) return;
          let event: Event;
          try {
            event = JSON.parse(raw);
          } catch {
            index.skipped++;
            return;
          }
          if (!valid(event)) {
            index.skipped++;
            return;
          }
          index.add(event, { file: fileNumber, start, end, at: event.startedAtMs });
        },
        (bytes) => progress?.(Math.floor(((done + bytes) * 100) / size)),
      );
      done += file.size;
    }
    if (!index.events)
      throw new Error('未找到有效的 TraceEvent V1 日志，请选择每行一条 JSON 的日志文件。');
    index.traces.sort((a, b) => b.startedAtMs - a.startedAtMs);
    return index;
  }

  private add(event: Event, position: Location) {
    const traceId = event.traceId.toLowerCase();
    const job = event.job ?? '';
    let traces = this.groups.get(job);
    if (!traces) {
      traces = new Map();
      this.groups.set(job, traces);
    }
    let group = traces.get(traceId);
    const root = !event.parentSpanId;
    if (!group) {
      group = {
        job,
        traceId,
        service: event.service,
        operation: '',
        startedAtMs: position.at,
        hasRoot: false,
        count: 0,
        locations: [],
      };
      traces.set(traceId, group);
      this.traces.push(group);
    }
    if (
      !group.count ||
      (root && !group.hasRoot) ||
      (root === group.hasRoot && position.at < group.startedAtMs)
    ) {
      group.hasRoot = root;
      group.service = event.service;
      group.operation = [event.method, routeOf(event)].filter(Boolean).join(' ');
      group.startedAtMs = position.at;
    }
    group.locations.push(position);
    group.count++;
    this.events++;
    if (event.kind === 'http') {
      this.requests.push({
        group,
        service: event.service,
        route: routeOf(event),
        method: event.method ?? '',
        at: position.at,
        elapsed: event.durationMs,
        failed:
          event.outcome === 'failed' ||
          (event.status !== undefined && event.status >= 400 && event.status < 600),
        status: event.status,
        exception: event.context === 'GlobalExceptionFilter',
      });
    }
  }

  /** 日期变化时只检查已有事件偏移，匹配一条即确定该来源可选。 */
  sources(range: TraceDateRange): string[] {
    const { startAtMs, endAtMs } = dateWindow(range);
    const jobs: string[] = [];
    for (const [job, traces] of this.groups) {
      if (!job.trim()) continue;
      if (startAtMs === undefined || endAtMs === undefined) {
        jobs.push(job);
        continue;
      }
      for (const trace of traces.values()) {
        if (trace.locations.some(({ at }) => at >= startAtMs && at < endAtMs)) {
          jobs.push(job);
          break;
        }
      }
    }
    return jobs.sort();
  }

  summary(): FileSummary {
    return {
      jobs: this.sources({}),
      traces: this.traces.length,
      events: this.events,
      skipped: this.skipped,
    };
  }

  page(page: number, size: number, scope: TraceLogScope): FilePage {
    const start = page * size;
    if (scope.job === undefined && !scope.startDate && !scope.endDate) {
      return {
        list: this.traces.slice(start, start + size).map(projectTrace),
        total: this.traces.length,
      };
    }
    const matches = inScope(scope);
    const list: TraceInfo[] = [];
    let total = 0;
    for (const row of this.traces) {
      if (!matches(row.job, row.startedAtMs)) continue;
      if (total >= start && total < start + size) list.push(projectTrace(row));
      total++;
    }
    return { list, total };
  }

  errors(filters: ErrorFilters): ErrorResult {
    const matches = inScope(filters);
    const latest = new Map<IndexedTrace, RequestRow>();
    for (const row of this.requests) {
      if (
        !row.failed ||
        !matches(row.group.job, row.at) ||
        (filters.service && row.service !== filters.service) ||
        (filters.status && row.status !== filters.status)
      )
        continue;
      const previous = latest.get(row.group);
      if (!previous || row.at + row.elapsed > previous.at + previous.elapsed)
        latest.set(row.group, row);
    }
    const rows = [...latest.values()].sort((a, b) => b.at + b.elapsed - (a.at + a.elapsed));
    return {
      truncated: rows.length > 50,
      list: rows.slice(0, 50).map((row) => ({
        job: row.group.job,
        traceId: row.group.traceId,
        service: row.service,
        status: row.status,
        kind: 'http',
        timestampNs: timestamp(row.at, row.elapsed),
        operation: [row.method, row.route].filter(Boolean).join(' '),
      })),
    };
  }

  ranking(filters: RankingFilters): RankedRoute[] {
    const matches = inScope(filters);
    const aggregate = new Map<string, { row: RankedRoute; values: number[] }>();
    for (const { group, service, route, method, elapsed, at, exception } of this.requests) {
      if (
        exception ||
        !matches(group.job, at) ||
        !/^[A-Z]{1,16}$/.test(method) ||
        !/^\/[^?#\s]*$/.test(route) ||
        (filters.service && service !== filters.service)
      )
        continue;
      const key = JSON.stringify([group.job, service, method, route]);
      let summary = aggregate.get(key);
      if (!summary) {
        summary = {
          row: {
            job: group.job,
            service,
            method,
            route,
            count: 0,
            averageMs: 0,
            p95Ms: 0,
            maxMs: 0,
            slowCount: 0,
          },
          values: [],
        };
        aggregate.set(key, summary);
      }
      summary.values.push(elapsed);
      summary.row.count++;
      summary.row.averageMs += elapsed;
      if (elapsed >= filters.thresholdMs) summary.row.slowCount++;
    }
    return Array.from(aggregate.values(), ({ row, values }) => {
      values.sort((a, b) => a - b);
      const pos = (values.length - 1) * 0.95;
      const low = Math.floor(pos);
      row.p95Ms = values[low] + (values[Math.ceil(pos)] - values[low]) * (pos - low);
      row.maxMs = values[values.length - 1];
      row.averageMs /= row.count;
      return row;
    }).sort(
      (a, b) =>
        b.p95Ms - a.p95Ms ||
        b.count - a.count ||
        a.route.localeCompare(b.route) ||
        a.job.localeCompare(b.job) ||
        a.service.localeCompare(b.service) ||
        a.method.localeCompare(b.method),
    );
  }

  slow(filters: RankingFilters, route: RankedRoute): SlowRequest[] {
    const matches = inScope({ ...filters, job: route.job });
    return this.requests
      .filter(
        (row) =>
          !row.exception &&
          matches(row.group.job, row.at) &&
          row.method === route.method &&
          row.service === route.service &&
          row.route === route.route &&
          row.elapsed >= filters.thresholdMs,
      )
      .sort((a, b) => b.at + b.elapsed - (a.at + a.elapsed))
      .slice(0, 10)
      .map((row) => ({
        job: row.group.job,
        traceId: row.group.traceId,
        timestampNs: timestamp(row.at, row.elapsed),
        durationMs: row.elapsed,
        status: row.status ?? null,
      }));
  }

  async query(id: string, scope: TraceLogScope): Promise<TraceResult> {
    const list: TraceLogEntry[] = [];
    const matches = inScope(scope);
    const decoder = new TextDecoder();
    // 同一链路的相邻节点共用读取窗口，批量读取仅发生在用户打开链路时。
    for (const [job, groups] of this.groups) {
      const group = groups.get(id.toLowerCase());
      if (!group || (scope.job !== undefined && scope.job !== job)) continue;
      let buffer = new Uint8Array();
      let origin = 0;
      let currentFile = -1;
      for (const [index, position] of group.locations.entries()) {
        const { file, start, end, at } = position;
        if (!matches(job, at)) continue;
        if (file !== currentFile || end > origin + buffer.length) {
          origin = start;
          currentFile = file;
          buffer = new Uint8Array(
            await this.files[file].slice(start, Math.max(start + chunkBytes, end)).arrayBuffer(),
          );
        }
        const raw = decoder.decode(buffer.subarray(start - origin, end - origin));
        const { httpDetails: _http, methodDetails: _method, ...event } = JSON.parse(raw) as Event;
        list.push({
          job,
          entryId: positionId(index, position),
          timestampNs: timestamp(at, event.durationMs),
          service: event.service,
          instance: event.instance,
          instanceAddress: null,
          level: 'INFO',
          message: JSON.stringify(event),
        });
      }
    }
    list.sort((a, b) => Number(BigInt(a.timestampNs) - BigInt(b.timestampNs)));
    return { list, truncated: false, incompleteStructure: false };
  }

  async detail(traceId: string, entryId: string, range: TraceLogScope) {
    const job = range.job ?? '';
    const index = Number(entryId.split(':', 1)[0]);
    const position = this.groups.get(job)?.get(traceId.toLowerCase())?.locations[index];
    if (!position || positionId(index, position) !== entryId || !inScope(range)(job, position.at))
      throw new Error('文件中未找到该日志。');
    return { message: await this.files[position.file].slice(position.start, position.end).text() };
  }
}
