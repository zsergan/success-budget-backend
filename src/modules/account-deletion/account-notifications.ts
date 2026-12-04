import {
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, type EntityManager, In, LessThanOrEqual, MoreThan } from 'typeorm';

import type { EnvironmentVariables } from '@config/env.validation';
import { AccountNotification, type AccountNotificationKind } from '@entities/account-notification.entity';
import { MailDeliveryError, MailService } from '@modules/mail/mail.service';
import { ACCOUNT_NOTIFICATION } from './account-deletion.constants';

const { MAX_ATTEMPTS, RETRY_DELAYS_MS, LEASE_MS, DELIVERY_WINDOW_MS, POLL_INTERVAL_MS, POLL_BATCH } =
  ACCOUNT_NOTIFICATION;

// Emails a later transition makes wrong: an unsent "cancelled" after a new
// schedule, an unsent "scheduled" after a cancellation, anything unsent once
// the account is deleted.
const SUPERSEDES: Record<AccountNotificationKind, AccountNotificationKind[]> = {
  deletion_scheduled: ['deletion_cancelled'],
  deletion_cancelled: ['deletion_scheduled'],
  account_deleted: ['deletion_scheduled', 'deletion_cancelled', 'account_deleted'],
};

// Inside the transition's transaction, after the user's lock: the email is
// queued only if the transition commits, and sent after it does.
export async function enqueueAccountNotification(
  manager: EntityManager,
  kind: AccountNotificationKind,
  user: { id: number; email: string },
  now: Date,
  deadline: Date | null = null,
): Promise<void> {
  const repository = manager.getRepository(AccountNotification);
  const superseded = SUPERSEDES[kind];

  if (superseded.length) {
    await repository.delete({ user_id: user.id, kind: In(superseded) });
  }

  await repository.insert({
    kind,
    user_id: user.id,
    email: user.email,
    deadline,
    created_at: now,
    expires_at: new Date(now.getTime() + DELIVERY_WINDOW_MS),
    next_attempt_at: now,
  });
}

export type NotificationOutcome = 'skipped' | 'sent' | 'retry' | 'failed';

// Sends queued lifecycle emails after their transaction commits, through
// deliverSoon() and a periodic run that also picks up attempts whose lease
// ran out (a crash, a restart). An attempt claims the row with a
// conditional update, sends with no transaction open and then deletes the
// row, or schedules the next attempt, only while the row is still its own.
// A failure never touches the account. Logs carry the row id and kind,
// never the address.
@Injectable()
export class AccountNotificationDelivery implements OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown {
  private readonly logger = new Logger(AccountNotificationDelivery.name);
  private readonly manageUrl: string;
  private readonly inFlight = new Set<Promise<unknown>>();
  private timer?: NodeJS.Timeout;
  private polling = false;
  private stopped = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly mailService: MailService,
    configService: ConfigService<EnvironmentVariables, true>,
  ) {
    const origin = new URL(configService.getOrThrow('PUBLIC_WEB_ORIGIN', { infer: true })).origin;
    this.manageUrl = `${origin}/delete-account`;
  }

  onApplicationBootstrap(): void {
    this.deliverSoon();
    this.timer = setInterval(() => this.deliverSoon(), POLL_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.inFlight]);
  }

  deliverSoon(): void {
    if (this.stopped) {
      return;
    }

    const work = this.processDue();
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }

  // Waits for the runs started so far; for tests and shutdown.
  async settle(): Promise<void> {
    while (this.inFlight.size) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  async processDue(now = new Date()): Promise<number> {
    if (this.polling || this.stopped) {
      return 0;
    }

    this.polling = true;

    try {
      const { affected } = await this.dataSource.getRepository(AccountNotification).delete({
        expires_at: LessThanOrEqual(now),
      });

      if (affected) {
        this.logger.warn(`${affected} account email(s) expired unsent after the delivery window`);
      }

      const due = await this.dataSource.getRepository(AccountNotification).find({
        select: { id: true },
        where: { next_attempt_at: LessThanOrEqual(now), expires_at: MoreThan(now) },
        order: { id: 'ASC' },
        take: POLL_BATCH,
      });

      for (const { id } of due) {
        if (this.stopped) {
          break;
        }

        await this.attempt(id);
      }

      return due.length;
    } catch (error) {
      this.logger.warn(`Account email run failed: ${reason(error)}`);

      return 0;
    } finally {
      this.polling = false;
    }
  }

  async attempt(id: string, now = new Date()): Promise<NotificationOutcome> {
    try {
      const notification = await this.claim(id, now);

      if (!notification) {
        return 'skipped';
      }

      if (notification.attempts > MAX_ATTEMPTS) {
        await this.remove(notification);
        this.logger.warn(`Account email ${id} (${notification.kind}) gave up after ${MAX_ATTEMPTS} attempts`);

        return 'failed';
      }

      return await this.send(notification);
    } catch (error) {
      this.logger.warn(`Account email ${id} attempt could not run: ${reason(error)}`);

      return 'skipped';
    }
  }

  private async send(notification: AccountNotification): Promise<NotificationOutcome> {
    const label = `Account email ${notification.id} (${notification.kind})`;

    try {
      await this.mailService.sendAccountLifecycleEmail(this.message(notification));
    } catch (error) {
      const failure = error instanceof MailDeliveryError ? error : new MailDeliveryError(false, 'unexpected error');
      const final = failure.permanent || notification.attempts >= MAX_ATTEMPTS;

      if (final) {
        await this.remove(notification);
      } else {
        await this.dataSource
          .getRepository(AccountNotification)
          .update(
            { id: notification.id, attempt_id: notification.attempt_id },
            { next_attempt_at: new Date(Date.now() + RETRY_DELAYS_MS[notification.attempts - 1]) },
          );
      }

      this.logger.warn(
        `${label} attempt ${notification.attempts} failed${final ? '' : ', will retry'}: ${failure.reason}`,
      );

      return final ? 'failed' : 'retry';
    }

    await this.remove(notification);
    this.logger.log(`${label} accepted by SMTP on attempt ${notification.attempts}`);

    return 'sent';
  }

  private message(notification: AccountNotification) {
    switch (notification.kind) {
      case 'deletion_scheduled':
        return {
          kind: notification.kind,
          to: notification.email,
          deadline: notification.deadline!,
          manageUrl: this.manageUrl,
        };
      case 'deletion_cancelled':
        return { kind: notification.kind, to: notification.email, manageUrl: this.manageUrl };
      case 'account_deleted':
        return { kind: notification.kind, to: notification.email };
    }
  }

  // Of competing instances only one update matches; the lease makes the
  // row due again if this attempt never finishes.
  private async claim(id: string, now: Date): Promise<AccountNotification | null> {
    const { affected } = await this.dataSource
      .createQueryBuilder()
      .update(AccountNotification)
      .set({
        attempts: () => 'attempts + 1',
        attempt_id: () => 'attempt_id + 1',
        next_attempt_at: new Date(now.getTime() + LEASE_MS),
      })
      .where('id = :id AND next_attempt_at <= :now AND expires_at > :now', { id, now })
      .execute();

    return affected ? this.dataSource.getRepository(AccountNotification).findOneBy({ id }) : null;
  }

  private async remove(notification: AccountNotification): Promise<void> {
    await this.dataSource
      .getRepository(AccountNotification)
      .delete({ id: notification.id, attempt_id: notification.attempt_id });
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
