# Account lifecycle API contract

Profile editing, password changes and account deletion: what the mobile
app's Profile and Account settings screens and the public
`/delete-account` page call, and what each call does to the account.

This document is the source of truth for the mobile client and the web
page. Routes are under `/api/v1` and use the common error body (`code`,
`message`, `requestId`; see the transactions contract). Every timestamp is
UTC with milliseconds (`2026-12-03T10:15:00.000Z`).

## Implementation status

| Part                                                         | Status      |
| ------------------------------------------------------------ | ----------- |
| `PATCH /users/profile`, `password_changed_at`, `joined_at`   | implemented |
| `POST /users/password-change`                                | implemented |
| Deletion sessions, status, scheduling, cancellation          | implemented |
| Final deletion (immediate and the due-deletion job)          | implemented |
| Lifecycle emails, `/delete-account` page, backup reconciling | implemented |

## Lifecycle

| State        | Meaning                                                            | Ordinary access | Deletion management                  |
| ------------ | ------------------------------------------------------------------ | --------------- | ------------------------------------ |
| `active`     | The account is in use                                              | yes             | status, request                      |
| `pending`    | Deletion is scheduled; `server_time` is before `scheduled_for`     | no              | status, cancel, request `immediate`  |
| `finalizing` | `scheduled_for` has passed, or an immediate deletion is committing | no              | status only; cancellation is closed  |
| `deleted`    | The account no longer exists                                       | no              | status of a recent session (receipt) |

Transitions:

- `active` → `pending`: `POST /users/account-deletion/request` with
  `seven_days`. `scheduled_for` is exactly 7 × 24 hours after the server
  accepted the request (`requested_at`), independent of any time zone or
  daylight saving change. Every access token of the account ends, and so
  do every other deletion session and any password reset code or
  `reset_token` in flight (a new reset can be requested).
- `active` or `pending` → `deleted`: `request` with `immediate`.
- `pending` → `active`: `POST /users/account-deletion/cancel` while
  `server_time < scheduled_for`. It returns a new access token; tokens from
  before the request stay invalid.
- `pending` → `finalizing` → `deleted`: at `scheduled_for` the server
  deletes the account on its own, normally within a few minutes.

Nothing extends or resets `scheduled_for`: repeating `seven_days`, signing
in, or resetting the password while pending keeps the original deadline.
Signing in never cancels deletion; only `cancel` does.

Until the account is deleted, its memberships, space ownership and data
stay exactly as they were: other members see the user as a member.

## What deletion does

Final deletion (immediate, or at `scheduled_for`) is one database
transaction:

- **Spaces where the user is the only member**, the personal space
  included, are deleted with everything in them.
- **Spaces with other members** stay, with all their transactions,
  categories and limits. If the user owned one, ownership passes to the
  member who joined earliest (`joined_at`, then the lowest membership id),
  as when an owner leaves.
