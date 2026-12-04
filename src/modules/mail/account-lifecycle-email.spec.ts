import { renderAccountLifecycleEmail, utcInstant } from './account-lifecycle-email';

describe('renderAccountLifecycleEmail', () => {
  const manageUrl = 'https://app.example.com/delete-account';

  it('states the exact deadline in UTC and how to cancel', () => {
    const email = renderAccountLifecycleEmail({
      kind: 'deletion_scheduled',
      to: 'a@b.com',
      deadline: new Date('2026-12-10T10:15:42.123Z'),
      manageUrl,
    });

    expect(email.subject).toBe('Your Success Budget account is scheduled for deletion');
    expect(email.text).toContain('permanently deleted on 2026-12-10 10:15 UTC.');
    expect(email.text).toContain(manageUrl);
    expect(email.html).toContain('2026-12-10 10:15 UTC');
  });

  it('confirms a cancellation and a completed deletion without the address in the body', () => {
    const cancelled = renderAccountLifecycleEmail({ kind: 'deletion_cancelled', to: 'a@b.com', manageUrl });
    const deleted = renderAccountLifecycleEmail({ kind: 'account_deleted', to: 'a@b.com' });

    expect(cancelled.subject).toBe('Your Success Budget account will not be deleted');
    expect(deleted.subject).toBe('Your Success Budget account was deleted');
    expect(`${cancelled.text}${deleted.text}${deleted.html}`).not.toContain('a@b.com');
  });

  it('escapes the HTML version', () => {
    const email = renderAccountLifecycleEmail({
      kind: 'deletion_cancelled',
      to: 'a@b.com',
      manageUrl: 'https://x.example/delete-account?<b>',
    });

    expect(email.html).toContain('&lt;b&gt;');
  });

  it('formats instants in UTC to the minute', () => {
    expect(utcInstant(new Date('2026-01-02T03:04:59.999Z'))).toBe('2026-01-02 03:04 UTC');
  });
});
