/** 原进程监听的采集预算。0 表示关闭对应的采集限制。 */
export const DEFAULT_PROBE_LIMITS = { maxCallsPerRequest: 1000, maxSnapshotValuesPerCall: 1000 };
export const LIVE_REQUEST_EVENTS = new Set(['requestParams', 'enter', 'leave', 'end']);
export const LIVE_MODES = ['next', 'continuous'] as const;

/** 会话内和已结束会话间的内存窗口分别限制，避免高频单次监听累积历史。 */
export const CALL_GRAPH_LIMITS = {
  sessionTimeoutMs: 5 * 60_000,
  replayTtlMs: 5 * 60_000,
  replayBytes: 8 * 1024 * 1024,
  replayEvents: 12_000,
  archivedBytes: 64 * 1024 * 1024,
  archivedSessions: 128,
  maxSubscriberBacklogBytes: 16 * 1024 * 1024,
  heartbeatMs: 15_000,
  streams: 4,
  projectId: /^[a-z\d][a-z\d._-]{0,79}(?![\s\S])/i,
  routeIdLength: 2048,
  filterId: /^\S{1,256}(?![\s\S])/,
} as const;
