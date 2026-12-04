import { ApiProperty } from '@nestjs/swagger';

import { SpaceRole, SpaceType } from '@shared/enums';
import { nullableObject } from '@shared/swagger';

export const LIFECYCLE_STATES = ['active', 'pending', 'finalizing', 'deleted'] as const;
export type AccountLifecycleState = (typeof LIFECYCLE_STATES)[number];

const INSTANT = { type: String, format: 'date-time', example: '2026-12-10T10:15:00.000Z' } as const;
const NULLABLE_INSTANT = { ...INSTANT, nullable: true } as const;

export class ImpactNewOwner {
  @ApiProperty({ type: 'integer', example: 12 })
  user_id!: number;

  @ApiProperty({ example: 'Anna' })
  name!: string;
}

export class DeletedSpaceImpact {
  @ApiProperty({ type: 'integer', example: 3 })
  id!: number;

  @ApiProperty({ example: 'Personal' })
  name!: string;

  @ApiProperty({ enum: SpaceType, enumName: 'SpaceType' })
  type!: SpaceType;
}

export class KeptSpaceImpact extends DeletedSpaceImpact {
  @ApiProperty({ enum: SpaceRole, enumName: 'SpaceRole', description: "The caller's role in the space." })
  role!: SpaceRole;

  @ApiProperty({ type: 'integer', example: 3, description: 'Members now, the caller included.' })
  member_count!: number;

  @ApiProperty(nullableObject(ImpactNewOwner, 'Who becomes owner when the caller owns the space; null otherwise.'))
  new_owner!: ImpactNewOwner | null;
}

export class DeletionImpact {
  @ApiProperty({ type: [DeletedSpaceImpact], description: 'Spaces where the caller is the only member.' })
  deleted_spaces!: DeletedSpaceImpact[];

  @ApiProperty({ type: [KeptSpaceImpact], description: 'Spaces with other members; they stay.' })
  kept_spaces!: KeptSpaceImpact[];
}

export class AccountDeletionStatus {
  @ApiProperty({ enum: LIFECYCLE_STATES, enumName: 'AccountLifecycleState' })
  state!: AccountLifecycleState;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    example: 7,
    description: "The session's account while it exists; null in a deleted receipt.",
  })
  user_id!: number | null;

  @ApiProperty({ ...INSTANT, description: "The server's clock; count the time left from it, not the device's." })
  server_time!: Date;

  @ApiProperty({ ...NULLABLE_INSTANT, description: 'When the seven-day deletion was accepted; pending only.' })
  requested_at!: Date | null;

  @ApiProperty({ ...NULLABLE_INSTANT, description: 'requested_at + 7 days; never moves. Pending only.' })
  scheduled_for!: Date | null;

  @ApiProperty({ ...NULLABLE_INSTANT, description: 'When the account was deleted; deleted only.' })
  deleted_at!: Date | null;

  @ApiProperty({ description: 'Pending and server_time before scheduled_for.' })
  can_cancel!: boolean;

  @ApiProperty({ ...INSTANT, description: 'Until when this deletion session (or receipt) is accepted.' })
  session_expires_at!: Date;

  @ApiProperty(nullableObject(DeletionImpact, 'What deletion does if it happens now; null once deleted.'))
  impact!: DeletionImpact | null;
}

export class DeletionSessionCreated {
  @ApiProperty({
    pattern: '^adt_[A-Za-z0-9_-]{43}$',
    description: 'Send as X-Account-Deletion-Token. Keep it in memory only; never log it or put it in a URL.',
  })
  deletion_token!: string;

  @ApiProperty({ ...INSTANT, description: '15 minutes after creation; never extended.' })
  expires_at!: Date;

  @ApiProperty({
    type: 'integer',
    example: 7,
    description: 'The account the email and password identified, even when it is deleted before this answer.',
  })
  user_id!: number;

  @ApiProperty({ type: AccountDeletionStatus })
  status!: AccountDeletionStatus;
}

export class DeletionCancelled {
  @ApiProperty({ description: 'A new access token, as from sign-in. Tokens from before the request stay invalid.' })
  access_token!: string;

  @ApiProperty({ type: AccountDeletionStatus })
  status!: AccountDeletionStatus;
}
