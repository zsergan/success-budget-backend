import { readFileSync } from 'node:fs';

import dataSource from '@config/typeorm-cli.data-source';
import { AccountFinalizer } from '@modules/account-deletion/account-finalizer';
import { parseDeletions } from './deletion-ledger';

// Repeats on a restored backup the account deletions that happened after
// it was taken (docs/deployment.md, "Restoring after account deletions").
// Input: one "<user_id> <deleted_at>" line per deletion, as exported from
// the deleted_accounts table of the lost database or taken from its logs.
// Run it before the app serves the restored database.
async function reconcile(path: string) {
  const deletions = parseDeletions(readFileSync(path, 'utf8'));
  await dataSource.initialize();

  try {
    const finalizer = new AccountFinalizer(dataSource);
    let deleted = 0;

    for (const { userId, deletedAt } of deletions) {
      const outcome = await finalizer.finalize(userId, { kind: 'restore', deletedAt });
      deleted += outcome === 'deleted' ? 1 : 0;
      await dataSource.query('INSERT IGNORE INTO deleted_accounts (user_id, deleted_at) VALUES (?, ?)', [
        userId,
        deletedAt,
      ]);
    }

    const highest = Math.max(0, ...deletions.map((deletion) => deletion.userId));
    const [{ next }] = await dataSource.query(
      `SELECT AUTO_INCREMENT AS next FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`,
    );

    if (highest >= Number(next)) {
      await dataSource.query(`ALTER TABLE users AUTO_INCREMENT = ${highest + 1}`);
    }

    console.log(`Reconciled ${deletions.length} deletion(s): ${deleted} account(s) deleted again.`);
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  const path = process.argv[2];

  if (!path) {
    console.error('Usage: reconcile-account-deletions <file with "<user_id> <deleted_at>" lines>');
    process.exit(1);
  }

  reconcile(path).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
