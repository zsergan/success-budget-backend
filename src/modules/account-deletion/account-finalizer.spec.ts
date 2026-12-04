import { HttpException } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';

import { AccountDeletionSession } from '@entities/account-deletion-session.entity';
import { AccountNotification } from '@entities/account-notification.entity';
import { Space } from '@entities/space.entity';
import { SpaceInvite } from '@entities/space-invite.entity';
import { SpaceInviteEmail } from '@entities/space-invite-email.entity';
import { SpaceMember } from '@entities/space-member.entity';
import { User } from '@entities/user.entity';
import { buildUser } from '@testing';
import { SpaceRole } from '@shared/enums';
import { LockSetChanged } from '@shared/utils';
import { AccountFinalizer } from './account-finalizer';
import type { AccountNotificationDelivery } from './account-notifications';

const mockLockUser = jest.fn();
const mockLockRows = jest.fn();
const mockDeleteSpaceRows = jest.fn();
const mockEnqueue = jest.fn();

jest.mock('@modules/users/user-lock', () => ({ lockUser: (...args: unknown[]) => mockLockUser(...args) }));
jest.mock('@modules/spaces/space-removal', () => ({
  deleteSpaceRows: (...args: unknown[]) => mockDeleteSpaceRows(...args),
}));
jest.mock('./account-notifications', () => ({
  AccountNotificationDelivery: class {},
  enqueueAccountNotification: (...args: unknown[]) => mockEnqueue(...args),
}));
jest.mock('@shared/utils', () => ({
  ...jest.requireActual('@shared/utils'),
  runWriteTransaction: (_dataSource: unknown, work: (manager: unknown) => unknown) => work(mockManager),
  lockRows: (...args: unknown[]) => mockLockRows(...args),
}));

const USER_ID = 3;

function member(id: number, spaceId: number, userId: number, role = SpaceRole.MEMBER, createdAt = id): SpaceMember {
  return { id, space_id: spaceId, user_id: userId, role, created_at: new Date(createdAt * 1000) } as SpaceMember;
}

const repositories = new Map<unknown, Record<string, jest.Mock>>();
const repository = (entity: unknown) => {
  if (!repositories.has(entity)) {
    repositories.set(entity, { findOneBy: jest.fn(), find: jest.fn(), delete: jest.fn(), update: jest.fn() });
  }

  return repositories.get(entity)!;
};
const builder = { update: jest.fn(), set: jest.fn(), where: jest.fn(), execute: jest.fn() };
const query = jest.fn();
const mockManager = {
  getRepository: repository,
  createQueryBuilder: () => builder,
  query,
} as unknown as EntityManager;

