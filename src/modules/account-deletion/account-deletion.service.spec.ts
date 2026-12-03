import { lifecycleState } from './account-deletion.service';

describe('lifecycleState', () => {
  const deadline = new Date('2026-12-10T10:15:00.000Z');

  it('is active without a schedule', () => {
    expect(lifecycleState({ deletion_scheduled_for: null }, deadline)).toBe('active');
  });

  it('is pending up to the millisecond before the deadline', () => {
    expect(lifecycleState({ deletion_scheduled_for: deadline }, new Date(deadline.getTime() - 1))).toBe('pending');
  });

  it('is finalizing at the deadline and after it', () => {
    expect(lifecycleState({ deletion_scheduled_for: deadline }, deadline)).toBe('finalizing');
    expect(lifecycleState({ deletion_scheduled_for: deadline }, new Date(deadline.getTime() + 1))).toBe('finalizing');
  });
});
