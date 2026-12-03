import type { DataSource } from 'typeorm';

import { AccountDeletionWorker } from './account-deletion-worker';
import type { AccountFinalizer } from './account-finalizer';

describe('AccountDeletionWorker', () => {
  const find = jest.fn();
  const transaction = jest.fn();
  const finalize = jest.fn();
  const dataSource = { getRepository: () => ({ find }), transaction } as unknown as DataSource;
  const worker = () => new AccountDeletionWorker(dataSource, { finalize } as unknown as AccountFinalizer);

  beforeEach(() => {
    jest.resetAllMocks();
    transaction.mockResolvedValue(undefined);
  });

  it('finalizes every due account by its deadline and goes on after a failure', async () => {
    find.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }]);
    finalize
      .mockResolvedValueOnce('deleted')
      .mockRejectedValueOnce(new Error('Deadlock found'))
      .mockResolvedValueOnce('skipped');

    await expect(worker().runDue(new Date('2026-12-10T10:15:00.000Z'))).resolves.toBe(1);

    expect(finalize.mock.calls).toEqual([
      [1, { kind: 'deadline' }],
      [2, { kind: 'deadline' }],
      [3, { kind: 'deadline' }],
    ]);
    expect(transaction).toHaveBeenCalled();
  });

  it('runs once at a time and not after shutdown began', async () => {
    let finish!: (rows: { id: number }[]) => void;
    find.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const subject = worker();

    const first = subject.runDue();
    await expect(subject.runDue()).resolves.toBe(0);
    finish([]);
    await first;
    await subject.beforeApplicationShutdown();

    await expect(subject.runDue()).resolves.toBe(0);
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('survives a failed read of due accounts', async () => {
    find.mockRejectedValue(new Error('Connection lost'));

    await expect(worker().runDue()).resolves.toBe(0);
  });
});
