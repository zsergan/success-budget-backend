import { Column, Entity, PrimaryColumn } from 'typeorm';

// The id of a deleted account and when it was deleted, nothing else: what
// reconciling a restored backup needs (docs/backups.md).
@Entity('deleted_accounts')
export class DeletedAccount {
  @PrimaryColumn({ type: 'int' })
  user_id!: number;

  @Column({ type: 'timestamp', precision: 3 })
  deleted_at!: Date;
}
