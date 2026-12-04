import { HttpException } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';

import { AccountDeletionSession } from '@entities/account-deletion-session.entity';
import { User } from '@entities/user.entity';
import type { UsersService } from '@modules/users/users.service';
import { buildUser } from '@testing';
import { AccountDeletionService, lifecycleState } from './account-deletion.service';
import type { AccountFinalizer } from './account-finalizer';
import type { AccountNotificationDelivery } from './account-notifications';
import { hashDeletionToken, newDeletionToken } from './account-deletion-tokens';

const mockLockUser = jest.fn();
const mockLockRows = jest.fn();
const mockEndChallenges = jest.fn();
const mockEnqueue = jest.fn();
const mockImpact = jest.fn();

jest.mock('@modules/users/user-lock', () => ({ lockUser: (...args: unknown[]) => mockLockUser(...args) }));
jest.mock('@modules/password-reset/password-reset-revocation', () => ({
  endPasswordResetChallenges: (...args: unknown[]) => mockEndChallenges(...args),
}));
jest.mock('./deletion-impact', () => ({ readDeletionImpact: (...args: unknown[]) => mockImpact(...args) }));
jest.mock('./account-notifications', () => ({
  AccountNotificationDelivery: class {},
  enqueueAccountNotification: (...args: unknown[]) => mockEnqueue(...args),
}));
jest.mock('@shared/utils', () => ({
  ...jest.requireActual('@shared/utils'),
  runWriteTransaction: (_dataSource: unknown, work: (manager: unknown) => unknown) => work(mockManager),
  readSnapshot: (_dataSource: unknown, work: (manager: unknown) => unknown) => work(mockManager),
  lockRows: (...args: unknown[]) => mockLockRows(...args),
}));

const sessions = { insert: jest.fn(), findOne: jest.fn(), update: jest.fn() };
const users = { findOneBy: jest.fn(), update: jest.fn() };
const mockManager = {
  getRepository: (entity: unknown) => (entity === AccountDeletionSession ? sessions : users),
} as unknown as EntityManager;

const DAY = 24 * 60 * 60 * 1000;

function session(overrides: Partial<AccountDeletionSession> = {}): AccountDeletionSession {
  return {
    id: '9',
    token_hash: 'h',
    user_id: 3,
    auth_version: 4,
    created_at: new Date(),
    expires_at: new Date(Date.now() + 60_000),
    cancelled_at: null,
    account_deleted_at: null,
    receipt_expires_at: null,
    ...overrides,
  };
}

const errorCode = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );

  expect(error).toBeInstanceOf(HttpException);

  return [(error as HttpException).getStatus(), ((error as HttpException).getResponse() as { code: string }).code];
};

