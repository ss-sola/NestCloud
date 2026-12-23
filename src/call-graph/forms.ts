import { Type } from 'class-transformer';
import { LIVE_WIRE, type LiveCaptureLevel } from '@nest-cloud/sdk';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CALL_GRAPH_LIMITS, LIVE_MODES } from '../constants/probe-limits.constants';

export class ProjectForm {
  @IsString()
  @Matches(CALL_GRAPH_LIMITS.projectId, { message: '服务标识格式无效' })
  project!: string;

  @IsOptional()
  @IsUUID()
  instanceId?: string;
}

export class RouteForm extends ProjectForm {
  @IsString()
  @Matches(/\S/, { message: '请选择接口' })
  @MaxLength(CALL_GRAPH_LIMITS.routeIdLength)
  routeId!: string;
}

export class StartForm extends RouteForm {
  @IsOptional()
  @IsIn(LIVE_MODES)
  mode?: (typeof LIVE_MODES)[number];

  @IsOptional()
  @IsIn(LIVE_WIRE.captureLevels, { message: '采集内容无效' })
  captureLevel?: LiveCaptureLevel;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(LIVE_WIRE.maxSampleRate)
  sampleRate?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(LIVE_WIRE.maxRequestsPerSecond)
  maxRequestsPerSecond?: number;

  @IsOptional()
  @IsString()
  @Matches(CALL_GRAPH_LIMITS.filterId, { message: '链路 ID 格式无效' })
  traceId?: string;

  @IsOptional()
  @IsString()
  @Matches(CALL_GRAPH_LIMITS.filterId, { message: '用户 ID 格式无效' })
  userId?: string;
}

export class SessionForm {
  @IsUUID()
  sessionId!: string;
}

export class EventQuery extends SessionForm {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  after = 0;
}
