import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsString, Max, Min } from 'class-validator';
import {
  MAX_INSTANCE_WEIGHT,
  MIN_INSTANCE_WEIGHT,
} from '../../constants/registry-weight.constants';

export class InstanceWeightForm {
  @IsString()
  @IsNotEmpty()
  id!: string;

  @IsString()
  @IsNotEmpty()
  leaseId!: string;

  // 使用原始 JSON 数值，避免全局隐式转换把 false 或空字符串当作零权重。
  @Transform(({ obj }) => obj.weight)
  @IsInt()
  @Min(MIN_INSTANCE_WEIGHT)
  @Max(MAX_INSTANCE_WEIGHT)
  weight!: number;
}
