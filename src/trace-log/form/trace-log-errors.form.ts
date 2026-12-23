import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import {
  TRACE_LOG_ERROR_KINDS,
  TRACE_LOG_ERRORS,
  TRACE_LOG_SERVICE_PATTERN,
} from '../../constants/trace-log.constants';
import type { TraceLogErrorFilters } from '../trace-log.types';
import { TraceLogRangeForm } from './trace-log-range.form';

export class TraceLogErrorsForm extends TraceLogRangeForm implements TraceLogErrorFilters {
  @IsOptional()
  @Matches(TRACE_LOG_SERVICE_PATTERN, { message: '服务名称格式无效' })
  service?: string;

  @IsOptional()
  @IsIn(TRACE_LOG_ERROR_KINDS, { message: '错误类型无效' })
  kind?: TraceLogErrorFilters['kind'];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(400)
  @Max(599)
  status?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(TRACE_LOG_ERRORS.maxRangeMinutes)
  rangeMinutes?: number;
}
