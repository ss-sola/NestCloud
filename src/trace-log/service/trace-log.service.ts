import { getConfig, ProjectException } from '@nest-cloud/sdk';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigServiceKeys } from '../../config-keys';
import {
  TRACE_ID_PATTERN,
  TRACE_LOG_ERRORS,
  TRACE_LOG_JOB_PATTERN,
  TRACE_LOG_QUERY,
  TRACE_TIMESTAMP_PATTERN,
} from '../../constants/trace-log.constants';
import type {
  LokiLogQuery,
  TraceMetric,
  TraceLogErrorFilters,
  TraceLogErrorResult,
  TraceLogResult,
  TraceLogScope,
  TraceLogTimeRange,
} from '../trace-log.types';
import type { TraceRankingForm, SlowRequestsForm } from '../form/trace-ranking.form';
import { LokiReader } from './loki-reader';
import { TraceLogErrorUtil } from '../trace-log-error.util';
import { TraceLogUtil } from '../trace-log.util';

const PREVIEW_TEMPLATE =
  '{{ printf "%d\\n%.' + TRACE_LOG_QUERY.previewLength + 's" (len (__line__)) (__line__) }}';
const PREVIEW_STAGE = ' | line_format ' + JSON.stringify(PREVIEW_TEMPLATE);
const STRUCTURE_PAGE_SIZE = TRACE_LOG_QUERY.limit;
const NANOSECONDS_PER_MILLISECOND = 1_000_000n;
const ERROR_STAGE =
  ' | json event_kind="kind", event_status="status", event_outcome="outcome" | __error__ = ""' +
  ' | event_kind="http" | (event_outcome = "failed" or event_status =~ "[45][0-9]{2}")';

const HTTP_STAGE =
  ' | json event_kind="kind", verb="method", endpoint="name", elapsed="durationMs", event_context="context"' +
  ' | __error__ = "" | event_kind="http" | event_context!="GlobalExceptionFilter" | verb=~"[A-Z]{1,16}" | endpoint=~"/[^?#[:space:]]*" | elapsed >= 0 | __error__=""';
const metricKey = ({ metric }: TraceMetric) =>
  JSON.stringify([metric.job ?? '', metric.service, metric.verb, metric.endpoint]);

@Injectable()
export class TraceLogService {
  async sources(scope: TraceLogTimeRange = {}) {
    const range = this.getTimeRange(scope);
    const endpoint = getConfig<string>(ConfigServiceKeys.TraceLogLokiUrl, '');
    if (!endpoint || !range) return { jobs: [], configured: Boolean(endpoint) };

    // 标签索引可能覆盖相邻日期。按 job 在 Loki 端一次聚合，只返回窗口内确有事件的来源。
    const { time, window } = this.metricWindow(range);
    const rows = await new LokiReader(endpoint).metrics<{
      metric: { job?: string };
      value: [number, string];
    }>(
      'sum by (job) (count_over_time({trace_format="json_v1",job!=""} | keep job ' + window + '))',
      time,
    );
    const jobs = new Set<string>();
    for (const row of rows) {
      const job = row?.metric?.job;
      if (
        typeof job === 'string' &&
        job.trim() &&
        TRACE_LOG_JOB_PATTERN.test(job) &&
        Number(row.value?.[1]) > 0
      )
        jobs.add(job);
    }
    return { jobs: [...jobs].sort(), configured: true };
  }

  private metricWindow(range: { start: string; end: string }) {
    // Loki 区间向量为左开右闭，把统计时刻提前 1 纳秒，对齐日志的左闭右开窗口。
    return {
      time: String(BigInt(range.end) - 1n),
      window:
        '[' +
        String((BigInt(range.end) - BigInt(range.start)) / NANOSECONDS_PER_MILLISECOND) +
        'ms]',
    };
  }

  private reader() {
    return new LokiReader(getConfig<string>(ConfigServiceKeys.TraceLogLokiUrl, ''));
  }

