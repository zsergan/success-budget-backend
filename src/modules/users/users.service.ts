import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager, Repository } from 'typeorm';
import * as jwt from 'jsonwebtoken';
import * as bcrypt from 'bcrypt';

import { User } from '@entities/user.entity';
import { Space } from '@entities/space.entity';
import { SpaceMember } from '@entities/space-member.entity';
import type { CreateUserDto } from './dto/create-user.dto';
import type { LoginUserDto } from './dto/login-user.dto';
import type { VerifyUserDto } from './dto/verify-user.dto';
import type { UpdateProfileDto } from './dto/update-profile.dto';
import type { ChangePasswordDto } from './dto/change-password.dto';
import { credentialRetryAfter, withFailedCredential } from './credential-attempts';
import { lockUser } from './user-lock';
import { ConfirmationCodesService } from '@modules/confirmation-codes/confirmation-codes.service';
import { MailService } from '@modules/mail/mail.service';
import { createDefaultCategories, createSpaceWithOwner } from '@modules/spaces/space-setup';
import { endPasswordResetChallenges } from '@modules/password-reset/password-reset-revocation';
import { ApiException } from '@shared/api.exception';
import { RetryAfterException } from '@shared/retry-after.exception';
import { ConfirmationType, SpaceType } from '@shared/enums';
import { MAX_CONFIRMATION_CODE_ATTEMPTS, PASSWORD_HASH_ROUNDS } from '@shared/constants';
import { assertFound, constantTimeEquals, isDuplicateKey, runWriteTransaction } from '@shared/utils';
import type { AccessTokenPayload } from '@shared/types';
import type { EnvironmentVariables } from '@config/env.validation';

