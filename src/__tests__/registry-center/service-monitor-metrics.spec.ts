import { describe, expect, it } from 'vitest';
import { ServiceMonitorMetricsUtil as Metrics } from '../../registry-center/monitor/service-monitor-metrics.util';

const sample = {
  collectedAt: '2026-11-25T00:00:00.000Z',
  cpuPercent: null,
  cpuWindowMs: null,
  rssBytes: 10,
  heapUsedBytes: 5,
  heapTotalBytes: 8,
  uptimeSeconds: 5,
};
describe('监控指标帧校验', () => {
  it('仅保留资源白名单字段，允许首个 CPU 采样窗口尚未完成', () => {
    const full = {
      ...sample,
      cpuLogicalCoreCount: 8,
      systemTotalMemoryBytes: 16 * 1024 ** 3,
      systemUsedMemoryBytes: 4 * 1024 ** 3,
      diskTotalBytes: 1024 ** 4,
      diskUsedBytes: 0,
    };
    expect(Metrics.parse({ ...sample, token: 'discard' })).toEqual(sample);
    expect(Metrics.parse(full)).toEqual(full);
  });
  it.each([
    { diskTotalBytes: 100, diskUsedBytes: 101 },
    { diskUsedBytes: 2 },
    { systemTotalMemoryBytes: 1, systemUsedMemoryBytes: 2 },
    { rssBytes: -1 },
    { heapUsedBytes: Infinity },
    { collectedAt: 'bad' },
    { cpuPercent: '4' },
  ])('忽略无效资源字段 %j', (fields) => {
    expect(() => Metrics.parse({ ...sample, ...fields })).toThrow(/指标格式错误/);
  });
  it('地址只用于展示，不允许 URL、非法端口或控制字符', () => {
    expect(Metrics.isAddress({ host: 'node-1', port: 3200 })).toBe(true);
    expect(Metrics.isAddress({ host: 'http://example.invalid', port: 1 })).toBe(false);
    expect(Metrics.isAddress({ host: 'local', port: 65536 })).toBe(false);
    expect(Metrics.isAddress({ host: 'a\nb', port: 1234 })).toBe(false);
  });
});
