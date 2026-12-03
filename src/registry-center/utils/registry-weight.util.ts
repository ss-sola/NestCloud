import { randomUUID } from 'node:crypto';
import {
  DEFAULT_INSTANCE_WEIGHT,
  LEGACY_REGISTRY_LEASE_ID,
} from '../../constants/registry-weight.constants';
import type { RegistryInstance } from '../registry.types';

export class RegistryWeightUtil {
  static leaseId(instance: RegistryInstance): string {
    return instance.leaseId ?? LEGACY_REGISTRY_LEASE_ID;
  }

  static weight(instance: RegistryInstance): number {
    return instance.weight ?? DEFAULT_INSTANCE_WEIGHT;
  }

  static onRegister(previous?: RegistryInstance | null) {
    return {
      leaseId: previous ? this.leaseId(previous) : randomUUID(),
      weight: previous ? this.weight(previous) : DEFAULT_INSTANCE_WEIGHT,
      weightUpdatedAt: previous?.weightUpdatedAt,
    };
  }

  static forDiscovery(instance: RegistryInstance) {
    return { ...instance, weight: this.weight(instance) };
  }

  static change(instance: RegistryInstance, weight: number): boolean {
    if (this.weight(instance) === weight) return false;
    instance.weight = weight;
    instance.weightUpdatedAt = Math.max(Date.now(), (instance.weightUpdatedAt ?? 0) + 1);
    return true;
  }

  static restoreFromFallback(
    next: RegistryInstance,
    shared: RegistryInstance,
    local: RegistryInstance,
  ): void {
    const sameLease = this.leaseId(local) === this.leaseId(shared);
    const latest =
      sameLease && (local.weightUpdatedAt ?? 0) > (shared.weightUpdatedAt ?? 0) ? local : shared;
    next.leaseId = this.leaseId(shared);
    next.weight = this.weight(latest);
    next.weightUpdatedAt = latest.weightUpdatedAt;
  }
}
