import { hashDeletionToken, isDeletionTokenShaped, newDeletionToken } from './account-deletion-tokens';

describe('deletion tokens', () => {
  it('are random, prefixed and recognizable', () => {
    const first = newDeletionToken();
    const second = newDeletionToken();

    expect(first).not.toBe(second);
    expect(isDeletionTokenShaped(first)).toBe(true);
    expect(first.startsWith('adt_')).toBe(true);
  });

  it('refuse anything else, an access token included', () => {
    expect(isDeletionTokenShaped(undefined)).toBe(false);
    expect(isDeletionTokenShaped('adt_short')).toBe(false);
    expect(isDeletionTokenShaped('eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0.signature')).toBe(false);
    expect(isDeletionTokenShaped(`${newDeletionToken()} `)).toBe(false);
  });

  it('hash to a stable SHA-256', () => {
    const token = newDeletionToken();

    expect(hashDeletionToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashDeletionToken(token)).toBe(hashDeletionToken(token));
  });
});
