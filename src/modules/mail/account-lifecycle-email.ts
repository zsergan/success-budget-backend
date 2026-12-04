import { escapeHtml, type RenderedEmail } from './space-invite-email';

export type AccountLifecycleEmail =
  | { kind: 'deletion_scheduled'; to: string; deadline: Date; manageUrl: string }
  | { kind: 'deletion_cancelled'; to: string; manageUrl: string }
  | { kind: 'account_deleted'; to: string };

// The exact instant in UTC, the same for every reader whatever their time zone.
export function utcInstant(value: Date): string {
  return `${value.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function renderAccountLifecycleEmail(email: AccountLifecycleEmail): RenderedEmail {
  const paragraphs = lines(email);

  return {
    subject: SUBJECTS[email.kind],
    text: paragraphs.join('\n\n'),
    html: paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join(''),
  };
}

const SUBJECTS: Record<AccountLifecycleEmail['kind'], string> = {
  deletion_scheduled: 'Your Success Budget account is scheduled for deletion',
  deletion_cancelled: 'Your Success Budget account will not be deleted',
  account_deleted: 'Your Success Budget account was deleted',
};

const NOT_YOU = 'If you did not do this, reset your password from the sign-in screen of the app.';

function lines(email: AccountLifecycleEmail): string[] {
  switch (email.kind) {
    case 'deletion_scheduled':
      return [
        `Your Success Budget account will be permanently deleted on ${utcInstant(email.deadline)}.`,
        'Until then you are signed out everywhere and cannot use the account. Your data and shared spaces stay as they are.',
        `To keep the account, cancel before that time: sign in to the app and choose Cancel deletion, or go to ${email.manageUrl}.`,
        NOT_YOU,
      ];
    case 'deletion_cancelled':
      return [
        'The deletion of your Success Budget account was cancelled. Your account and data stay as they were.',
        `Sign in again on your other devices. To delete the account later, go to ${email.manageUrl} or use Account settings in the app.`,
        NOT_YOU,
      ];
    case 'account_deleted':
      return [
        'Your Success Budget account was permanently deleted, with the spaces where you were the only member.',
        'Shared spaces you were in stay with their other members; your records there show as made by a deleted member, without your name or notes.',
        'This email address is not kept with the account. You can create a new account with it at any time.',
      ];
  }
}
