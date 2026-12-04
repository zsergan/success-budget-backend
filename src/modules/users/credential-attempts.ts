import type { User } from '@entities/user.entity';
import { CREDENTIAL_ATTEMPTS } from '@shared/constants';

type WindowFields = Pick<User, 'credential_window_started_at' | 'credential_failed_attempts'>;

// a window that has ended counts nothing; the next wrong password starts one
export function currentCredentialWindow(user: WindowFields, now: Date): WindowFields {
  const started = user.credential_window_started_at;

  if (!started || now.getTime() >= started.getTime() + CREDENTIAL_ATTEMPTS.WINDOW_MS) {
    return { credential_window_started_at: null, credential_failed_attempts: 0 };
  }

  return { credential_window_started_at: started, credential_failed_attempts: user.credential_failed_attempts };
}

// Retry-After seconds while the window is full, else null; a full window
// refuses even the right password.
export function credentialRetryAfter(user: WindowFields, now: Date): number | null {
  const window = currentCredentialWindow(user, now);

  if (window.credential_failed_attempts < CREDENTIAL_ATTEMPTS.MAX_FAILED || !window.credential_window_started_at) {
    return null;
  }

  const end = window.credential_window_started_at.getTime() + CREDENTIAL_ATTEMPTS.WINDOW_MS;

  return Math.max(1, Math.ceil((end - now.getTime()) / 1000));
}

export function withFailedCredential(user: WindowFields, now: Date): WindowFields {
  const window = currentCredentialWindow(user, now);

  return {
    credential_window_started_at: window.credential_window_started_at ?? now,
    credential_failed_attempts: window.credential_failed_attempts + 1,
  };
}
