// exactly 7 × 24 hours of elapsed time from the accepted request
export const DELETION_GRACE_PERIOD_MS = 1000 * 60 * 60 * 24 * 7;

export const DELETION_SESSION_TTL_MS = 1000 * 60 * 15; // 15 minutes

// a deleted account's still-valid sessions read as a receipt this long
export const DELETION_RECEIPT_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours

export const DELETION_TOKEN_HEADER = 'X-Account-Deletion-Token';

export const DELETION_WORKER = {
  POLL_INTERVAL_MS: 1000 * 60, // 1 minute
  // accounts finalized per run; the rest wait for the next one
  BATCH: 20,
  PURGE_BATCH: 1000,
};

export const ACCOUNT_NOTIFICATION = {
  MAX_ATTEMPTS: 5,
  RETRY_DELAYS_MS: [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000],
  // an attempt that has not finished by then is retried
  LEASE_MS: 2 * 60_000,
  DELIVERY_WINDOW_MS: 72 * 60 * 60_000,
  POLL_INTERVAL_MS: 30_000,
  POLL_BATCH: 20,
};
