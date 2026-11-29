import { BadRequestException } from '@nestjs/common';
import { Type } from 'class-transformer';
import { Equals, IsBoolean, IsDefined, IsOptional, ValidateNested } from 'class-validator';

export const CONSENT_VERSION = '2026-11-28';

export class ConsentChoiceDto {
  @Equals(CONSENT_VERSION, { message: 'Обновите страницу и ознакомьтесь с актуальными условиями.' }) version!: string;
  @Equals(true, { message: 'Подтвердите согласие на обработку персональных данных.' }) personalData!: boolean;
  @Equals(true, { message: 'Подтвердите принятие условий оферты.' }) offer!: boolean;
  @IsBoolean() marketing!: boolean;
}

export class RequiredConsentDto {
  @IsDefined({ message: 'Подтвердите необходимые согласия.' })
  @ValidateNested() @Type(() => ConsentChoiceDto) consents!: ConsentChoiceDto;
}

export class OptionalConsentDto {
  @IsOptional() @ValidateNested() @Type(() => ConsentChoiceDto) consents?: ConsentChoiceDto;
}

export function consentRecord(input: ConsentChoiceDto | undefined, source: string) {
  if (!input || input.version !== CONSENT_VERSION || input.personalData !== true || input.offer !== true || typeof input.marketing !== 'boolean') {
    throw new BadRequestException('Подтвердите согласие на обработку персональных данных и условия оферты.');
  }
  return { documentVersion: CONSENT_VERSION, personalData: true, offer: true, marketing: input.marketing, source, createdAt: new Date() };
}