  async ranking(form: TraceRankingForm) {
    const selector = this.getSelector(form, form.service) + HTTP_STAGE;
    const range = this.getTimeRange(form);
    if (!range) return { list: [] };
    const { time, window } = this.metricWindow(range);
    // 聚合前移除 trace_id 等高基数标签，保留分组维度和计算耗时所需的值。
    const dimensions = 'job,service,verb,endpoint';
    const group = ' by (' + dimensions + ')';
    const keep = ' | keep ' + dimensions;
    const counts = (filter: string) =>
      'sum' + group + '(count_over_time(' + selector + filter + keep + window + '))';
    const durations = selector + keep + ',elapsed | unwrap elapsed | __error__=""' + window;
    const queries = [
      counts(''),
      counts(' | elapsed >= ' + form.thresholdMs + ' | __error__=""'),
      'avg_over_time(' + durations + ')' + group,
      'quantile_over_time(0.95, ' + durations + ')' + group,
      'max_over_time(' + durations + ')' + group,
    ];
    const reader = this.reader();
    const [totals, ...metrics] = await Promise.all(
      queries.map((query) => reader.metrics(query, time)),
    );
    const [slow, average, p95, maximum] = metrics.map(
      (rows) => new Map(rows.map((row) => [metricKey(row), Number(row.value[1])])),
    );
    const list = totals.map((row) => {
      const key = metricKey(row);
      const { job = '', service, verb: method, endpoint: route } = row.metric;
      return {
        job,
        service,
        method,
        route,
        count: Number(row.value[1]),
        slowCount: slow.get(key) ?? 0,
        averageMs: average.get(key) ?? 0,
        p95Ms: p95.get(key) ?? 0,
        maxMs: maximum.get(key) ?? 0,
      };
    });
    list.sort(
      (a, b) =>
        b.p95Ms - a.p95Ms ||
        b.count - a.count ||
        a.route.localeCompare(b.route) ||
        a.job.localeCompare(b.job) ||
        a.service.localeCompare(b.service) ||
        a.method.localeCompare(b.method),
    );
    return { list };
  }

  async slow(form: SlowRequestsForm) {
    const selector = this.getSelector(form, form.service) + HTTP_STAGE;
    const range = this.getTimeRange(form);
    if (!range) return { list: [] };
    const query =
      selector +
      ' | verb=' +
      JSON.stringify(form.method) +
      ' | endpoint=' +
      JSON.stringify(form.route) +
      ' | elapsed >= ' +
      form.thresholdMs +
      ' | __error__="" | json event_status="status" | line_format "{{.trace_id}} {{.elapsed}} {{.event_status}}"';
    const streams = await this.reader().logs({
      ...range,
      query,
      limit: TRACE_LOG_QUERY.slowSamples,
      direction: 'backward',
    });
    const list = TraceLogUtil.toEntries(streams)
      .reverse()
      .flatMap(({ job, timestampNs, message }) => {
        const [traceId, elapsed, status] = message.split(' ');
        if (!TRACE_ID_PATTERN.test(traceId) || !Number.isFinite(Number(elapsed))) return [];
        return [
          {
            job,
            traceId,
            timestampNs,
            durationMs: Number(elapsed),
            status: Number(status) || null,
          },
        ];
      });
    return { list };
  }

  async errors(filters: TraceLogErrorFilters = {}): Promise<TraceLogErrorResult> {
    const lookbackMs = (filters.rangeMinutes ?? TRACE_LOG_ERRORS.maxRangeMinutes) * 60_000;
    const range = this.getTimeRange(filters, lookbackMs);
    if (!range) return { list: [], truncated: false };
    const selector = this.getSelector(filters, filters.service);
    const filter =
      ERROR_STAGE +
      (filters.status ? ' | event_status = ' + JSON.stringify(String(filters.status)) : '');
    const streams = await this.reader().logs({
      ...range,
      query: selector + filter + PREVIEW_STAGE,
      limit: TRACE_LOG_ERRORS.candidates + 1,
      direction: 'backward',
    });
    return TraceLogErrorUtil.summarize(streams, filters);
  }

  async query(
    traceId: string,
    structureBeforeNs?: string,
    scope: TraceLogScope = {},
  ): Promise<TraceLogResult> {
    const traceFilter = this.getTraceFilter(traceId);
    const range = this.getTimeRange(scope);
    if (!range) return { list: [], truncated: false };
    const structure = { ...range, query: this.getSelector(scope) + traceFilter };
    if (structureBeforeNs !== undefined) {
      if (!TRACE_TIMESTAMP_PATTERN.test(structureBeforeNs)) {
        throw new ProjectException('链路分页游标无效', HttpStatus.BAD_REQUEST);
      }
      const cursor = BigInt(structureBeforeNs);
      if (cursor >= BigInt(range.end)) {
        throw new ProjectException('链路分页游标无效', HttpStatus.BAD_REQUEST);
      }
      if (cursor < BigInt(range.start)) return { list: [], truncated: false };
      // Loki's end timestamp is exclusive. Revisit the boundary nanosecond.
      return this.readStructure({ ...structure, end: String(cursor + 1n) });
    }
    return this.readStructure(structure);
  }

  private async readStructure(
    query: Omit<LokiLogQuery, 'limit' | 'direction'>,
  ): Promise<TraceLogResult> {
    const entries = TraceLogUtil.toPreviews(
      await this.reader().logs({
        ...query,
        query: query.query + PREVIEW_STAGE,
        direction: 'backward',
        limit: STRUCTURE_PAGE_SIZE + 1,
      }),
    );
    if (entries.length <= STRUCTURE_PAGE_SIZE) return { list: entries, truncated: false };

    const boundary = entries[0].timestampNs;
    const list = entries.filter((entry) => entry.timestampNs !== boundary);
    if (!list.length) {
      throw new ProjectException('同一时间的链路节点过于集中，无法完整分页', HttpStatus.CONFLICT);
    }
    return { list, truncated: true, nextStructureBeforeNs: boundary };
  }

