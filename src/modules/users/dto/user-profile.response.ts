import { ApiProperty } from '@nestjs/swagger';

const INSTANT = { type: String, format: 'date-time', example: '2026-12-03T10:15:00.000Z' } as const;

export class UserProfileResponse {
  @ApiProperty({ type: 'integer', example: 7 })
  id!: number;

  @ApiProperty({ example: 'user@example.com' })
  email!: string;

  @ApiProperty({ example: 'Zakhar' })
  name!: string;

  @ApiProperty({ ...INSTANT })
  created_at!: Date;

  @ApiProperty({ ...INSTANT })
  updated_at!: Date;

  @ApiProperty({
    ...INSTANT,
    nullable: true,
    description: 'The last password change or completed reset; null when unknown (no change since it was recorded).',
  })
  password_changed_at!: Date | null;
}
