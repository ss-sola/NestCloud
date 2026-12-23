import type { ProcessMetricsAddress, ProcessMetricsSnapshot } from '@nest-cloud/sdk';

/** 仅接受已知指标字段，实例身份和地址由认证连接提供。 */
export class ServiceMonitorMetricsUtil {
  static isAddress(value: ProcessMetricsAddress | undefined): value is ProcessMetricsAddress {
    return (
      !!value &&
      typeof value.host === 'string' &&
      /^[\p{L}\p{N}._:-]{1,253}$/u.test(value.host) &&
      Number.isInteger(value.port) &&
      value.port >= 1 &&
      value.port <= 65535
    );
  }

  static parse(value: unknown): ProcessMetricsSnapshot {
    const metrics = value as ProcessMetricsSnapshot;
    const nonNegative = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0;
    if (
      !metrics ||
      typeof metrics.collectedAt !== 'string' ||
      !Number.isFinite(Date.parse(metrics.collectedAt)) ||
      (metrics.cpuPercent !== null && !nonNegative(metrics.cpuPercent)) ||
      (metrics.cpuWindowMs !== null && !nonNegative(metrics.cpuWindowMs)) ||
      (metrics.cpuLogicalCoreCount !== undefined &&
        (!Number.isInteger(metrics.cpuLogicalCoreCount) || metrics.cpuLogicalCoreCount < 1)) ||
      (metrics.systemTotalMemoryBytes !== undefined &&
        (!Number.isSafeInteger(metrics.systemTotalMemoryBytes) ||
          metrics.systemTotalMemoryBytes < 1)) ||
      ![
        metrics.rssBytes,
        metrics.heapUsedBytes,
        metrics.heapTotalBytes,
        metrics.uptimeSeconds,
      ].every(nonNegative)
    ) {
      throw new Error('进程指标格式错误');
    }
    const { diskTotalBytes, diskUsedBytes, systemUsedMemoryBytes, systemTotalMemoryBytes } =
      metrics;
    if (
      systemUsedMemoryBytes !== undefined &&
      (!Number.isSafeInteger(systemUsedMemoryBytes) ||
        systemUsedMemoryBytes < 0 ||
        (systemTotalMemoryBytes !== undefined && systemUsedMemoryBytes > systemTotalMemoryBytes))
    ) {
      throw new Error('系统内存指标格式错误');
    }
    if (
      (diskTotalBytes !== undefined || diskUsedBytes !== undefined) &&
      (diskTotalBytes === undefined ||
        diskUsedBytes === undefined ||
        !Number.isSafeInteger(diskTotalBytes) ||
        !Number.isSafeInteger(diskUsedBytes) ||
        diskTotalBytes < 1 ||
        diskUsedBytes < 0 ||
        diskUsedBytes > diskTotalBytes)
    ) {
      throw new Error('磁盘指标格式错误');
    }
    const {
      collectedAt,
      cpuPercent,
      cpuWindowMs,
      cpuLogicalCoreCount,
      rssBytes,
      heapUsedBytes,
      heapTotalBytes,
      uptimeSeconds,
    } = metrics;
    return {
      collectedAt,
      cpuPercent,
      cpuWindowMs,
      cpuLogicalCoreCount,
      systemTotalMemoryBytes,
      systemUsedMemoryBytes,
      diskTotalBytes,
      diskUsedBytes,
      rssBytes,
      heapUsedBytes,
      heapTotalBytes,
      uptimeSeconds,
    };
  }
}
