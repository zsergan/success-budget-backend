import request from 'supertest';

import { LOCK_MEMBERS, LOCK_USER, overlap, pauseAfterFirstCall, waitForBlockedStatement } from './support/concurrency';
import { type Member, type TestApp, createTestApp, createVerifiedMember, deleteUsers, PASSWORD } from './support/app';
import { AccountFinalizer } from '@modules/account-deletion/account-finalizer';
import { AccountDeletionWorker } from '@modules/account-deletion/account-deletion-worker';

const HEADER = 'X-Account-Deletion-Token';
const SHARE_MEMBERS = '%FROM `space_members` `member`%SHARE%';
const LOCK_INVITE = '%FROM `space_invites` `row`%FOR UPDATE%';

interface Account extends Member {
  email: string;
}

// A, about to be deleted, owns the group G with B and C; C joined first.
// A also left the group L of B, and has a pending invitation to B's group Z.
interface World {
  a: Account;
  b: Account;
  c: Account;
  g: number;
  l: number;
  z: number;
  gCategory: number;
}

describe('Account finalization (e2e)', () => {
  let testApp: TestApp;
  const userIds: number[] = [];
  const spaceIds: number[] = [];

  const server = () => testApp.app.getHttpServer();
  const as = (account: Account) => ({
    get: (path: string) => request(server()).get(path).set('Authorization', `Bearer ${account.token}`),
    post: (path: string) => request(server()).post(path).set('Authorization', `Bearer ${account.token}`),
    delete: (path: string) => request(server()).delete(path).set('Authorization', `Bearer ${account.token}`),
    patch: (path: string) => request(server()).patch(path).set('Authorization', `Bearer ${account.token}`),
  });
  const openSession = async (email: string) =>
    (
      await request(server())
        .post('/api/v1/users/account-deletion/session')
        .send({ email, password: PASSWORD })
        .expect(201)
    ).body.deletion_token as string;
  const status = (token: string) => request(server()).get('/api/v1/users/account-deletion/status').set(HEADER, token);
  const requestDeletion = (token: string, mode: string) =>
    request(server()).post('/api/v1/users/account-deletion/request').set(HEADER, token).send({ mode });
  const cancel = (token: string) => request(server()).post('/api/v1/users/account-deletion/cancel').set(HEADER, token);
  const query = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    testApp.dataSource.query(sql, params) as Promise<T[]>;

  async function account(prefix: string): Promise<Account> {
    const member = await createVerifiedMember(testApp, `finalize-${prefix}`);
    userIds.push(member.userId);
    const [user] = await query<{ email: string }>('SELECT email FROM users WHERE id = ?', [member.userId]);

    return { ...member, email: user.email };
  }

  async function group(owner: Account, name: string): Promise<number> {
    const created = await as(owner)
      .post('/api/v1/spaces')
      .send({ name, currency_id: testApp.currencyId, type: 'group' })
      .expect(201);
    spaceIds.push(created.body.id);

    return created.body.id;
  }

  async function join(spaceId: number, account: Account, joinedAt: string): Promise<void> {
    await query("INSERT INTO space_members (space_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)", [
      spaceId,
      account.userId,
      new Date(joinedAt),
    ]);
  }

  async function expenseCategory(spaceId: number): Promise<number> {
    const [category] = await query<{ id: number }>(
      "SELECT id FROM categories WHERE space_id = ? AND transaction_type = 'expense' AND is_system = 0 ORDER BY id LIMIT 1",
      [spaceId],
    );

    return category.id;
  }

  function expense(by: Account, spaceId: number, categoryId: number, body: object, key?: string) {
    const call = as(by).post(`/api/v2/spaces/${spaceId}/transactions`);

    return (key ? call.set('Idempotency-Key', key) : call).send({
      category_id: categoryId,
      transaction_type: 'expense',
      amount: '10.00',
      date: '2026-11-15',
      time_zone: 'UTC',
      assignment: { kind: 'space' },
      ...body,
    });
  }

  async function world(prefix: string): Promise<World> {
    const [a, b, c] = [await account(`${prefix}-a`), await account(`${prefix}-b`), await account(`${prefix}-c`)];
    const g = await group(a, 'Family');
    await join(g, b, '2026-02-01T00:00:00.000Z');
    await join(g, c, '2026-01-01T00:00:00.000Z');
    const l = await group(b, 'Trip');
    await join(l, a, '2026-03-01T00:00:00.000Z');
    const z = await group(b, 'Flat');
    const gCategory = await expenseCategory(g);

    await expense(b, l, await expenseCategory(l), { description: 'A wrote this in L' }).expect(201);
    await query("UPDATE transactions SET author_user_id = ?, author_source = 'recorded' WHERE space_id = ?", [
      a.userId,
      l,
    ]);
    await as(a).delete(`/api/v1/spaces/${l}/members/${a.userId}`).expect(200);
    await as(b).post(`/api/v1/spaces/${z}/invites`).send({ email: a.email.toUpperCase() }).expect(201);

    return { a, b, c, g, l, z, gCategory };
  }

  async function orphans(): Promise<number> {
    if (!spaceIds.length) {
      return 0;
    }

    const [row] = await query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM spaces s
       WHERE s.id IN (?) AND NOT EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = s.id)`,
      [spaceIds],
    );

    return Number(row.n);
  }

  async function spaceTotal(spaceId: number): Promise<string> {
    const [row] = await query<{ total: string | null }>(
      'SELECT SUM(amount) AS total FROM transactions WHERE space_id = ?',
      [spaceId],
    );

    return row.total ?? '0.00';
  }

  async function exists(userId: number): Promise<boolean> {
    return (await query('SELECT id FROM users WHERE id = ?', [userId])).length > 0;
  }

  async function schedule(account: Account): Promise<string> {
    const token = await openSession(account.email);
    await requestDeletion(token, 'seven_days').expect(200);

    return token;
  }

  beforeAll(async () => {
    testApp = await createTestApp();
  });

  beforeEach(() => testApp.resetThrottling());

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    try {
      const remaining = spaceIds.length
        ? (await query<{ id: number }>('SELECT id FROM spaces WHERE id IN (?)', [spaceIds])).map((row) => row.id)
        : [];

      if (remaining.length) {
        await query('DELETE FROM space_members WHERE space_id IN (?)', [remaining]);
        await query('DELETE FROM transactions WHERE space_id IN (?)', [remaining]);
        await query('DELETE FROM spaces WHERE id IN (?)', [remaining]);
      }
      await query('DELETE FROM account_deletion_sessions WHERE user_id IS NULL OR user_id IN (?)', [userIds]);
      await deleteUsers(testApp.dataSource, userIds);
    } finally {
      await testApp.app.close();
    }
  });

  describe('immediate', () => {
    it('deletes the account and its own spaces, and keeps shared ones with their totals under a new owner', async () => {
      const w = await world('immediate');
      const [personal] = await query<{ space_id: number }>(
        "SELECT m.space_id FROM space_members m JOIN spaces s ON s.id = m.space_id WHERE m.user_id = ? AND s.type = 'personal'",
        [w.a.userId],
      );
      const mine = await expense(
        w.a,
        w.g,
        w.gCategory,
        { description: 'A private note', assignment: { kind: 'member', user_id: w.b.userId } },
        'a-key-1',
      ).expect(201);
      const theirs = await expense(
        w.b,
        w.g,
        w.gCategory,
        { description: 'B note', assignment: { kind: 'member', user_id: w.a.userId } },
        'b-key-1',
      ).expect(201);
      await expense(w.a, w.g, w.gCategory, {}).expect(201);
      const total = await spaceTotal(w.g);
      const token = await openSession(w.a.email);

      const deleted = await requestDeletion(token, 'immediate').expect(200);

      expect(deleted.body).toMatchObject({
        state: 'deleted',
        user_id: null,
        impact: null,
        can_cancel: false,
        scheduled_for: null,
      });
      expect(Date.parse(deleted.body.deleted_at)).toBeLessThanOrEqual(Date.parse(deleted.body.server_time));
      expect(await exists(w.a.userId)).toBe(false);
      expect(await query('SELECT id FROM spaces WHERE id = ?', [personal.space_id])).toEqual([]);
      expect(await query('SELECT id FROM categories WHERE space_id = ?', [personal.space_id])).toEqual([]);
      expect(await query('SELECT user_id, role FROM space_members WHERE space_id = ? ORDER BY user_id', [w.g])).toEqual(
        expect.arrayContaining([
          { user_id: w.b.userId, role: 'member' },
          { user_id: w.c.userId, role: 'owner' },
        ]),
      );
      expect(await query('SELECT id FROM space_members WHERE space_id = ?', [w.g])).toHaveLength(2);
      expect(await spaceTotal(w.g)).toBe(total);
      expect(await orphans()).toBe(0);

      const ownRecord = await as(w.b).get(`/api/v2/spaces/${w.g}/transactions/${mine.body.transaction.id}`).expect(200);
      expect(ownRecord.body).toMatchObject({
        description: null,
        version: 2,
        amount: '10.00',
        category: { id: w.gCategory },
        author: { user_id: null, name: null, status: 'deleted', source: 'recorded' },
        assignment: { kind: 'member', user_id: w.b.userId },
      });
      const assigned = await as(w.b)
        .get(`/api/v2/spaces/${w.g}/transactions/${theirs.body.transaction.id}`)
        .expect(200);
      expect(assigned.body).toMatchObject({
        description: 'B note',
        version: 1,
        assignment: { kind: 'member', user_id: null, name: null, status: 'deleted' },
      });
    });

    it('clears references in spaces the account left earlier and removes invitations addressed to it', async () => {
      const w = await world('left');
      const leftTotal = await spaceTotal(w.l);
      const [invite] = await query<{ id: number }>('SELECT id FROM space_invites WHERE space_id = ?', [w.z]);

      await requestDeletion(await openSession(w.a.email), 'immediate').expect(200);

      expect(
        await query('SELECT author_user_id, description, version FROM transactions WHERE space_id = ?', [w.l]),
      ).toEqual([{ author_user_id: null, description: null, version: 2 }]);
      expect(await spaceTotal(w.l)).toBe(leftTotal);
      expect(await query('SELECT id FROM space_invites WHERE id = ?', [invite.id])).toEqual([]);
      expect(await query('SELECT id FROM space_invite_emails WHERE email = ?', [w.a.email.toLowerCase()])).toEqual([]);
      const roster = await as(w.b).get(`/api/v1/spaces/${w.z}/members`).expect(200);
      expect(roster.body.filter((row: { type: string }) => row.type === 'invite')).toEqual([]);
    });

    it("removes the account's stored results and rewrites other members' results that named it", async () => {
      const w = await world('keys');
      const body = { description: 'for A', assignment: { kind: 'member', user_id: w.a.userId } };
      await expense(w.a, w.g, w.gCategory, {}, 'own-key').expect(201);
      const original = await expense(w.b, w.g, w.gCategory, body, 'b-names-a').expect(201);
      expect(original.body.transaction.assignment).toMatchObject({ user_id: w.a.userId, name: 'E2E' });

      await requestDeletion(await openSession(w.a.email), 'immediate').expect(200);

      expect(await query('SELECT id FROM idempotency_keys WHERE user_id = ?', [w.a.userId])).toEqual([]);
      const replay = await expense(w.b, w.g, w.gCategory, body, 'b-names-a').expect(201);
      expect(replay.body.transaction.id).toBe(original.body.transaction.id);
      expect(replay.body.transaction.assignment).toEqual({
        kind: 'member',
        user_id: null,
        name: null,
        status: 'deleted',
      });
      expect(JSON.stringify(replay.body)).not.toContain(w.a.email);
    });

    it('answers a lost response with the receipt and refuses to cancel', async () => {
      const w = await world('receipt');
      const token = await openSession(w.a.email);
      await requestDeletion(token, 'immediate').expect(200);

      const retried = await requestDeletion(token, 'immediate').expect(200);
      const read = await status(token).expect(200);
      const cancelled = await cancel(token).expect(409);

      expect(retried.body.state).toBe('deleted');
      expect(read.body).toMatchObject({ state: 'deleted', impact: null });
      expect(cancelled.body.code).toBe('ACCOUNT_DELETION_CANCEL_CLOSED');
      await request(server()).post('/api/v1/users/login').send({ email: w.a.email, password: PASSWORD }).expect(401);
      await as(w.a).get('/api/v1/users/profile').expect(401);
      expect(JSON.stringify(read.body)).not.toContain(w.a.email);
    });

    it('deletes a pending account at once on request', async () => {
      const w = await world('pending-now');
      const token = await schedule(w.a);

      expect((await requestDeletion(token, 'immediate').expect(200)).body.state).toBe('deleted');
      expect(await exists(w.a.userId)).toBe(false);
    });

    it('needs the session to still be valid when it commits', async () => {
      const w = await world('stale');
      const token = await openSession(w.a.email);
      await query('UPDATE users SET auth_version = auth_version + 1 WHERE id = ?', [w.a.userId]);

      expect((await requestDeletion(token, 'immediate').expect(403)).body.code).toBe(
        'ACCOUNT_DELETION_SESSION_INVALID',
      );
      expect(await exists(w.a.userId)).toBe(true);
    });
  });

  describe('at the deadline', () => {
    it('deletes due accounts only, leaving future and cancelled ones', async () => {
      const due = await world('due');
      const future = await account('future');
      const cancelled = await account('cancelled');
      const dueToken = await schedule(due.a);
      await schedule(future);
      await cancel(await schedule(cancelled)).expect(200);
      await query('UPDATE users SET deletion_scheduled_for = NOW(3) - INTERVAL 1 SECOND WHERE id = ?', [due.a.userId]);

      await testApp.app.get(AccountDeletionWorker).runDue();

      expect(await exists(due.a.userId)).toBe(false);
      expect(await exists(future.userId)).toBe(true);
      expect(await exists(cancelled.userId)).toBe(true);
      expect((await status(dueToken).expect(200)).body.state).toBe('deleted');
      expect(
        await query('SELECT role FROM space_members WHERE space_id = ? AND user_id = ?', [due.g, due.c.userId]),
      ).toEqual([{ role: 'owner' }]);
      expect(await orphans()).toBe(0);
    });

    it('deletes an account once when two runs race for it', async () => {
      const w = await world('twice');
      await schedule(w.a);
      await query('UPDATE users SET deletion_scheduled_for = NOW(3) - INTERVAL 1 SECOND WHERE id = ?', [w.a.userId]);
      const finalizer = testApp.app.get(AccountFinalizer);

      const outcomes = await Promise.all([
        finalizer.finalize(w.a.userId, { kind: 'deadline' }),
        finalizer.finalize(w.a.userId, { kind: 'deadline' }),
      ]);

      expect(outcomes.sort()).toEqual(['deleted', 'skipped']);
      expect(await query('SELECT id FROM space_members WHERE space_id = ?', [w.g])).toHaveLength(2);
    });

    it('catches up after a restart, and two instances share the work', async () => {
      const first = await world('restart-1');
      const second = await world('restart-2');
      await schedule(first.a);
      await schedule(second.a);
      await query('UPDATE users SET deletion_scheduled_for = NOW(3) - INTERVAL 1 DAY WHERE id IN (?)', [
        [first.a.userId, second.a.userId],
      ]);

      const finalizer = testApp.app.get(AccountFinalizer);
      const booted = new AccountDeletionWorker(testApp.dataSource, finalizer);
      const running = testApp.app.get(AccountDeletionWorker);

      booted.onApplicationBootstrap();
      await Promise.all([running.runDue(), booted.beforeApplicationShutdown()]);

      expect(await exists(first.a.userId)).toBe(false);
      expect(await exists(second.a.userId)).toBe(false);
      expect(await orphans()).toBe(0);
    });
  });

  describe("other members' stored results", () => {
    const transactionPath = (w: World, id: number) => `/api/v2/spaces/${w.g}/transactions/${id}`;
    const storedBody = async (key: string) => {
      const [row] = await query<{ response_body: { transaction: Record<string, unknown> } }>(
        'SELECT response_body FROM idempotency_keys WHERE idempotency_key = ?',
        [key],
      );

      return row.response_body.transaction;
    };

    it("replays a member's edit of the deleted author's record without its text or identity", async () => {
      const w = await world('replay');
      const created = await expense(w.a, w.g, w.gCategory, { description: 'A-private-7f3' }).expect(201);
      const id = created.body.transaction.id;
      const key = `b-patch-${id}`;
      const patch = () =>
        as(w.b)
          .patch(transactionPath(w, id))
          .set('If-Match', '1')
          .set('Idempotency-Key', key)
          .send({ amount: '25.00', date: '2026-11-15', time_zone: 'UTC', category_id: w.gCategory });
      const edited = await patch().expect(200);
      expect(edited.body.transaction).toMatchObject({ description: 'A-private-7f3', author: { user_id: w.a.userId } });

      await requestDeletion(await openSession(w.a.email), 'immediate').expect(200);
      const [before] = await query<{ version: number; amount: string }>(
        'SELECT version, amount FROM transactions WHERE id = ?',
        [id],
      );
      const replay = await patch().expect(200);
      const [after] = await query('SELECT version, amount, description FROM transactions WHERE id = ?', [id]);

      expect(replay.body.transaction).toMatchObject({
        id,
        amount: '25.00',
        description: null,
        author: { user_id: null, name: null, status: 'deleted', source: 'recorded' },
      });
      expect(JSON.stringify(replay.body)).not.toMatch(/A-private-7f3|e2e-finalize-replay-a/);
      expect(await storedBody(key)).toMatchObject({ description: null });
      expect(after).toEqual({ ...before, description: null });
      expect(before.amount).toBe('25.00');
    });

    it("at the deadline clears it from snapshots of removed records and keeps text that was not the account's", async () => {
      const w = await world('snapshots');
      const authored = await expense(w.a, w.g, w.gCategory, { description: 'A-gone-91c' }).expect(201);
      const authoredId = authored.body.transaction.id;
      await as(w.b)
        .patch(transactionPath(w, authoredId))
        .set('If-Match', '1')
        .set('Idempotency-Key', `b-edit-${authoredId}`)
        .send({ amount: '11.00', date: '2026-11-15', time_zone: 'UTC', category_id: w.gCategory })
        .expect(200);
      await as(w.b).delete(transactionPath(w, authoredId)).set('If-Match', '2').expect(200);
      const assigned = await expense(
        w.b,
        w.g,
        w.gCategory,
        { description: 'B-for-A', assignment: { kind: 'member', user_id: w.a.userId } },
        `b-assign-${authoredId}`,
      ).expect(201);
      const imported = await expense(
        w.b,
        w.g,
        w.gCategory,
        { description: 'Imported-note' },
        `b-imported-${authoredId}`,
      ).expect(201);
      await query("UPDATE transactions SET author_user_id = ?, author_source = 'imported' WHERE id = ?", [
        w.a.userId,
        imported.body.transaction.id,
      ]);
      await query(
        `UPDATE idempotency_keys SET response_body = JSON_SET(response_body, '$.transaction.author.user_id', ?,
         '$.transaction.author.source', 'imported') WHERE idempotency_key = ?`,
        [w.a.userId, `b-imported-${authoredId}`],
      );
      await schedule(w.a);
      await query('UPDATE users SET deletion_scheduled_for = NOW(3) - INTERVAL 1 SECOND WHERE id = ?', [w.a.userId]);

      await testApp.app.get(AccountDeletionWorker).runDue();

      expect(await exists(w.a.userId)).toBe(false);
      expect(await storedBody(`b-edit-${authoredId}`)).toMatchObject({
        description: null,
        author: { user_id: null, status: 'deleted' },
      });
      expect(await storedBody(`b-assign-${authoredId}`)).toMatchObject({
        description: 'B-for-A',
        assignment: { user_id: null, status: 'deleted' },
      });
      expect(await storedBody(`b-imported-${authoredId}`)).toMatchObject({
        description: 'Imported-note',
        author: { user_id: null, source: 'imported' },
      });
      expect(
        await query('SELECT description FROM transactions WHERE id IN (?) ORDER BY description', [
          [assigned.body.transaction.id, imported.body.transaction.id],
        ]),
      ).toEqual([{ description: 'B-for-A' }, { description: 'Imported-note' }]);
    });
  });

  describe('races', () => {
    it('keeps the account when its cancellation commits first', async () => {
      const w = await world('cancel-first');
      await schedule(w.a);
      await query('UPDATE users SET deletion_scheduled_for = NOW(3) - INTERVAL 1 SECOND WHERE id = ?', [w.a.userId]);
      const runner = testApp.dataSource.createQueryRunner();
      await runner.connect();
      await runner.startTransaction('READ COMMITTED');

      try {
        await runner.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [w.a.userId]);
        await runner.query(
          'UPDATE users SET deletion_scheduled_for = NULL, deletion_requested_at = NULL, auth_version = auth_version + 1 WHERE id = ?',
          [w.a.userId],
        );
        const finalizing = testApp.app.get(AccountFinalizer).finalize(w.a.userId, { kind: 'deadline' });
        await waitForBlockedStatement(testApp.dataSource, LOCK_USER);
        await runner.commitTransaction();

        expect(await finalizing).toBe('skipped');
      } finally {
        if (runner.isTransactionActive) {
          await runner.rollbackTransaction();
        }
        await runner.release();
      }

      expect(await exists(w.a.userId)).toBe(true);
      expect(await query('SELECT id FROM space_members WHERE space_id = ?', [w.g])).toHaveLength(3);
    });

    it('refuses a cancellation that waited for a deletion that won', async () => {
      const w = await world('delete-first');
      const deleting = await schedule(w.a);
      const cancelling = await openSession(w.a.email);
      const checkpoint = pauseAfterFirstCall(testApp.app.get(AccountFinalizer), 'lockAccount');

      const [deleted, refused] = await overlap(
        testApp.dataSource,
        checkpoint,
        LOCK_USER,
        () => requestDeletion(deleting, 'immediate'),
        () => cancel(cancelling),
      );

      expect(deleted.status).toBe(200);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('ACCOUNT_DELETION_CANCEL_CLOSED');
      expect(await exists(w.a.userId)).toBe(false);
    });

    it('lets a member write to the shared space as soon as the deletion commits', async () => {
      const w = await world('write');
      const before = Number(await spaceTotal(w.g));
      const checkpoint = pauseAfterFirstCall(testApp.app.get(AccountFinalizer), 'lockAccount');
      const token = await openSession(w.a.email);

      const [, written] = await overlap(
        testApp.dataSource,
        checkpoint,
        SHARE_MEMBERS,
        () => requestDeletion(token, 'immediate'),
        () => expense(w.b, w.g, w.gCategory, { amount: '7.50' }),
      );

      expect(written.status).toBe(201);
      expect(Number(await spaceTotal(w.g))).toBeCloseTo(before + 7.5, 2);
      expect(await exists(w.a.userId)).toBe(false);
    });

    it('lets a member leave the shared space after the deletion handed it over', async () => {
      const w = await world('leave');
      const checkpoint = pauseAfterFirstCall(testApp.app.get(AccountFinalizer), 'lockAccount');
      const token = await openSession(w.a.email);

      const [, left] = await overlap(
        testApp.dataSource,
        checkpoint,
        LOCK_MEMBERS,
        () => requestDeletion(token, 'immediate'),
        () => as(w.c).delete(`/api/v1/spaces/${w.g}/members/${w.c.userId}`),
      );

      expect(left.status).toBe(200);
      expect(await query('SELECT user_id, role FROM space_members WHERE space_id = ?', [w.g])).toEqual([
        { user_id: w.b.userId, role: 'owner' },
      ]);
      expect(await orphans()).toBe(0);
    });

    it('refuses a join through an invitation the deletion removed', async () => {
      const w = await world('join');
      const [invite] = await query<{ code: string }>('SELECT code FROM space_invites WHERE space_id = ?', [w.z]);
      const checkpoint = pauseAfterFirstCall(testApp.app.get(AccountFinalizer), 'lockAccount');
      const token = await openSession(w.a.email);

      const [, joined] = await overlap(
        testApp.dataSource,
        checkpoint,
        LOCK_INVITE,
        () => requestDeletion(token, 'immediate'),
        () => as(w.a).post('/api/v1/spaces/invites/accept').send({ code: invite.code }),
      );

      expect(joined.status).toBeGreaterThanOrEqual(400);
      expect(await query('SELECT user_id FROM space_members WHERE space_id = ?', [w.z])).toEqual([
        { user_id: w.b.userId },
      ]);
    });

    it('handles a membership that commits before the account is locked', async () => {
      const w = await world('joined');
      const [invite] = await query<{ code: string }>('SELECT code FROM space_invites WHERE space_id = ?', [w.z]);
      const finalizer = testApp.app.get(AccountFinalizer);
      const original = finalizer.lockAccount.bind(finalizer);
      let joinedOnce = false;
      jest.spyOn(finalizer, 'lockAccount').mockImplementation(async (manager, userId) => {
        if (!joinedOnce) {
          joinedOnce = true;
          await query("INSERT INTO space_members (space_id, user_id, role) VALUES (?, ?, 'member')", [w.z, w.a.userId]);
        }

        return original(manager, userId);
      });
      expect(invite.code).toHaveLength(6);

      await requestDeletion(await openSession(w.a.email), 'immediate').expect(200);

      expect(joinedOnce).toBe(true);
      expect(await query('SELECT user_id, role FROM space_members WHERE space_id = ?', [w.z])).toEqual([
        { user_id: w.b.userId, role: 'owner' },
      ]);
      expect(await orphans()).toBe(0);
    });
  });
});
