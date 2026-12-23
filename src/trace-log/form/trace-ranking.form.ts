import { Type } from 'class-transformer';
import { IsInt, IsOptional, Matches, Min, Max, MaxLength } from 'class-validator';
import { TRACE_LOG_SERVICE_PATTERN } from '../../constants/trace-log.constants';
import { TraceLogRangeForm } from './trace-log-range.form';

export class TraceRankingForm extends TraceLogRangeForm {
  @IsOptional()
  @Matches(TRACE_LOG_SERVICE_PATTERN)
  service?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(86400000)
  thresholdMs = 1000;
}

export class SlowRequestsForm extends TraceRankingForm {
  @Matches(/^[A-Z]{1,16}$/)
  method!: string;

  @MaxLength(512)
  @Matches(/^\/[^?#\s]*$/)
  route!: string;
}
