import { DatabaseConfig } from '@nest-cloud/sdk';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, IsUrl, Max, Min } from 'class-validator';
import { SERVICE_MONITOR_DEFAULTS } from './constants/service-monitor.constants';

/**
 * config-service 配置校验。继承 DatabaseConfig（含 ServiceName/Port/DB 六项）。
 * config-service 本身是注册中心，不向注册中心注册自身，故无 RegistryUrl 校验。
 */
export class ConfigServiceConfig extends DatabaseConfig {
  @IsString()
  declare ControlPlaneToken?: string;

  @Type(() => Number)
  @IsInt()
  @Min(SERVICE_MONITOR_DEFAULTS.minIntervalMs)
  @Max(SERVICE_MONITOR_DEFAULTS.maxIntervalMs)
  ServiceMonitorIntervalMs: number = SERVICE_MONITOR_DEFAULTS.intervalMs;

  @IsOptional()
  @IsBoolean()
  declare TraceLogEnabled?: boolean;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsUrl({
    protocols: ['http', 'https'],
    require_protocol: true,
    require_tld: false,
    disallow_auth: true,
  })
  declare TraceLogLokiUrl?: string;

  @IsOptional()
  @IsBoolean()
  declare CallGraphEnabled?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100000)
  declare CallGraphMaxCallsPerRequest?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100000)
  declare CallGraphMaxSnapshotValuesPerCall?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1000)
  @Max(86400000)
  declare CallGraphSessionTimeoutMs?: number;
}
