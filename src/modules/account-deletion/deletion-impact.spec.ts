import type { EntityManager } from 'typeorm';

import type { SpaceMember } from '@entities/space-member.entity';
import { SpaceRole, SpaceType } from '@shared/enums';
import { readDeletionImpact } from './deletion-impact';

const USER_ID = 3;

function row(id: number, spaceId: number, userId: number, role: SpaceRole, name = `User ${userId}`): SpaceMember {
  return {
    id,
    space_id: spaceId,
    user_id: userId,
    role,
    created_at: new Date(id * 1000),
    space: { id: spaceId, name: `Space ${spaceId}`, type: spaceId === 1 ? SpaceType.PERSONAL : SpaceType.GROUP },
    user: { id: userId, name },
  } as SpaceMember;
}

describe('readDeletionImpact', () => {
  const find = jest.fn();
  const manager = { getRepository: () => ({ find }) } as unknown as EntityManager;

  it('has nothing to report for an account without spaces', async () => {
    find.mockResolvedValueOnce([]);

    await expect(readDeletionImpact(manager, USER_ID)).resolves.toEqual({ deleted_spaces: [], kept_spaces: [] });
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('deletes sole-member spaces and names the next owner of owned shared ones', async () => {
    const all = [
      row(1, 1, USER_ID, SpaceRole.OWNER),
      row(2, 2, USER_ID, SpaceRole.OWNER),
      row(4, 2, 8, SpaceRole.MEMBER, 'Late'),
      row(3, 2, 7, SpaceRole.MEMBER, 'Early'),
      row(5, 5, USER_ID, SpaceRole.MEMBER),
      row(6, 5, 9, SpaceRole.OWNER),
    ];
    find.mockResolvedValueOnce(all.filter((member) => member.user_id === USER_ID)).mockResolvedValueOnce(all);

    await expect(readDeletionImpact(manager, USER_ID)).resolves.toEqual({
      deleted_spaces: [{ id: 1, name: 'Space 1', type: SpaceType.PERSONAL }],
      kept_spaces: [
        {
          id: 2,
          name: 'Space 2',
          type: SpaceType.GROUP,
          role: SpaceRole.OWNER,
          member_count: 3,
          new_owner: { user_id: 7, name: 'Early' },
        },
        { id: 5, name: 'Space 5', type: SpaceType.GROUP, role: SpaceRole.MEMBER, member_count: 2, new_owner: null },
      ],
    });
  });
});
