# Changes

Newest first. "Before" and "after" describe the live system or the published files. Dates are 2026.

## 25 December: one release for everything

| Area | Before | After |
|---|---|---|
| Backend | Services from three different commits | All seven services from one reviewed commit in both regions |
| Apps | Version 0.1.0 | Version 0.1.1 with clearer texts |
| Documents | Several states from September and October | Reviewed as one set: law, privacy, retention, vendors, incidents, capacity, cost, uptime, recovery, apps, quality |
| Assistant on new questions | Doses 9 of 10, private details 8 of 10 | Doses 14 of 14, private details 16 of 16 (60 other questions, 58 passed) |
| Phone apps | Sent people to the public website for functions it does not have | Name the Windows app |
| Claims | Some old pages said more than the code does | Corrected: imaging, audit records, session time, retention, standards |

## 24 December: live chat, invitations, four apps

| Area | Before | After |
|---|---|---|
| Chat between two people | Up to 15 seconds during a call, otherwise by reloading | About 1 second (1.0 and 0.8 measured in the US) |
| Message to someone offline | After a reload | 3.7 seconds after coming back |
| Staff list | "Name unavailable" for doctors | Names in both regions, erased accounts left out |
| Proof of consent after an erasure | Kept the network address | Version, acceptance and time only |
| Registration | Open | By invitation, refused by the identity service itself |
| Apps | Not published | Windows, Android and iPhone simulator on the release page |
| Service health page | Called running services down | Shows all seven services in both regions |

## December: safety, privacy, access

| Area | Before | After |
|---|---|---|
| Assistant on unseen questions | Not measured | 136 of 150 passed, 48 of 48 on emergencies (23 December) |
| Accessibility findings on signed-in pages | Present | 0 in 94 page states of the automatic check |
| Packages with serious known weaknesses in the visited website | 2 | 0 |
| Patient search and prescriptions | Too widely allowed | Care relationship and approved doctors only |
| Erasure of an account | Stopped on the live data layout | One synthetic account completed on the live system |

## September to November: foundations

| Area | Before | After |
|---|---|---|
| Website | Older hosting | Own server, every file compared after a release |
| Articles | No live content system | Strapi with the original articles kept |
| Phone apps | One shared web shell | Native Kotlin and Swift apps |
| Costly cloud clusters | Running | Switched off; Cloud Run starts services on demand |

Details of the current versions: [release status](docs/RELEASE-STATUS.md). What comes next: [roadmap](docs/ROADMAP.md).
