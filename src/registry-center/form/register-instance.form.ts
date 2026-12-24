import { SERVICE_BASE_URL_OPTIONS } from '@nest-cloud/sdk';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  IsUUID,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';

export class BootIdentityForm {
  // 启动时间（微秒）和随机标识共同确定进程顺序。
  @Matches(/^\d{16}-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
  bootId!: string;
}

export class LeaseForm extends BootIdentityForm {
  @IsUUID()
  leaseId!: string;
}

export class RegisterInstanceForm extends BootIdentityForm {
  @IsString()
  @IsNotEmpty()
  id!: string;

  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsOptional()
  @IsUrl(SERVICE_BASE_URL_OPTIONS)
  baseUrl?: string;

  @ValidateIf((form: RegisterInstanceForm) => !form.baseUrl || form.host !== undefined)
  @IsString()
  @IsNotEmpty()
  host?: string;

  @ValidateIf((form: RegisterInstanceForm) => !form.baseUrl || form.port !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(65535)
  port?: number;

  @IsOptional()
  @IsString()
  group?: string;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}
