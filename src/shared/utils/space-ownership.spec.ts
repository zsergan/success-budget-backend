import { ApiException } from '@shared/api.exception';
import { assertBelongsToSpace, pickSuccessor } from './space-ownership';

describe('assertBelongsToSpace', () => {
  const forbidden = new ApiException('FORBIDDEN_CATEGORY', 403);

  it('does nothing when the resource belongs to the space', () => {
    expect(() => assertBelongsToSpace({ space_id: 1 }, 1, 'FORBIDDEN_CATEGORY')).not.toThrow();
  });

  it('throws a coded 403 when the resource belongs to a different space', () => {
    expect(() => assertBelongsToSpace({ space_id: 2 }, 1, 'FORBIDDEN_CATEGORY')).toThrow(forbidden);
  });

  it('throws a coded 403 when the resource does not exist', () => {
    expect(() => assertBelongsToSpace(null, 1, 'FORBIDDEN_CATEGORY')).toThrow(forbidden);
    expect(() => assertBelongsToSpace(undefined, 1, 'FORBIDDEN_CATEGORY')).toThrow(forbidden);
  });
});

describe('pickSuccessor', () => {
  const member = (id: number, user_id: number, created_at: string) => ({
    id,
    user_id,
    created_at: new Date(created_at),
  });

  it('picks the earliest membership of another user, then the lowest id', () => {
    const members = [
      member(5, 1, '2026-01-01T00:00:00.000Z'),
      member(9, 3, '2026-02-01T00:00:00.000Z'),
      member(7, 2, '2026-02-01T00:00:00.000Z'),
      member(8, 4, '2026-03-01T00:00:00.000Z'),
    ];

    expect(pickSuccessor(members, 1)?.id).toBe(7);
  });

  it('finds nobody when the leaving user is alone', () => {
    expect(pickSuccessor([member(5, 1, '2026-01-01T00:00:00.000Z')], 1)).toBeUndefined();
  });
});
