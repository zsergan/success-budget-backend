import type { OpenAPIObject } from '@nestjs/swagger';
import request from 'supertest';

import { createOpenApiDocument, okResponseSchema, schemaErrors } from './support/openapi';
import { type TestApp, createTestApp, createVerifiedMember, deleteUsers, PASSWORD } from './support/app';
import { AccountNotificationDelivery } from '@modules/account-deletion/account-notifications';
import { MailService } from '@modules/mail/mail.service';

const HEADER = 'X-Account-Deletion-Token';
const NEW_PASSWORD = 'journey-secret-7';

// The whole account lifecycle through HTTP only, as the mobile app and the
// web page use it, with every documented response shape checked against
// the published OpenAPI document.
describe('Account lifecycle journey (e2e)', () => {
  let testApp: TestApp;
  let document: OpenAPIObject;
  const userIds: number[] = [];

  const server = () => testApp.app.getHttpServer();
  const matches = (path: string, method: 'get' | 'post' | 'patch', body: unknown) =>
    expect(schemaErrors(document, okResponseSchema(document, path, method), body)).toEqual([]);

  beforeAll(async () => {
    testApp = await createTestApp();
    document = createOpenApiDocument(testApp.app);
  });

  afterAll(async () => {
    try {
      await testApp.app.get(AccountNotificationDelivery).settle();
      await testApp.dataSource.query('DELETE FROM account_deletion_sessions WHERE user_id IS NULL OR user_id IN (?)', [
        userIds,
      ]);
      await deleteUsers(testApp.dataSource, userIds);
    } finally {
      await testApp.app.close();
    }
  });

  it('edits the profile, changes the password, schedules, cancels and finally deletes the account', async () => {
    testApp.resetThrottling();
    jest.spyOn(testApp.app.get(MailService), 'sendAccountLifecycleEmail').mockResolvedValue(undefined);
    const member = await createVerifiedMember(testApp, 'journey');
    userIds.push(member.userId);
    const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

    const profile = await request(server()).get('/api/v1/users/profile').set(bearer(member.token)).expect(200);
    matches('/users/profile', 'get', profile.body);
    expect(profile.body.password_changed_at).toBeNull();
    const email: string = profile.body.email;

    const renamed = await request(server())
      .patch('/api/v1/users/profile')
      .set(bearer(member.token))
      .send({ name: '  Journey  ' })
      .expect(200);
    matches('/users/profile', 'patch', renamed.body);
    expect(renamed.body.name).toBe('Journey');

    const wrong = await request(server())
      .post('/api/v1/users/password-change')
      .set(bearer(member.token))
      .send({ current_password: 'not-the-password-1', new_password: NEW_PASSWORD })
      .expect(400);
    expect(wrong.body.code).toBe('CURRENT_PASSWORD_INVALID');
    await request(server())
      .post('/api/v1/users/password-change')
      .set(bearer(member.token))
      .send({ current_password: PASSWORD, new_password: NEW_PASSWORD })
      .expect(204);
    await request(server()).get('/api/v1/users/profile').set(bearer(member.token)).expect(401);

    const signedIn = await request(server())
      .post('/api/v1/users/login')
      .send({ email, password: NEW_PASSWORD })
      .expect(201);
    const changed = await request(server()).get('/api/v1/users/profile').set(bearer(signedIn.text)).expect(200);
    expect(Date.parse(changed.body.password_changed_at)).toBeGreaterThan(Date.now() - 60_000);

    testApp.resetThrottling();
    const session = await request(server())
      .post('/api/v1/users/account-deletion/session')
      .send({ email, password: NEW_PASSWORD })
      .expect(201);
    matches('/account-deletion/session', 'post', session.body);
    const deletion = { [HEADER]: session.body.deletion_token as string };

    const scheduled = await request(server())
      .post('/api/v1/users/account-deletion/request')
      .set(deletion)
      .send({ mode: 'seven_days' })
      .expect(200);
    matches('/account-deletion/request', 'post', scheduled.body);
    expect(scheduled.body.state).toBe('pending');
    await request(server()).get('/api/v1/users/profile').set(bearer(signedIn.text)).expect(401);

    const pending = await request(server())
      .post('/api/v1/users/login')
      .send({ email, password: NEW_PASSWORD })
      .expect(403);
    expect(pending.body).toMatchObject({
      code: 'ACCOUNT_DELETION_PENDING',
      scheduled_for: scheduled.body.scheduled_for,
    });

    const read = await request(server()).get('/api/v1/users/account-deletion/status').set(deletion).expect(200);
    matches('/account-deletion/status', 'get', read.body);

    const cancelled = await request(server()).post('/api/v1/users/account-deletion/cancel').set(deletion).expect(200);
    matches('/account-deletion/cancel', 'post', cancelled.body);
    const restored = await request(server())
      .get('/api/v1/users/profile')
      .set(bearer(cancelled.body.access_token))
      .expect(200);
    expect(restored.body.name).toBe('Journey');

    testApp.resetThrottling();
    const again = await request(server())
      .post('/api/v1/users/account-deletion/session')
      .send({ email, password: NEW_PASSWORD })
      .expect(201);
    const deleted = await request(server())
      .post('/api/v1/users/account-deletion/request')
      .set(HEADER, again.body.deletion_token)
      .send({ mode: 'immediate' })
      .expect(200);
    matches('/account-deletion/request', 'post', deleted.body);
    expect(deleted.body).toMatchObject({ state: 'deleted', impact: null });

    const receipt = await request(server())
      .get('/api/v1/users/account-deletion/status')
      .set(HEADER, again.body.deletion_token)
      .expect(200);
    matches('/account-deletion/status', 'get', receipt.body);
    await request(server()).get('/api/v1/users/profile').set(bearer(cancelled.body.access_token)).expect(401);
    await request(server()).post('/api/v1/users/login').send({ email, password: NEW_PASSWORD }).expect(401);
    const gone = await request(server())
      .post('/api/v1/users/account-deletion/session')
      .send({ email, password: NEW_PASSWORD })
      .expect(400);
    expect(gone.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('documents the lifecycle routes, their token and their error codes in Swagger', () => {
    const paths = Object.keys(document.paths);

    for (const route of ['session', 'status', 'request', 'cancel']) {
      expect(paths).toContain(`/api/v1/users/account-deletion/${route}`);
    }

    expect(paths).toEqual(expect.arrayContaining(['/api/v1/users/profile', '/api/v1/users/password-change']));
    expect(paths.some((path) => path.includes('delete-account'))).toBe(false);
    const requestRoute = document.paths['/api/v1/users/account-deletion/request'].post!;
    expect(requestRoute.security).toEqual([{ 'account-deletion-session': [] }]);
    expect(Object.keys(requestRoute.responses)).toEqual(expect.arrayContaining(['200', '400', '403', '429']));
    const passwordChange = document.paths['/api/v1/users/password-change'].post!;
    expect(Object.keys(passwordChange.responses)).toEqual(expect.arrayContaining(['204', '400', '401', '429']));
  });
});
