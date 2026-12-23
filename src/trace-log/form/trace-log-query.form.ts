import { IsOptional, Matches } from 'class-validator';
import { TRACE_ID_PATTERN, TRACE_TIMESTAMP_PATTERN } from '../../constants/trace-log.constants';
import { TraceLogRangeForm } from './trace-log-range.form';

export class TraceLogQueryForm extends TraceLogRangeForm {
  @Matches(TRACE_ID_PATTERN, { message: 'traceId 必须是 32 位非全零十六进制字符' })
  traceId!: string;

  @IsOptional()
  @Matches(TRACE_TIMESTAMP_PATTERN, { message: '链路分页游标格式无效' })
  structureBeforeNs?: string;
}
