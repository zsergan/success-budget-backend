import type { ConfigService } from '@nestjs/config';
import type { DataSource, EntityManager } from 'typeorm';

import type { AccountNotification } from '@entities/account-notification.entity';
import { MailDeliveryError, type MailService } from '@modules/mail/mail.service';
import { AccountNotificationDelivery, enqueueAccountNotification } from './account-notifications';

const HOUR = 60 * 60 * 1000;

function notification(overrides: Partial<AccountNotification> = {}): AccountNotification {
  return {
    id: '5',
    kind: 'deletion_scheduled',
    user_id: 3,
    email: 'a@b.com',
    deadline: new Date('2026-12-10T10:15:00.000Z'),
    created_at: new Date(),
    expires_at: new Date(Date.now() + HOUR),
    attempts: 1,
    attempt_id: 7,
    next_attempt_at: new Date(),
    ...overrides,
  };
}

describe('enqueueAccountNotification', () => {
  const repository = { delete: jest.fn(), insert: jest.fn() };
  const manager = { getRepository: () => repository } as unknown as EntityManager;
  const now = new Date('2026-12-03T10:00:00.000Z');

  beforeEach(() => jest.resetAllMocks());

  it('queues a scheduling email with its deadline for 72 hours, dropping an unsent cancellation', async () => {
    const deadline = new Date('2026-12-10T10:00:00.000Z');

    await enqueueAccountNotification(manager, 'deletion_scheduled', { id: 3, email: 'a@b.com' }, now, deadline);

    expect(repository.delete).toHaveBeenCalledWith({
      user_id: 3,
      kind: expect.objectContaining({ value: ['deletion_cancelled'] }),
    });
    expect(repository.insert).toHaveBeenCalledWith({
      kind: 'deletion_scheduled',
      user_id: 3,
      email: 'a@b.com',
      deadline,
      created_at: now,
      expires_at: new Date('2026-12-06T10:00:00.000Z'),
      next_attempt_at: now,
    });
  });

  it.each([
    ['deletion_cancelled', ['deletion_scheduled']],
    ['account_deleted', ['deletion_scheduled', 'deletion_cancelled', 'account_deleted']],
  ] as const)('drops the unsent emails a %s email makes wrong', async (kind, superseded) => {
    await enqueueAccountNotification(manager, kind, { id: 3, email: 'a@b.com' }, now);

    const [[where]] = repository.delete.mock.calls;
    expect(where.user_id).toBe(3);
    expect(where.kind.value).toEqual(superseded);
    expect(repository.insert).toHaveBeenCalledWith(expect.objectContaining({ kind, deadline: null }));
  });
});

