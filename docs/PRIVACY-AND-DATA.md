# Privacy and data lifecycle

Reviewed 2026-12-25. [Release status](RELEASE-STATUS.md) defines the accepted public scope. This is the platform data-handling specification; the operator's public privacy notice must reflect the services actually activated.

## Data boundaries

| Data class | Permitted destination | Required controls |
|---|---|---|
| Published health articles and approved public knowledge | Public CMS delivery and public knowledge workspace | Editorial approval, provenance/review dates, licensed media, no patient identifiers |
| Account and workforce identity | Approved identity service and regional account services | SDK-managed sessions, least privilege, MFA where required, minimal claims and access lifecycle |
| Patient records, messages, prescriptions and consultation metadata | Authorized regional clinical services | Purpose/role/ownership checks, encryption, controlled exports, audit and retention |
| Payment information | Approved payment processor; backend retains necessary references/status | Keep card secrets out of platform logs/storage; verify processor contracts and signed webhooks |
| AI prompts, retrieved passages and output | Approved knowledge/model boundary only | Classify before submission, minimize, workspace isolation, configured retention, no unauthorized training reuse |
| Security and reliability telemetry | Approved regional monitoring destination | Field allowlist, pseudonymous correlation, bounded retention; no credentials, bodies or patient narratives |
| Recovery material | Approved encrypted private backup destination | Separate key custody, least privilege, integrity manifest and tested restoration |

The CMS holds public editorial material, not patient records. Medical and codebase knowledge use separate workspaces, credentials, storage and networks. Codebase knowledge must not contain keys, private infrastructure detail or patient information. A local model does not remove the need for authorized purposes and access controls.

## Collection and processing

Collect only fields needed for a declared purpose. Record the lawful basis and, for health data, the applicable additional condition. Keep consent version, scope, time and withdrawal state where consent is used. Validate tenant, subject, role and trusted region on the server for every protected operation. Client-provided region or resource identifiers are not authorization.

Do not place health information in URLs, browser analytics, error trackers, issue reports or general support email. Public support should request only the minimum information needed to route the request and provide an approved secure channel when sensitive records are required.

## Storage, transfers and vendors

Maintain a data-flow inventory covering application stores, object storage, media, exports, queues, caches, logs, backups, subprocessors and remote support. Map every destination to an approved region, owner, purpose, retention rule and agreement. Prevent automatic cross-region failover of regulated data unless the legal and technical design explicitly permits it.

Use transport encryption and approved encryption/key management at rest. Browser-side encryption cannot protect a secret that is distributed in the client bundle. Vendor activation requires documented security/privacy review and applicable BAA/DPA/transfer arrangements. Never infer vendor eligibility from a product logo or a successful API request.

## Rights and retention

Before live personal-data processing, approve a schedule per data class and jurisdiction. It must define retention trigger/duration, legal holds, deletion method, backup expiry and accountable owner. Medical-record obligations may constrain erasure; explain the applicable decision to the requester rather than promising unconditional deletion.

Rights handling must verify identity with proportionate checks, locate data across stores/processors, enforce scope, provide accessible responses, log the decision safely and meet applicable deadlines. Exports need ownership checks, encryption/access expiry and integrity verification. Deletion must cover derived indexes, embeddings, caches and downstream processors, with backup handling and legal holds documented. Test the entire flow and processor acknowledgements before claiming completion.

After the approval the person starts the deletion. Until then the treating doctors can still read the record.

In detail: an approved erasure of a patient starts at the earliest `PRIVACY_UPLOAD_SETTLE_SECONDS` after the approval, so that a file whose upload began before it cannot stay behind; from the approval on, no new upload link is given out. The treating doctors can read the records until the erasure starts; it does not start by itself, the person asks for it again. It also stops while a failed refund is still owed to the person; as long as nothing but the membership has ended, the doctors can still read. The export links the stored scans themselves; the small previews made from them are left out, because they hold nothing else.

What stays of a consent after an erasure is the proof itself: that the terms were accepted, which version and when, and in the consent list also the kind of consent and whether it was given or withdrawn. The internet address and the browser it was given from are removed from the account (patients and doctors) and from the consent list (patients). The audit log is kept separately for its own retention period; its entries, also the one about the registration, still hold the internet address of the request.

## Cookies and browser requests

Inventory scripts, requests, storage and cookies for each public and authenticated route. Permit only approved essential behavior by default; obtain and honor other choices where required. Test initial navigation, reload, withdrawal and region/device variants. Content security policy is a control, not proof that no injection or attempted tracking occurs.

The live public pages passed a browser network trace on 2026-12-04: no analytics request was sent. Repeat the trace after each website release and after changes at the delivery network.

## Verification and ownership

Every release with a data-flow change needs a privacy review, negative authorization tests, request/log inspection, regional checks and an updated inventory/notice. Assign accountable privacy and security owners before service activation. Record requests and incident decisions in access-controlled systems; publish only scrubbed status and lessons.

What ends by itself and what stays is in [data retention](../compliance/data-retention-policy.md); outside companies are in [vendors and agreements](../compliance/baa-readiness.md). See [law and activation](COMPLIANCE-AND-LAW.md), [security](SECURITY-ARCHITECTURE.md), [operations](OPERATIONS.md) and [AI governance](AI-GOVERNANCE.md).
