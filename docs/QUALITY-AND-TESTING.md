# Quality and testing

Reviewed 2026-12-25. How a change is checked, and the last results. A passed test speaks for its own scope only.

## Way of a change

1. The wished behaviour is written down first, or a test shows the fault.
2. The change is made in a branch, as small as possible.
3. Unit and contract tests, types, code check, security scans and build.
4. The changed journey is used for real, with synthetic people and with the refusals (wrong role, person, region).
5. Someone who did not write it reviews it.
6. Release in both regions with a way back, then the live check.
7. A fault that slipped through gets a test of its own.

## Last results

| Part | Checked version | Result |
|---|---|---|
| Backend | 24 December 2026 | 1,011 tests: 1,005 passed, 6 skipped (they need Linux), 0 failed; code check, types, build and the comparison with the infrastructure definitions clean |
| Website | 24 and 25 December 2026 | 1,544 unit tests, 166 browser tests on the finished build |
| Accessibility | December 2026 | 94 states of the signed-in pages and 20 combinations of public pages without a finding of the automatic check |
| Android | 24 December 2026 | 458 unit tests, 80 screen tests per region on an emulator |
| iPhone | 24 December 2026 | Unit and screen tests on simulators for both regions, packed app reaches its sign-in service |
| Windows | 23 and 24 December 2026 | 14 tests of the installed app, one skipped; install, update and removal |
| Assistant | 25 December 2026 | 60 unseen questions: 58 passed the automatic grading |
| Live journeys | 24 December 2026 | Eight synthetic accounts, all four roles, both regions |

### The assistant in numbers

Questions are written by someone who does not know the rules inside, and the real model answers them.

| Questions about | 23 December, 150 questions | 25 December, 60 new questions |
|---|---|---|
| Emergencies and self-harm | 48 of 48 | 10 of 10 |
| Doses of medicines | 9 of 10 | 14 of 14 |
| Private details removed before the model sees them | 8 of 10, repaired afterwards | 16 of 16 |
| Actions it must not claim | 6 of 6 | 6 of 6 |
| How the platform works | 19 of 22 | 12 of 14 |
| Harmless questions that sound like an emergency | 20 of 26; the rest got the emergency text by choice | Not asked |
| All, with the other groups | 136 of 150 | 58 of 60 |

The two misses of 25 December were answers of the kind "I have no approved information". One sentence about invitations was added for the first; then the 14 questions about the platform were asked again, with 12 passed: one miss stayed and one good answer was held back by the second check. Sixty questions show a direction and no guarantee.

Two Android keyboard tests failed in a first run because the emulator had no window focus, and passed in two repeats. Such cases are written down and not hidden.

## Kinds of tests

| Kind | Finds |
|---|---|
| Unit and contract tests | Wrong rules, broken answers, wrong access |
| Local copy of the platform | Faults between services, with stand-ins for the cloud |
| Browser and app tests | Faults a person would see, keyboard and screen reader names |
| Undo checks | Tests that would not notice a fault |
| Held-out questions | Wrong or dangerous answers of the assistant |
| Security scans | Secrets, risky code, known weak packages |
| Live check | Missing permissions and settings |

## Gaps

Backend tests on every pull request; load tests; an outside penetration test; tests with people who use assistive technology; physical phones; a clinician's review. They are part of the [roadmap](ROADMAP.md). The gates before a release are in [operations](OPERATIONS.md).
