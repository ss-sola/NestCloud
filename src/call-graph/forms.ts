import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

import { CALL_GRAPH_LIMITS } from '../constants/probe-limits.constants';

export class ProjectForm {
  @IsString()
  @IsNotEmpty()
  @Matches(CALL_GRAPH_LIMITS.projectId, { message: '项目 ID 格式无效' })
  project!: string;
}
export class RouteForm extends ProjectForm {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  routeId!: string;
}
export class StartForm extends ProjectForm {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  routeId?: string;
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
  after = 0;
}
