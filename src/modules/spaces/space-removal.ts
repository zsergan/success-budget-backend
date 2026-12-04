import type { EntityManager } from 'typeorm';

import { Space } from '@entities/space.entity';
import { SpaceMember } from '@entities/space-member.entity';
import { Transaction } from '@entities/transaction.entity';

// Members, then the space, whose deletion cascades to its invitations:
// invitation acceptance locks the space before the invitation. The
// transactions go before the space: they reference its categories with
// RESTRICT, and MySQL cascades from the space to categories first. The
// caller holds the member rows and the space exclusively.
export async function deleteSpaceRows(manager: EntityManager, spaceId: number): Promise<void> {
  await manager.getRepository(SpaceMember).delete({ space_id: spaceId });
  await manager.getRepository(Transaction).delete({ space_id: spaceId });
  await manager.getRepository(Space).delete(spaceId);
}
