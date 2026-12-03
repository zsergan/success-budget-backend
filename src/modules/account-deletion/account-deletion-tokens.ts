import { createHash, randomBytes } from 'node:crypto';

const PREFIX = 'adt_';
const TOKEN_PATTERN = /^adt_[A-Za-z0-9_-]{43}$/;

// 32 random bytes; only the SHA-256 is stored
export function newDeletionToken(): string {
  return `${PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function hashDeletionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function isDeletionTokenShaped(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}