- In those spaces and in spaces the user left earlier, records keep their
  amount, date, category, type and assignment kind. The author and a member
  assignment of the user read as `status: 'deleted'` with `user_id` and
  `name` `null` ("Deleted member"); see the
  [v2 contract](transactions-v2-contract.md#shared-types). The free-text
  `description` of records the user created (`author.source: 'recorded'`)
  is cleared, and their `version` grows by one.
- Pending invitations addressed to the user's email are revoked; the
  invitation records of that address are removed.
- The account, its sign-in data, email codes, password reset state, stored
  `Idempotency-Key` results and deletion sessions are removed. Stored
  results of other members that named the user are rewritten to the
  deleted form, and those of a record the user created
  (`author.source: 'recorded'`) lose its `description` (`null`), even when
  the record itself was deleted since. A repeat of such a request returns
  the rewritten result and changes nothing.

Kept, and not personal to the account: names of spaces, categories and
limits that other members still use (the server does not record who
created them), and the sums of shared records. Descriptions of records
imported from wallet history stay: the migration filled in their author,
it does not prove who wrote them. A queued invitation email the user sent
for a space that stays is still delivered; its delivery record keeps the
sender's former numeric id, without a name or email, until it is purged
24 hours after it was scheduled.

Nulling references alone is not anonymization: a member of a shared space
can still remember who recorded what. The server keeps no name, email or
text of the deleted account on shared records.

Immediate deletion and the due-deletion job run the same operation. An
account the job deletes is deleted at the first run after `scheduled_for`
(runs start at boot and then every minute); `deleted_at` is when it
committed. The status of the session that scheduled it reads `deleted`
afterwards while that session lasts.

## Profile

### `GET /users/profile`

Gains `password_changed_at`; every other field is unchanged.

```json
{
  "id": 7,
  "email": "user@example.com",
  "name": "Zakhar",
  "created_at": "2026-01-10T08:00:00.000Z",
  "updated_at": "2026-12-03T10:15:00.000Z",
  "password_changed_at": "2026-12-01T18:30:00.000Z"
}
```

`password_changed_at` is when the password last changed through
`password-change` or a completed password reset. It is `null` when that is
unknown: accounts whose password has not changed since this field was
added. The client shows "Not changed yet" or hides the line for `null`;
never the registration date.

### `PATCH /users/profile`

Changes the caller's name; the caller comes from the access token only.

```json
{ "name": "Zakhar S." }
```

| Rule      | Value                                                      |
| --------- | ---------------------------------------------------------- |
| `name`    | required string, trimmed; 1–255 characters after trimming  |
| Any other | field (`email`, `password`, `currency_id`, ...) is refused |

`200` with the profile above. The password, the sessions and
`password_changed_at` do not change.

| Case                                              | Response                |
| ------------------------------------------------- | ----------------------- |
| `name` missing, blank, over 255, or another field | `400 VALIDATION_FAILED` |
| Token missing, expired or revoked                 | `401 UNAUTHORIZED`      |
| Deletion was scheduled while the request ran      | `401 UNAUTHORIZED`      |

### `GET /spaces/:id/members`

Every row gains `joined_at`: when the membership started (the member row's
creation), `null` on invitation rows. A member who left and rejoined shows
the latest join. It is not the account's registration date.

```json
{ "type": "member", "id": 15, "user_id": 7, "name": "Zakhar", "joined_at": "2026-03-02T09:00:00.000Z", "...": "..." }
```

## Password change

### `POST /users/password-change`

Access token required.

```json
{ "current_password": "old secret", "new_password": "new-secret-42" }
```

- `current_password` is checked as stored, never trimmed. It does not have
  to meet the rules below: older accounts may have shorter passwords.
- `new_password` is not trimmed and follows the sign-up rules:

| Rule    | Value                                                             |
| ------- | ----------------------------------------------------------------- |
| Length  | at least 8 characters                                             |
| Letter  | at least one of `A`–`Z`, `a`–`z`                                  |
| Digit   | at least one of `0`–`9`                                           |
| Maximum | 72 bytes in UTF-8: 72 ASCII characters, fewer with non-ASCII ones |

Confirming the new password ("type it again") is the app's job; the server
takes it once.

`204 No Content`. The password is changed, `password_changed_at` is set,
and **every session of the account ends, this one included**: requests with
any earlier access token get `401`. Password reset codes and authorizations
in flight and every deletion session stop working. No token is returned:
the app discards its token and opens the sign-in screen with a "Password
changed, sign in again" message.

Checked in this order; the first match answers:

| Case                                                                   | Response                                                         |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Too many calls from the network address                                | `429 TOO_MANY_REQUESTS`, `Retry-After`                           |
| Token missing, expired or revoked                                      | `401 UNAUTHORIZED`                                               |
| A field missing or extra, `new_password` breaking a rule               | `400 VALIDATION_FAILED`; no attempt is counted                   |
| 10 wrong passwords for the account in its current hour window          | `429 PASSWORD_ATTEMPTS_RATE_LIMITED`, `Retry-After` = window end |
| Wrong `current_password`                                               | `400 CURRENT_PASSWORD_INVALID`; the attempt is counted           |
| The password changed, or deletion was requested, while the request ran | `401 UNAUTHORIZED`; nothing changes                              |
| Success                                                                | `204`                                                            |

A wrong current password is `400`, not `401`: it does not end the session.

**Lost response.** The client cannot tell whether the change applied: it
discards its token and opens sign-in; the user tries the new password, then
the old one.

## Account deletion

Deletion is managed with a **deletion session**, never with the access
token, so the same flow works in the app, on the `/delete-account` page and
for a user who can no longer sign in because deletion is pending.

### Deletion session

A deletion session is a random token (`adt_` and 43 base64url characters)
that allows exactly three calls: `status`, `request` and `cancel`. It is
sent in its own header:

```
X-Account-Deletion-Token: adt_...
```

| Property   | Value                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Lifetime   | 15 minutes from creation; never extended                                                                                             |
| Ends early | password change or reset; another session scheduling the deletion; cancellation; the account's deletion (then it reads as a receipt) |
| Allows     | `status`, `request`, `cancel` only; no space, transaction, profile or invitation route accepts it                                    |
| Storage    | only its SHA-256 is stored; the client keeps it in memory, never in storage, logs or URLs                                            |

An access token sent as `X-Account-Deletion-Token`, or a deletion session
sent as `Authorization: Bearer`, is refused.

The session that scheduled the deletion keeps working for the rest of its
15 minutes (status, cancel, `immediate`). Every other session ends.

### `POST /users/account-deletion/session`

No access token. Verifies the email and password.

```json
{ "email": "user@example.com", "password": "secret" }
```

`201 Created`:

```json
{
  "deletion_token": "adt_Qm9vZ2xlLXBsYXktZGVsZXRpb24tc2Vzc2lvbi10b2tlbg",
  "expires_at": "2026-12-03T10:30:00.000Z",
  "user_id": 7,
  "status": { "state": "active", "...": "see Status" }
}
```

`user_id` is the account the email and password identified, taken from the
server, never from the request. It is present even when the account is
deleted before the answer, so a client can remove what it stored for that
account. No refusal carries it.

| Case                                                          | Response                                                         |
| ------------------------------------------------------------- | ---------------------------------------------------------------- |
| `email` invalid or over 255, `password` missing               | `400 VALIDATION_FAILED`                                          |
| Too many calls from the network address                       | `429 TOO_MANY_REQUESTS`, `Retry-After`                           |
| 10 wrong passwords for the account in its current hour window | `429 PASSWORD_ATTEMPTS_RATE_LIMITED`, `Retry-After` = window end |
| No account with this email, or a wrong password               | `400 INVALID_CREDENTIALS`; a wrong password is counted           |
| The email is not verified                                     | `403 EMAIL_NOT_VERIFIED`                                         |
| Success, in any state but deleted                             | `201`                                                            |

`400`, not `401`: an app that is still signed in must not sign out because
the user mistyped the password on the deletion screen.

### Status

`GET /users/account-deletion/status` with the session header. `200`:

```json
{
  "state": "pending",
  "user_id": 7,
  "server_time": "2026-12-03T10:16:00.000Z",
  "requested_at": "2026-12-03T10:15:00.000Z",
  "scheduled_for": "2026-12-10T10:15:00.000Z",
  "deleted_at": null,
  "can_cancel": true,
  "session_expires_at": "2026-12-03T10:30:00.000Z",
  "impact": {
    "deleted_spaces": [{ "id": 3, "name": "Personal", "type": "personal" }],
    "kept_spaces": [
      {
        "id": 41,
        "name": "Family",
        "type": "shared",
        "role": "owner",
        "member_count": 3,
        "new_owner": { "user_id": 12, "name": "Anna" }
      }
    ]
  }
}
```

| Field           | `active`                   | `pending`                | `finalizing` | `deleted`           |
| --------------- | -------------------------- | ------------------------ | ------------ | ------------------- |
| `user_id`       | the session's account      | same                     | same         | `null`              |
| `requested_at`  | `null`                     | when the server accepted | as pending   | `null`              |
| `scheduled_for` | `null`                     | `requested_at` + 7 days  | as pending   | `null`              |
| `deleted_at`    | `null`                     | `null`                   | `null`       | when it was deleted |
| `can_cancel`    | `false`                    | `true`                   | `false`      | `false`             |
| `impact`        | what deletion would do now | same                     | same         | `null`              |

- `server_time` is the server's clock at the response. Show the remaining
  time as `scheduled_for − server_time`, not against the device clock.
- `impact.deleted_spaces`: spaces where the user is the only member;
  `kept_spaces`: the others, with the caller's `role`, the current
  `member_count`, and for an owned space the member who would become owner
  (`new_owner`, `null` when the caller is not the owner). Impact is
  computed at the time of the call; a member joining or leaving changes it.
- A `deleted` status is a **receipt**: it is returned for 24 hours after the
  deletion to sessions that were valid when it happened, and holds no
  email, name or data. After that the session is unknown.

| Case                                                            | Response                               |
| --------------------------------------------------------------- | -------------------------------------- |
| Header missing, unknown, expired, ended, or the receipt expired | `403 ACCOUNT_DELETION_SESSION_INVALID` |
| Valid                                                           | `200`                                  |

`403`, never `401`, for the same reason as above.

### `POST /users/account-deletion/request`

With the session header.

```json
{ "mode": "seven_days" }
```

`mode` is `seven_days` or `immediate`. `200` with the [status](#status)
after the call:

| State before | `seven_days`                                         | `immediate`                  |
| ------------ | ---------------------------------------------------- | ---------------------------- |
| `active`     | `pending`, new `scheduled_for`; sessions end         | `deleted`                    |
| `pending`    | unchanged: the same `scheduled_for`, nothing written | `deleted`                    |
| `finalizing` | unchanged                                            | `deleted`                    |
| `deleted`    | the receipt, nothing written                         | the receipt, nothing written |

**Idempotency.** The deletion session is the operation identifier: a
destructive call is retried with the same session and the same body. A
repeated `seven_days` never moves the deadline, and a repeated `immediate`
after the deletion returns the receipt. After a lost response, call
`status` with the same session; it reports the committed outcome
(`pending` or `deleted`). A session that cancelled the deletion cannot
request it again.

| Case                                             | Response                               |
| ------------------------------------------------ | -------------------------------------- |
| `mode` missing or another value, any other field | `400 VALIDATION_FAILED`                |
| Session invalid, or used for a cancellation      | `403 ACCOUNT_DELETION_SESSION_INVALID` |
| Too many calls from the network address          | `429 TOO_MANY_REQUESTS`, `Retry-After` |
| Accepted                                         | `200`                                  |

### `POST /users/account-deletion/cancel`

With the session header; no body. Allowed while `server_time` is before
`scheduled_for`, checked under the account's lock with the server's clock.

`200`:

```json
{
  "access_token": "eyJhbGciOi...",
  "status": { "state": "active", "can_cancel": false, "...": "..." }
}
```

`access_token` is a new session, issued like a sign-in token. Access tokens
from before the deletion was requested stay invalid. The deletion session
is used up: it can repeat this cancellation (a retry after a lost response
returns a new `access_token` while the account is unchanged) and read
`status`, but not request deletion again.

| Case                                                               | Response                               |
| ------------------------------------------------------------------ | -------------------------------------- |
| Session invalid                                                    | `403 ACCOUNT_DELETION_SESSION_INVALID` |
| The account is `active` (nothing to cancel)                        | `409 ACCOUNT_DELETION_NOT_PENDING`     |
| `server_time` ≥ `scheduled_for`, or the account is already deleted | `409 ACCOUNT_DELETION_CANCEL_CLOSED`   |
| Cancelled, or a retry of this session's cancellation               | `200`                                  |

Cancellation and final deletion are ordered by the account's lock: if the
cancellation commits first, the account is not deleted; once deletion has
started, `cancel` waits and then answers `409 ACCOUNT_DELETION_CANCEL_CLOSED`.

### Signing in while pending

`POST /users/login` keeps its success response (the token as plain text)
for active accounts. For a pending or finalizing account, after the
password is verified:

`403 ACCOUNT_DELETION_PENDING`:

```json
{
  "statusCode": 403,
  "code": "ACCOUNT_DELETION_PENDING",
  "message": "This account is scheduled for deletion",
  "scheduled_for": "2026-12-10T10:15:00.000Z",
  "server_time": "2026-12-04T08:00:00.000Z",
  "requestId": "..."
}
```

No access token is issued. The app shows the deletion date and offers
"Cancel deletion": it creates a deletion session with the email and
password it already has and calls `cancel`. A wrong password still answers
`401 INVALID_CREDENTIALS` and reveals nothing about the state.

Password reset works while pending and changes only the password: the
deletion stays scheduled with the same `scheduled_for`. The user then signs
in with the new password, gets `ACCOUNT_DELETION_PENDING`, and cancels.

## Credential attempt limits

| Scope           | Limit                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------ |
| Network address | 5 calls a minute to each of `password-change`, `account-deletion/session`, `request`, `cancel`   |
| Account         | 10 wrong passwords an hour, counted by `password-change` and `account-deletion/session` together |

The account window is a fixed hour that starts with the first wrong
password after the previous window ended; while it is full, even a correct
password is refused with `429 PASSWORD_ATTEMPTS_RATE_LIMITED`. `Retry-After`
is present on every `429` and is also in the body as `retryAfterSeconds`.
Sign-in keeps its own network limit only.

## Emails

Sent after the change commits, to the account's address:

| Event     | Content                                                                    |
| --------- | -------------------------------------------------------------------------- |
| Scheduled | the exact deletion time in UTC, how to cancel (app or `/delete-account`)   |
| Cancelled | that the account stays and the user must sign in again                     |
| Deleted   | that the account and its data are deleted, and what stays in shared spaces |

An email that fails is retried (after 1, 5 and 30 minutes, then 2 hours;
5 attempts) for up to 72 hours, then dropped; a failure never undoes the
change. A "scheduled" email still unsent when the deletion is cancelled is
not sent, nor is a "cancelled" email still unsent when the deletion is
scheduled again, and nothing unsent is sent once the account is deleted. An email
already handed to the mail server cannot be recalled, so the emails can
arrive out of order; the newest is the truth, and `status` is
authoritative. The address is kept only in the queued email and removed
when it is sent, given up or dropped.

## Web page

`GET /delete-account` (outside `/api`) is the public page Google Play links
to. It verifies the email and password, shows the status and impact, and
offers the same `seven_days`/`immediate` choice, cancellation and password
recovery (the [password reset](password-reset-contract.md) routes). It
calls only the routes above, from the same origin; the deletion session
lives in the page's memory and never in a URL or storage. Its forms post
nothing without JavaScript (`method="post"`, handled by the script), so a
password never lands in a URL either. The page forgets the session when it
expires or when the tab closes. `Content-Security-Policy` allows scripts
from the same origin only.

## Error codes

| Code                               | Status | Where                                         | Client action                                                       |
| ---------------------------------- | ------ | --------------------------------------------- | ------------------------------------------------------------------- |
| `CURRENT_PASSWORD_INVALID`         | 400    | `password-change`                             | Show "wrong current password"; keep the session                     |
| `PASSWORD_ATTEMPTS_RATE_LIMITED`   | 429    | `password-change`, `account-deletion/session` | Disable the action for `Retry-After` seconds                        |
| `INVALID_CREDENTIALS`              | 400    | `account-deletion/session`                    | Show "wrong email or password"                                      |
| `ACCOUNT_DELETION_PENDING`         | 403    | `login`                                       | Show `scheduled_for`; offer cancellation through a deletion session |
| `ACCOUNT_DELETION_SESSION_INVALID` | 403    | `status`, `request`, `cancel`                 | Ask for the email and password again                                |
| `ACCOUNT_DELETION_NOT_PENDING`     | 409    | `cancel`                                      | Refresh `status`; nothing to cancel                                 |
| `ACCOUNT_DELETION_CANCEL_CLOSED`   | 409    | `cancel`                                      | Refresh `status`; the account is being or has been deleted          |

Kept: `VALIDATION_FAILED`, `UNAUTHORIZED`, `EMAIL_NOT_VERIFIED`,
`TOO_MANY_REQUESTS`.

## Compatibility

- `GET /users/profile` and the member rows only gain fields.
- `POST /users/login` is unchanged for active accounts. It gains
  `403 ACCOUNT_DELETION_PENDING`, which an older app shows as a generic
  error.
- An older app whose account was scheduled for deletion elsewhere gets
  `401` on its next request and opens sign-in, as after a password reset.
- No existing route changes path, status or required field.

## Server notes

These do not change what the client sees.

### Storage

`users` columns (`AddAccountLifecycle1791800000000`):

| Column                                                       | Holds                                                                           |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `password_changed_at`                                        | last password change or completed reset; `NULL` for existing accounts (unknown) |
| `deletion_requested_at`                                      | when `seven_days` was accepted; `NULL` unless pending                           |
| `deletion_scheduled_for`                                     | `deletion_requested_at` + 7 days; indexed for the due-deletion job              |
| `credential_window_started_at`, `credential_failed_attempts` | the account's wrong-password window                                             |

`account_deletion_sessions`: `token_hash` (SHA-256, unique), `user_id`
(`ON DELETE SET NULL`), `auth_version` (the account's version the session
belongs to), `created_at`, `expires_at`, `cancelled_at` (the session
cancelled the deletion), `account_deleted_at` and `receipt_expires_at` (set
when the account is deleted; the row is then a receipt without a user).
Rows are purged after they expire.

`account_notifications` (`AddAccountDeletionRecords1791900000000`) is the
outbox of the emails above: kind, `user_id` (no foreign key: the deletion
email outlives the account), address, the deadline for "scheduled", retry
state and `expires_at` (72 hours). A row is deleted once its email is sent,
given up or expired; reconciling a restored backup deletes the rows of the
accounts it deletes. `deleted_accounts` keeps the id and deletion time of
every deleted account, nothing else, to
[reconcile a restored backup](deployment.md#restoring-after-account-deletions).

A session is valid while it is not expired, its user exists and the user's
`auth_version` still equals the session's. Every event that ends sessions
increments `users.auth_version`: password change and reset, scheduling
(which moves the scheduling session to the new version in the same
transaction) and cancellation. That also ends every access token.
`JwtStrategy.validate()` additionally refuses any token of a pending
account.

### Lock order

Part of the [lock order table](transactions-contract.md#one-db-transaction-per-write):

| Operation               | Locks, in order                                                                                                                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Profile name update     | user (X)                                                                                                                                                                                                                                                                                                      |
| Password change         | user (X), the user's password reset challenges (X)                                                                                                                                                                                                                                                            |
| Wrong password counted  | user (X)                                                                                                                                                                                                                                                                                                      |
| Deletion session create | user (S), then the new session                                                                                                                                                                                                                                                                                |
| Deletion schedule       | user (X), session (X), the user's password reset challenges (X), the user's queued emails (X)                                                                                                                                                                                                                 |
| Deletion cancel         | user (X), session (X), the user's queued emails (X)                                                                                                                                                                                                                                                           |
| Final deletion          | member rows of the account's spaces (X, ascending id), spaces (X, ascending id), set checked; invitations to the address (X, ascending id); idempotency keys of the account or naming it (X); user (X); the deletion session (X) when immediate; memberships checked again; then the user's queued emails (X) |

### Due-deletion job

`AccountDeletionWorker` reads accounts with `deletion_scheduled_for <=
now` (oldest first, 20 per run) at boot and then every minute, and calls
the same finalization as immediate deletion. There is no claim row:
instances that pick the same account serialize on its locks, and the later
one finds the account gone or no longer due and does nothing. A failed
account stays due with its deadline unchanged and is tried again on the
next run. A cancellation that commits before finalization locks the user
wins; once finalization holds the user, cancellation waits and then gets
`ACCOUNT_DELETION_CANCEL_CLOSED`. The same job purges expired sessions and
receipts.

The emails go out through `AccountNotificationDelivery`: right after the
change commits and every 30 seconds. An attempt claims a row with a
conditional update and a 2-minute lease, sends with no transaction open,
and then deletes the row or sets its next attempt, only while the row is
still its own; a crash mid-send repeats the email. Logs carry the row id
and kind, never the address.
