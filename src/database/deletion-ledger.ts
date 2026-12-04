export interface Deletion {
  userId: number;
  deletedAt: Date;
}

export function parseDeletions(input: string): Deletion[] {
  return input
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [id, ...rest] = line.split(/\s+/);
      const userId = Number(id);
      const raw = rest.join(' ');
      const deletedAt = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`);

      if (!Number.isSafeInteger(userId) || userId <= 0 || Number.isNaN(deletedAt.getTime())) {
        throw new Error(`Not a "<user_id> <deleted_at>" line: ${line}`);
      }

      return { userId, deletedAt };
    });
}
