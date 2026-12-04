import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiSecurity,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';

import { Public } from '@shared/decorators/public.decorator';
import { RequestHeader } from '@shared/decorators/request-header.decorator';
import { RETRY_AFTER_HEADER } from '@shared/swagger';
import { AccountDeletionService } from './account-deletion.service';
import { DELETION_TOKEN_HEADER } from './account-deletion.constants';
import { CreateDeletionSessionDto, RequestAccountDeletionDto } from './dto/account-deletion-requests.dto';
import {
  AccountDeletionStatus,
  DeletionCancelled,
  DeletionImpact,
  DeletionSessionCreated,
  ImpactNewOwner,
} from './dto/account-deletion-responses';

export const DELETION_SESSION_SECURITY = 'account-deletion-session';

const SESSION_INVALID =
  'ACCOUNT_DELETION_SESSION_INVALID: the X-Account-Deletion-Token header is missing, unknown, expired or ended ' +
  '(password changed or reset, deletion requested by another session, cancelled). Never 401.';
const NETWORK_LIMIT = { description: 'TOO_MANY_REQUESTS: limit for the network address.', headers: RETRY_AFTER_HEADER };

// No access token on these routes: a deletion session, created from the
// email and password, authorizes them and nothing else.
@ApiTags('account deletion')
@ApiExtraModels(DeletionImpact, ImpactNewOwner)
@Public()
@Controller('users/account-deletion')
export class AccountDeletionController {
  constructor(private readonly accountDeletionService: AccountDeletionService) {}

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('session')
  @ApiOperation({
    summary: 'Verify the email and password and open a 15-minute deletion session',
    description: 'Works in every state but deleted, also while deletion is pending and sign-in is refused.',
  })
  @ApiCreatedResponse({ type: DeletionSessionCreated })
  @ApiBadRequestResponse({
    description:
      'INVALID_CREDENTIALS: no account with this email, or a wrong password (counted). VALIDATION_FAILED. Never 401.',
  })
  @ApiForbiddenResponse({ description: 'EMAIL_NOT_VERIFIED.' })
  @ApiTooManyRequestsResponse({
    description:
      'PASSWORD_ATTEMPTS_RATE_LIMITED: 10 wrong passwords for the account this hour. TOO_MANY_REQUESTS: limit for ' +
      'the network address.',
    headers: RETRY_AFTER_HEADER,
  })
  async createSession(@Body() dto: CreateDeletionSessionDto): Promise<DeletionSessionCreated> {
    return this.accountDeletionService.createSession(dto);
  }

  @ApiSecurity(DELETION_SESSION_SECURITY)
  @Get('status')
  @ApiOperation({
    summary: 'The lifecycle state, deadline and what deletion does',
    description: 'After the deletion, sessions that were valid get a receipt (state deleted) for 24 hours.',
  })
  @ApiOkResponse({ type: AccountDeletionStatus })
  @ApiForbiddenResponse({ description: SESSION_INVALID })
  async status(@RequestHeader(DELETION_TOKEN_HEADER) token?: string): Promise<AccountDeletionStatus> {
    return this.accountDeletionService.status(token);
  }

  @ApiSecurity(DELETION_SESSION_SECURITY)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('request')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Schedule the deletion in seven days, or delete now',
    description:
      'seven_days ends every access token and every other deletion session; a repeat keeps the deadline. Retry ' +
      'with the same session and body after a lost response, or read status.',
  })
  @ApiOkResponse({ type: AccountDeletionStatus, description: 'The state after the call.' })
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED.' })
  @ApiForbiddenResponse({ description: `${SESSION_INVALID} Also a session that cancelled the deletion.` })
  @ApiTooManyRequestsResponse(NETWORK_LIMIT)
  async request(
    @RequestHeader(DELETION_TOKEN_HEADER) token: string | undefined,
    @Body() dto: RequestAccountDeletionDto,
  ): Promise<AccountDeletionStatus> {
    return this.accountDeletionService.request(token, dto);
  }

  @ApiSecurity(DELETION_SESSION_SECURITY)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Cancel a pending deletion and sign in again',
    description: 'Allowed while server_time is before scheduled_for. Uses the session up for anything but status.',
  })
  @ApiOkResponse({ type: DeletionCancelled })
  @ApiForbiddenResponse({ description: SESSION_INVALID })
  @ApiConflictResponse({
    description:
      'ACCOUNT_DELETION_NOT_PENDING: nothing to cancel. ACCOUNT_DELETION_CANCEL_CLOSED: the deadline passed or ' +
      'the account is being or has been deleted.',
  })
  @ApiTooManyRequestsResponse(NETWORK_LIMIT)
  async cancel(@RequestHeader(DELETION_TOKEN_HEADER) token?: string): Promise<DeletionCancelled> {
    return this.accountDeletionService.cancel(token);
  }
}
