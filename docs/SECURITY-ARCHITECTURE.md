# Security architecture and verification

Reviewed 2026-12-25. No certificate and no absence of weaknesses is claimed. See [release status](RELEASE-STATUS.md) for remaining activation gates and each repository's `SECURITY.md` for private reporting.

## Trust boundaries and threat model

In short: nothing that arrives from outside is trusted until the server has checked it, and each part of the platform can reach only what it needs.

Treat browsers, native clients, incoming webhooks, uploads, retrieved documents and model output as untrusted. Separate public delivery, identity, regional clinical services, editorial administration, knowledge workspaces and operator access.

| Threat | Required prevention and detection |
|---|---|
| Broken object/tenant/role authorization | Validate current identity and server-side ownership/tenant/role on every protected read/write; test cross-user, cross-role and cross-region denial |
| Credential theft/session abuse | SDK-managed tokens, issuer/audience/signature/expiry checks, MFA policy, short-lived credentials, revocation/recovery drills and rate limits |
| Injection and unsafe input | Schema validation, parameterized queries, bounded parsing, safe file handling, output encoding and no unsafe deserialization |
| Payment/webhook replay | Signature verification on original bytes, bounded timestamp policy, durable event uniqueness and idempotent state transitions |
| Cross-workspace knowledge access | Distinct credentials/storage/networks, fail-closed proxy routing, cross-key/token denial and container-recreation tests |
| Prompt injection or poisoned source | Approved provenance, instruction/data separation, no model authority over access control, retrieval evaluation and human escalation |
| Secret/source/supply-chain exposure | Current-tree and history triage, locked dependencies, immutable images, provenance, layered scans and reviewed changes |
| Resource exhaustion or dependency failure | Positive resource caps, request/queue bounds, cancellation/deadlines, backpressure and isolation |
| Recovery compromise | Encrypted off-device backups, separate key custody, least privilege, integrity checks and isolated restore exercises |

## Controls in place

Read from the source on 2026-12-25. The last column names the limit, so that nobody expects more than there is.

| Area | Control | Limit |
|---|---|---|
| Sign-in | Tokens of the regional identity service: signature, issuer, expiry and app are checked on the server. A second factor by authenticator app is required for every account | Accounts are by invitation; an open registration needs abuse protection first |
| Who may do what | Roles for patient, doctor, staff, administrator and credential officer; ownership and care relationship per record; suspended and closing accounts are stopped | Checked route by route with tests for refusals; no outside test yet |
| Region | The region of the request must match the sign-in | |
| Input | Schemas for request bodies and queries (zod, pydantic), size limits, parameterised database calls | |
| Browser | Exact allowed addresses, content rules (CSP), HTTPS only (HSTS) | The two Python services send the allowed addresses only |
| Encryption | Storage encryption, plus AES-256-GCM bound to the region for names, birth dates, contact data, chat text and connected-account tokens | One active key; changing it needs a tool that is not built. Other clinical fields rely on storage encryption |
| Request limits | Per address, sign-in and function, for example 60 record requests a minute and 10 identity checks an hour | Counted per running copy unless a shared store is set |
| Audit | Actor, person concerned, action, time and result as a FHIR-style event, 7 years | The administration service writes a simpler record; write-once storage is open |
| Unusual access | A listed action, or more than about 50 record actions of one person in 5 minutes, raises an event | Delivery to a person is not proven |
| Emergency access | Reason, time limit (60 minutes, at most 120), end by hand, audit | Opens the list of scans only |
| Payments | Signed messages of the payment provider, each used once; a repeated request is recognised as the same payment; live keys are refused | Test mode only |
| Files | Type and size rules, links that end after minutes, private storage | No malware scan yet; do not open uploads from strangers |
| Scans | Data fields are removed except a checked list; new numbers | Text inside the picture stays |
| Chat | A ticket that works once and for a short time; tickets of the other region are refused | |
| Assistant | Fixed emergency texts, cleaned text, approved sources, second check, no access to actions, spending limit, off switch | See [AI rules](AI-GOVERNANCE.md) |
| Logs | Contact data, identity numbers, tokens and secrets are masked | Access lines keep user number, address and path |
| Session | Sign-out after 24 hours without use on the website | Too long for shared computers in a clinic: set a shorter time there |

Emergency access, reading vitals, monitoring, credential decisions, exports and erasure steps are refused when they cannot be recorded. For other actions a failed audit record is written to the service log and the action goes on.

## Configuration and key management

Central typed settings own environment-specific endpoints, model identifiers, versions, deadlines, feature switches and operational limits. Maintained content belongs in validated data/templates. Environment examples contain safe examples only. Do not embed private credentials in client builds or container layers.

Keep current credentials and recovery instructions in the approved private secret/recovery store. Apply least privilege, separate environments and workspace keys, document rotation/expiry, and test revocation without printing values. Treat a confirmed exposed credential as compromised: revoke/rotate at its issuer, update dependencies and recovery records, and verify old access fails. Removing a string from the latest file does not revoke it or remove history.

## Delivery gates

1. Written acceptance criteria and threat/data-flow assessment.
2. Minimal local implementation and regression tests for meaningful failure paths.
3. Tests, explicit type checks, lint, security scans and build; missing gates reported.
4. Real HTTP/UI/CLI behavior with controlled data, including negative authorization and failure states.
5. Independent fresh-context review against the criteria.
6. Exact source/configuration/image identification, pre-deploy drift check and rollback plan.
7. Local/live artifact parity, remote Git SHA, runtime isolation and changed-flow verification.

Every push to the main branch and every pull request runs secret scanning (Gitleaks, current files and history), Semgrep and Bandit. The unit and contract tests of the backend run on the maintainer's machine before each release, not on every pull request; that is a gap on the [roadmap](ROADMAP.md). A scan counts only when its result and scope were read.

The history scan of the website repository reports two old findings: a made-up test value and the public settings file of a mobile service. They are kept visible instead of being hidden by an exception.

## Checks against known lists

| List | Position |
|---|---|
| OWASP Top 10 and API Security Top 10 | Used as the threat list above; tests exist for access, input, replay and limits |
| OWASP ASVS level 2 | Target for the outside test |
| OWASP Top 10 for language-model applications | Prompt injection, unsafe output, excessive agency and cost are covered in the evaluation; poisoned sources need review of every new entry |
| NIST Cybersecurity Framework, SOC 2, ISO 27001 | Not assessed by anybody |

## Open security work, in order

1. Outside penetration test. 2. Alerts that reach a person. 3. Malware scan for uploads. 4. Tool to change the data key. 5. Write-once audit storage. 6. Shared store for limits and unusual access. 7. Tests on every pull request.

## Vulnerability and incident response

Report privately using the repository's security policy. Keep exploit details and credentials out of public issues. Triage impact, affected versions/data and containment; preserve restricted evidence; rotate credentials when indicated; verify the fix and add the missing gate. Coordinate notification and disclosure with the responsible operator. Publish a scrubbed advisory when appropriate.

See [operations](OPERATIONS.md), [privacy](PRIVACY-AND-DATA.md) and [roadmap](ROADMAP.md) for recovery and remaining acceptance work.
