# The four apps

Reviewed 2026-12-25. One platform, four ways in: website, Windows, Android and iPhone. All use the same services, accounts, roles and data regions.

| | Website | Windows | Android | iPhone |
|---|---|---|---|---|
| Built with | React 18, TypeScript | Tauri 2 around the website build | Kotlin, Jetpack Compose | Swift, SwiftUI |
| Runs on | Current browsers | Windows 10 and 11 | Android 8 and newer | iOS 16 and newer |
| Get it | [mediconnect.zahidul-islam.com](https://mediconnect.zahidul-islam.com) (public pages) | [Release page](https://github.com/Zahidulislam2222/mediconnect-hub/releases/latest) | Release page, one file per region | Release page, for Apple's simulator on a Mac |
| Signed-in work | In the Windows app; the signed-in website is built from the same source and is not a public address | All four roles | All four roles | All four roles |
| Installed from a store | Not needed | No | No | No; needs a paid Apple membership |

## What each role can do

| Role | Website and Windows | Android | iPhone |
|---|---|---|---|
| Patient | Visits, booking, payment in test mode, plan, video visit, chat, symptom checker, records, pharmacy, settings with export and erasure request | The same, but no paid booking, bill payment, plan purchase or video | Visits, chat, records, settings; the rest points to the Windows app |
| Doctor | Dashboard, queue, records, prescriptions, clinical tools, video, chat, figures, live vitals, pickup check, settings | The same without video, live vitals and camera scan | Lists, chat, settings; writing in records points to the Windows app |
| Staff | Dashboard, shifts, tasks, directory | The same | Reading; changes point to the Windows app |
| Administrator | Dashboard, people, account closures, audit records, service health | The same | Reading; changes point to the Windows app |

The phone apps say so on the screen when a function is only in the Windows app.

## Shared rules

- **One source for texts, roles and policies.** Checks compare the apps with the website before a build.
- **Region first.** An account belongs to the US or the EU. The Android and iPhone files are built per region; the website and Windows ask for it.
- **Accounts are by invitation.** The sign-in pages say so, and the identity service itself refuses a registration.
- **Second factor.** An authenticator app is needed for every account.
- **No secrets in the apps.** They contain public settings only; each build refuses secret keys.
- **Android blocks screenshots** of signed-in screens on purpose.

## How they are checked

| App | Before a release |
|---|---|
| Website | Unit, browser, accessibility and keyboard tests, then the served files are compared with the build |
| Windows | Install, update, start, use and removal on a clean Windows machine |
| Android | Unit tests, code check and screen tests on an emulator for both regions; the signed file must reach the sign-in service |
| iPhone | Unit and screen tests on simulators for both regions; the packed app must reach the sign-in service |

Not checked: physical phones, a complete sign-in with an invited account inside the packed files, stores, printing and the bank check of a card in the Windows app.

## Next

Signing certificate for Windows, store accounts, tests on real phones, payments and video on the phones, push messages, more languages (the apps are in English). The order is in the [roadmap](ROADMAP.md).
