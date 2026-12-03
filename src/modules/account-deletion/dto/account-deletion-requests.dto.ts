import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';

export const DELETION_MODES = ['seven_days', 'immediate'] as const;
export type DeletionMode = (typeof DELETION_MODES)[number];

export class CreateDeletionSessionDto {
  @ApiProperty({ maxLength: 255, example: 'user@example.com' })
  @IsNotEmpty()
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @ApiProperty({ description: 'As stored, not trimmed.' })
  @IsString()
  @IsNotEmpty()
  password!: string;
}

export class RequestAccountDeletionDto {
  @ApiProperty({
    enum: DELETION_MODES,
    description: 'seven_days: delete at requested_at + 7 days unless cancelled; immediate: delete now.',
  })
  @IsIn(DELETION_MODES)
  mode!: DeletionMode;
}