describe('AccountFinalizer', () => {
  const notifications = { deliverSoon: jest.fn() };
  const finalizer = new AccountFinalizer({} as DataSource, notifications as unknown as AccountNotificationDelivery);
  let user: User;
  let members: SpaceMember[];
  let memberships: () => SpaceMember[];
  let keys: { id: string }[];
  let session: AccountDeletionSession;

  function arrange() {
    repository(User).findOneBy.mockResolvedValue(user);
    repository(SpaceMember).find.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      where.user_id === USER_ID
        ? memberships()
        : members.filter((row) => row.space_id !== undefined).sort((a, b) => a.id - b.id),
    );
    repository(SpaceInvite).find.mockResolvedValue([{ id: 70 }]);
    mockLockRows.mockImplementation(async (_manager: unknown, entity: unknown, ids: unknown[]) => {
      if (entity === SpaceMember) return members.filter((row) => ids.includes(row.id));
      if (entity === SpaceInvite) return ids.map((id) => ({ id }));
      if (entity === AccountDeletionSession) return [session];

      return ids.map((id) => ({ id }));
    });
    mockLockUser.mockResolvedValue(user);
    query.mockImplementation(async (sql: string) => (sql.startsWith('SELECT id FROM idempotency_keys') ? keys : []));
  }

  beforeEach(() => {
    jest.resetAllMocks();
    repositories.clear();
    for (const step of ['update', 'set', 'where'] as const) builder[step].mockReturnValue(builder);
    user = buildUser({ id: USER_ID, email: ' A@B.com ', auth_version: 4 });
    // 10: alone in personal space 1; 11: owner of group 2 with 12 (joined later) and 13 (earlier);
    // 14: member of group 3 owned by 15
    members = [
      member(10, 1, USER_ID, SpaceRole.OWNER),
      member(11, 2, USER_ID, SpaceRole.OWNER, 5),
      member(12, 2, 7, SpaceRole.MEMBER, 9),
      member(13, 2, 8, SpaceRole.MEMBER, 6),
      member(14, 3, USER_ID),
      member(15, 3, 9, SpaceRole.OWNER),
    ];
    memberships = () => members.filter((row) => row.user_id === USER_ID);
    keys = [{ id: '40' }];
    session = {
      id: '9',
      user_id: USER_ID,
      auth_version: 4,
      expires_at: new Date(Date.now() + 60_000),
      cancelled_at: null,
    } as AccountDeletionSession;
    arrange();
  });

  it('deletes sole-member spaces, hands owned shared spaces over and removes the account', async () => {
    await expect(finalizer.finalize(USER_ID, { kind: 'session', sessionId: '9' })).resolves.toBe('deleted');

    expect(mockLockRows.mock.calls.map(([, entity, ids]) => [entity, ids])).toEqual([
      [SpaceMember, [10, 11, 12, 13, 14, 15]],
      [Space, [1, 2, 3]],
      [SpaceInvite, [70]],
      [AccountDeletionSession, ['9']],
    ]);
    expect(mockDeleteSpaceRows.mock.calls).toEqual([[mockManager, 1]]);
    expect(repository(SpaceMember).delete.mock.calls).toEqual([[11], [14]]);
    expect(repository(SpaceMember).update.mock.calls).toEqual([[13, { role: SpaceRole.OWNER }]]);
    expect(repository(SpaceInvite).delete).toHaveBeenCalledWith({ id: expect.anything() });
    expect(repository(SpaceInviteEmail).delete).toHaveBeenCalledWith({ email: 'a@b.com' });
    expect(query.mock.calls.map(([sql]) => String(sql).replace(/\s+/g, ' ').split(' ').slice(0, 3).join(' '))).toEqual([
      'SELECT id FROM',
      'DELETE FROM idempotency_keys',
      'UPDATE idempotency_keys SET',
      'UPDATE idempotency_keys SET',
      'UPDATE idempotency_keys SET',
      'INSERT INTO deleted_accounts',
    ]);
    expect(query.mock.calls[2]).toEqual([
      expect.stringContaining("JSON_SET(response_body, '$.transaction.description', NULL)"),
      [['40'], USER_ID, 'recorded'],
    ]);
    expect(String(query.mock.calls[3][0])).toContain("'$.transaction.author.user_id', NULL");
    expect(mockEnqueue).toHaveBeenCalledWith(mockManager, 'account_deleted', user, expect.any(Date));
    expect(repository(User).delete).toHaveBeenCalledWith(USER_ID);
    expect(notifications.deliverSoon).toHaveBeenCalled();
  });

  it('skips an account that no longer exists', async () => {
    repository(User).findOneBy.mockResolvedValue(null);

    await expect(finalizer.finalize(USER_ID, { kind: 'deadline' })).resolves.toBe('skipped');
    expect(mockLockRows).not.toHaveBeenCalled();
  });

  it('skips an account deleted while it waited for the lock', async () => {
    mockLockUser.mockResolvedValue(null);

    await expect(finalizer.finalize(USER_ID, { kind: 'deadline' })).resolves.toBe('skipped');
    expect(repository(User).delete).not.toHaveBeenCalled();
  });

  it.each([
    ['not scheduled', null, 'skipped'],
    ['not due yet', new Date(Date.now() + 60_000), 'skipped'],
    ['due', new Date(Date.now() - 1), 'deleted'],
  ])('at the deadline, an account %s is %s', async (_case, scheduledFor, outcome) => {
    user.deletion_scheduled_for = scheduledFor;

    await expect(finalizer.finalize(USER_ID, { kind: 'deadline' })).resolves.toBe(outcome);
    expect(notifications.deliverSoon).toHaveBeenCalledTimes(outcome === 'deleted' ? 1 : 0);
  });

  it('repeats a deletion after a restore without any email, only for accounts that existed then', async () => {
    user.created_at = new Date('2026-01-01T00:00:00.000Z');

    await expect(
      finalizer.finalize(USER_ID, { kind: 'restore', deletedAt: new Date('2025-12-31T00:00:00.000Z') }),
    ).resolves.toBe('skipped');
    expect(repository(AccountNotification).delete).not.toHaveBeenCalled();
    await expect(
      finalizer.finalize(USER_ID, { kind: 'restore', deletedAt: new Date('2026-02-01T00:00:00.000Z') }),
    ).resolves.toBe('deleted');
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(repository(AccountNotification).delete).toHaveBeenCalledWith({ user_id: USER_ID });
  });

  it.each([
    ['of another account', { user_id: 99 }],
    ['of an older version', { auth_version: 3 }],
    ['expired', { expires_at: new Date(Date.now() - 1) }],
    ['that cancelled', { cancelled_at: new Date() }],
  ])('refuses a session %s', async (_case, changes) => {
    Object.assign(session, changes);

    const error = await finalizer.finalize(USER_ID, { kind: 'session', sessionId: '9' }).catch((caught) => caught);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(403);
    expect(repository(User).delete).not.toHaveBeenCalled();
  });

  it('runs again when a membership appeared while the graph was locked', async () => {
    user.deletion_scheduled_for = new Date(0);
    let reads = 0;
    memberships = () => {
      reads++;

      return reads < 3 ? members.filter((row) => row.user_id === USER_ID) : [...members, member(16, 4, USER_ID)];
    };

    await expect(finalizer.finalize(USER_ID, { kind: 'deadline' }).catch((error) => error)).resolves.toBeInstanceOf(
      LockSetChanged,
    );
  });

  it('runs again when the member set changed between the read and the lock', async () => {
    const extra = member(16, 2, 20);
    let reads = 0;
    repository(SpaceMember).find.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.user_id === USER_ID) return members.filter((row) => row.user_id === USER_ID);
      reads++;

      return reads === 1 ? members : [...members, extra];
    });

    await expect(finalizer.finalize(USER_ID, { kind: 'deadline' }).catch((error) => error)).resolves.toBeInstanceOf(
      LockSetChanged,
    );
  });

  it('runs again when the email changed before the account was locked', async () => {
    mockLockUser.mockResolvedValue({ ...user, email: 'new@b.com', deletion_scheduled_for: new Date(0) });

    await expect(finalizer.finalize(USER_ID, { kind: 'deadline' }).catch((error) => error)).resolves.toBeInstanceOf(
      LockSetChanged,
    );
  });

  it('handles an account without spaces, invitations or stored results', async () => {
    members = [];
    keys = [];
    repository(SpaceInvite).find.mockResolvedValue([]);
    user.deletion_scheduled_for = new Date(0);

    await expect(finalizer.finalize(USER_ID, { kind: 'deadline' })).resolves.toBe('deleted');
    expect(repository(SpaceInvite).delete).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([sql]) => String(sql).startsWith('DELETE FROM idempotency_keys'))).toBe(false);
  });
});
