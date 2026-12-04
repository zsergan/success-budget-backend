import * as bcrypt from 'bcrypt';
import request from 'supertest';

import { LOCK_USER, overlap, pauseAfterFirstCall, waitForBlockedStatement } from './support/concurrency';
import { type TestApp, createTestApp, createVerifiedMember, deleteUsers, PASSWORD } from './support/app';
import { MailService } from '@modules/mail/mail.service';
import { PasswordResetService } from '@modules/password-reset/password-reset.service';
import { UsersService } from '@modules/users/users.service';

const NEW_PASSWORD = 'new-secret-42';

interface Account {
  userId: number;
  email: string;
  token: string;
}

describe('Password change (e2e)', () => {
  let testApp: TestApp;
  const userIds: number[] = [];

  const server = () => testApp.app.getHttpServer();
  const change = (token: string, body: object) =>
    request(server()).post('/api/v1/users/password-change').set('Authorization', `Bearer ${token}`).send(body);
  const login = (email: string, password: string) =>
    request(server()).post('/api/v1/users/login').send({ email, password });
  const profile = (token: string) =>
    request(server()).get('/api/v1/users/profile').set('Authorization', `Bearer ${token}`);

  async function account(prefix: string): Promise<Account> {
    const member = await createVerifiedMember(testApp, `password-change-${prefix}`);
    userIds.push(member.userId);
    const [user] = await testApp.dataSource.query('SELECT email FROM users WHERE id = ?', [member.userId]);

    return { userId: member.userId, email: user.email, token: member.token };
  }

  async function stored(userId: number) {
    const [user] = await testApp.dataSource.query(
      `SELECT password, auth_version, password_changed_at, credential_failed_attempts, credential_window_started_at
       FROM users WHERE id = ?`,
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

  it('changes the password, records when, and ends every session including this one', async () => {
    const user = await account('success');
    const otherDevice = (await login(user.email, PASSWORD).expect(201)).text;
    const before = await stored(user.userId);
    const startedAt = Date.now();

    const response = await change(user.token, { current_password: PASSWORD, new_password: NEW_PASSWORD }).expect(204);

    expect(response.text).toBe('');
    const after = await stored(user.userId);
    expect(after.auth_version).toBe(before.auth_version + 1);
    expect(after.password_changed_at.getTime()).toBeGreaterThanOrEqual(startedAt - 5);
    await profile(user.token).expect(401);
    await profile(otherDevice).expect(401);
    await login(user.email, PASSWORD).expect(401);
    const fresh = (await login(user.email, NEW_PASSWORD).expect(201)).text;
    const shown = await profile(fresh).expect(200);
    expect(shown.body.password_changed_at).toBe(after.password_changed_at.toISOString());
  });

  it('refuses a wrong current password with 400, keeps the session and counts the attempt', async () => {
    const user = await account('wrong');

    const response = await change(user.token, { current_password: 'wrong-password-1', new_password: NEW_PASSWORD });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('CURRENT_PASSWORD_INVALID');
    await profile(user.token).expect(200);
    const after = await stored(user.userId);
    expect(after.credential_failed_attempts).toBe(1);
    expect(after.password_changed_at).toBeNull();
    await login(user.email, PASSWORD).expect(201);
  });

  it('accepts a current password that would not meet the new-password rules', async () => {
    const user = await account('legacy');
    await testApp.dataSource.query('UPDATE users SET password = ? WHERE id = ?', [
      await bcrypt.hash('abc', 10),
      user.userId,
    ]);

    await change(user.token, { current_password: 'abc', new_password: NEW_PASSWORD }).expect(204);
    await login(user.email, NEW_PASSWORD).expect(201);
  });

  it('takes the passwords as sent, without trimming', async () => {
    const user = await account('untrimmed');

    await change(user.token, { current_password: ` ${PASSWORD}`, new_password: NEW_PASSWORD }).expect(400);
    await change(user.token, { current_password: PASSWORD, new_password: ' spaced-secret-42 ' }).expect(204);

    await login(user.email, 'spaced-secret-42').expect(401);
    await login(user.email, ' spaced-secret-42 ').expect(201);
  });

  it.each([
    ['too short', 'abcde12'],
    ['without a digit', 'abcdefghij'],
    ['without a letter', '1234567890'],
    ['over 72 bytes in UTF-8', `a1${'é'.repeat(36)}`],
  ])('refuses a new password %s and changes nothing', async (_case, newPassword) => {
    const user = await account('rules');
    const before = await stored(user.userId);

    const response = await change(user.token, { current_password: PASSWORD, new_password: newPassword }).expect(400);

    expect(response.body.code).toBe('VALIDATION_FAILED');
    expect(await stored(user.userId)).toEqual(before);
  });

  it('accepts exactly 72 bytes of UTF-8', async () => {
    const user = await account('bytes');
    const newPassword = `a1${'é'.repeat(35)}`;
    expect(Buffer.byteLength(newPassword)).toBe(72);

    await change(user.token, { current_password: PASSWORD, new_password: newPassword }).expect(204);
    await login(user.email, newPassword).expect(201);
  });

  it.each([
    ['no body', {}],
    ['no new password', { current_password: PASSWORD }],
    ['an extra field', { current_password: PASSWORD, new_password: NEW_PASSWORD, email: 'x@example.com' }],
  ])('refuses %s', async (_case, body) => {
    const user = await account('shape');

    expect((await change(user.token, body).expect(400)).body.code).toBe('VALIDATION_FAILED');
  });

  it('needs a valid access token', async () => {
    await request(server())
      .post('/api/v1/users/password-change')
      .send({ current_password: PASSWORD, new_password: NEW_PASSWORD })
      .expect(401);
  });

  it('refuses even the right password for the rest of the hour after 10 wrong ones', async () => {
    const user = await account('limit');

    for (let attempt = 1; attempt <= 10; attempt++) {
      testApp.resetThrottling();
      await change(user.token, { current_password: `wrong-${attempt}-x`, new_password: NEW_PASSWORD }).expect(400);
    }

    testApp.resetThrottling();
    const refused = await change(user.token, { current_password: PASSWORD, new_password: NEW_PASSWORD }).expect(429);

    expect(refused.body.code).toBe('PASSWORD_ATTEMPTS_RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(3500);
    expect(refused.body.retryAfterSeconds).toBe(Number(refused.headers['retry-after']));
    expect((await stored(user.userId)).password_changed_at).toBeNull();

    await testApp.dataSource.query(
      'UPDATE users SET credential_window_started_at = credential_window_started_at - INTERVAL 1 HOUR WHERE id = ?',
      [user.userId],
    );
    testApp.resetThrottling();
    await change(user.token, { current_password: PASSWORD, new_password: NEW_PASSWORD }).expect(204);
  });

  it('limits calls from one network address', async () => {
    const user = await account('network');

    for (let attempt = 1; attempt <= 5; attempt++) {
      await change(user.token, { current_password: `wrong-${attempt}-x`, new_password: NEW_PASSWORD }).expect(400);
    }

    const refused = await change(user.token, { current_password: PASSWORD, new_password: NEW_PASSWORD }).expect(429);
    expect(refused.body.code).toBe('TOO_MANY_REQUESTS');
    expect(refused.headers['retry-after']).toBeDefined();
  });

  it('of two concurrent changes from one verification, applies one and refuses the other', async () => {
    const user = await account('concurrent');
    const usersService = testApp.app.get(UsersService);
    const checkpoint = pauseAfterFirstCall(usersService as never, 'lockUser' as never);

    const [first, second] = await overlap(
      testApp.dataSource,
      checkpoint,
      LOCK_USER,
      () => change(user.token, { current_password: PASSWORD, new_password: 'first-secret-1' }),
      () => change(user.token, { current_password: PASSWORD, new_password: 'second-secret-2' }),
    );

    expect([first.status, second.status]).toEqual([204, 401]);
    await login(user.email, 'first-secret-1').expect(201);
    await login(user.email, 'second-secret-2').expect(401);
  });

  it('is refused when a password reset commits while it waits for the account', async () => {
    const user = await account('reset-first');
    const runner = testApp.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction('READ COMMITTED');
    const resetHash = await bcrypt.hash('reset-secret-9', 10);

    try {
      await runner.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [user.userId]);
      await runner.query(
        'UPDATE users SET password = ?, auth_version = auth_version + 1, password_changed_at = NOW(3) WHERE id = ?',
        [resetHash, user.userId],
      );
      const pending = change(user.token, { current_password: PASSWORD, new_password: NEW_PASSWORD }).then((r) => r);
      await waitForBlockedStatement(testApp.dataSource, LOCK_USER);
      await runner.commitTransaction();

      expect((await pending).status).toBe(401);
    } finally {
      if (runner.isTransactionActive) {
        await runner.rollbackTransaction();
      }
      await runner.release();
    }

    expect((await stored(user.userId)).password).toBe(resetHash);
  });

  it('ends password reset codes and authorizations in flight', async () => {
    const user = await account('reset-after');
    const sent: string[] = [];
    jest
      .spyOn(testApp.app.get(MailService), 'sendPasswordResetCode')
      .mockImplementation(async (_to: string, code: string) => void sent.push(code));
    const resets = testApp.app.get(PasswordResetService);
    const reset = (path: string, body: object) =>
      request(server()).post(`/api/v1/users/password-reset/${path}`).send(body);

    await reset('request', { email: user.email }).expect(202);
    await resets.settleDeliveries();
    const authorized = await reset('verify', { email: user.email, code: sent[0] }).expect(200);

    await change(user.token, { current_password: PASSWORD, new_password: NEW_PASSWORD }).expect(204);

    const completed = await reset('complete', { reset_token: authorized.body.reset_token, password: 'reset-secret-9' });
    expect(completed.status).toBe(400);
    expect(completed.body.code).toBe('PASSWORD_RESET_AUTHORIZATION_INVALID');
    await login(user.email, NEW_PASSWORD).expect(201);
  });

  it('records the time of a completed password reset as well', async () => {
    const user = await account('reset-time');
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

    const fresh = (await login(user.email, 'reset-secret-9').expect(201)).text;
    expect((await profile(fresh).expect(200)).body.password_changed_at).not.toBeNull();
  });
});
