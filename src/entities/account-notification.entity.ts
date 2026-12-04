import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export const ACCOUNT_NOTIFICATION_KINDS = ['deletion_scheduled', 'deletion_cancelled', 'account_deleted'] as const;
export type AccountNotificationKind = (typeof ACCOUNT_NOTIFICATION_KINDS)[number];

// One lifecycle email to send. The row, and with it the address, is deleted
// once the email is sent, given up or past expires_at. user_id has no
// foreign key: the email about a deletion outlives the account.
@Entity('account_notifications')
@Index('IDX_account_notifications_next_attempt_at', ['next_attempt_at'])
@Index('IDX_account_notifications_user', ['user_id'])
@Index('IDX_account_notifications_expires_at', ['expires_at'])
export class AccountNotification {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ type: 'varchar', length: 32 })
  kind!: AccountNotificationKind;

  @Column({ type: 'int' })
  user_id!: number;

  @Column({ type: 'varchar', length: 255 })
  email!: string;

  @Column({ type: 'timestamp', precision: 3, nullable: true })
  deadline!: Date | null;

  @Column({ type: 'timestamp', precision: 3 })
  created_at!: Date;

  @Column({ type: 'timestamp', precision: 3 })
  expires_at!: Date;

  @Column({ type: 'smallint', unsigned: true, default: 0 })
  attempts!: number;

  @Column({ type: 'int', unsigned: true, default: 0 })
  attempt_id!: number;

  @Column({ type: 'timestamp', precision: 3 })
  next_attempt_at!: Date;
}
