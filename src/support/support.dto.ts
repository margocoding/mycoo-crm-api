import { Transform, Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, IsUUID, Length, Max, Min } from 'class-validator';
import { SupportCategory, SupportStatus } from '../../generated/prisma/enums.js';

export class SupportMessageDto {
  @IsUUID() requestId!: string;
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @Length(1, 10000) body!: string;
}
export class CreateSupportTicketDto extends SupportMessageDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @Length(3, 160) subject!: string;
  @IsEnum(SupportCategory) category!: SupportCategory;
}
export class SupportListDto {
  @IsOptional() @IsEnum(SupportStatus) status?: SupportStatus;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page = 1;
}
export class SupportMessagesDto {
  @IsOptional() @IsString() @Length(1, 100) before?: string;
}
export class SupportStatusDto { @IsEnum(SupportStatus) status!: SupportStatus; }
export class SupportReadDto { @IsString() @Length(1, 100) messageId!: string; }
