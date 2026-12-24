import type { ServiceInstance as SdkServiceInstance } from '@nest-cloud/sdk';

export interface ServiceInstance extends SdkServiceInstance {
  weight?: number;
}

/** 租约时间由存储层在注册或续约时生成。 */
export type RegistryRegistration = Omit<
  RegistryInstance,
  | 'lastHeartbeat'
  | 'disabled'
  | 'heartbeatSuccessStreak'
  | 'availabilityUpdatedAt'
  | 'leaseId'
  | 'weight'
  | 'weightUpdatedAt'
> & { bootId: string };

export type HeartbeatResult =
  | { success: true }
  | { success: false; reason: 'missing' | 'expired' | 'stale-lease' };

export interface RegistryInstance extends ServiceInstance {
  bootId?: string;
  /** 旧租约可能未记录连续成功次数。 */
  heartbeatSuccessStreak?: number;
  /** 控制台已暂停该实例参与服务发现，租约仍可续约。 */
  disabled?: true;
  /** 最近一次流量开关变更的时间，用于多个中心回切时合并相反的操作。 */
  availabilityUpdatedAt?: number;
  /** 实例 ID 可复用，权重命令还要匹配其租约代次。 */
  leaseId?: string;
  weightUpdatedAt?: number;
}

export type RecoveryLease =
  | { kind: 'remove'; instance: RegistryInstance; cutoff: number }
  | {
      kind: 'update';
      instance: RegistryInstance;
      registeredAt?: number;
      availabilityChanged: boolean;
      recreatedLease?: boolean;
    };

export type MemoryLeaseChange =
  | 'register'
  | 'heartbeat'
  | 'availability'
  | 'weight'
  | 'unregister'
  | 'expire';

export interface RegistryWeightChange {
  id: string;
  leaseId: string;
  weight: number;
}

export type RegistryWeightResult = RegistryInstance | 'missing' | 'stale-lease';

export type RegistryInstanceHealth = 'healthy' | 'warning' | 'critical';

export type RegistryServiceHealth = RegistryInstanceHealth | 'unavailable';

export interface RegistryInstanceSummary extends RegistryInstance {
  health: RegistryInstanceHealth;
  leaseId: string;
  weight: number;
}

export type RegistryStorageType = 'memory' | 'redis';

export type RegistryAuditEventType =
  | 'register'
  | 'unregister'
  | 'disable'
  | 'enable'
  | 'weight'
  | 'expire'
  | 'heartbeat-miss'
  | 'discover-miss';

export interface RegistryAuditEvent {
  id: string;
  type: RegistryAuditEventType;
  timestamp: string;
  serviceName: string;
  instanceId?: string;
  group?: string;
  host?: string;
  port?: number;
  message?: string;
  metadata?: Record<string, any>;
}

export interface RegistryMetricSnapshot {
  registerCount: number;
  unregisterCount: number;
  heartbeatSuccessCount: number;
  heartbeatFailureCount: number;
  expireCount: number;
  discoverCount: number;
  discoverMissCount: number;
}

export interface RegistryOverview {
  storageType: RegistryStorageType;
  serviceCount: number;
  instanceCount: number;
  groupCount: number;
  auditCount: number;
  latestHeartbeatAt?: string;
  latestChangeAt?: string;
  heartbeat: {
    healthyInstanceCount: number;
    timedOutInstanceCount: number;
  };
  metrics: RegistryMetricSnapshot;
}

export interface RegistryServiceQuery {
  search?: string;
  group?: string;
}

export interface RegistryServiceSummary {
  name: string;
  instanceCount: number;
  health: RegistryServiceHealth;
  healthScore: number | null;
  groups: string[];
  latestHeartbeat: number;
  latestHeartbeatAt?: string;
  instances: RegistryInstanceSummary[];
}