describe('AccountDeletionService', () => {
  const usersService = { authenticate: jest.fn(), issueAccessToken: jest.fn() };
  const finalizer = { finalize: jest.fn() };
  const notifications = { deliverSoon: jest.fn() };
  const service = new AccountDeletionService(
    {} as DataSource,
    usersService as unknown as UsersService,
    finalizer as unknown as AccountFinalizer,
    notifications as unknown as AccountNotificationDelivery,
  );
  const token = newDeletionToken();
  let user: User;

  // The session behind `token` and its account, as reads and locks find them.
  function stored(found: AccountDeletionSession | null, account: User | null = user) {
    sessions.findOne.mockResolvedValue(found);
    users.findOneBy.mockResolvedValue(account);
    mockLockUser.mockResolvedValue(account);
    mockLockRows.mockResolvedValue(found ? [found] : []);
    users.update.mockImplementation(async (_id: number, changes: object) => account && Object.assign(account, changes));
    sessions.update.mockImplementation(async (_id: string, changes: object) => found && Object.assign(found, changes));
  }

  beforeEach(() => {
    jest.resetAllMocks();
    user = buildUser({ id: 3, auth_version: 4, email_verified: 1, password: 'hash' });
    mockImpact.mockResolvedValue({ deleted_spaces: [], kept_spaces: [] });
    usersService.issueAccessToken.mockReturnValue('access-token');
  });

  describe('createSession', () => {
    it('binds a hashed token to the current auth version', async () => {
      usersService.authenticate.mockResolvedValue(user);
      mockLockUser.mockResolvedValue(user);
      sessions.findOne.mockImplementation(async ({ where }) => ({ ...session(), token_hash: where.token_hash }));
      users.findOneBy.mockResolvedValue(user);

      const created = await service.createSession({ email: 'a@b.com', password: 'pw' });

      expect(created.deletion_token).toMatch(/^adt_/);
      expect(mockLockUser).toHaveBeenCalledWith(mockManager, 3, 'pessimistic_read');
      expect(sessions.insert).toHaveBeenCalledWith(
        expect.objectContaining({ token_hash: hashDeletionToken(created.deletion_token), user_id: 3, auth_version: 4 }),
      );
      expect(created.status).toMatchObject({ state: 'active', user_id: 3 });
      expect(created.user_id).toBe(3);
    });

    it('names the authenticated account even when it is deleted before the answer', async () => {
      usersService.authenticate.mockResolvedValue(user);
      mockLockUser.mockResolvedValue(user);
      sessions.findOne.mockImplementation(async ({ where }) => ({
        ...session({ user_id: null, account_deleted_at: new Date(), receipt_expires_at: new Date(Date.now() + DAY) }),
        token_hash: where.token_hash,
      }));

      const created = await service.createSession({ email: 'a@b.com', password: 'pw' });

      expect(created.user_id).toBe(3);
      expect(created.status).toMatchObject({ state: 'deleted', user_id: null });
    });

    it('refuses an unverified account', async () => {
      usersService.authenticate.mockResolvedValue({ ...user, email_verified: 0 });

      expect(await errorCode(service.createSession({ email: 'a@b.com', password: 'pw' }))).toEqual([
        403,
        'EMAIL_NOT_VERIFIED',
      ]);
    });

    it.each([
      ['the password changed', { password: 'other' }],
      ['the account is gone', null],
    ])('refuses when %s before the session is stored', async (_case, locked) => {
      usersService.authenticate.mockResolvedValue(user);
      mockLockUser.mockResolvedValue(locked && { ...user, ...locked });

      expect(await errorCode(service.createSession({ email: 'a@b.com', password: 'pw' }))).toEqual([
        400,
        'INVALID_CREDENTIALS',
      ]);
      expect(sessions.insert).not.toHaveBeenCalled();
    });
  });

  describe('status', () => {
    it.each([
      ['no token', undefined, session()],
      ['a malformed token', 'adt_short', session()],
      ['an unknown token', token, null],
      ['an expired session', token, session({ expires_at: new Date(Date.now() - 1) })],
      ['a session of an older version', token, session({ auth_version: 3 })],
      ['a session without its user', token, session({ user_id: null })],
      ['an expired receipt', token, session({ account_deleted_at: new Date(), receipt_expires_at: new Date(0) })],
    ])('refuses %s', async (_case, value, found) => {
      stored(found);

      expect(await errorCode(service.status(value))).toEqual([403, 'ACCOUNT_DELETION_SESSION_INVALID']);
    });

    it('refuses a session whose account no longer exists', async () => {
      stored(session(), null);

      expect(await errorCode(service.status(token))).toEqual([403, 'ACCOUNT_DELETION_SESSION_INVALID']);
    });

    it('reads a receipt as deleted, without impact', async () => {
      const deletedAt = new Date();
      const receiptEnds = new Date(Date.now() + DAY);
      stored(session({ user_id: null, account_deleted_at: deletedAt, receipt_expires_at: receiptEnds }));

      await expect(service.status(token)).resolves.toMatchObject({
        state: 'deleted',
        user_id: null,
        deleted_at: deletedAt,
        session_expires_at: receiptEnds,
        impact: null,
        can_cancel: false,
      });
    });

    it('reads a pending account with its deadline and impact', async () => {
      const scheduledFor = new Date(Date.now() + DAY);
      user.deletion_scheduled_for = scheduledFor;
      stored(session());

      await expect(service.status(token)).resolves.toMatchObject({
        state: 'pending',
        user_id: 3,
        scheduled_for: scheduledFor,
        can_cancel: true,
        impact: { deleted_spaces: [], kept_spaces: [] },
      });
    });
  });

  describe('request', () => {
    it('schedules seven days ahead, ends other sessions and reset codes, and queues the email', async () => {
      const found = session();
      stored(found);

      await service.request(token, { mode: 'seven_days' });

      const [[id, changes]] = users.update.mock.calls;
      expect(id).toBe(3);
      expect(changes.deletion_scheduled_for.getTime() - changes.deletion_requested_at.getTime()).toBe(7 * DAY);
      expect(changes.auth_version).toBe(5);
      expect(sessions.update).toHaveBeenCalledWith('9', { auth_version: 5 });
      expect(mockEndChallenges).toHaveBeenCalledWith(mockManager, 3, changes.deletion_requested_at);
      expect(mockEnqueue).toHaveBeenCalledWith(
        mockManager,
        'deletion_scheduled',
        user,
        changes.deletion_requested_at,
        changes.deletion_scheduled_for,
      );
      expect(notifications.deliverSoon).toHaveBeenCalled();
    });

    it('never moves a deadline that is already set', async () => {
      user.deletion_scheduled_for = new Date(Date.now() + DAY);
      stored(session());

      await service.request(token, { mode: 'seven_days' });

      expect(users.update).not.toHaveBeenCalled();
      expect(notifications.deliverSoon).not.toHaveBeenCalled();
    });

    it('does nothing when the account went away before the lock', async () => {
      stored(session());
      mockLockUser.mockResolvedValue(null);

      await service.request(token, { mode: 'seven_days' }).catch(() => undefined);

      expect(users.update).not.toHaveBeenCalled();
    });

    it.each([
      ['read', session({ cancelled_at: new Date() }), null],
      ['locked', session(), session({ cancelled_at: new Date() })],
    ])('refuses a session that cancelled the deletion when %s', async (_case, found, locked) => {
      stored(found);
      mockLockRows.mockResolvedValue([locked ?? found]);

      expect(await errorCode(service.request(token, { mode: 'seven_days' }))).toEqual([
        403,
        'ACCOUNT_DELETION_SESSION_INVALID',
      ]);
    });

    it('refuses a session that changed version before the lock', async () => {
      stored(session());
      mockLockUser.mockResolvedValue({ ...user, auth_version: 5 });

      expect(await errorCode(service.request(token, { mode: 'seven_days' }))).toEqual([
        403,
        'ACCOUNT_DELETION_SESSION_INVALID',
      ]);
    });

    it('deletes at once through the finalizer', async () => {
      stored(session());

      await service.request(token, { mode: 'immediate' });

      expect(finalizer.finalize).toHaveBeenCalledWith(3, { kind: 'session', sessionId: '9' });
    });

    it('answers a repeat after deletion with the receipt', async () => {
      stored(
        session({ user_id: null, account_deleted_at: new Date(), receipt_expires_at: new Date(Date.now() + DAY) }),
      );

      await expect(service.request(token, { mode: 'immediate' })).resolves.toMatchObject({ state: 'deleted' });
      expect(finalizer.finalize).not.toHaveBeenCalled();
    });
  });

  describe('cancel', () => {
    it('clears the schedule, consumes the session, queues the email and signs in', async () => {
      user.deletion_scheduled_for = new Date(Date.now() + DAY);
      user.deletion_requested_at = new Date();
      stored(session());

      const result = await service.cancel(token);

      expect(users.update).toHaveBeenCalledWith(3, {
        deletion_requested_at: null,
        deletion_scheduled_for: null,
        auth_version: 5,
      });
      expect(sessions.update).toHaveBeenCalledWith('9', { cancelled_at: expect.any(Date), auth_version: 5 });
      expect(mockEnqueue).toHaveBeenCalledWith(mockManager, 'deletion_cancelled', user, expect.any(Date));
      expect(usersService.issueAccessToken).toHaveBeenCalledWith(expect.objectContaining({ id: 3, auth_version: 5 }));
      expect(notifications.deliverSoon).toHaveBeenCalled();
      expect(result.access_token).toBe('access-token');
    });

    it('signs in again on a retry of its own cancellation', async () => {
      stored(session({ cancelled_at: new Date() }));

      await expect(service.cancel(token)).resolves.toMatchObject({ access_token: 'access-token' });
      expect(users.update).not.toHaveBeenCalled();
      expect(notifications.deliverSoon).not.toHaveBeenCalled();
    });

    it('has nothing to cancel on an active account', async () => {
      stored(session());

      expect(await errorCode(service.cancel(token))).toEqual([409, 'ACCOUNT_DELETION_NOT_PENDING']);
    });

    it('is closed at the deadline', async () => {
      user.deletion_scheduled_for = new Date(Date.now() - 1);
      stored(session());

      expect(await errorCode(service.cancel(token))).toEqual([409, 'ACCOUNT_DELETION_CANCEL_CLOSED']);
    });

    it('is closed once the account was deleted', async () => {
      stored(session());
      mockLockUser.mockResolvedValue(null);

      expect(await errorCode(service.cancel(token))).toEqual([409, 'ACCOUNT_DELETION_CANCEL_CLOSED']);
    });

    it('is closed for a receipt', async () => {
      stored(
        session({ user_id: null, account_deleted_at: new Date(), receipt_expires_at: new Date(Date.now() + DAY) }),
      );

      expect(await errorCode(service.cancel(token))).toEqual([409, 'ACCOUNT_DELETION_CANCEL_CLOSED']);
    });
  });
});

describe('lifecycleState', () => {
  const deadline = new Date('2026-12-10T10:15:00.000Z');

  it('is active without a schedule', () => {
    expect(lifecycleState({ deletion_scheduled_for: null }, deadline)).toBe('active');
  });

  it('is pending up to the millisecond before the deadline', () => {
    expect(lifecycleState({ deletion_scheduled_for: deadline }, new Date(deadline.getTime() - 1))).toBe('pending');
  });

  it('is finalizing at the deadline and after it', () => {
    expect(lifecycleState({ deletion_scheduled_for: deadline }, deadline)).toBe('finalizing');
    expect(lifecycleState({ deletion_scheduled_for: deadline }, new Date(deadline.getTime() + 1))).toBe('finalizing');
  });
});
