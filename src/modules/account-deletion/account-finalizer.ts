import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource, type EntityManager, In } from 'typeorm';

import { AccountDeletionSession } from '@entities/account-deletion-session.entity';
import { AccountNotification } from '@entities/account-notification.entity';
import { Space } from '@entities/space.entity';
import { SpaceInvite } from '@entities/space-invite.entity';
import { SpaceInviteEmail } from '@entities/space-invite-email.entity';
import { SpaceMember } from '@entities/space-member.entity';
import { Transaction } from '@entities/transaction.entity';
import { User } from '@entities/user.entity';
import { lockUser } from '@modules/users/user-lock';
import { deleteSpaceRows } from '@modules/spaces/space-removal';
import { normalizeInviteEmail } from '@modules/spaces/space-invite-state';
import { ApiException } from '@shared/api.exception';
import { AuthorSource, SpaceRole } from '@shared/enums';
import { LockSetChanged, lockRows, pickSuccessor, runWriteTransaction } from '@shared/utils';
import { DELETION_RECEIPT_TTL_MS } from './account-deletion.constants';
import { AccountNotificationDelivery, enqueueAccountNotification } from './account-notifications';

// Why the account is deleted: the deletion session that asked for it now,
// or its deadline (the due-deletion job). Either is checked again under the
// account's lock, so a cancellation that committed first wins. 'restore'
// repeats, without an email, a deletion a restored backup predates.
export type FinalizeTrigger =
  { kind: 'session'; sessionId: string } | { kind: 'deadline' } | { kind: 'restore'; deletedAt: Date };

export type FinalizeOutcome = 'deleted' | 'skipped';

interface LockedGraph {
  // every member row of every space of the account, ascending id
  members: SpaceMember[];
  spaceIds: number[];
}

// The one operation that deletes an account, for both triggers. In one
// write transaction it locks, in this order: every member row of the
// account's spaces (X, ascending id), those spaces (X, ascending id), then
// checks the set; the invitations addressed to the account (X); the
// idempotency keys it owns or that name it (X); the user (X), and checks
// the trigger and the account's memberships again. Member rows and spaces
// come first, as in space removal, and the user last, after every row a
// write of the account's own requests locks before reaching the user
// (through a foreign key), so the order fits every other write.
@Injectable()
export class AccountFinalizer {
  private readonly logger = new Logger(AccountFinalizer.name);

  constructor(
    private readonly dataSource: DataSource,
    @Optional() private readonly notifications?: AccountNotificationDelivery,
  ) {}

  async finalize(userId: number, trigger: FinalizeTrigger): Promise<FinalizeOutcome> {
    const outcome = await runWriteTransaction(this.dataSource, (manager) => this.finalizeIn(manager, userId, trigger));

    if (outcome === 'deleted') {
      this.logger.log(`Account ${userId} deleted (${trigger.kind})`);
      this.notifications?.deliverSoon();
    }

    return outcome;
  }

  private async finalizeIn(manager: EntityManager, userId: number, trigger: FinalizeTrigger): Promise<FinalizeOutcome> {
    const found = await manager.getRepository(User).findOneBy({ id: userId });

    if (!found) {
      return 'skipped';
    }

    const graph = await this.lockGraph(manager, userId);
    const address = normalizeInviteEmail(found.email);
    const inviteIds = await this.lockInvitations(manager, address);
    const keys = await this.lockIdempotencyKeys(manager, userId);
    const user = await this.lockAccount(manager, userId);
    const now = new Date();

    if (!user || !(await this.triggerHolds(manager, user, trigger, now))) {
      return 'skipped';
    }

    const memberships = await manager
      .getRepository(SpaceMember)
      .find({ select: { id: true }, where: { user_id: userId } });
    const locked = new Set(graph.members.filter((member) => member.user_id === userId).map((member) => member.id));

    if (memberships.length !== locked.size || memberships.some((member) => !locked.has(member.id))) {
      throw new LockSetChanged();
    }

    if (normalizeInviteEmail(user.email) !== address) {
      throw new LockSetChanged();
    }

    await this.leaveSpaces(manager, userId, graph);
    await this.removePersonalContent(manager, userId);
    await this.removeInvitations(manager, address, inviteIds);
    await this.removeStoredResults(manager, userId, keys);
    await manager
      .createQueryBuilder()
      .update(AccountDeletionSession)
      .set({ account_deleted_at: now, receipt_expires_at: new Date(now.getTime() + DELETION_RECEIPT_TTL_MS) })
      .where('user_id = :userId AND auth_version = :authVersion AND expires_at > :now', {
        userId,
        authVersion: user.auth_version,
        now,
      })
      .execute();
    await manager.query(
      'INSERT INTO deleted_accounts (user_id, deleted_at) VALUES (?, ?) ON DUPLICATE KEY UPDATE deleted_at = VALUES(deleted_at)',
      [userId, now],
    );

    if (trigger.kind === 'restore') {
      await manager.getRepository(AccountNotification).delete({ user_id: userId });
    } else {
      await enqueueAccountNotification(manager, 'account_deleted', user, now);
    }

    await manager.getRepository(User).delete(userId);

    return 'deleted';
  }

  // the user row, last in the order; a method of its own so tests can pause there
  lockAccount(manager: EntityManager, userId: number): Promise<User | null> {
    return lockUser(manager, userId);
  }

