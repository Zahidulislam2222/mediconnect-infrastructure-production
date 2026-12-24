# API, authorization and regional contracts

Reviewed 2026-12-23. This is a contract guide to the retained service source, not an assertion that every route is enabled live. Service route/schema files are authoritative; [release status](RELEASE-STATUS.md) identifies accepted scopes.

## Service routing

The web client routes through `src/lib/api.ts`, obtains its current session from the authentication SDK and reads endpoints/region/limits from typed configuration. It does not store raw bearer tokens in local storage.

| Route family | Owning service |
|---|---|
| `/patients`, `/me`, `/vitals`, `/allergies`, `/immunizations`, `/care-plans`, patient FHIR/privacy flows | Patient, with specialized route selection checked in the API boundary |
| `/doctors`, `/ehr`, `/prescriptions`, `/pharmacy`, `/relationships`, `/terminology`, `/lab`, `/referrals` | Doctor |
| `/appointments`, `/billing`, `/subscriptions`, `/prior-auth`, `/eligibility` | Booking |
| `/chat`, `/video`, `/ai`, `/chatbot` | Communication |
| `/shifts`, `/tasks`, `/announcements`, `/directory` | Staff |
| `/api/v1/admin` | Administration |
| Imaging and upload-processing routes | Explicit configured service contract; file type/path cannot select arbitrary hosts |

Endpoint prefixes can overlap. Preserve the order and specialized rules in the client router; do not reimplement selection in components.

## Authentication and authorization

- Verify JWT signature, issuer, audience, expiry and required claim shape at the server.
- Derive allowed roles from validated identity and server policy. Public enrollment cannot grant privileged roles.
- Check resource ownership or a verified care relationship for every protected resource.
- Require the configured per-session MFA/step-up evidence for sensitive operations; the presence of a selected MFA preference is insufficient.
- Recheck authorization on HTTP, uploads and real-time channels. A frontend route guard is only a navigation control.
- Emergency access must be time-limited, reasoned, authorized and audited.

## Regional context

The client supplies `x-user-region` from its configured/account context. The backend validates it against trusted account/resource and service-region policy. It must not treat a freely edited header as permission to access another regional store.

Regional endpoints, issuer/audience settings, database/bucket/key names and fallback policy have one typed configuration owner. Failover must preserve the authorized data region. Missing claims, mismatched regions and unapproved fallback destinations fail closed before data access.

## Validation, errors and cancellation

Validate bodies, query/path values, identifiers, file metadata, pagination and response size. Return bounded public errors without stack traces, tokens, provider payloads or patient data. Distinguish invalid input, unauthenticated, forbidden, conflict, rate-limited and unavailable states using the owning service's schema.

Client cancellation is checked before authentication and again before dispatch. An already-aborted operation must not send a write. A timeout or lost reply does not prove that a write failed; reconcile through the server's idempotency/status contract before repeating it.

## Mutations and external events

| Operation | Required behavior |
|---|---|
| Appointment/payment/refill creation | Stable operation identity, atomic conflict handling and server-confirmed status |
| Duplicate or concurrent requests | Same logical result; no second booking, charge or entitlement |
| Webhook | Signature verification over the required raw input, validated event identity and replay-safe processing |
| Late or reordered events | State-transition rules preserve the correct final status |
| Refund/cancellation | Ownership, current ledger/provider state, idempotency and explicit reconciliation |
| Notification/event worker | Bounded retries, deduplication, recorded terminal failure and recovery path |

These are acceptance requirements. Provider sandbox execution and recovery evidence are tracked separately from local handler tests.

## Answers a client must handle

These hold for the current source; an older live version may not send all of them. Codes are in `code` or `error`, a text for the person in `message`.

