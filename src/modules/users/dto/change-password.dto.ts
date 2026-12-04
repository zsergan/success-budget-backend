import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

import { NEW_PASSWORD_MAX_BYTES, NEW_PASSWORD_MIN_LENGTH } from '@shared/constants';
import { IsNewPassword } from '@shared/decorators/is-new-password.decorator';

export class ChangePasswordDto {
  @ApiProperty({ description: 'As stored, not trimmed; the new-password rules do not apply to it.' })
  @IsString()
  @IsNotEmpty()
  current_password!: string;

  @ApiProperty({
    minLength: NEW_PASSWORD_MIN_LENGTH,
    example: 'new-secret-42',
    description: `Not trimmed. At least ${NEW_PASSWORD_MIN_LENGTH} characters with a Latin letter and a digit, at most ${NEW_PASSWORD_MAX_BYTES} bytes in UTF-8.`,
  })
  @IsNewPassword()
  new_password!: string;
}
