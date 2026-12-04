import { ConfigService } from '@nestjs/config';
import * as jwt from 'jsonwebtoken';
import request from 'supertest';

import { createOpenApiDocument, okResponseSchema, schemaErrors } from './support/openapi';
import { type TestApp, createTestApp, createVerifiedMember, deleteUsers, PASSWORD, uniqueEmail } from './support/app';
import { MailService } from '@modules/mail/mail.service';
import { PasswordResetService } from '@modules/password-reset/password-reset.service';
import { UsersService } from '@modules/users/users.service';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const HEADER = 'X-Account-Deletion-Token';

interface Account {
  userId: number;
  spaceId: number;
  email: string;
  token: string;
}

describe('Account deletion sessions, scheduling and cancellation (e2e)', () => {
  let testApp: TestApp;
  const userIds: number[] = [];

  const server = () => testApp.app.getHttpServer();
  const login = (email: string, password = PASSWORD) =>
    request(server()).post('/api/v1/users/login').send({ email, password });
  const profile = (token: string) =>
    request(server()).get('/api/v1/users/profile').set('Authorization', `Bearer ${token}`);
  const openSession = (email: string, password = PASSWORD) =>
    request(server()).post('/api/v1/users/account-deletion/session').send({ email, password });
  const status = (token: string) => request(server()).get('/api/v1/users/account-deletion/status').set(HEADER, token);
  const requestDeletion = (token: string, mode = 'seven_days') =>
    request(server()).post('/api/v1/users/account-deletion/request').set(HEADER, token).send({ mode });
  const cancel = (token: string) => request(server()).post('/api/v1/users/account-deletion/cancel').set(HEADER, token);

  async function account(prefix: string): Promise<Account> {
    const member = await createVerifiedMember(testApp, `deletion-${prefix}`);
    userIds.push(member.userId);
    const [user] = await testApp.dataSource.query('SELECT email FROM users WHERE id = ?', [member.userId]);

    return { ...member, email: user.email };
  }

  async function session(email: string): Promise<string> {
    const response = await openSession(email).expect(201);

    return response.body.deletion_token;
  }

  async function stored(userId: number) {
    const [user] = await testApp.dataSource.query(
      'SELECT auth_version, deletion_requested_at, deletion_scheduled_for FROM users WHERE id = ?',
      [userId],
    );

    return user;
  }

  beforeAll(async () => {
    testApp = await createTestApp();
  });

  beforeEach(() => testApp.resetThrottling());

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    try {
      await testApp.dataSource.query('DELETE FROM password_reset_challenges WHERE user_id IN (?)', [[0, ...userIds]]);
      await deleteUsers(testApp.dataSource, userIds);
    } finally {
      await testApp.app.close();
    }
  });

  describe('POST /users/account-deletion/session', () => {
    it('opens a 15-minute session for an active account and reports what deletion would do', async () => {
      const user = await account('open');
      const before = Date.now();

      const response = await openSession(user.email).expect(201);

      expect(response.body.deletion_token).toMatch(/^adt_[A-Za-z0-9_-]{43}$/);
      const expiresIn = Date.parse(response.body.expires_at) - before;
      expect(expiresIn).toBeGreaterThan(15 * 60 * 1000 - 5000);
      expect(expiresIn).toBeLessThanOrEqual(15 * 60 * 1000 + 1000);
      expect(response.body.user_id).toBe(user.userId);
      expect(response.body.status).toMatchObject({
        state: 'active',
        user_id: user.userId,
        requested_at: null,
        scheduled_for: null,
        deleted_at: null,
        can_cancel: false,
        session_expires_at: response.body.expires_at,
        impact: { deleted_spaces: [{ id: user.spaceId, name: 'Personal', type: 'personal' }], kept_spaces: [] },
      });
      const document = createOpenApiDocument(testApp.app);
      expect(
        schemaErrors(document, okResponseSchema(document, '/account-deletion/session', 'post'), response.body),
      ).toEqual([]);
      const [row] = await testApp.dataSource.query(
        'SELECT token_hash FROM account_deletion_sessions WHERE user_id = ?',
        [user.userId],
      );
      expect(row.token_hash).not.toContain(response.body.deletion_token);
    });

    it('answers a wrong password or an unknown email with 400, counting the wrong password', async () => {
      const user = await account('wrong');

      const wrong = await openSession(user.email, 'wrong-password-1').expect(400);
      const unknown = await openSession(uniqueEmail('deletion-unknown')).expect(400);

      expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
      expect(unknown.body.code).toBe('INVALID_CREDENTIALS');
      expect(wrong.body).not.toHaveProperty('user_id');
      const [row] = await testApp.dataSource.query('SELECT credential_failed_attempts FROM users WHERE id = ?', [
        user.userId,
      ]);
      expect(row.credential_failed_attempts).toBe(1);
    });

    it('refuses an unverified account after checking its password', async () => {
      const usersService = testApp.app.get(UsersService);
      const email = uniqueEmail('deletion-unverified');
      const user = await usersService.register({
        name: 'E2E',
        email,
        password: PASSWORD,
        base_currency_id: testApp.currencyId,
      });
      userIds.push(user.id);

      expect((await openSession(email).expect(403)).body.code).toBe('EMAIL_NOT_VERIFIED');
      expect((await openSession(email, 'wrong-password-1').expect(400)).body.code).toBe('INVALID_CREDENTIALS');
    });

    it('shares the account limit of wrong passwords with password change', async () => {
      const user = await account('limit');
      await testApp.dataSource.query(
        'UPDATE users SET credential_failed_attempts = 10, credential_window_started_at = NOW(3) WHERE id = ?',
        [user.userId],
      );

      const refused = await openSession(user.email).expect(429);

      expect(refused.body.code).toBe('PASSWORD_ATTEMPTS_RATE_LIMITED');
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    });

    it('limits calls from one network address', async () => {
      const email = uniqueEmail('deletion-network');

      for (let attempt = 1; attempt <= 5; attempt++) {
        await openSession(email).expect(400);
      }

      expect((await openSession(email).expect(429)).body.code).toBe('TOO_MANY_REQUESTS');
    });
  });

  describe('credentials', () => {
    it('cannot be substituted for each other', async () => {
      const user = await account('substitute');
      const deletionToken = await session(user.email);

      await profile(deletionToken).expect(401);
      await request(server()).get('/api/v1/spaces').set('Authorization', `Bearer ${deletionToken}`).expect(401);
      await request(server()).get('/api/v1/spaces').set(HEADER, deletionToken).expect(401);
      await request(server()).patch('/api/v1/users/profile').set(HEADER, deletionToken).send({ name: 'X' }).expect(401);

      for (const response of [
        await status(user.token),
        await requestDeletion(user.token),
        await cancel(user.token),
        await request(server())
          .get('/api/v1/users/account-deletion/status')
          .set('Authorization', `Bearer ${user.token}`),
      ]) {
        expect(response.status).toBe(403);
        expect(response.body.code).toBe('ACCOUNT_DELETION_SESSION_INVALID');
        expect(response.body).not.toHaveProperty('user_id');
      }

      expect((await stored(user.userId)).deletion_scheduled_for).toBeNull();
    });

    it('expire after 15 minutes', async () => {
      const user = await account('expired');
      const deletionToken = await session(user.email);
      await testApp.dataSource.query(
        'UPDATE account_deletion_sessions SET expires_at = NOW(3) - INTERVAL 1 SECOND WHERE user_id = ?',
        [user.userId],
      );

      expect((await status(deletionToken).expect(403)).body.code).toBe('ACCOUNT_DELETION_SESSION_INVALID');
      expect((await requestDeletion(deletionToken).expect(403)).body.code).toBe('ACCOUNT_DELETION_SESSION_INVALID');
      expect((await stored(user.userId)).deletion_scheduled_for).toBeNull();
    });

    it('end with a password change', async () => {
      const user = await account('changed');
      const deletionToken = await session(user.email);

      await request(server())
        .post('/api/v1/users/password-change')
        .set('Authorization', `Bearer ${user.token}`)
        .send({ current_password: PASSWORD, new_password: 'new-secret-42' })
        .expect(204);

      expect((await status(deletionToken).expect(403)).body.code).toBe('ACCOUNT_DELETION_SESSION_INVALID');
    });

    it('of a deleted account do not carry over to a new account with the same email', async () => {
      const user = await account('recreated');
      const deletionToken = await session(user.email);
      await deleteUsers(testApp.dataSource, [user.userId]);
      const usersService = testApp.app.get(UsersService);
      const recreated = await usersService.register({
        name: 'E2E',
        email: user.email,
        password: PASSWORD,
        base_currency_id: testApp.currencyId,
      });
      userIds.push(recreated.id);
      await usersService.completeEmailVerification(recreated.id);

      expect((await status(deletionToken).expect(403)).body.code).toBe('ACCOUNT_DELETION_SESSION_INVALID');
      expect((await requestDeletion(deletionToken).expect(403)).body.code).toBe('ACCOUNT_DELETION_SESSION_INVALID');
      expect((await stored(recreated.id)).deletion_scheduled_for).toBeNull();
    });
  });

  describe('POST /users/account-deletion/request seven_days', () => {
    it('schedules exactly seven days ahead, ends the sessions and keeps the data', async () => {
      const user = await account('schedule');
      const otherDeletionToken = await session(user.email);
      const deletionToken = await session(user.email);
      const before = await stored(user.userId);
      const [memberships] = await testApp.dataSource.query(
        'SELECT COUNT(*) AS n FROM space_members WHERE user_id = ?',
        [user.userId],
      );

      const response = await requestDeletion(deletionToken).expect(200);

      expect(response.body).toMatchObject({ state: 'pending', can_cancel: true, deleted_at: null });
      expect(Date.parse(response.body.scheduled_for) - Date.parse(response.body.requested_at)).toBe(SEVEN_DAYS_MS);
      expect(Date.parse(response.body.server_time)).toBeLessThan(Date.parse(response.body.scheduled_for));
      const document = createOpenApiDocument(testApp.app);
      expect(
        schemaErrors(document, okResponseSchema(document, '/account-deletion/request', 'post'), response.body),
      ).toEqual([]);
      const after = await stored(user.userId);
      expect(after.auth_version).toBe(before.auth_version + 1);
      expect(after.deletion_scheduled_for.toISOString()).toBe(response.body.scheduled_for);

      await profile(user.token).expect(401);
      expect((await status(otherDeletionToken).expect(403)).body.code).toBe('ACCOUNT_DELETION_SESSION_INVALID');
      expect((await status(deletionToken).expect(200)).body.state).toBe('pending');
      const [kept] = await testApp.dataSource.query('SELECT COUNT(*) AS n FROM space_members WHERE user_id = ?', [
        user.userId,
      ]);
      expect(kept.n).toBe(memberships.n);
    });

    it('never moves the deadline on a repeat, through this or a new session', async () => {
      const user = await account('repeat');
      const deletionToken = await session(user.email);
      const first = await requestDeletion(deletionToken).expect(200);
      const version = (await stored(user.userId)).auth_version;

      const repeated = await requestDeletion(deletionToken).expect(200);
      const fresh = await requestDeletion(await session(user.email)).expect(200);

      expect(repeated.body.scheduled_for).toBe(first.body.scheduled_for);
      expect(fresh.body.scheduled_for).toBe(first.body.scheduled_for);
      expect(fresh.body.requested_at).toBe(first.body.requested_at);
      expect((await stored(user.userId)).auth_version).toBe(version);
    });

    it('refuses any other mode or field', async () => {
      const user = await account('mode');
      const deletionToken = await session(user.email);

      for (const body of [{}, { mode: 'later' }, { mode: 'seven_days', scheduled_for: '2030-01-01T00:00:00.000Z' }]) {
        testApp.resetThrottling();
        const response = await request(server())
          .post('/api/v1/users/account-deletion/request')
          .set(HEADER, deletionToken)
          .send(body)
          .expect(400);
        expect(response.body.code).toBe('VALIDATION_FAILED');
      }

      expect((await stored(user.userId)).deletion_scheduled_for).toBeNull();
    });
  });

  describe('while deletion is pending', () => {
    async function pendingAccount(prefix: string): Promise<Account & { deletionToken: string; scheduledFor: string }> {
      const user = await account(prefix);
      const deletionToken = await session(user.email);
      const scheduled = await requestDeletion(deletionToken).expect(200);

      return { ...user, deletionToken, scheduledFor: scheduled.body.scheduled_for };
    }

    it('refuses sign-in after verifying the password, without a token or a cancellation', async () => {
      const user = await pendingAccount('login');

      const pending = await login(user.email).expect(403);
      const wrong = await login(user.email, 'wrong-password-1').expect(401);

      expect(pending.body).toMatchObject({ code: 'ACCOUNT_DELETION_PENDING', scheduled_for: user.scheduledFor });
      expect(Date.parse(pending.body.server_time)).toBeLessThan(Date.parse(user.scheduledFor));
      expect(pending.text).not.toMatch(/eyJ/);
      expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
      expect(wrong.body).not.toHaveProperty('scheduled_for');
      expect((await stored(user.userId)).deletion_scheduled_for.toISOString()).toBe(user.scheduledFor);
    });

    it('rejects every access token, even one signed with the current version', async () => {
      const user = await pendingAccount('token');
      const secret = testApp.app.get(ConfigService).getOrThrow('JWT_SECRET');
      const forged = jwt.sign({ id: user.userId, ver: (await stored(user.userId)).auth_version }, secret);

      await profile(user.token).expect(401);
      await profile(forged).expect(401);
      await request(server()).get('/api/v1/spaces').set('Authorization', `Bearer ${forged}`).expect(401);
    });

    it('opens deletion sessions for status and cancellation', async () => {
      const user = await pendingAccount('session');

      const opened = await openSession(user.email).expect(201);

      expect(opened.body.status).toMatchObject({
        state: 'pending',
        scheduled_for: user.scheduledFor,
        can_cancel: true,
      });
    });

    it('lets a password reset change the password but not the deletion or its deadline', async () => {
      const user = await pendingAccount('reset');
      const sent: string[] = [];
      jest
        .spyOn(testApp.app.get(MailService), 'sendPasswordResetCode')
        .mockImplementation(async (_to: string, code: string) => void sent.push(code));
      const reset = (path: string, body: object) =>
        request(server()).post(`/api/v1/users/password-reset/${path}`).send(body);

      await reset('request', { email: user.email }).expect(202);
      await testApp.app.get(PasswordResetService).settleDeliveries();
      const authorized = await reset('verify', { email: user.email, code: sent[0] }).expect(200);
      await reset('complete', { reset_token: authorized.body.reset_token, password: 'reset-secret-9' }).expect(204);

      expect((await stored(user.userId)).deletion_scheduled_for.toISOString()).toBe(user.scheduledFor);
      expect((await status(user.deletionToken).expect(403)).body.code).toBe('ACCOUNT_DELETION_SESSION_INVALID');
      expect((await login(user.email, 'reset-secret-9').expect(403)).body.code).toBe('ACCOUNT_DELETION_PENDING');
      const fresh = await openSession(user.email, 'reset-secret-9').expect(201);
      expect(fresh.body.status).toMatchObject({ state: 'pending', scheduled_for: user.scheduledFor });
    });
  });

  describe('POST /users/account-deletion/cancel', () => {
    it('cancels, signs in with a new token and leaves the old tokens revoked', async () => {
      const user = await account('cancel');
      const deletionToken = await session(user.email);
      await requestDeletion(deletionToken).expect(200);

      const cancelled = await cancel(deletionToken).expect(200);

      expect(cancelled.body.status).toMatchObject({ state: 'active', scheduled_for: null, can_cancel: false });
      const document = createOpenApiDocument(testApp.app);
      expect(
        schemaErrors(document, okResponseSchema(document, '/account-deletion/cancel', 'post'), cancelled.body),
      ).toEqual([]);
      await profile(cancelled.body.access_token).expect(200);
      await profile(user.token).expect(401);
      expect(await stored(user.userId)).toMatchObject({ deletion_requested_at: null, deletion_scheduled_for: null });
      await login(user.email).expect(201);
    });

    it('repeats its own cancellation after a lost response, but cannot request deletion again', async () => {
      const user = await account('cancel-retry');
      const deletionToken = await session(user.email);
      await requestDeletion(deletionToken).expect(200);
      const first = await cancel(deletionToken).expect(200);

      const retried = await cancel(deletionToken).expect(200);
      const again = await requestDeletion(deletionToken).expect(403);

      await profile(first.body.access_token).expect(200);
      await profile(retried.body.access_token).expect(200);
      expect(again.body.code).toBe('ACCOUNT_DELETION_SESSION_INVALID');
      expect((await status(deletionToken).expect(200)).body.state).toBe('active');
      expect((await stored(user.userId)).deletion_scheduled_for).toBeNull();
    });

    it('has nothing to cancel on an active account', async () => {
      const user = await account('not-pending');

      expect((await cancel(await session(user.email)).expect(409)).body.code).toBe('ACCOUNT_DELETION_NOT_PENDING');
    });

    it('works just before the deadline', async () => {
      const user = await account('before');
      const deletionToken = await session(user.email);
      await requestDeletion(deletionToken).expect(200);
      await testApp.dataSource.query(
        'UPDATE users SET deletion_scheduled_for = NOW(3) + INTERVAL 3 SECOND WHERE id = ?',
        [user.userId],
      );

      await cancel(deletionToken).expect(200);
    });

    it('is closed once the deadline has passed', async () => {
      const user = await account('after');
      const deletionToken = await session(user.email);
      await requestDeletion(deletionToken).expect(200);
      await testApp.dataSource.query('UPDATE users SET deletion_scheduled_for = NOW(3) WHERE id = ?', [user.userId]);

      const closed = await cancel(deletionToken).expect(409);
      const read = await status(deletionToken).expect(200);

      expect(closed.body.code).toBe('ACCOUNT_DELETION_CANCEL_CLOSED');
      expect(read.body).toMatchObject({ state: 'finalizing', can_cancel: false });
      expect((await stored(user.userId)).deletion_scheduled_for).not.toBeNull();
      expect((await login(user.email).expect(403)).body.code).toBe('ACCOUNT_DELETION_PENDING');
    });

    it('ends the other deletion sessions', async () => {
      const user = await account('cancel-others');
      const deletionToken = await session(user.email);
      await requestDeletion(deletionToken).expect(200);
      const other = await session(user.email);

      await cancel(deletionToken).expect(200);

      expect((await status(other).expect(403)).body.code).toBe('ACCOUNT_DELETION_SESSION_INVALID');
    });
  });
});