const DUMMY_PASSWORD_HASH = bcrypt.hashSync('dummy-password-for-constant-time-login', 10);

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly configService: ConfigService<EnvironmentVariables, true>,
    private readonly confirmationCodesService: ConfirmationCodesService,
    private readonly mailService: MailService,
  ) {}

  // Callers sign under the user's lock, with the auth_version read there.
  issueAccessToken(user: User): string {
    return this.generateAccessToken(user);
  }

  private generateAccessToken(user: User): string {
    const jwtSecret = this.configService.getOrThrow('JWT_SECRET', { infer: true });
    const payload: AccessTokenPayload = { id: user.id, ver: user.auth_version };
    return jwt.sign(payload, jwtSecret, { expiresIn: 60 * 60 * 24 * 90 });
  }

  async register(createUserDto: CreateUserDto): Promise<User> {
    return this.dataSource.transaction(async (manager) => {
      const user = await manager.getRepository(User).save(
        manager.getRepository(User).create({
          name: createUserDto.name,
          email: createUserDto.email,
          password: createUserDto.password,
        }),
      );

      await createSpaceWithOwner(
        manager,
        { name: 'Personal', type: SpaceType.PERSONAL, currency_id: createUserDto.base_currency_id },
        user.id,
      );

      return user;
    });
  }

  async registerAndSendConfirmation(createUserDto: CreateUserDto): Promise<User> {
    const user = await this.registerOrRefresh(createUserDto);

    // reserveSend() throws a 429 (RetryAfterException) instead of returning
    // when a prior attempt is still within its cooldown and unconfirmed -
    // the user/space/code rows already committed above are safe to retry
    // against on the next call, never duplicated.
    const reservation = await this.confirmationCodesService.reserveSend(user.id, ConfirmationType.EMAIL);

    if (reservation.shouldSend) {
      try {
        await this.mailService.sendConfirmationCode(user.email, reservation.code, reservation.expiresAt);
        await this.confirmationCodesService.markSent(reservation.id, reservation.attemptId);
      } catch (error) {
        await this.confirmationCodesService.markFailed(reservation.id, reservation.attemptId);
        throw error;
      }
    }

    return user;
  }

  async registerOrRefresh(createUserDto: CreateUserDto): Promise<User> {
    const existing = await this.findByEmail(createUserDto.email);

    if (existing) {
      return this.refreshUnverified(existing, createUserDto);
    }

    try {
      return await this.register(createUserDto);
    } catch (error) {
      if (!isDuplicateKey(error, 'UQ_users_email')) {
        throw error;
      }
    }

    // a concurrent registration for this email committed first
    const winner = await this.findByEmail(createUserDto.email);
    assertFound(winner);

    return this.refreshUnverified(winner, createUserDto);
  }

  async updateUnverified(id: number, createUserDto: CreateUserDto): Promise<User> {
    const password = await bcrypt.hash(createUserDto.password, PASSWORD_HASH_ROUNDS);

    await this.dataSource.transaction(async (manager) => {
      const user = await this.lockUser(manager, id);
      assertFound(user);

      // the caller's check ran before the lock; a verification may have committed since
      if (user.email_verified) {
        throw new ApiException('EMAIL_ALREADY_EXISTS', HttpStatus.BAD_REQUEST);
      }

      await manager.getRepository(User).update(id, { name: createUserDto.name, password });

      const spaceMember = await manager.getRepository(SpaceMember).findOneOrFail({ where: { user_id: id } });
      await manager.getRepository(Space).update(spaceMember.space_id, { currency_id: createUserDto.base_currency_id });
    });

    const user = await this.findById(id);
    assertFound(user);

    return user;
  }

  // Internal entry point (seed, tests): verifies the user without a code.
  async completeEmailVerification(userId: number): Promise<void> {
    await this.dataSource.transaction((manager) => this.initializeVerifiedUser(manager, userId));
  }

  async verifyEmail(verifyUserDto: VerifyUserDto): Promise<string> {
    const found = await this.findByEmail(verifyUserDto.email);

    if (!found) {
      throw new ApiException('NOT_FOUND', HttpStatus.NOT_FOUND);
    }

    // A rejected code is returned rather than thrown so the transaction
    // commits the attempt counter / expiry before the error reaches the client.
    const outcome = await this.dataSource.transaction(async (manager): Promise<HttpException | User> => {
      const user = await this.lockUser(manager, found.id);

      if (!user) {
        throw new ApiException('NOT_FOUND', HttpStatus.NOT_FOUND);
      }

      if (user.email_verified) {
        throw new ApiException('EMAIL_ALREADY_VERIFIED', HttpStatus.CONFLICT);
      }

      const confirmationCode = await this.confirmationCodesService.lockActive(user.id, ConfirmationType.EMAIL, manager);

      if (!confirmationCode) {
        throw new ApiException('NOT_FOUND', HttpStatus.NOT_FOUND);
      }

      if (confirmationCode.attempts >= MAX_CONFIRMATION_CODE_ATTEMPTS) {
        await this.confirmationCodesService.expire(confirmationCode.id, manager);
        return new ApiException('TOO_MANY_ATTEMPTS', HttpStatus.TOO_MANY_REQUESTS);
      }

      if (!constantTimeEquals(confirmationCode.confirmation_code, verifyUserDto.code)) {
        await this.confirmationCodesService.incrementAttempts(confirmationCode.id, manager);
        return new ApiException('INVALID_CREDENTIALS', HttpStatus.BAD_REQUEST);
      }

      await this.confirmationCodesService.expire(confirmationCode.id, manager);
      await this.initializeVerifiedUser(manager, user.id);

      return user;
    });

    if (outcome instanceof HttpException) {
      throw outcome;
    }

    return this.generateAccessToken(outcome);
  }

  async login(loginUserDto: LoginUserDto): Promise<string> {
    const { email, password } = loginUserDto;
    const user = await this.userRepository.findOne({ where: { email } });

    const isPasswordValid = await bcrypt.compare(password, user ? user.password : DUMMY_PASSWORD_HASH);

    if (!user || !isPasswordValid) {
      throw new ApiException('INVALID_CREDENTIALS', HttpStatus.UNAUTHORIZED);
    }

    if (!user.email_verified) {
      throw new ApiException('EMAIL_NOT_VERIFIED', HttpStatus.FORBIDDEN);
    }

    assertNotPendingDeletion(user);

    // The token is signed under the user's shared lock, and only if the
    // checked password is still current: a password reset holds the
    // exclusive lock, so a login racing it either finishes first and its
    // session is revoked, or sees the new password and is refused.
    return this.dataSource.transaction(async (manager) => {
      const current = await this.lockUser(manager, user.id, 'pessimistic_read');

      if (current && current.password === user.password) {
        assertNotPendingDeletion(current);
      }

      if (!current || current.password !== user.password || current.auth_version !== user.auth_version) {
        throw new ApiException('INVALID_CREDENTIALS', HttpStatus.UNAUTHORIZED);
      }

      return this.generateAccessToken(current);
    });
  }

  // Ends every session, this one included, and returns no token. The
  // current password is compared outside the transaction; under the lock
  // the session must still be current, so a change or reset that committed
  // in between wins and this one is refused.
  // Locks: user (X), the user's password reset challenges (X).
  async changePassword(userId: number, authVersion: number, dto: ChangePasswordDto): Promise<void> {
    const user = await this.findById(userId);
    assertCurrentSession(user, authVersion);
    await this.checkPassword(
      user,
      dto.current_password,
      new ApiException('CURRENT_PASSWORD_INVALID', HttpStatus.BAD_REQUEST),
    );
    const password = await bcrypt.hash(dto.new_password, PASSWORD_HASH_ROUNDS);

    await runWriteTransaction(this.dataSource, async (manager) => {
      const current = await this.lockUser(manager, userId);
      assertCurrentSession(current, authVersion);

      if (current.password !== user.password) {
        throw new UnauthorizedException();
      }

      const now = new Date();
      await manager
        .getRepository(User)
        .update(userId, { password, password_changed_at: now, auth_version: current.auth_version + 1 });
      await endPasswordResetChallenges(manager, userId, now);
    });
  }

  // The account with this email and password, for flows that sign in
  // without an access token. An unknown email costs the same bcrypt
  // comparison as a known one.
  async authenticate(email: string, password: string, rejection: HttpException): Promise<User> {
    const user = await this.findByEmail(email);

    if (!user) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      throw rejection;
    }

    await this.checkPassword(user, password, rejection);

    return user;
  }

  // Compares a password the account's owner entered, under the account's
  // wrong-password limit (429 PASSWORD_ATTEMPTS_RATE_LIMITED while it is
  // full). A wrong password is counted and committed before `rejection` is
  // thrown. Locks: user (X), to count.
  async checkPassword(user: User, password: string, rejection: HttpException): Promise<void> {
    const retryAfter = credentialRetryAfter(user, new Date());

    if (retryAfter !== null) {
      throw new RetryAfterException('PASSWORD_ATTEMPTS_RATE_LIMITED', retryAfter);
    }

    if (await bcrypt.compare(password, user.password)) {
      return;
    }

    await runWriteTransaction(this.dataSource, async (manager) => {
      const locked = await this.lockUser(manager, user.id);

      if (locked) {
        await manager.getRepository(User).update(user.id, withFailedCredential(locked, new Date()));
      }
    });

    throw rejection;
  }

  async getProfile(userId: number): Promise<User> {
    const user = await this.findById(userId);
    assertFound(user);

    return user;
  }

  async findById(id: number): Promise<User | null> {
    return this.userRepository.findOne({ where: { id } });
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.userRepository.findOne({ where: { email } });
  }

  private async refreshUnverified(existing: User, createUserDto: CreateUserDto): Promise<User> {
    if (existing.email_verified) {
      throw new ApiException('EMAIL_ALREADY_EXISTS', HttpStatus.BAD_REQUEST);
    }

    return this.updateUnverified(existing.id, createUserDto);
  }

  // The version access tokens must carry, or null when the account can use
  // none: it no longer exists or its deletion is pending.
  async findSessionVersion(id: number): Promise<number | null> {
    const user = await this.userRepository.findOne({
      select: { id: true, auth_version: true, deletion_scheduled_for: true },
      where: { id },
    });

    return user && user.deletion_scheduled_for === null ? user.auth_version : null;
  }

  // Locks: user (X). The session is checked again under the lock, so a
  // password change or a deletion request that committed first wins.
  async updateProfile(userId: number, authVersion: number, dto: UpdateProfileDto): Promise<User> {
    return runWriteTransaction(this.dataSource, async (manager) => {
      const user = await this.lockUser(manager, userId);
      assertCurrentSession(user, authVersion);

      await manager.getRepository(User).update(userId, { name: dto.name });

      return manager.getRepository(User).findOneByOrFail({ id: userId });
    });
  }

  private lockUser(
    manager: EntityManager,
    userId: number,
    mode: 'pessimistic_read' | 'pessimistic_write' = 'pessimistic_write',
  ): Promise<User | null> {
    return lockUser(manager, userId, mode);
  }

  // email_verified is set in the same transaction as the starter data, so
  // under the user lock it doubles as the "already initialized" marker.
  private async initializeVerifiedUser(manager: EntityManager, userId: number): Promise<void> {
    const user = await this.lockUser(manager, userId);
    assertFound(user);

    if (user.email_verified) {
      return;
    }

    await manager.getRepository(User).update(userId, { email_verified: 1 });

    // exactly one personal space is guaranteed here: it's created
    // transactionally in register(), and an unverified user has no JWT
    // (login() blocks unverified accounts), so there's no way to reach
    // POST /spaces and create another one before this point
    const spaceMember = await manager.getRepository(SpaceMember).findOneOrFail({ where: { user_id: userId } });
    const space = await manager.getRepository(Space).findOneOrFail({ where: { id: spaceMember.space_id } });

    await createDefaultCategories(manager, space.id);
  }
}

// The account still accepts the session that authenticated this request.
export function assertCurrentSession(user: User | null, authVersion: number): asserts user is User {
  if (!user || user.auth_version !== authVersion || user.deletion_scheduled_for !== null) {
    throw new UnauthorizedException();
  }
}

// Revealed only after the password was verified.
function assertNotPendingDeletion(user: User): void {
  if (user.deletion_scheduled_for !== null) {
    throw new ApiException('ACCOUNT_DELETION_PENDING', HttpStatus.FORBIDDEN, {
      scheduled_for: user.deletion_scheduled_for,
      server_time: new Date(),
    });
  }
}
