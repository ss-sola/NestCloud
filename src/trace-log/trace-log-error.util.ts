import {
  TRACE_ID_PATTERN,
  TRACE_LOG_ERRORS,
  TRACE_LOG_SERVICE_PATTERN,
  TRACE_TIMESTAMP_PATTERN,
} from '../constants/trace-log.constants';
import type {
  LokiStream,
  TraceLogEntry,
  TraceLogErrorFilters,
  TraceLogErrorResult,
  TraceLogErrorSummary,
} from './trace-log.types';
import { TraceLogUtil } from './trace-log.util';

const HTTP_METHOD = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/;
const ROUTE_PATH = /^\/(?!\/)[a-z\d_./:{}*+~-]*$/i;

export class TraceLogErrorUtil {
  static summarize(
    streams: LokiStream[],
    { service, kind, status }: TraceLogErrorFilters,
  ): TraceLogErrorResult {
    const candidates = TraceLogUtil.toEntries(
      streams.map((stream) => ({
        ...stream,
        values: stream.values.filter(([time]) => TRACE_TIMESTAMP_PATTERN.test(time)),
      })),
    ).reverse();
    const summaries = new Map<string, TraceLogErrorSummary>();
    for (const entry of candidates) {
      const summary = this.classify(entry);
      if (
        !summary ||
        (service !== undefined && summary.service !== service) ||
        (kind !== undefined && summary.kind !== kind) ||
        (status !== undefined && summary.status !== status)
      )
        continue;
      const key = JSON.stringify([summary.job, summary.traceId]);
      if (!summaries.has(key)) summaries.set(key, summary);
      if (summaries.size > TRACE_LOG_ERRORS.limit) break;
    }
    return {
      list: [...summaries.values()].slice(0, TRACE_LOG_ERRORS.limit),
      truncated:
        candidates.length > TRACE_LOG_ERRORS.candidates || summaries.size > TRACE_LOG_ERRORS.limit,
    };
  }

  private static classify(entry: TraceLogEntry): TraceLogErrorSummary | undefined {
    try {
      const fields = JSON.parse(TraceLogUtil.previewMessage(entry.message)) as Record<
        string,
        unknown
      >;
      const { traceId, kind, outcome, method, name, status } = fields;
      if (
        fields.schemaVersion !== 1 ||
        kind !== 'http' ||
        typeof traceId !== 'string' ||
        !TRACE_ID_PATTERN.test(traceId) ||
        (outcome !== 'failed' && !this.errorStatus(status))
      )
        return;
      const summary: TraceLogErrorSummary = {
        job: entry.job,
        traceId: traceId.toLowerCase(),
        timestampNs: entry.timestampNs,
        service: TRACE_LOG_SERVICE_PATTERN.test(entry.service) ? entry.service : '',
        kind,
        operation: this.httpOperation(method, name),
      };
      if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600)
        summary.status = status;
      return summary;
    } catch {
      return;
    }
  }

  private static errorStatus(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 600
      ? value
      : undefined;
  }

  private static httpOperation(method: unknown, name: unknown): string | undefined {
    if (typeof method !== 'string' || !HTTP_METHOD.test(method) || typeof name !== 'string') return;
    const path = name.startsWith(method + ' ') ? name.slice(method.length + 1) : name;
    const cleanPath = path.split(/[?#]/, 1)[0];
    const operation = `${method} ${cleanPath}`;
    if (operation.length <= TRACE_LOG_ERRORS.operationLength && ROUTE_PATH.test(cleanPath))
      return operation;
  }
}
