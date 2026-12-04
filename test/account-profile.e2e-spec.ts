import request from 'supertest';

import { LOCK_USER, waitForBlockedStatement } from './support/concurrency';
import { createOpenApiDocument, okResponseSchema, schemaErrors } from './support/openapi';
import { type Member, type TestApp, createTestApp, createVerifiedMember, deleteUsers, PASSWORD } from './support/app';

describe('Profile and membership dates (e2e)', () => {
  let testApp: TestApp;
  const userIds: number[] = [];
  const spaceIds: number[] = [];

  const server = () => testApp.app.getHttpServer();
  const profile = (token: string) =>
    request(server()).get('/api/v1/users/profile').set('Authorization', `Bearer ${token}`);
  const patchProfile = (token: string, body: object) =>
    request(server()).patch('/api/v1/users/profile').set('Authorization', `Bearer ${token}`).send(body);

  async function member(prefix: string): Promise<Member & { email: string }> {
    const created = await createVerifiedMember(testApp, `profile-${prefix}`);
    userIds.push(created.userId);
    const [user] = await testApp.dataSource.query('SELECT email FROM users WHERE id = ?', [created.userId]);

    return { ...created, email: user.email };
  }

  async function storedUser(userId: number) {
    const [user] = await testApp.dataSource.query(
      'SELECT name, password, auth_version, password_changed_at FROM users WHERE id = ?',
      [userId],
    );

    return user;
  }

  beforeAll(async () => {
    testApp = await createTestApp();
  });

  beforeEach(() => testApp.resetThrottling());

  afterAll(async () => {
    try {
      if (spaceIds.length) {
        await testApp.dataSource.query('DELETE FROM space_members WHERE space_id IN (?)', [spaceIds]);
        await testApp.dataSource.query('DELETE FROM spaces WHERE id IN (?)', [spaceIds]);
      }
      await deleteUsers(testApp.dataSource, userIds);
    } finally {
      await testApp.app.close();
    }
  });

  describe('GET /users/profile', () => {
    it('returns password_changed_at, null while the change time is unknown, and no private fields', async () => {
      const owner = await member('get');

      const response = await profile(owner.token).expect(200);

      expect(response.body.password_changed_at).toBeNull();
      expect(
        schemaErrors(
          createOpenApiDocument(testApp.app),
          okResponseSchema(createOpenApiDocument(testApp.app), '/users/profile'),
          response.body,
        ),
      ).toEqual([]);
      for (const hidden of [
        'password',
        'auth_version',
        'email_verified',
        'deletion_scheduled_for',
        'credential_failed_attempts',
      ]) {
        expect(response.body).not.toHaveProperty(hidden);
      }
    });
  });

  describe('PATCH /users/profile', () => {
    it('trims and stores the name, and keeps the password and the session', async () => {
      const owner = await member('patch');
      const before = await storedUser(owner.userId);

      const response = await patchProfile(owner.token, { name: '  Zakhar S.  ' }).expect(200);

      expect(response.body).toMatchObject({ id: owner.userId, email: owner.email, name: 'Zakhar S.' });
      const document = createOpenApiDocument(testApp.app);
      expect(schemaErrors(document, okResponseSchema(document, '/users/profile', 'patch'), response.body)).toEqual([]);
      const after = await storedUser(owner.userId);
      expect(after).toMatchObject({ name: 'Zakhar S.', password: before.password, auth_version: before.auth_version });
      expect(after.password_changed_at).toBeNull();
      await profile(owner.token).expect(200);
      await request(server()).post('/api/v1/users/login').send({ email: owner.email, password: PASSWORD }).expect(201);
    });

    it('accepts 255 characters and refuses 256', async () => {
      const owner = await member('length');

      await patchProfile(owner.token, { name: 'n'.repeat(255) }).expect(200);
      const refused = await patchProfile(owner.token, { name: 'n'.repeat(256) }).expect(400);

      expect(refused.body.code).toBe('VALIDATION_FAILED');
      expect((await storedUser(owner.userId)).name).toBe('n'.repeat(255));
    });

    it.each([
      ['an empty name', { name: '' }],
      ['a blank name', { name: '   ' }],
      ['no name', {}],
      ['a number', { name: 42 }],
      ['the email', { name: 'X', email: 'other@example.com' }],
      ['the password', { name: 'X', password: 'new-secret-42' }],
      ['a currency', { name: 'X', currency_id: 1 }],
      ['a lifecycle field', { name: 'X', deletion_scheduled_for: null }],
    ])('refuses %s and changes nothing', async (_case, body) => {
      const owner = await member('refused');

      const response = await patchProfile(owner.token, body).expect(400);

      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(await storedUser(owner.userId)).toMatchObject({ name: 'E2E' });
    });

    it('needs a valid access token', async () => {
      const owner = await member('auth');

      await request(server()).patch('/api/v1/users/profile').send({ name: 'X' }).expect(401);
      await patchProfile('not-a-token', { name: 'X' }).expect(401);
      await testApp.dataSource.query('UPDATE users SET auth_version = auth_version + 1 WHERE id = ?', [owner.userId]);
      await patchProfile(owner.token, { name: 'X' }).expect(401);

      expect((await storedUser(owner.userId)).name).toBe('E2E');
    });

    it('is refused when a deletion request commits while it waits for the account', async () => {
      const owner = await member('race');
      const runner = testApp.dataSource.createQueryRunner();
      await runner.connect();
      await runner.startTransaction('READ COMMITTED');

      try {
        await runner.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [owner.userId]);
        await runner.query(
          `UPDATE users SET auth_version = auth_version + 1, deletion_requested_at = NOW(3),
             deletion_scheduled_for = NOW(3) + INTERVAL 7 DAY WHERE id = ?`,
          [owner.userId],
        );
        const pending = patchProfile(owner.token, { name: 'Late' }).then((response) => response);
        await waitForBlockedStatement(testApp.dataSource, LOCK_USER);
        await runner.commitTransaction();

        const response = await pending;
        expect(response.status).toBe(401);
      } finally {
        if (runner.isTransactionActive) {
          await runner.rollbackTransaction();
        }
        await runner.release();
      }

      expect((await storedUser(owner.userId)).name).toBe('E2E');
    });
  });

  describe('GET /spaces/:id/members', () => {
    it('reports when each membership started, not when the account registered, and null for invitations', async () => {
      const owner = await member('owner');
      const joiner = await member('joiner');
      const group = await request(server())
        .post('/api/v1/spaces')
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          name: 'Joined at',
          currency_id: testApp.currencyId,
          type: 'group',
          invites: ['pending-joined-at@example.com'],
        })
        .expect(201);
      spaceIds.push(group.body.id);
      await testApp.dataSource.query('UPDATE users SET created_at = ? WHERE id = ?', [
        new Date('2025-01-02T03:04:05.000Z'),
        joiner.userId,
      ]);
      await testApp.dataSource.query(
        "INSERT INTO space_members (space_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)",
        [group.body.id, joiner.userId, new Date('2026-06-07T08:09:10.000Z')],
      );

      const roster = await request(server())
        .get(`/api/v1/spaces/${group.body.id}/members`)
        .set('Authorization', `Bearer ${joiner.token}`)
        .expect(200);

      const [ownerMembership] = await testApp.dataSource.query(
        'SELECT created_at FROM space_members WHERE space_id = ? AND user_id = ?',
        [group.body.id, owner.userId],
      );
      expect(roster.body).toHaveLength(3);
      expect(roster.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'member',
            user_id: owner.userId,
            joined_at: ownerMembership.created_at.toISOString(),
          }),
          expect.objectContaining({ type: 'member', user_id: joiner.userId, joined_at: '2026-06-07T08:09:10.000Z' }),
          expect.objectContaining({ type: 'invite', joined_at: null }),
        ]),
      );
      const document = createOpenApiDocument(testApp.app);
      expect(schemaErrors(document, okResponseSchema(document, '/members'), roster.body)).toEqual([]);
      await testApp.dataSource.query('DELETE FROM space_invites WHERE space_id = ?', [group.body.id]);
    });
  });
});
