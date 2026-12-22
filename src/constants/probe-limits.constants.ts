/** 本机诊断资源上限。调用数与快照数为 0 时沿用运行时的不限量语义。 */
export const DEFAULT_PROBE_LIMITS = { maxCallsPerRequest: 1000, maxSnapshotValuesPerCall: 1000 };
export type ProbeLimits = typeof DEFAULT_PROBE_LIMITS;
export const CALL_GRAPH_LIMITS = {
  analysisIdleMs: 10 * 60_000,
  sessionTimeoutMs: 30 * 60_000,
  startupTimeoutMs: 60_000,
  replayTtlMs: 5 * 60_000,
  stopTimeoutMs: 4_000,
  startupOutputTailLength: 256,
  maxPendingAnalyses: 8,
  cachedGraphs: 12,
  replayBytes: 8 * 1024 * 1024,
  replayEvents: 12_000,
  maxSubscriberBacklogBytes: 16 * 1024 * 1024,
  heartbeatMs: 15_000,
  streams: 4,
  projectId: /^[a-z\d][a-z\d._-]{0,79}(?![\s\S])/i,
} as const;
