/** Limit the time range, result size and cost of each Loki lookup. */
export const TRACE_LOG_QUERY = {
  lookbackMs: 24 * 60 * 60 * 1000,
  limit: 500,
  previewLength: 1200,
  detailCandidates: 16,
  maxDetailBytes: 256 * 1024,
  maxResponseBytes: 6 * 1024 * 1024,
  timeoutMs: 5000,
  slowSamples: 10,
} as const;

export const TRACE_LOG_ERRORS = {
  limit: 50,
  candidates: 500,
  operationLength: 160,
  maxRangeMinutes: TRACE_LOG_QUERY.lookbackMs / 60_000,
} as const;

export const TRACE_LOG_ERROR_KINDS = ['http'] as const;
export const TRACE_LOG_SERVICE_PATTERN = /^[a-z\d][a-z\d._-]{0,79}(?![\s\S])/i;
// 来源是 Loki 的标签值。允许中文、空格和路径，查询时按字符串字面量转义。
export const TRACE_LOG_JOB_PATTERN = /^[^\r\n]{0,2048}(?![\s\S])/u;

export const TRACE_ID_PATTERN = /^(?!0{32})[a-f0-9]{32}(?![\s\S])/i;
export const TRACE_TIMESTAMP_PATTERN = /^\d{1,19}(?![\s\S])/;
export const TRACE_ENTRY_ID_MAX_LENGTH = 12288;
