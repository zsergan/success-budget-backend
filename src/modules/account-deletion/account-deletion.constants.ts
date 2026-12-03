// exactly 7 × 24 hours of elapsed time from the accepted request
export const DELETION_GRACE_PERIOD_MS = 1000 * 60 * 60 * 24 * 7;

export const DELETION_SESSION_TTL_MS = 1000 * 60 * 15; // 15 minutes

// a deleted account's still-valid sessions read as a receipt this long
export const DELETION_RECEIPT_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours

export const DELETION_TOKEN_HEADER = 'X-Account-Deletion-Token';
