import type { EntityManager } from 'typeorm';

import { User } from '@entities/user.entity';

export function lockUser(
  manager: EntityManager,
  userId: number,
  mode: 'pessimistic_read' | 'pessimistic_write' = 'pessimistic_write',
): Promise<User | null> {
  return manager.createQueryBuilder(User, 'user').setLock(mode).where('user.id = :userId', { userId }).getOne();
}
