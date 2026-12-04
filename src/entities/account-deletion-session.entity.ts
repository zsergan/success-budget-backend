import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';

import { User } from './user.entity';

// Authorizes the deletion status, request and cancel routes only. Valid
// while unexpired and its user's auth_version still equals auth_version;
// once the account is deleted the row is a receipt with user_id NULL.
@Entity('account_deletion_sessions')
@Index('UQ_account_deletion_sessions_token_hash', ['token_hash'], { unique: true })
@Index('IDX_account_deletion_sessions_user', ['user_id'])
@Index('IDX_account_deletion_sessions_expires_at', ['expires_at'])
export class AccountDeletionSession {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ type: 'char', length: 64, charset: 'ascii', collation: 'ascii_bin' })
  token_hash!: string;

  @Column({ type: 'int', nullable: true })
  user_id!: number | null;

  @Column({ type: 'int', unsigned: true })
  auth_version!: number;

  @Column({ type: 'timestamp', precision: 3 })
  created_at!: Date;

  @Column({ type: 'timestamp', precision: 3 })
  expires_at!: Date;

  @Column({ type: 'timestamp', precision: 3, nullable: true })
  cancelled_at!: Date | null;

  @Column({ type: 'timestamp', precision: 3, nullable: true })
  account_deleted_at!: Date | null;

  @Column({ type: 'timestamp', precision: 3, nullable: true })
  receipt_expires_at!: Date | null;

  @ManyToOne(() => User, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'user_id', foreignKeyConstraintName: 'FK_account_deletion_sessions_user' })
  user?: User | null;
}
