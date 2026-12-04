import { parseDeletions } from './deletion-ledger';

describe('parseDeletions', () => {
  it('reads mysql -N output as UTC and ISO instants, skipping blanks and comments', () => {
    const input = '# exported\n42\t2026-12-10 10:15:00.123\n\n7 2026-12-11T08:00:00.000Z\n';

    expect(parseDeletions(input)).toEqual([
      { userId: 42, deletedAt: new Date('2026-12-10T10:15:00.123Z') },
      { userId: 7, deletedAt: new Date('2026-12-11T08:00:00.000Z') },
    ]);
  });

  it.each(['abc 2026-12-10 10:15:00', '42', '42 yesterday', '-1 2026-12-10 10:15:00'])('refuses %p', (line) => {
    expect(() => parseDeletions(line)).toThrow('Not a "<user_id> <deleted_at>" line');
  });
});
