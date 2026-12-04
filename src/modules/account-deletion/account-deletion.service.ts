import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { AccountDeletionSession } from '@entities/account-deletion-session.entity';
import { User } from '@entities/user.entity';
import { UsersService } from '@modules/users/users.service';
import { lockUser } from '@modules/users/user-lock';
import { endPasswordResetChallenges } from '@modules/password-reset/password-reset-revocation';
import { ApiException } from '@shared/api.exception';
import { lockRows, readSnapshot, runWriteTransaction } from '@shared/utils';
import { DELETION_GRACE_PERIOD_MS, DELETION_SESSION_TTL_MS } from './account-deletion.constants';
import { hashDeletionToken, isDeletionTokenShaped, newDeletionToken } from './account-deletion-tokens';
import { readDeletionImpact } from './deletion-impact';
import { AccountFinalizer } from './account-finalizer';
import { AccountNotificationDelivery, enqueueAccountNotification } from './account-notifications';
import type { CreateDeletionSessionDto, RequestAccountDeletionDto } from './dto/account-deletion-requests.dto';
import type {
  AccountDeletionStatus,
  AccountLifecycleState,
  DeletionCancelled,
  DeletionSessionCreated,
} from './dto/account-deletion-responses';

// A session of an existing account, or the receipt a session of a deleted
// account leaves for a while.
type Resolved =
  | { kind: 'account'; session: AccountDeletionSession; user: User }
  | { kind: 'receipt'; session: AccountDeletionSession };

