# Release status and acceptance

Reviewed 2026-12-23. This record describes delivery evidence, not an uptime report or clinical approval. The platform is a demonstration with synthetic data; it does not serve patients.

## What is live

Read from the hosting platforms on 2026-12-23 unless a date is given.

| Component | Version in service | Still open |
|---|---|---|
| Public website | [`134d949`](https://github.com/Zahidulislam2222/mediconnect-hub/commit/134d949038352f0ba81697fd500770475a2896ad), released 2026-12-05 | Newer reviewed work is waiting for a release |
| Booking service, US and EU | [`b1c06e9`](https://github.com/Zahidulislam2222/mediconnect-infrastructure-production/commit/b1c06e9bf1a0bf09b56257e8bf25994eacf16f81), 2026-12-11 | Payments run in the provider's test mode only |
| Patient service, US and EU | [`13f6e73`](https://github.com/Zahidulislam2222/mediconnect-infrastructure-production/commit/13f6e7384a09a5f3765d221ab9e723ea4ab1e635), 2026-12-12 | A complete erasure has not been run on the live system |
| Doctor, admin and communication services, US and EU | [`5fd7117`](https://github.com/Zahidulislam2222/mediconnect-infrastructure-production/commit/5fd7117368b13b7c25e0f2c7370d27bfe7020902), 2026-12-10 | Provider and clinical journeys are only partly accepted |
| Staff and imaging services, US and EU | Builds of 2026-04-08 | Older than the reviewed source; to be released or retired |
| Content system | [`a441ef7`](https://github.com/Zahidulislam2222/mediconnect-cms/commit/a441ef7ab2998375bf6bb65ea288263be4ace0b4), 2026-10-13 record | Framework upgrade and backup procedure rehearsed locally, not run on the server; two legacy cover images are missing |
| Knowledge service (retrieval) | Runs locally | No live deployment |
| Android and iOS apps | Source and draft pull requests | No store release and no acceptance on real devices |

## Phase acceptance

"Built" means implemented, tested and reviewed on a local machine. It does not mean released.

| Phase | Status | Needed to close it |
|---|---|---|
| 1. Public website | Accepted for its release scope | Checks are repeated at each release |
| 2. Backend provenance | Accepted for the booking service; later releases of the other services recorded their own source and image checks | Release staff and imaging from reviewed source, or retire them |
| 3. Booking, billing and pharmacy | Earlier version live; current version built | Release, then the sandbox payment journeys on the live system |
| 4. Identity, privacy and clinical data | Earlier version live; current version built | Release, one complete live erasure, signed-in checks in both regions |
| 5. Content operations | Built and rehearsed against a copy | Backup, restore and upgrade on the server |
| 6. Assistant and symptom checker | Earlier version live; current version reviewed. On 150 questions it had not seen, 136 answers passed the automatic grading, including all 48 on emergencies and self-harm (2026-12-23) | Release, live check, clinical review of the emergency texts before real patients |
| 7. Integrated journeys | Tested on a local copy of the whole platform with synthetic accounts (that tooling is kept by the maintainer, not in this repository) | The same journeys on the released version |
| 8. Security, recovery and handover | In progress | Off-server restore, alert delivery, handover review |
| 9. Android app | Built | Remaining keyboard tests, device acceptance, signing |
| 10. iOS app | Built; unit and interface tests passed on simulators for both regions | Device acceptance, signing |

## Before the next release

- Permissions: the six under `phases_3_8_access_20261223.needed_before_release` in `resource-registry.yaml`. Without them image uploads are refused, and a consent cannot be saved.
- New settings, found on 2026-12-23 by comparing the names in the live services with the ones this source reads (`scripts/release_settings.mjs`). Values: `.env.example`, unless stated.

  | Service | Settings the live version does not have yet |
  |---|---|
  | Booking | `BOOKING_RATE_LIMIT_PER_MINUTE`, `BOOKING_CREATE_RATE_LIMIT_PER_MINUTE`, `BOOKING_PAYMENT_RATE_LIMIT_PER_MINUTE`, `STRIPE_LIVE_MODE_ALLOWED` (`false`), `SUBSCRIPTION_PORTAL_CONFIGURATION_PARAMETER_PATH` |
  | Communication | `AI_PROMPT_MAX_LENGTH`, all `ASSISTANT_*`, `TABLE_APPOINTMENTS` (without it no video visit starts) |
  | Doctor | `DICOM_UPLOAD_TIMEOUT_MS`, `DOCTOR_REVIEW_LINK_SECONDS` |
  | Patient | `DICOM_UPLOAD_TIMEOUT_MS`, `PRIVACY_UPLOAD_SETTLE_SECONDS`, `STRIPE_LIVE_MODE_ALLOWED` (`false`) |
  | Admin | `PHI_DATA_KEY_PARAMETER`, with the value of the patient service |
  | Imaging | `TABLE_PATIENTS`, `BUCKET_NAME_DICOM` (the value of the patient service), `PACS_HOST` stays unset |
  | Staff | The live version is of 2026-04-08 and has 14 settings: give it everything the comparison lists |

- The payment provider must also send `payment_intent.canceled`.

## Limits of this evidence

- Local journeys use real application code and synthetic accounts, but stand-ins for cloud identity, storage and messaging.
- There has been no load test at production scale, no external penetration test and no legal or clinical approval. See [reliability](RELIABILITY.md) for the only measured service figures.
- Passing tests do not establish legal compliance. See [law](COMPLIANCE-AND-LAW.md), [privacy](PRIVACY-AND-DATA.md) and [operations](OPERATIONS.md).

## Release evidence contract

Each release identifies its source and configuration, records what is live before the change, exercises the changed flow, passes the affected checks and an independent review, verifies the exact commit on GitHub, and proves that the running artifact matches it. Partial acceptance covers only the tested component and configuration.
