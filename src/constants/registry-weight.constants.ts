/** 旧租约从与实例 ID 配对的固定标记迁移，新租约使用 UUID。 */
export const LEGACY_REGISTRY_LEASE_ID = 'legacy';

/** 未配置权重的实例使用注册中心协议的默认值。 */
export const DEFAULT_INSTANCE_WEIGHT = 100;

/** 可写入注册中心的实例权重范围。 */
export const MIN_INSTANCE_WEIGHT = 0;
export const MAX_INSTANCE_WEIGHT = 1000;
