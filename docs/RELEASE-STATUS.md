# Release status

Reviewed 2026-12-25. What is live, in which version, how it was checked and what is open. This is no uptime report and no clinical approval. All accounts hold synthetic test data; no patients are treated.

## What is live

| Component | Version | Checked | Open |
|---|---|---|---|
| Public website | Release `20261225-docs-01` | Served files equal the build; pages and accessibility | Signed-in pages are in the Windows app, not on the public address |
| Seven services, US and EU | Tag [`backend-2026.12.25`](https://github.com/Zahidulislam2222/mediconnect-infrastructure-production/tree/backend-2026.12.25) | Health, refusal without sign-in, settings compared with the version before | Payments in test mode only |
| Live chat gateway, US and EU | 24 December | A message was shown after about 1 second between two US accounts; no connection without a valid ticket | The same with two EU accounts, which need the photo ID check |
| Articles (Strapi) | [`a441ef7`](https://github.com/Zahidulislam2222/mediconnect-cms/commit/a441ef7ab2998375bf6bb65ea288263be4ace0b4), October | Five articles and three covers compared | Upgrade on the server; two old covers are missing |
| Windows, Android, iPhone simulator | [Version 0.1.1](https://github.com/Zahidulislam2222/mediconnect-hub/releases/latest) | Downloaded again without an account and compared; every packed app reaches its sign-in service | Stores, signing for Windows, real phones |
| Knowledge search | Runs locally | Local tests | Not live; the assistant uses its approved texts |

## The eleven parts of the plan

| Part | State | Closes with |
|---|---|---|
| 1. Public website | Live | The same checks at each release |
| 2. Origin of the backend | Live: every service comes from one published commit | The same at each release |
| 3. Booking, bills, pharmacy | Live, payments in test mode | Payment journeys on the live system |
| 4. Identity, privacy, records | Live; one erasure of a synthetic US account completed | Approved periods; an erasure in the EU and one with visits, payments and files |
| 5. Articles | Live in the older version | Upgrade, backup and restore on the server |
| 6. Assistant and symptom checker | Live; 58 of 60 new questions passed on 25 December: doses 14 of 14, private details 16 of 16, emergencies 10 of 10. On 23 December it was 136 of 150 ([details](QUALITY-AND-TESTING.md#the-assistant-in-numbers)) | A clinician's approval before real patients |
| 7. Journeys through all parts | Checked live with eight accounts in both regions | Doctor journeys in the EU |
| 8. Security, recovery, handover | In work | Alerts, restore exercise, outside test, review by another developer |
| 9. Android app | Published | Real phones, store |
| 10. iPhone app | Published for the simulator | Paid membership, real phones |
| 11. Windows app | Published. On a clean machine it installs, updates an older version, passes 14 tests of the running app (one more is skipped) and is removed again | Signing certificate; printing, camera question and bank check by hand |

## Release of 25 December

All seven services were built from one commit and released in both regions. Four services ran older commits until then. New in the program are clearer texts of the assistant about the platform and its test payments, with the matching rule of its second check. Everything else is the code that the third release of 24 December already ran in part of the services. The website and the apps got clearer texts, and the phone apps now name the Windows app, not the public website, for functions they do not have, and the documents were reviewed as one set. The version before keeps its tag as the way back.

## Releases of 24 December

### Third release

- **Chat messages are announced.** With two signed-in accounts in the US a message was on the other screen after 1.0 and 0.8 seconds, without any request for new messages in between; one written while the other side was offline appeared 3.7 seconds after it came back. The gateway refuses a connection without a ticket, with a made-up one, with a used one and with one of the other region. In both regions the way from ticket to delivery and clean-up was also run with a made-up person.
- **Staff see doctors' names** in both regions; erased accounts are not listed. The staff service can read the data key and not the signing key.
- **An erasure keeps no address.** The address was also removed from the consent of the six accounts erased earlier; acceptance, version and time are still there.
- **Accounts are by invitation.** Public registration is off in both user pools; an attempt is refused for all eight app clients.

### Second release

A signed-in check of the first release with synthetic accounts in both regions found faults that no earlier test had shown. This release fixes them:

- The call page: chat lines arrive without the push channel, unsent lines are kept, and the button that leaves the call stays in view.
- The service health page called running services down, because the addresses were not in the deployment. Six addresses and a time limit are now set on the admin service (both regions).
- All services accept the address of the Windows app (`https://tauri.localhost`). A foreign address is still refused.

Built, started, compared, staged and switched as below. Afterwards signed-in administrators saw all seven services up in both regions, staff pages answered in both regions, and in the US a signed-in patient and doctor got the chat lines since a given time. The EU patient and doctor accounts are not verified and were refused, as intended, so EU visits and chats are not checked live.

### First release

- Images were built from a clean export of the published commit, started with their real settings on an isolated network, deployed without traffic, checked, and only then switched. The running image and every setting name were compared with the reviewed ones afterwards.
- Six permissions were added first (`phases_3_8_access_20261223` in `resource-registry.yaml`), and simulated on the live roles together with four that must stay refused.
- New settings are found by comparing the names in a live service with the ones the source reads (`scripts/release_settings.mjs`). The admin and imaging services now also accept the address of the public website; before, only an older address was listed there. They read `ALLOWED_ORIGINS` only, not `CORS_ADDITIONAL_ORIGINS_JSON`.
- The payment provider (test mode) now also sends `payment_intent.canceled`, and a plan switch is invoiced at once.
- Way back: each earlier version keeps a traffic tag.

## Limits of this evidence

- Many tests use a local copy of the platform with stand-ins for cloud sign-in, storage and messages.
- There has been no load test at production scale, no external penetration test and no legal or clinical approval. See [reliability](RELIABILITY.md) for the only measured service figures.
- Passing tests do not establish legal compliance. See [law](COMPLIANCE-AND-LAW.md), [privacy](PRIVACY-AND-DATA.md) and [operations](OPERATIONS.md).

## Release evidence contract

Each release identifies its source and configuration, records what is live before the change, exercises the changed flow, passes the affected checks and a separate review of the finished change, verifies the exact commit on GitHub, and proves that the running artifact matches it. Partial acceptance covers only the tested component and configuration.
