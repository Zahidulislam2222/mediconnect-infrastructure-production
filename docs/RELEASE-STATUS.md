# Release status and acceptance

Reviewed 2026-12-24. This record describes delivery evidence, not an uptime report or clinical approval. The platform is a demonstration with synthetic data; it does not serve patients.

## What is live

Read from the hosting platforms on 2026-12-24 unless a date is given.

| Component | Version in service | Still open |
|---|---|---|
| Public website (showcase, no sign-in by design) | [`40cd8dc`](https://github.com/Zahidulislam2222/mediconnect-hub/commit/40cd8dc5c5bd317ed25a843cccba43f8e2b1caf0), 2026-12-24 | The signed-in version is tested locally and is not a public site |
| Backend services, US and EU | Patient, doctor and communication [`7fdaeba`](https://github.com/Zahidulislam2222/mediconnect-infrastructure-production/commit/7fdaeba), staff [`2022ea2`](https://github.com/Zahidulislam2222/mediconnect-infrastructure-production/commit/2022ea2), booking, admin and imaging [`00b4167`](https://github.com/Zahidulislam2222/mediconnect-infrastructure-production/commit/00b4167), all 2026-12-24 | Booking, doctor journeys and a chat between two accounts in the EU (its test accounts have not done the photo ID check); an erasure in the EU and of an account with visits, payments and files; payments run in the provider's test mode only |
| Chat gateway and its two functions, US and EU | `7fdaeba`, 2026-12-24 | Rows of connections from before this release have no end date the table reads; a push to one removes it |
| Content system | [`a441ef7`](https://github.com/Zahidulislam2222/mediconnect-cms/commit/a441ef7ab2998375bf6bb65ea288263be4ace0b4), 2026-10-13 record | Framework upgrade and backup procedure rehearsed locally, not run on the server; two legacy cover images are missing |
| Knowledge service (retrieval) | Runs locally | No live deployment |
| Android and iOS apps | Downloads on the [release page](https://github.com/Zahidulislam2222/mediconnect-hub/releases) of the website repository: Android installed by hand, iOS for Apple's simulator only | No store release and no acceptance on real devices |
| Windows app | Installer on the same release page | Not signed; printing, the real camera question and card payments with 3-D Secure not checked in the app |

## Phase acceptance

"Built" means implemented, tested and reviewed on a local machine. It does not mean released.

| Phase | Status | Needed to close it |
|---|---|---|
| 1. Public website | Accepted for its release scope | Checks are repeated at each release |
| 2. Backend provenance | All seven services run images built from one reviewed, published commit | Checks are repeated at each release |
| 3. Booking, billing and pharmacy | Current version live since 2026-12-24 | The sandbox payment journeys on the live system |
| 4. Identity, privacy and clinical data | Current version live since 2026-12-24 | Retention periods. One approved erasure of a synthetic US account completed on the live system on 2026-12-24: sign-in account and contact details gone, other accounts unchanged; the account had no visits, payments or files |
| 5. Content operations | Built and rehearsed against a copy | Backup, restore and upgrade on the server |
| 6. Assistant and symptom checker | Current version live since 2026-12-24 and reviewed. On 150 questions it had not seen, 136 answers passed the automatic grading, including all 48 on emergencies and self-harm (2026-12-23) | Live check, clinical review of the emergency texts before real patients |
| 7. Integrated journeys | Tested on a local copy of the whole platform with synthetic accounts (that tooling is kept by the maintainer, not in this repository) | The same journeys on the released version |
| 8. Security, recovery and handover | In progress | Off-server restore, alert delivery, handover review |
| 9. Android app | Built, signed with a demonstration key; unit and screen tests pass on an emulator for both regions; the signed files reach the live sign-in service | Device acceptance, store account |
| 10. iOS app | Built; unit and interface tests pass on simulators for both regions; the packed apps reach the live sign-in service | Device acceptance, signing (paid membership) |
| 11. Windows app | Built. On a clean GitHub machine it installs, updates an older version, passes 14 tests of the running app (a 15th, phone links, is skipped because that machine cannot show it) and is removed again ([run](https://github.com/Zahidulislam2222/mediconnect-hub/actions/runs/51526356127)) | Signing, the by-hand checks named above |

## Third release of 2026-12-24

- **Chat messages are announced.** With two signed-in accounts in the US a message was on the other screen after 1.0 and 0.8 seconds, without any request for new messages in between; one written while the other side was offline appeared 3.7 seconds after it came back. The gateway refuses a connection without a ticket, with a made-up one, with a used one and with one of the other region. In both regions the way from ticket to delivery and clean-up was also run with a made-up person.
- **Staff see doctors' names** in both regions; erased accounts are not listed. The staff service can read the data key and not the signing key.
- **An erasure keeps no address.** The address was also removed from the consent of the six accounts erased earlier; acceptance, version and time are still there.
- **Accounts are by invitation.** Public registration is off in both user pools; an attempt is refused for all eight app clients.

## Second release of 2026-12-24

A signed-in check of the first release with synthetic accounts in both regions found faults that no earlier test had shown. This release fixes them:

- The call page: chat lines arrive without the push channel, unsent lines are kept, and the button that leaves the call stays in view.
- The service health page called running services down, because the addresses were not in the deployment. Six addresses and a time limit are now set on the admin service (both regions).
- All services accept the address of the Windows app (`https://tauri.localhost`). A foreign address is still refused.

Built, started, compared, staged and switched as below. Afterwards signed-in administrators saw all seven services up in both regions, staff pages answered in both regions, and in the US a signed-in patient and doctor got the chat lines since a given time. The EU patient and doctor accounts are not verified and were refused, as intended, so EU visits and chats are not checked live.

## First release of 2026-12-24

- Images were built from a clean export of the published commit, started with their real settings on an isolated network, deployed without traffic, checked, and only then switched. The running image and every setting name were compared with the reviewed ones afterwards.
- Six permissions were added first (`phases_3_8_access_20261223` in `resource-registry.yaml`), and simulated on the live roles together with four that must stay refused.
- New settings are found by comparing the names in a live service with the ones the source reads (`scripts/release_settings.mjs`). The admin and imaging services now also accept the address of the public website; before, only an older address was listed there. They read `ALLOWED_ORIGINS` only, not `CORS_ADDITIONAL_ORIGINS_JSON`.
- The payment provider (test mode) now also sends `payment_intent.canceled`, and a plan switch is invoiced at once.
- Way back: each earlier version keeps a traffic tag.

## Limits of this evidence

- Local journeys use real application code and synthetic accounts, but stand-ins for cloud identity, storage and messaging.
- There has been no load test at production scale, no external penetration test and no legal or clinical approval. See [reliability](RELIABILITY.md) for the only measured service figures.
- Passing tests do not establish legal compliance. See [law](COMPLIANCE-AND-LAW.md), [privacy](PRIVACY-AND-DATA.md) and [operations](OPERATIONS.md).

## Release evidence contract

Each release identifies its source and configuration, records what is live before the change, exercises the changed flow, passes the affected checks and an independent review, verifies the exact commit on GitHub, and proves that the running artifact matches it. Partial acceptance covers only the tested component and configuration.