  async detail(
    traceId: string,
    entryId: string,
    scope: TraceLogScope = {},
  ): Promise<{ message: string }> {
    const traceFilter = this.getTraceFilter(traceId);
    const identity = TraceLogUtil.decodeEntryId(entryId);
    if (
      !identity ||
      (scope.job && scope.job !== identity.job) ||
      (scope.unnamedOnly && identity.job)
    )
      throw new ProjectException('日志标识无效', HttpStatus.BAD_REQUEST);

    const range = this.getTimeRange(scope);
    const timestamp = BigInt(identity.timestampNs);
    if (!range || timestamp < BigInt(range.start) || timestamp >= BigInt(range.end))
      throw new ProjectException('日志已超出查询范围', HttpStatus.NOT_FOUND);

    // 未筛选时也按预览中记录的来源精确定位，避免同 traceId、同纳秒的不同来源串读。
    const streamSelector = this.getSelector(
      { job: identity.job, unnamedOnly: !identity.job },
      identity.service,
      identity.instance,
    );
    const streams = await this.reader().logs({
      query: streamSelector + traceFilter,
      start: identity.timestampNs,
      end: String(timestamp + 1n),
      limit: TRACE_LOG_QUERY.detailCandidates + 1,
    });
    const candidates = TraceLogUtil.toEntries(streams);
    const messages = new Set(
      candidates
        .filter(
          (entry) =>
            entry.job === identity.job &&
            entry.service === identity.service &&
            entry.instance === identity.instance &&
            entry.timestampNs === identity.timestampNs &&
            TraceLogUtil.detailDigest(entry.message) === identity.digest,
        )
        .map((entry) => entry.message),
    );
    if (!messages.size) throw new ProjectException('该条日志已不可用', HttpStatus.NOT_FOUND);
    if (messages.size > 1 || candidates.length > TRACE_LOG_QUERY.detailCandidates) {
      throw new ProjectException('该时间点存在多条相近日志，无法确定原文', HttpStatus.CONFLICT);
    }
    const message = [...messages][0];
    if (Buffer.byteLength(message) > TRACE_LOG_QUERY.maxDetailBytes) {
      throw new ProjectException('该条原文超过大小上限', HttpStatus.PAYLOAD_TOO_LARGE);
    }
    return { message };
  }

  private getTimeRange(
    { startAtMs, endAtMs }: TraceLogTimeRange,
    lookbackMs: number = TRACE_LOG_QUERY.lookbackMs,
  ) {
    const now = Date.now();
    let startMs = Math.max(0, now - lookbackMs);
    let endMs = now;
    if (startAtMs !== undefined || endAtMs !== undefined) {
      if (
        startAtMs === undefined ||
        endAtMs === undefined ||
        !Number.isSafeInteger(startAtMs) ||
        !Number.isSafeInteger(endAtMs) ||
        startAtMs < 0 ||
        startAtMs >= endAtMs
      ) {
        throw new ProjectException('日期范围无效', HttpStatus.BAD_REQUEST);
      }
      startMs = startAtMs;
      endMs = Math.min(endAtMs, now);
    }
    if (startMs >= endMs) return;
    return {
      start: String(BigInt(startMs) * NANOSECONDS_PER_MILLISECOND),
      end: String(BigInt(endMs) * NANOSECONDS_PER_MILLISECOND),
    };
  }

  private getTraceFilter(traceId: string): string {
    if (!TRACE_ID_PATTERN.test(traceId)) {
      throw new ProjectException('traceId 必须是 32 位非全零十六进制字符', HttpStatus.BAD_REQUEST);
    }
    const id = traceId.toLowerCase();
    return ' | trace_id = "' + id + '"';
  }

  private getSelector(
    { job, unnamedOnly }: TraceLogScope = {},
    service?: string,
    instance?: string,
  ): string {
    if (job && unnamedOnly)
      throw new ProjectException('不能同时指定日志来源和无标签筛选', HttpStatus.BAD_REQUEST);
    if (job !== undefined && (typeof job !== 'string' || !TRACE_LOG_JOB_PATTERN.test(job))) {
      throw new ProjectException('日志来源格式无效', HttpStatus.BAD_REQUEST);
    }
    const labels = ['trace_format="json_v1"'];
    if (job || unnamedOnly) labels.push('job=' + JSON.stringify(job ?? ''));
    if (service !== undefined) labels.push('service=' + JSON.stringify(service));
    if (instance !== undefined) labels.push('instance=' + JSON.stringify(instance));
    return '{' + labels.join(',') + '}';
  }
}
