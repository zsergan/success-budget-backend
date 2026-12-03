import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Password-change time, the deletion schedule and the account's
 * wrong-password window on users, and the deletion sessions that manage a
 * deletion without an access token. Existing accounts keep an unknown
 * (NULL) password-change time: no historical value is made up.
 */
export class AddAccountLifecycle1791800000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE \`users\`
        ADD \`password_changed_at\` timestamp(3) NULL,
        ADD \`deletion_requested_at\` timestamp(3) NULL,
        ADD \`deletion_scheduled_for\` timestamp(3) NULL,
        ADD \`credential_window_started_at\` timestamp(3) NULL,
        ADD \`credential_failed_attempts\` smallint unsigned NOT NULL DEFAULT 0,
        ADD INDEX \`IDX_users_deletion_scheduled_for\` (\`deletion_scheduled_for\`)
    `);
    await queryRunner.query(`
      CREATE TABLE \`account_deletion_sessions\` (
        \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
        \`token_hash\` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        \`user_id\` int NULL,
        \`auth_version\` int unsigned NOT NULL,
        \`created_at\` timestamp(3) NOT NULL,
        \`expires_at\` timestamp(3) NOT NULL,
        \`cancelled_at\` timestamp(3) NULL,
        \`account_deleted_at\` timestamp(3) NULL,
        \`receipt_expires_at\` timestamp(3) NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE INDEX \`UQ_account_deletion_sessions_token_hash\` (\`token_hash\`),
        INDEX \`IDX_account_deletion_sessions_user\` (\`user_id\`),
        INDEX \`IDX_account_deletion_sessions_expires_at\` (\`expires_at\`),
        CONSTRAINT \`FK_account_deletion_sessions_user\` FOREIGN KEY (\`user_id\`) REFERENCES \`users\` (\`id\`) ON DELETE SET NULL
      ) ENGINE=InnoDB
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE `account_deletion_sessions`');
    await queryRunner.query(`
      ALTER TABLE \`users\`
        DROP INDEX \`IDX_users_deletion_scheduled_for\`,
        DROP COLUMN \`credential_failed_attempts\`,
        DROP COLUMN \`credential_window_started_at\`,
        DROP COLUMN \`deletion_scheduled_for\`,
        DROP COLUMN \`deletion_requested_at\`,
        DROP COLUMN \`password_changed_at\`
    `);
  }
}
