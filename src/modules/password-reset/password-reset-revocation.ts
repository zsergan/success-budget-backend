import type { EntityManager } from 'typeorm';

import { PasswordResetChallenge } from '@entities/password-reset-challenge.entity';

// Ends the account's challenges: codes in flight and issued reset tokens
// stop working; the hourly limits stay. The caller holds the user's lock,
// which comes before the challenge in the lock order.
export async function endPasswordResetChallenges(manager: EntityManager, userId: number, now: Date): Promise<void> {
  await manager
    .createQueryBuilder()
    .update(PasswordResetChallenge)
    .set({
      code_hash: null,
      reset_token_hash: null,
      reset_token_expires_at: null,
      expires_at: () => 'LEAST(`expires_at`, :now)',
    })
    .where('user_id = :userId', { userId })
    .setParameter('now', now)
    .execute();
}