@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly usersService: UsersService,
    private readonly finalizer: AccountFinalizer,
    private readonly notifications: AccountNotificationDelivery,
  ) {}

  // Locks: user (S), then the new session, so the password compared is
  // still the stored one when the session is bound to the account version.
  async createSession(dto: CreateDeletionSessionDto): Promise<DeletionSessionCreated> {
    const rejection = new ApiException('INVALID_CREDENTIALS', HttpStatus.BAD_REQUEST);
    const user = await this.usersService.authenticate(dto.email, dto.password, rejection);

    if (!user.email_verified) {
      throw new ApiException('EMAIL_NOT_VERIFIED', HttpStatus.FORBIDDEN);
    }

    const token = newDeletionToken();
    const expiresAt = await runWriteTransaction(this.dataSource, async (manager) => {
      const current = await lockUser(manager, user.id, 'pessimistic_read');

      if (!current || current.password !== user.password) {
        throw rejection;
      }

      const now = new Date();
      const expires = new Date(now.getTime() + DELETION_SESSION_TTL_MS);
      await manager.getRepository(AccountDeletionSession).insert({
        token_hash: hashDeletionToken(token),
        user_id: current.id,
        auth_version: current.auth_version,
        created_at: now,
        expires_at: expires,
        cancelled_at: null,
        account_deleted_at: null,
        receipt_expires_at: null,
      });

      return expires;
    });

    return { deletion_token: token, expires_at: expiresAt, user_id: user.id, status: await this.status(token) };
  }

  async status(token: string | undefined): Promise<AccountDeletionStatus> {
    return readSnapshot(this.dataSource, async (manager) => {
      const now = new Date();

      return this.describe(manager, await this.resolve(manager, token, now), now);
    });
  }

  // The deletion session identifies the operation: a repeat with it
  // returns the committed outcome and never moves the deadline.
  async request(token: string | undefined, dto: RequestAccountDeletionDto): Promise<AccountDeletionStatus> {
    const resolved = await readSnapshot(this.dataSource, (manager) => this.resolve(manager, token, new Date()));

    if (resolved.kind === 'account') {
      if (resolved.session.cancelled_at) {
        throw sessionInvalid();
      }

      if (dto.mode === 'seven_days') {
        await this.schedule(resolved.session);
      } else {
        await this.finalizer.finalize(resolved.user.id, { kind: 'session', sessionId: resolved.session.id });
      }
    }

    return this.status(token);
  }

  // The deadline is compared with the server's clock under the user's lock,
  // which final deletion also takes: whichever commits first wins. A retry
  // of this session's own cancellation signs in again.
  // Locks: user (X), session (X).
  async cancel(token: string | undefined): Promise<DeletionCancelled> {
    const resolved = await readSnapshot(this.dataSource, (manager) => this.resolve(manager, token, new Date()));

    if (resolved.kind === 'receipt') {
      throw new ApiException('ACCOUNT_DELETION_CANCEL_CLOSED', HttpStatus.CONFLICT);
    }

    let cancelled = false;
    const accessToken = await runWriteTransaction(this.dataSource, async (manager) => {
      cancelled = false;
      const locked = await this.lockSession(manager, resolved.session);

      if (!locked) {
        throw new ApiException('ACCOUNT_DELETION_CANCEL_CLOSED', HttpStatus.CONFLICT);
      }

      const { user, session } = locked;
      const now = new Date();

      if (session.cancelled_at) {
        return this.usersService.issueAccessToken(user);
      }

      if (user.deletion_scheduled_for === null) {
        throw new ApiException('ACCOUNT_DELETION_NOT_PENDING', HttpStatus.CONFLICT);
      }

      if (now.getTime() >= user.deletion_scheduled_for.getTime()) {
        throw new ApiException('ACCOUNT_DELETION_CANCEL_CLOSED', HttpStatus.CONFLICT);
      }

      const authVersion = user.auth_version + 1;
      await manager
        .getRepository(User)
        .update(user.id, { deletion_requested_at: null, deletion_scheduled_for: null, auth_version: authVersion });
      await manager
        .getRepository(AccountDeletionSession)
        .update(session.id, { cancelled_at: now, auth_version: authVersion });
      await enqueueAccountNotification(manager, 'deletion_cancelled', user, now);
      cancelled = true;

      return this.usersService.issueAccessToken(Object.assign(user, { auth_version: authVersion }));
    });

    if (cancelled) {
      this.logger.log(`Account ${resolved.user.id} cancelled its deletion`);
      this.notifications.deliverSoon();
    }

    return { access_token: accessToken, status: await this.status(token) };
  }

  // Ends every access token and every other deletion session; this one
  // moves to the new version. Locks: user (X), session (X), the user's
  // password reset challenges (X), then queues the email.
  private async schedule(found: AccountDeletionSession): Promise<void> {
    const scheduled = await runWriteTransaction(this.dataSource, async (manager) => {
      const locked = await this.lockSession(manager, found);

      if (locked?.session.cancelled_at) {
        throw sessionInvalid();
      }

      if (!locked || locked.user.deletion_scheduled_for !== null) {
        return false;
      }

      const { user, session } = locked;
      const now = new Date();
      const authVersion = user.auth_version + 1;
      const deadline = new Date(now.getTime() + DELETION_GRACE_PERIOD_MS);
      await manager.getRepository(User).update(user.id, {
        deletion_requested_at: now,
        deletion_scheduled_for: deadline,
        auth_version: authVersion,
      });
      await manager.getRepository(AccountDeletionSession).update(session.id, { auth_version: authVersion });
      await endPasswordResetChallenges(manager, user.id, now);
      await enqueueAccountNotification(manager, 'deletion_scheduled', user, now, deadline);

      return true;
    });

    if (scheduled) {
      this.logger.log(`Account ${found.user_id} scheduled for deletion`);
      this.notifications.deliverSoon();
    }
  }

  private async resolve(manager: EntityManager, token: string | undefined, now: Date): Promise<Resolved> {
    if (!isDeletionTokenShaped(token)) {
      throw sessionInvalid();
    }

    const session = await manager
      .getRepository(AccountDeletionSession)
      .findOne({ where: { token_hash: hashDeletionToken(token) } });

    if (!session) {
      throw sessionInvalid();
    }

    if (session.account_deleted_at) {
      if (session.receipt_expires_at && session.receipt_expires_at > now) {
        return { kind: 'receipt', session };
      }

      throw sessionInvalid();
    }

    const user = session.user_id === null ? null : await manager.getRepository(User).findOneBy({ id: session.user_id });

    if (!user || !isUsable(session, user, now)) {
      throw sessionInvalid();
    }

    return { kind: 'account', session, user };
  }

  // The session's account (X), then the session (X), checked again under
  // the locks. null when the account no longer exists.
  private async lockSession(
    manager: EntityManager,
    found: AccountDeletionSession,
  ): Promise<{ user: User; session: AccountDeletionSession } | null> {
    const user = await lockUser(manager, found.user_id!);
    const [session] = await lockRows(manager, AccountDeletionSession, [found.id], 'exclusive');

    if (!user) {
      return null;
    }

    if (!session || !isUsable(session, user, new Date())) {
      throw sessionInvalid();
    }

    return { user, session };
  }

  private async describe(manager: EntityManager, resolved: Resolved, now: Date): Promise<AccountDeletionStatus> {
    const { session } = resolved;

    if (resolved.kind === 'receipt') {
      return {
        state: 'deleted',
        user_id: null,
        server_time: now,
        requested_at: null,
        scheduled_for: null,
        deleted_at: session.account_deleted_at,
        can_cancel: false,
        session_expires_at: session.receipt_expires_at!,
        impact: null,
      };
    }

    const { user } = resolved;
    const state = lifecycleState(user, now);

    return {
      state,
      user_id: user.id,
      server_time: now,
      requested_at: user.deletion_requested_at,
      scheduled_for: user.deletion_scheduled_for,
      deleted_at: null,
      can_cancel: state === 'pending',
      session_expires_at: session.expires_at,
      impact: await readDeletionImpact(manager, user.id),
    };
  }
}

export function lifecycleState(
  user: Pick<User, 'deletion_scheduled_for'>,
  now: Date,
): Exclude<AccountLifecycleState, 'deleted'> {
  if (user.deletion_scheduled_for === null) {
    return 'active';
  }

  return now < user.deletion_scheduled_for ? 'pending' : 'finalizing';
}

function isUsable(session: AccountDeletionSession, user: User, now: Date): boolean {
  return session.user_id === user.id && session.auth_version === user.auth_version && session.expires_at > now;
}

function sessionInvalid(): ApiException {
  return new ApiException('ACCOUNT_DELETION_SESSION_INVALID', HttpStatus.FORBIDDEN);
}
