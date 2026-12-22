import type { TRACE_LOG_ERROR_KINDS } from '../constants/trace-log.constants';

export interface TraceLogEntry {
  job: string;
  timestampNs: string;
  service: string;
  instance: string;
  instanceAddress: string | null;
  level: string | null;
  message: string;
}

export interface TraceLogPreview extends TraceLogEntry {
  entryId: string;
}

export interface TraceLogResult {
  list: TraceLogPreview[];
  truncated: boolean;
  nextStructureBeforeNs?: string;
}

export interface TraceLogErrorSummary {
  job: string;
  traceId: string;
  timestampNs: string;
  service: string;
  kind: (typeof TRACE_LOG_ERROR_KINDS)[number];
  operation?: string;
  status?: number;
}

export interface TraceLogTimeRange {
  startAtMs?: number;
  endAtMs?: number;
}

export interface TraceLogScope extends TraceLogTimeRange {
  job?: string;
  unnamedOnly?: boolean;
}

export interface TraceLogErrorFilters extends TraceLogScope {
  service?: string;
  kind?: TraceLogErrorSummary['kind'];
  status?: number;
  rangeMinutes?: number;
}

export interface TraceLogErrorResult {
  list: TraceLogErrorSummary[];
  truncated: boolean;
}

export interface TraceLogEntryIdentity {
  job: string;
  timestampNs: string;
  service: string;
  instance: string;
  digest: string;
}

export interface LokiLogQuery {
  query: string;
  start: string;
  end: string;
  limit: number;
  direction?: 'forward' | 'backward';
}

export interface LokiStream {
  stream: {
    job?: string;
    service?: string;
    instance?: string;
    instance_address?: string;
    level?: string;
  };
  values: [timestampNs: string, message: string, metadata?: { level?: string }][];
}

export interface TraceMetric {
  metric: { job?: string; service: string; verb: string; endpoint: string };
  value: [number, string];
}
