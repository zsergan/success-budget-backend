import { type EntityManager, In } from 'typeorm';

import { SpaceMember } from '@entities/space-member.entity';
import { SpaceRole } from '@shared/enums';
import { pickSuccessor } from '@shared/utils';
import type { DeletionImpact, KeptSpaceImpact } from './dto/account-deletion-responses';

// What finalizing the account would do now: spaces where it is the only
// member go, the others stay and an owned one passes to pickSuccessor().
export async function readDeletionImpact(manager: EntityManager, userId: number): Promise<DeletionImpact> {
  const memberships = await manager.getRepository(SpaceMember).find({
    where: { user_id: userId },
    relations: { space: true },
    order: { space_id: 'ASC' },
  });
  const spaceIds = memberships.map((membership) => membership.space_id);
  const members = spaceIds.length
    ? await manager.getRepository(SpaceMember).find({ where: { space_id: In(spaceIds) }, relations: { user: true } })
    : [];
  const impact: DeletionImpact = { deleted_spaces: [], kept_spaces: [] };

  for (const membership of memberships) {
    const space = membership.space!;
    const others = members.filter((member) => member.space_id === space.id && member.user_id !== userId);
    const base = { id: space.id, name: space.name, type: space.type };

    if (others.length === 0) {
      impact.deleted_spaces.push(base);
      continue;
    }

    const successor = membership.role === SpaceRole.OWNER ? pickSuccessor(others, userId) : undefined;
    const kept: KeptSpaceImpact = {
      ...base,
      role: membership.role,
      member_count: others.length + 1,
      new_owner: successor ? { user_id: successor.user_id, name: successor.user!.name } : null,
    };
    impact.kept_spaces.push(kept);
  }

  return impact;
}
