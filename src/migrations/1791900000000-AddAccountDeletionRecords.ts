import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The outbox of account lifecycle emails, which holds an address only
 * until its email is sent or its delivery window ends, and the ids of
 * deleted accounts, kept to reconcile a restored backup.
 */
export class AddAccountDeletionRecords1791900000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE \`account_notifications\` (
        \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
        \`kind\` varchar(32) NOT NULL,
        \`user_id\` int NOT NULL,
        \`email\` varchar(255) NOT NULL,
        \`deadline\` timestamp(3) NULL,
        \`created_at\` timestamp(3) NOT NULL,
        \`expires_at\` timestamp(3) NOT NULL,
        \`attempts\` smallint unsigned NOT NULL DEFAULT 0,
        \`attempt_id\` int unsigned NOT NULL DEFAULT 0,
        \`next_attempt_at\` timestamp(3) NOT NULL,
        PRIMARY KEY (\`id\`),
        INDEX \`IDX_account_notifications_next_attempt_at\` (\`next_attempt_at\`),
        INDEX \`IDX_account_notifications_user\` (\`user_id\`),
        INDEX \`IDX_account_notifications_expires_at\` (\`expires_at\`)
      ) ENGINE=InnoDB
    `);
    await queryRunner.query(`
      CREATE TABLE \`deleted_accounts\` (
        \`user_id\` int NOT NULL,
        \`deleted_at\` timestamp(3) NOT NULL,
        PRIMARY KEY (\`user_id\`)
      ) ENGINE=InnoDB
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE `deleted_accounts`');
    await queryRunner.query('DROP TABLE `account_notifications`');
  }
}
