import { Logger } from '@nestjs/common';
import request from 'supertest';

import { type TestApp, createTestApp, createVerifiedMember, deleteUsers, PASSWORD } from './support/app';
import { AccountFinalizer } from '@modules/account-deletion/account-finalizer';
import { AccountNotificationDelivery } from '@modules/account-deletion/account-notifications';
import { MailDeliveryError, MailService } from '@modules/mail/mail.service';
import type { AccountLifecycleEmail } from '@modules/mail/account-lifecycle-email';

const HEADER = 'X-Account-Deletion-Token';

interface Account {
  userId: number;
  email: string;
  token: string;
}

describe('Account lifecycle emails, backup reconciliation and the deletion page (e2e)', () => {
  let testApp: TestApp;
  let delivery: AccountNotificationDelivery;
  let sent: AccountLifecycleEmail[];
  let logged: string[];
  const userIds: number[] = [];

  const server = () => testApp.app.getHttpServer();
  const openSession = async (email: string) =>
    (
      await request(server())
        .post('/api/v1/users/account-deletion/session')
        .send({ email, password: PASSWORD })
        .expect(201)
    ).body.deletion_token as string;
  const requestDeletion = (token: string, mode: string) =>
    request(server()).post('/api/v1/users/account-deletion/request').set(HEADER, token).send({ mode });
  const cancel = (token: string) => request(server()).post('/api/v1/users/account-deletion/cancel').set(HEADER, token);
  const outbox = (userId: number) =>
    testApp.dataSource.query(
      'SELECT id, kind, email, deadline, attempts, next_attempt_at FROM account_notifications WHERE user_id = ? ORDER BY id',
      [userId],
    ) as Promise<
      { id: string; kind: string; email: string; deadline: Date | null; attempts: number; next_attempt_at: Date }[]
    >;

  async function account(prefix: string): Promise<Account> {
    const member = await createVerifiedMember(testApp, `notify-${prefix}`);
    userIds.push(member.userId);
    const [user] = await testApp.dataSource.query('SELECT email FROM users WHERE id = ?', [member.userId]);

    return { userId: member.userId, email: user.email, token: member.token };
  }

  function mailWorks() {
    jest.spyOn(testApp.app.get(MailService), 'sendAccountLifecycleEmail').mockImplementation(async (email) => {
      sent.push(email);
    });
  }

  function mailFails(permanent: boolean) {
    jest
      .spyOn(testApp.app.get(MailService), 'sendAccountLifecycleEmail')
      .mockRejectedValue(new MailDeliveryError(permanent, permanent ? 'SMTP 550' : 'SMTP timeout'));
  }

  beforeAll(async () => {
    testApp = await createTestApp();
    delivery = testApp.app.get(AccountNotificationDelivery);
  });

  beforeEach(async () => {
    testApp.resetThrottling();
    await delivery.settle();
    sent = [];
    logged = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(String(args[0]));
      });
    }
  });

  afterEach(async () => {
    await delivery.settle();
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await testApp.dataSource.query('DELETE FROM account_deletion_sessions WHERE user_id IS NULL OR user_id IN (?)', [
        userIds,
      ]);
      await deleteUsers(testApp.dataSource, userIds);
    } finally {
      await testApp.app.close();
    }
  });

  describe('emails', () => {
    it('tells the exact deadline in UTC after scheduling, then forgets the address', async () => {
      mailWorks();
      const user = await account('scheduled');

      const scheduled = await requestDeletion(await openSession(user.email), 'seven_days').expect(200);
      await delivery.settle();

      expect(sent).toEqual([
        {
          kind: 'deletion_scheduled',
          to: user.email,
          deadline: new Date(scheduled.body.scheduled_for),
          manageUrl: `${new URL(process.env.PUBLIC_WEB_ORIGIN!).origin}/delete-account`,
        },
      ]);
      expect(await outbox(user.userId)).toEqual([]);
      expect(logged.join('\n')).not.toContain(user.email);
    });

    it('retries a failed send later without touching the deletion', async () => {
      mailFails(false);
      const user = await account('retry');

      const scheduled = await requestDeletion(await openSession(user.email), 'seven_days').expect(200);
      await delivery.settle();

      const [queued] = await outbox(user.userId);
      expect(queued).toMatchObject({ kind: 'deletion_scheduled', attempts: 1 });
      expect(queued.next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 50_000);
      const [stored] = await testApp.dataSource.query('SELECT deletion_scheduled_for FROM users WHERE id = ?', [
        user.userId,
      ]);
      expect(stored.deletion_scheduled_for.toISOString()).toBe(scheduled.body.scheduled_for);

      jest.restoreAllMocks();
      mailWorks();
      await expect(delivery.attempt(queued.id, new Date(Date.now() + 61_000))).resolves.toBe('sent');

      expect(sent).toHaveLength(1);
      expect(await outbox(user.userId)).toEqual([]);
    });

    it('gives up on a permanent failure and drops the address', async () => {
      mailFails(true);
      const user = await account('permanent');

      await requestDeletion(await openSession(user.email), 'seven_days').expect(200);
      await delivery.settle();

      expect(await outbox(user.userId)).toEqual([]);
      expect(logged.some((line) => line.includes('deletion_scheduled') && line.includes('SMTP 550'))).toBe(true);
      expect(logged.join('\n')).not.toContain(user.email);
    });

    it('replaces an unsent scheduling email when the deletion is cancelled', async () => {
      mailFails(false);
      const user = await account('cancelled');
      const token = await openSession(user.email);
      await requestDeletion(token, 'seven_days').expect(200);
      await delivery.settle();

      jest.restoreAllMocks();
      mailWorks();
      await cancel(token).expect(200);
      await delivery.settle();

      expect(sent.map((email) => email.kind)).toEqual(['deletion_cancelled']);
      expect(await outbox(user.userId)).toEqual([]);
    });

    it('drops an unsent cancellation email when the deletion is scheduled again', async () => {
      mailFails(false);
      const other = await account('reschedule-other');
      await requestDeletion(await openSession(other.email), 'seven_days').expect(200);
      const user = await account('reschedule');
      const first = await openSession(user.email);
      await requestDeletion(first, 'seven_days').expect(200);
      await cancel(first).expect(200);
      await delivery.settle();
      expect(await outbox(user.userId)).toEqual([expect.objectContaining({ kind: 'deletion_cancelled', attempts: 1 })]);

      const rescheduled = await requestDeletion(await openSession(user.email), 'seven_days').expect(200);
      await delivery.settle();
      const queued = await outbox(user.userId);
      expect(queued).toEqual([expect.objectContaining({ kind: 'deletion_scheduled' })]);

      jest.restoreAllMocks();
      mailWorks();
      const later = new Date(Date.now() + 61_000);
      await expect(delivery.attempt(queued[0].id, later)).resolves.toBe('sent');

      expect(sent).toEqual([
        expect.objectContaining({
          kind: 'deletion_scheduled',
          to: user.email,
          deadline: new Date(rescheduled.body.scheduled_for),
        }),
      ]);
      expect(await outbox(user.userId)).toEqual([]);
      expect(await outbox(other.userId)).toEqual([expect.objectContaining({ kind: 'deletion_scheduled' })]);
    });

    it('confirms a completed deletion, and keeps only the id and time of the account', async () => {
      mailWorks();
      const user = await account('deleted');

      await requestDeletion(await openSession(user.email), 'immediate').expect(200);
      await delivery.settle();

      expect(sent).toEqual([{ kind: 'account_deleted', to: user.email }]);
      expect(await outbox(user.userId)).toEqual([]);
      const tombstones = await testApp.dataSource.query('SELECT * FROM deleted_accounts WHERE user_id = ?', [
        user.userId,
      ]);
      expect(tombstones).toEqual([{ user_id: user.userId, deleted_at: expect.any(Date) }]);
    });

    it('drops emails left unsent after the delivery window', async () => {
      mailFails(false);
      const user = await account('expired');
      await requestDeletion(await openSession(user.email), 'seven_days').expect(200);
      await delivery.settle();
      await testApp.dataSource.query(
        'UPDATE account_notifications SET expires_at = NOW(3) - INTERVAL 1 SECOND, next_attempt_at = NOW(3) WHERE user_id = ?',
        [user.userId],
      );

      await delivery.processDue();

      expect(await outbox(user.userId)).toEqual([]);
    });
  });

  describe('reconciling a restored backup', () => {
    it('deletes again, without an email, an account deleted after the backup', async () => {
      mailWorks();
      const user = await account('restored');
      const finalizer = testApp.app.get(AccountFinalizer);

      const before = await finalizer.finalize(user.userId, {
        kind: 'restore',
        deletedAt: new Date(Date.now() - 86_400_000),
      });
      const after = await finalizer.finalize(user.userId, { kind: 'restore', deletedAt: new Date() });
      await delivery.settle();

      expect(before).toBe('skipped');
      expect(after).toBe('deleted');
      expect(sent).toEqual([]);
      expect(await testApp.dataSource.query('SELECT id FROM users WHERE id = ?', [user.userId])).toEqual([]);
    });
  });

  describe('reconciling a restored backup', () => {
    it('removes the queued emails of the accounts it deletes, and only theirs', async () => {
      mailFails(false);
      const restored = await account('restore-queued');
      const newer = await account('restore-newer');
      const other = await account('restore-other');
      for (const queued of [restored, newer, other]) {
        await requestDeletion(await openSession(queued.email), 'seven_days').expect(200);
      }
      await delivery.settle();
      expect(await outbox(restored.userId)).toHaveLength(1);
      const finalizer = new AccountFinalizer(testApp.dataSource);

      await expect(finalizer.finalize(restored.userId, { kind: 'restore', deletedAt: new Date() })).resolves.toBe(
        'deleted',
      );
      await expect(
        finalizer.finalize(newer.userId, { kind: 'restore', deletedAt: new Date(Date.now() - 86_400_000) }),
      ).resolves.toBe('skipped');

      expect(await testApp.dataSource.query('SELECT id FROM users WHERE id = ?', [restored.userId])).toEqual([]);
      expect(await outbox(restored.userId)).toEqual([]);
      expect(await outbox(newer.userId)).toHaveLength(1);
      expect(await outbox(other.userId)).toHaveLength(1);

      jest.restoreAllMocks();
      mailWorks();
      const later = new Date(Date.now() + 2 * 60 * 60_000);
      const queued: { id: string }[] = await testApp.dataSource.query(
        'SELECT id FROM account_notifications WHERE user_id IN (?)',
        [[restored.userId, newer.userId, other.userId]],
      );
      for (const { id } of queued) {
        await delivery.attempt(id, later);
      }
      await expect(finalizer.finalize(restored.userId, { kind: 'restore', deletedAt: new Date() })).resolves.toBe(
        'skipped',
      );

      expect(sent.map((email) => email.to)).not.toContain(restored.email);
      expect(sent.map((email) => email.to)).toEqual(expect.arrayContaining([newer.email, other.email]));
      expect(await outbox(restored.userId)).toEqual([]);
    });
  });

  describe('GET /delete-account', () => {
    it('serves the page and its assets outside the API prefix, with a self-only script policy', async () => {
      const page = await request(server()).get('/delete-account').expect(200);

      expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(page.headers['referrer-policy']).toBe('no-referrer');
      expect(page.headers['set-cookie']).toBeUndefined();
      const csp = page.headers['content-security-policy'] as string;
      expect(csp.split(';').find((directive) => directive.startsWith('script-src'))).toBe("script-src 'self'");
      expect(csp).toContain("form-action 'self'");
      expect(page.text).toContain('Delete your Success Budget account');

      const script = await request(server()).get('/delete-account/assets/delete-account.js').expect(200);
      const style = await request(server()).get('/delete-account/assets/delete-account.css').expect(200);
      expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8');
      expect(style.headers['content-type']).toBe('text/css; charset=utf-8');
      await request(server()).get('/api/v1/delete-account').expect(404);
    });
  });
});
