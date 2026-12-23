import { PROCESS_METRICS_LIMITS } from '@nest-cloud/sdk';

export const SERVICE_MONITOR_DEFAULTS = {
  intervalMs: PROCESS_METRICS_LIMITS.defaultIntervalMs,
  minIntervalMs: PROCESS_METRICS_LIMITS.minIntervalMs,
  maxIntervalMs: PROCESS_METRICS_LIMITS.maxIntervalMs,
  cacheTtlIntervals: 3,
  staleAfterIntervals: 2,
  minCacheTtlMs: 60_000,
} as const;

export const SERVICE_MONITOR_HIGH_USAGE = {
  cpuPercent: 80,
  memoryPercent: 85,
  diskPercent: 85,
  durationMs: 60_000,
} as const;