  private async lockGraph(manager: EntityManager, userId: number): Promise<LockedGraph> {
    const read = async () => {
      const spaceIds = (
        await manager.getRepository(SpaceMember).find({ select: { space_id: true }, where: { user_id: userId } })
      ).map((member) => member.space_id);
      const memberIds = spaceIds.length
        ? (
            await manager.getRepository(SpaceMember).find({
              select: { id: true },
              where: { space_id: In(spaceIds) },
              order: { id: 'ASC' },
            })
          ).map((member) => member.id)
        : [];

      return { spaceIds: [...new Set(spaceIds)].sort((a, b) => a - b), memberIds };
    };

    const before = await read();
    const members = await lockRows(manager, SpaceMember, before.memberIds, 'exclusive');
    await lockRows(manager, Space, before.spaceIds, 'exclusive');
    const after = await read();

    if (
      after.memberIds.length !== members.length ||
      after.memberIds.some((id, index) => id !== members[index].id) ||
      after.spaceIds.length !== before.spaceIds.length ||
      after.spaceIds.some((id, index) => id !== before.spaceIds[index])
    ) {
      throw new LockSetChanged();
    }

    return { members, spaceIds: before.spaceIds };
  }

  // every invitation addressed to the account, in any state and space
  private async lockInvitations(manager: EntityManager, address: string): Promise<number[]> {
    const found = await manager.getRepository(SpaceInvite).find({ select: { id: true }, where: { email: address } });
    const locked = await lockRows(
      manager,
      SpaceInvite,
      found.map((invite) => invite.id),
      'exclusive',
    );

    return locked.map((invite) => invite.id);
  }

  // The account's own stored results, and other members' results of
  // transaction writes that name it as author or assignee.
  private async lockIdempotencyKeys(manager: EntityManager, userId: number): Promise<string[]> {
    const rows: { id: string }[] = await manager.query(
      `SELECT id FROM idempotency_keys
       WHERE user_id = ?
          OR JSON_EXTRACT(response_body, '$.transaction.author.user_id') = ?
          OR JSON_EXTRACT(response_body, '$.transaction.assignment.user_id') = ?
       ORDER BY id FOR UPDATE`,
      [userId, userId, userId],
    );

    return rows.map((row) => String(row.id));
  }

  private async triggerHolds(
    manager: EntityManager,
    user: User,
    trigger: FinalizeTrigger,
    now: Date,
  ): Promise<boolean> {
    if (trigger.kind === 'deadline') {
      return user.deletion_scheduled_for !== null && user.deletion_scheduled_for <= now;
    }

    if (trigger.kind === 'restore') {
      return user.created_at <= trigger.deletedAt;
    }

    const [session] = await lockRows(manager, AccountDeletionSession, [trigger.sessionId], 'exclusive');

    if (
      !session ||
      session.user_id !== user.id ||
      session.auth_version !== user.auth_version ||
      session.expires_at <= now ||
      session.cancelled_at !== null
    ) {
      throw new ApiException('ACCOUNT_DELETION_SESSION_INVALID', HttpStatus.FORBIDDEN);
    }

    return true;
  }

  // Spaces left without members go with everything in them; the others
  // stay, an owned one passing to pickSuccessor(), as when an owner leaves.
  private async leaveSpaces(manager: EntityManager, userId: number, graph: LockedGraph): Promise<void> {
    const repository = manager.getRepository(SpaceMember);

    for (const spaceId of graph.spaceIds) {
      const members = graph.members.filter((member) => member.space_id === spaceId);
      const own = members.find((member) => member.user_id === userId)!;
      const successor = pickSuccessor(members, userId);

      if (!successor) {
        await deleteSpaceRows(manager, spaceId);
        continue;
      }

      await repository.delete(own.id);

      if (own.role === SpaceRole.OWNER) {
        await repository.update(successor.id, { role: SpaceRole.OWNER });
      }
    }
  }

  // Shared records keep amount, date, category, type and assignment; the
  // author and assignee references become NULL with the user row. The text
  // the account wrote on them is its own, so it goes.
  private async removePersonalContent(manager: EntityManager, userId: number): Promise<void> {
    await manager
      .createQueryBuilder()
      .update(Transaction)
      .set({ description: null, version: () => 'version + 1' })
      .where('author_user_id = :userId AND author_source = :recorded AND description IS NOT NULL', {
        userId,
        recorded: AuthorSource.RECORDED,
      })
      .execute();
  }

  private async removeInvitations(manager: EntityManager, address: string, inviteIds: number[]): Promise<void> {
    if (inviteIds.length) {
      await manager.getRepository(SpaceInvite).delete({ id: In(inviteIds) });
    }

    await manager.getRepository(SpaceInviteEmail).delete({ email: address });
  }

  private async removeStoredResults(manager: EntityManager, userId: number, keyIds: string[]): Promise<void> {
    if (keyIds.length === 0) {
      return;
    }

    await manager.query('DELETE FROM idempotency_keys WHERE id IN (?) AND user_id = ?', [keyIds, userId]);
    // before the author's id is nulled below: it identifies the text to clear
    await manager.query(
      `UPDATE idempotency_keys
       SET response_body = JSON_SET(response_body, '$.transaction.description', NULL)
       WHERE id IN (?) AND JSON_EXTRACT(response_body, '$.transaction.author.user_id') = ?
         AND JSON_UNQUOTE(JSON_EXTRACT(response_body, '$.transaction.author.source')) = ?`,
      [keyIds, userId, AuthorSource.RECORDED],
    );

    for (const reference of ['author', 'assignment']) {
      const path = `$.transaction.${reference}`;
      await manager.query(
        `UPDATE idempotency_keys
         SET response_body = JSON_SET(response_body, '${path}.user_id', NULL, '${path}.name', NULL, '${path}.status', 'deleted')
         WHERE id IN (?) AND JSON_EXTRACT(response_body, '${path}.user_id') = ?`,
        [keyIds, userId],
      );
    }
  }
}
