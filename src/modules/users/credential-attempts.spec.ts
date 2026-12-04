import { CREDENTIAL_ATTEMPTS } from '@shared/constants';
import { credentialRetryAfter, currentCredentialWindow, withFailedCredential } from './credential-attempts';

const NOW = new Date('2026-12-03T10:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe('credential attempts', () => {
  it('starts a window with the first wrong password', () => {
    expect(withFailedCredential({ credential_window_started_at: null, credential_failed_attempts: 0 }, NOW)).toEqual({
      credential_window_started_at: NOW,
      credential_failed_attempts: 1,
    });
  });

  it('counts within the running window and keeps its start', () => {
    const started = ago(1000);

    expect(withFailedCredential({ credential_window_started_at: started, credential_failed_attempts: 3 }, NOW)).toEqual(
      { credential_window_started_at: started, credential_failed_attempts: 4 },
    );
  });

  it('forgets a window that has ended', () => {
    const ended = { credential_window_started_at: ago(CREDENTIAL_ATTEMPTS.WINDOW_MS), credential_failed_attempts: 10 };

    expect(currentCredentialWindow(ended, NOW)).toEqual({
      credential_window_started_at: null,
      credential_failed_attempts: 0,
    });
    expect(credentialRetryAfter(ended, NOW)).toBeNull();
    expect(withFailedCredential(ended, NOW)).toEqual({
      credential_window_started_at: NOW,
      credential_failed_attempts: 1,
    });
  });

  it('allows attempts below the limit', () => {
    expect(
      credentialRetryAfter(
        { credential_window_started_at: ago(1000), credential_failed_attempts: CREDENTIAL_ATTEMPTS.MAX_FAILED - 1 },
        NOW,
      ),
    ).toBeNull();
  });

  it('refuses until the window ends once it is full, rounding up to whole seconds', () => {
    const user = {
      credential_window_started_at: ago(CREDENTIAL_ATTEMPTS.WINDOW_MS - 1500),
      credential_failed_attempts: CREDENTIAL_ATTEMPTS.MAX_FAILED,
    };

    expect(credentialRetryAfter(user, NOW)).toBe(2);
  });
});
