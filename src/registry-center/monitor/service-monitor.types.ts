import type { ProcessMetricsSnapshot, ProcessMetricsAddress } from '@nest-cloud/sdk';

export interface ServiceMonitorTarget extends ProcessMetricsAddress {
  id: string;
  name: string;
}

export type ServiceMonitorResource = 'cpu' | 'memory' | 'disk';

export interface ServiceMonitorRow extends ServiceMonitorTarget {
  registryId?: string;
  leaseId?: string;
  status: 'pending' | 'available' | 'stale' | 'unmonitored';
  metrics?: ProcessMetricsSnapshot;
  highUsage?: ServiceMonitorResource[];
}

export interface ServiceMonitorConnection {
  publish(metrics: unknown): void;
  disconnect(): void;
}

export interface ServiceMonitorCacheEntry {
  row: ServiceMonitorRow;
  receivedAt?: number;
  highUsageSince?: Partial<Record<ServiceMonitorResource, number>>;
}
