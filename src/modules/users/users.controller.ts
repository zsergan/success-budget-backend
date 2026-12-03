import {
  Body,
  ClassSerializerInterceptor,
  Controller,
  Get,
  Patch,
  Post,
  Request,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { UsersService } from './users.service';
import { CreateUserDto } from './dto/create-user.dto';
import { LoginUserDto } from './dto/login-user.dto';
import { VerifyUserDto } from './dto/verify-user.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { UserProfileResponse } from './dto/user-profile.response';
import type { AuthedRequest } from '@shared/types';
import { Public } from '@shared/decorators/public.decorator';

@ApiTags('users')
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseInterceptors(ClassSerializerInterceptor)
  @Post('register')
  async register(@Body() createUserDto: CreateUserDto) {
    return this.usersService.registerAndSendConfirmation(createUserDto);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('verify-email')
  async verifyEmail(@Body() verifyUser: VerifyUserDto) {
    return this.usersService.verifyEmail(verifyUser);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({
    summary: 'Sign in',
    description:
      'Returns an access token as plain text. A completed password reset revokes every token issued before ' +
      'it; requests with such a token get 401.',
  })
  @Post('login')
  async login(@Body() loginUserDto: LoginUserDto) {
    return this.usersService.login(loginUserDto);
  }

  @ApiBearerAuth()
  @UseInterceptors(ClassSerializerInterceptor)
  @ApiOkResponse({ type: UserProfileResponse })
  @Get('profile')
  async getProfile(@Request() req: AuthedRequest) {
    return this.usersService.getProfile(req.user.id);
  }

  @ApiBearerAuth()
  @UseInterceptors(ClassSerializerInterceptor)
  @ApiOperation({
    summary: "Change the caller's name",
    description: 'Only the name; the password, sessions and password_changed_at stay as they are.',
  })
  @ApiOkResponse({ type: UserProfileResponse })
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED: name missing, blank, over 255, or another field.' })
  @ApiUnauthorizedResponse({ description: 'The session ended, also by a deletion request or password change.' })
  @Patch('profile')
  async updateProfile(@Request() req: AuthedRequest, @Body() dto: UpdateProfileDto) {
    return this.usersService.updateProfile(req.user.id, req.user.authVersion, dto);
  }
}
