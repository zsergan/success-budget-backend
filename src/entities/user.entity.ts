import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  BeforeInsert,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import { Exclude } from 'class-transformer';
import * as bcrypt from 'bcrypt';

import { PASSWORD_HASH_ROUNDS } from '@shared/constants';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn()
  id!: number;

  @Index('UQ_users_email', { unique: true })
  @Column({ type: 'varchar', length: 255 })
  email!: string;

  @Column({ type: 'varchar', length: 255 })
  name!: string;

  @Exclude()
  @Column({ type: 'varchar', length: 255 })
  password!: string;

  @BeforeInsert()
  async hashPassword() {
    this.password = await bcrypt.hash(this.password, PASSWORD_HASH_ROUNDS);
  }

  @Exclude()
  @Column({ type: 'tinyint', default: 0 })
  email_verified!: number;

  // access tokens issued for an older version are rejected
  @Exclude()
  @Column({ type: 'int', unsigned: true, default: 1 })
  auth_version!: number;

  // null when unknown: no change since the column was added
  @Column({ type: 'timestamp', precision: 3, nullable: true })
  password_changed_at!: Date | null;

  @Exclude()
  @Column({ type: 'timestamp', precision: 3, nullable: true })
  deletion_requested_at!: Date | null;

  // set exactly while deletion is pending; never moved once set
  @Exclude()
  @Index('IDX_users_deletion_scheduled_for')
  @Column({ type: 'timestamp', precision: 3, nullable: true })
  deletion_scheduled_for!: Date | null;

  @Exclude()
  @Column({ type: 'timestamp', precision: 3, nullable: true })
  credential_window_started_at!: Date | null;

  @Exclude()
  @Column({ type: 'smallint', unsigned: true, default: 0 })
  credential_failed_attempts!: number;

  @CreateDateColumn({ type: 'timestamp' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamp' })
  updated_at!: Date;
}