describe('AccountNotificationDelivery', () => {
  const repository = { delete: jest.fn(), find: jest.fn(), findOneBy: jest.fn(), update: jest.fn() };
  const builder = { update: jest.fn(), set: jest.fn(), where: jest.fn(), execute: jest.fn() };
  const dataSource = { getRepository: () => repository, createQueryBuilder: () => builder } as unknown as DataSource;
  const mail = { sendAccountLifecycleEmail: jest.fn() };
  const config = { getOrThrow: () => 'https://app.example.com/' } as unknown as ConfigService;
  let delivery: AccountNotificationDelivery;

  function claims(row: AccountNotification | null) {
    builder.execute.mockResolvedValue({ affected: row ? 1 : 0 });
    repository.findOneBy.mockResolvedValue(row);
  }

  beforeEach(() => {
    jest.resetAllMocks();
    for (const step of ['update', 'set', 'where'] as const) builder[step].mockReturnValue(builder);
    repository.delete.mockResolvedValue({ affected: 0 });
    delivery = new AccountNotificationDelivery(dataSource, mail as unknown as MailService, config as never);
  });

  it.each([
    [
      notification(),
      {
        kind: 'deletion_scheduled',
        to: 'a@b.com',
        deadline: new Date('2026-12-10T10:15:00.000Z'),
        manageUrl: 'https://app.example.com/delete-account',
      },
    ],
    [
      notification({ kind: 'deletion_cancelled', deadline: null }),
      { kind: 'deletion_cancelled', to: 'a@b.com', manageUrl: 'https://app.example.com/delete-account' },
    ],
    [notification({ kind: 'account_deleted', deadline: null }), { kind: 'account_deleted', to: 'a@b.com' }],
  ])('sends a claimed %#, then deletes the row of this attempt', async (row, message) => {
    claims(row);

    await expect(delivery.attempt('5')).resolves.toBe('sent');

    expect(mail.sendAccountLifecycleEmail).toHaveBeenCalledWith(message);
    expect(repository.delete).toHaveBeenCalledWith({ id: '5', attempt_id: 7 });
  });

  it('skips a row another attempt claimed', async () => {
    claims(null);

    await expect(delivery.attempt('5')).resolves.toBe('skipped');
    expect(mail.sendAccountLifecycleEmail).not.toHaveBeenCalled();
  });

  it('schedules a retry after a temporary failure', async () => {
    claims(notification({ attempts: 2 }));
    mail.sendAccountLifecycleEmail.mockRejectedValue(new MailDeliveryError(false, 'timeout'));
    const before = Date.now();

    await expect(delivery.attempt('5')).resolves.toBe('retry');

    const [[where, changes]] = repository.update.mock.calls;
    expect(where).toEqual({ id: '5', attempt_id: 7 });
    expect(changes.next_attempt_at.getTime()).toBeGreaterThanOrEqual(before + 5 * 60_000);
    expect(repository.delete).not.toHaveBeenCalled();
  });

  it.each([
    ['a permanent failure', new MailDeliveryError(true, 'SMTP 550'), 1],
    ['the last attempt', new MailDeliveryError(false, 'timeout'), 5],
    ['an unexpected error', new Error('boom'), 5],
  ])('gives up after %s and drops the address', async (_case, error, attempts) => {
    claims(notification({ attempts }));
    mail.sendAccountLifecycleEmail.mockRejectedValue(error);

    await expect(delivery.attempt('5')).resolves.toBe('failed');
    expect(repository.delete).toHaveBeenCalledWith({ id: '5', attempt_id: 7 });
  });

  it('gives up on a row whose attempts ran out without a result', async () => {
    claims(notification({ attempts: 6 }));

    await expect(delivery.attempt('5')).resolves.toBe('failed');
    expect(mail.sendAccountLifecycleEmail).not.toHaveBeenCalled();
  });

  it('survives a failed claim', async () => {
    builder.execute.mockRejectedValue(new Error('Connection lost'));

    await expect(delivery.attempt('5')).resolves.toBe('skipped');
  });

  it('purges expired rows and sends the due ones', async () => {
    repository.delete.mockResolvedValueOnce({ affected: 2 });
    repository.find.mockResolvedValue([{ id: '5' }, { id: '6' }]);
    claims(notification());

    await expect(delivery.processDue()).resolves.toBe(2);
    expect(mail.sendAccountLifecycleEmail).toHaveBeenCalledTimes(2);
  });

  it('survives a failed run and runs once at a time', async () => {
    repository.delete.mockRejectedValueOnce(new Error('Connection lost'));
    await expect(delivery.processDue()).resolves.toBe(0);

    let finish!: (rows: unknown[]) => void;
    repository.find.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const first = delivery.processDue();
    await expect(delivery.processDue()).resolves.toBe(0);
    finish([]);
    await expect(first).resolves.toBe(0);
  });

  it('starts at boot, settles its runs and stops at shutdown', async () => {
    repository.find.mockResolvedValue([]);

    delivery.onApplicationBootstrap();
    await delivery.settle();
    await delivery.beforeApplicationShutdown();
    delivery.deliverSoon();
    delivery.onModuleDestroy();

    expect(repository.find).toHaveBeenCalledTimes(1);
    await expect(delivery.processDue()).resolves.toBe(0);
  });
});
