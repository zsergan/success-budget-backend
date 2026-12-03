import {
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { DataSource, LessThanOrEqual } from 'typeorm';

import { User } from '@entities/user.entity';
import { AccountFinalizer } from './account-finalizer';
import { DELETION_WORKER } from './account-deletion.constants';

// Deletes accounts whose deadline has passed, from the persisted deadlines:
// a run starts at boot, catching up after downtime, and then every minute.
// Runs of several instances may pick the same account; finalization locks
// and checks it again, so the second finds nothing to do. A failure leaves
// the account due, with its deadline unchanged, for the next run. It also
// purges deletion sessions and receipts that expired.
@Injectable()
export class AccountDeletionWorker implements OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown {
  private readonly logger = new Logger(AccountDeletionWorker.name);
  private timer?: NodeJS.Timeout;
  private running: Promise<number> | null = null;
  private stopped = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly finalizer: AccountFinalizer,
  ) {}

  onApplicationBootstrap(): void {
    void this.runDue();
    this.timer = setInterval(() => void this.runDue(), DELETION_WORKER.POLL_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.running;
  }

  // the number of accounts deleted; one run at a time per process
  runDue(now = new Date()): Promise<number> {
    if (this.running || this.stopped) {
      return Promise.resolve(0);
    }

    this.running = this.run(now).finally(() => (this.running = null));

    return this.running;
  }

  private async run(now: Date): Promise<number> {
    let deleted = 0;

    try {
      const due = await this.dataSource.getRepository(User).find({
        select: { id: true },
        where: { deletion_scheduled_for: LessThanOrEqual(now) },
        order: { deletion_scheduled_for: 'ASC', id: 'ASC' },
        take: DELETION_WORKER.BATCH,
      });

      for (const { id } of due) {
        if (this.stopped) {
          break;
        }

        try {
          if ((await this.finalizer.finalize(id, { kind: 'deadline' })) === 'deleted') {
            deleted++;
            this.logger.log(`Deleted account ${id} at its deadline`);
          }
        } catch (error) {
          this.logger.warn(`Could not delete account ${id}, will retry: ${reason(error)}`);
        }
      }

      await this.purgeSessions(now);
    } catch (error) {
      this.logger.warn(`Due account deletion run failed: ${reason(error)}`);
    }

    return deleted;
  }

  private async purgeSessions(now: Date): Promise<void> {
    await this.dataSource.transaction('READ COMMITTED', async (manager) => {
      const rows: { id: string }[] = await manager.query(
        `SELECT id FROM account_deletion_sessions
         WHERE expires_at <= ? AND (receipt_expires_at IS NULL OR receipt_expires_at <= ?)
         ORDER BY expires_at LIMIT ? FOR UPDATE SKIP LOCKED`,
        [now, now, DELETION_WORKER.PURGE_BATCH],
      );

      if (rows.length) {
        await manager.query('DELETE FROM account_deletion_sessions WHERE id IN (?)', [rows.map((row) => row.id)]);
      }
    });
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