| Request | Answer | Meaning for the client |
|---|---|---|
| `POST /appointments` | 402 `CARD_DECLINED`, `PAYMENT_NOT_TAKEN` | Nothing was charged; the slot is free again |
| | 502 `PAYMENT_OUTCOME_UNKNOWN` | Do not pay again. A ledger entry with status `PROCESSING` appears in Billing. If the money was taken, the payment webhook refunds it and marks the entry paid, then refunded; if not, the entry disappears |
| | 503 `PAYMENT_UNAVAILABLE` | Nothing was charged; try later |
| | 503 `BOOKING_OUTCOME_UNKNOWN` | The visit may exist: show Appointments and Billing before another try. A payment without a visit is returned automatically |
| | 500 `BOOKING_NOT_COMPLETED` | Settled: there is no visit, and `message` says what happens to the money. Booking again is safe. A 500 without this code is not settled |
| | 409 `SLOT_NOT_AVAILABLE` | Offer the current free times |
| `PUT /appointments` by a doctor | 409 `STATUS_NOT_ALLOWED`, `VISIT_NOT_STARTED` | A visit goes from confirmed to in progress to completed, and is completed only from its start time, also when it is already in progress |
| `GET /appointments` | `lastEvaluatedKey` | Latest first. The first answer holds every visit from yesterday on and up to 50 past ones, the next ones 50 each. Send the object back as JSON in `startKey`; 400 `INVALID_CURSOR` means reload |
| `GET /billing` | `lastEvaluatedKey` | Opaque: send it back as JSON in `startKey`. 400 `INVALID_CURSOR` means reload. `referenceId` returns all bills of one prescription or visit |
| `POST /billing/pay` | 409 `BILL_ALREADY_PAID`, `BILL_NOT_PAYABLE`, `PAYMENT_RECONCILIATION_REQUIRED`; 503 `OUTCOME_UNKNOWN` | Refresh Billing before offering another payment |
| `POST /subscriptions/create` | 409 `SUBSCRIPTION_EXISTS` | Use `POST /subscriptions/upgrade` |
| `POST /subscriptions/upgrade` | 202 `payment_required` with `clientSecret`, 409 `PLAN_CHANGE_PENDING` | Confirm the payment. The same request again returns the same open payment; another plan has to wait until it is paid or has expired |
| `DELETE /me` | 202 `REVIEW_REQUIRED`, the same with `approved: true`, 409 `IN_PROGRESS`, 200 | Asked for and waiting for a decision; approved, but uploads from before must end first: again after `retryAfterSeconds`; running; done |
| `GET /chat/history` | list of messages | The last 50 of the conversation with `recipientId`, oldest first |
| | `since` (date and time): `messages`, `checkedAt` | Only what was stored since then. Send `checkedAt` back the next time and expect a line twice: recognise it by `messageId`. An answer without messages is not recorded as a reading. 400: `since` is not a date |
| `GET /api/v1/admin/system/health-check` | per service `UP`, `DEGRADED`, `DOWN`, `NOT_CONFIGURED` | Not configured: the administration service has no `<NAME>_SERVICE_URL` for it. The answer can take as long as `HEALTH_CHECK_TIMEOUT_SECONDS`, because services start on demand |
| `POST /chatbot/message` | 429 `TOO_MANY_REQUESTS` | More than five messages in a minute; try again after the time in `RateLimit-Reset`. An emergency is still answered |
| | 429 `RATE_LIMIT_EXCEEDED` | Today's messages are used up. An answer with `cached: true` does not count, and neither does a question no model could answer, so `remaining` stays the same |
| | 200 `message` | Plain text: show it as text, never as HTML. Links are already removed unless approved |
| `POST /ai/symptoms`, `/ai/imaging`, `/ai/predict`, `/ai/summarize` | 429 `RATE_LIMIT_EXCEEDED` | The person's daily allowance for all AI tools is used up; show `message` |
| `POST /ai/imaging` | 200 `analysis` | A description written by software, ending with that note and the emergency number; for a patient it can be the emergency guidance instead. The service asks its own question; a `prompt` is ignored. 503 also when the answer was withheld; its `message` carries the emergency number |
| `POST /ai/summarize` | 200 `summary`, `savedToRecord` | Doctors only. Say "saved" only when `savedToRecord` is true; otherwise show the text |
| Any change by a suspended patient | 403 `ACCOUNT_SUSPENDED` | Show the message. Reading, export, erasure, existing visits and bills, and refills stay available |
| `POST /patients/:id/verify-identity`, `PUT /patients/:id`, `PUT /me/consent`, `/bluebutton/authorize`, `/bluebutton/callback` | 403 `ACCOUNT_CLOSING` | The account is being erased or is erased; sign the person out |
| `POST /patients/:id/verify-identity`, `POST /doctors/:id/verify-identity`, `/verify-diploma` | 429 | Ten tries an hour for each account, because every check is paid for |
| Imaging service: uploads | 403 `ACCOUNT_CLOSING`, `ACCOUNT_SUSPENDED` in `detail` | Images go into the signed-in patient's own record; the search lists the caller's own studies only |
| `/api/v1/admin/*` | 403 for a `region` other than the administrator's own | Leave the parameter out: the region comes from the sign-in |
| `POST /emergency` | 201 `success: true`, 200 `success: false`, 503 `ALERT_NOT_SENT`, 403 | Alert sent; nothing sent, because the values are normal; recorded, but nobody was told: show the emergency number; not the patient or a doctor who treats them. Say "sent" only for `success: true` |
| `POST /upload-scan` | 200 `resource`, 400, 403 `ACCOUNT_CLOSING`, `ACCOUNT_SUSPENDED`, 413, 429 | The scan is in the signed-in patient's own record; no file, no DICOM file, or one without a picture or report; closed account, or not a patient: a doctor cannot upload for somebody else here |
| `GET /relationships` | 400 | `entityId` must be `PATIENT` (the caller) or `PATIENT#<id>`; a doctor sees only patients they treat |
| `GET /api/v1/admin/audit/logs` | `complete: false` | The log is larger than one request may read, or a person's trail was cut |

## Uploads and imaging

Authorize the intended object and purpose before issuing bounded upload access. Validate size, content type and file structure; scan files before release to readers. Bind object keys to the authorized subject/region and reject path traversal and arbitrary remote URLs. Large media belongs on the approved object/media path rather than unbounded API buffering.

DICOM de-identification, metadata handling and malware scanning each need their own acceptance. The imaging service keeps only the picture, its technical values and a few coded terms (each checked against a fixed vocabulary), and gives the scan new numbers; every other field is dropped. Names written into the picture itself, or into a sentence of a structured report, stay, so this is not a complete de-identification. A copy goes to a PACS only when `PACS_HOST` is set; an account erasure does not reach a PACS yet, so leave it unset for real patients.

## Real-time and consultation access

Use short-lived authorized connection/join grants. Validate origin, role, ownership and regional context at connection and action boundaries. Revoke access when membership or session authority changes; bound messages, queues and connection lifetime. Do not put bearer tokens or health content in URLs or shared logs.

## Public CMS and knowledge access

Public CMS requests do not carry account authorization/cookies. Validate CMS origin, redirect behavior and upload paths before loading media. Preserve explicit unavailable states for missing legacy assets.

Medical and codebase knowledge use different authentication and storage. No guest token may bypass workspace access. Actual wrong-key, wrong-password and cross-workspace token tests must pass before and during container replacement, with no private request content in logs.

## Contract verification

Exercise authorized and denied flows through real HTTP/CLI/UI boundaries using controlled data. Cover malformed/oversized inputs, current-session MFA, wrong role/owner/region, cancellation, duplicates, lost replies, reordered events, unavailable providers and recovery. Record the exact source/configuration and separate local results from provider/live acceptance.
