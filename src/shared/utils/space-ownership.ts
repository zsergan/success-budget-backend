import { HttpStatus } from '@nestjs/common';

import { ApiException } from '@shared/api.exception';
import type { ErrorCode } from '@shared/error-messages';

export function assertBelongsToSpace<T extends { space_id: number }>(
  resource: T | null | undefined,
  spaceId: number,
  code: ErrorCode,
): asserts resource is T {
  if (!resource || resource.space_id !== spaceId) {
    throw new ApiException(code, HttpStatus.FORBIDDEN);
  }
}

// The member who takes over a space its owner leaves: the earliest
// membership, then the lowest id.
export function pickSuccessor<T extends { id: number; user_id: number; created_at: Date }>(
  members: T[],
  leavingUserId: number,
): T | undefined {
  return members
    .filter((member) => member.user_id !== leavingUserId)
    .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id - b.id)[0];
}
