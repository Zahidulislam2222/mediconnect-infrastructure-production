# Release, monitoring and recovery operations

Reviewed 2026-12-25. These procedures define required operation. Staffing, alert delivery, off-host recovery and sustained SLO performance require their own evidence; they are not established by this document.

## Release procedure

1. Write acceptance criteria and identify source, public configuration and affected data/resources.
2. Inventory the actual target and capture drift, capacity, service state and neighboring workloads.
3. Reconcile live-ahead drift locally before editing. Keep an auditable before snapshot.
4. Implement and pass affected tests, typing, lint, scans, build and independent review.
5. Freeze source/configuration/image manifests; verify publisher identity, Git target and workflow effects.
6. Confirm backup/rollback, current capacity and applicable approvals; stage only the allowlisted payload.
7. Deploy the application locally-built artifact to its exclusive target. Avoid unrelated/shared-stack changes.
8. Verify every touched artifact hash, active source/image/configuration, real flow, access controls, resource caps and sibling health.
9. Record exact Git/active release references, results and remaining gates. Preserve failed attempts and update recovery records.

A successful branch push, build or health endpoint alone does not complete deployment. Recheck remote SHA and workflow results separately. Infrastructure/state changes require native inventory, a reviewed plan and operator execution. Paid actions require a separate explicit cost approval.

### Commands of a release

The live services run on Cloud Run as `<service>-us-backup` in `us-central1` and `<service>-eu-backup` in `europe-west3` (the ending is historical, they are not backups). The commands below are the procedure of the December releases. They change the live system and can cost money, so only the operator runs them. The `deploy_*.sh` scripts in the root are retired.

1. Set the permissions and settings that the change needs; new names are found in step 4.
2. Build and push the image to the registry of that region.
3. Give the version that serves now a tag, so that it can be used again: `gcloud run services update-traffic <service>-us-backup --region us-central1 --update-tags prev=<revision>`.
4. Compare its settings with the running service first; a missing one stops the start or one of its functions: `gcloud run services describe <service>-us-backup --region us-central1 --format=json | node scripts/release_settings.mjs <service>` in `backend_v2`, after a build. Some names are optional or come from the parameter store: compare with [the release status](RELEASE-STATUS.md). Then start the new version without visitors: `gcloud run deploy <service>-us-backup --region us-central1 --image <image> --no-traffic --tag next`.
5. Check the address of the tag `next`: `/health`, `/ready`, a request without sign-in (401) and the changed flow.
6. Send the visitors to it: `gcloud run services update-traffic <service>-us-backup --region us-central1 --to-tags next=100`.
7. Repeat for the EU. Then delete images that no version needs.

## Monitoring and ownership

| Signal | Required action path |
|---|---|
| Public/critical journey success and latency | Regional synthetic and user-visible metrics; route to the assigned service owner |
| Error-budget consumption | Multi-window burn-rate alerts and release policy from [reliability](RELIABILITY.md) |
| Authentication/authorization anomalies | Rate-limit and deny metrics; security triage without logging credentials |
| Queue depth, saturation, CPU/RAM/disk | Backpressure/capacity action before exhaustion; avoid uncontrolled scaling |
| Database/object/index integrity and replication | Owner escalation, reconciliation and recovery decision |
| Model ingestion/search readiness | Dependency, queue, source freshness and grounded-response checks |
| Backups, certificate expiry and dependency advisories | Timely renewal/repair with verification and recorded owner |

Before sustained service activation, assign primary/secondary on-call owners, coverage, severity levels, acknowledgment/escalation targets and an accessible status/communication channel. Exercise actual alert delivery and an operator response; installed dashboards do not prove monitoring coverage.

Telemetry must use approved destinations, field allowlists and retention. Keep PHI, document bodies, keys and provider error payloads out of ordinary logs. Use bounded synthetic inputs for external availability checks. See [privacy](PRIVACY-AND-DATA.md).

## Backup inventory and consistency

Back up configuration/release manifests and necessary application data: regional stores, approved uploads, CMS database plus referenced media, knowledge stores/indexes, source/provenance inventory and required recovery material. Record model/image digests and a reproducible recovery path; model weights may be restored from verified licensed sources if that meets recovery objectives. Inventory any generated service identity as well.

Use an application-consistent checkpoint: quiesce writes or use supported transactional snapshots, flush/finalize indexes and capture related stores at a known point. Produce an integrity manifest, encrypt before transfer, verify the authorized off-device destination and separate the recovery key from the encrypted backup. Restrict access and retention; do not bundle unrelated project credentials.

The owner confirmed on 2026-10-13 that the recovery key is stored separately offline. This is custody confirmation; it does not establish successful decryption/restoration or an independent physical audit. Consistent live CMS/RAG backup and off-host restoration remain open.

## Restore exercise

Restore into an isolated environment with fresh network/authentication controls. Verify backup authenticity/integrity, decrypt without exposing keys, restore all related stores, and reconcile record/media/index counts. Exercise representative reads/writes, permissions, cross-workspace denial and search. Check that deleted/held records follow policy. Measure data loss and recovery time against [RPO/RTO objectives](RELIABILITY.md).

Record backup identifier/time, source/configuration/image references, destination class, consistency method, integrity results, measured RPO/RTO and operator sign-off. A copied archive or successful local file extraction is not full application recovery.

## Incidents and rollback

For an incident, assign an owner and severity, contain the affected boundary, preserve restricted evidence and determine customer/data impact. Use the jurisdiction-specific notification matrix from [law](COMPLIANCE-AND-LAW.md). Communicate verified facts and the next update time through the approved channel.

Back to the version before: `gcloud run services update-traffic <service>-us-backup --region us-central1 --to-tags prev=100`, then the EU. This works only while that version has a tag. Without one, Cloud Run drops its copy of the image and the version cannot start: push its image again first.

Rollback to a previously verified artifact only after checking data/schema compatibility and configuration. Pause irreversible writes when necessary; reconcile partially completed payments/jobs rather than replaying blindly. Verify restored service, privacy and neighboring workloads. Add escaped defects and the missing preventive gate to the defect record, and retain the incident lesson.

### Find a payment that went wrong

Look in the transactions table of the region (`TABLE_TRANSACTIONS`), then search the payment at Stripe by its `billId` or `appointmentId`.

| In the bill | Meaning | What to do |
|---|---|---|
| `PROCESSING`, older than ten minutes | It is not known whether the money was taken | Look at the payment at Stripe. The next event of that payment repairs the bill; send it again from the Stripe dashboard if none came |
| `PAID` with a `reviewReason` | Money was taken, and a visit or prescription could not follow | Check the visit or prescription; refund if there is none |
| `FAILED_REQUIRES_MANUAL_REFUND` | A refund could not be made | Refund at Stripe; the bill follows the refund event |
| `refundOwedMinor` | A refund failed at the bank; at most this amount is still owed (if several failed without a time, Stripe does not say whether one was a new try of the other: both count) | Look at the refunds of the payment at Stripe and refund what is really missing there, in one refund for each failed one; the value goes when they succeed. If it stays, or the money went back another way, note that at the payment at Stripe and remove the value from the bill (`aws dynamodb update-item … --update-expression "REMOVE refundOwedMinor"`); a later refund event of that payment can set it again. An account erasure waits for this, because nobody could reach the person afterwards: the log says `Erasure stopped` with `PRIVACY_REFUND_OWED`, and the patient row `erasure.failedStage` `refund-owed`. A refund that fails after the erasure has made the bills anonymous is no longer seen by this check: it is on the bill and at Stripe only |

The log says `CRITICAL` or `manual refund` for the same cases. No alert is sent for them yet.

### Switch the assistant off

1. `gcloud run services update communication-service-us-backup --region us-central1 --update-env-vars ASSISTANT_ENABLED=false`. This makes a new version, so the image must be in the registry. It copies the newest version, not the one that has the visitors: if a version without visitors is waiting (step 4 of a release), send the visitors to it first or take it away.
2. `gcloud run services update-traffic communication-service-us-backup --region us-central1 --to-latest`. **Without this step nothing changes for visitors**: after a release or a return by tag, a new version gets none by itself.
3. Ask the assistant something as a signed-in person: it must say that it is not available. Then do the same for the EU (`communication-service-eu-backup`, `europe-west3`).

The version that was live on 2026-12-23 (`5fd7117`) does not know this switch; there, `AI_DAILY_COST_CAP_USD=0` in step 1 stops all calls, with the same steps 2 and 3.

### Bring a table back to an earlier moment

Which tables have point-in-time recovery is in [disaster recovery](../compliance/disaster-recovery.md). `aws dynamodb restore-table-to-point-in-time --source-table-name <table> --target-table-name <table>-restored --use-latest-restorable-time --region us-east-1` makes a new table and costs money. Expiry settings, alarms and permissions are not copied. Compare the counts, apply erasures that were made after that moment again, and only then copy rows back or point the table setting at the new table. This has not been exercised on the live system.

### Invite a person

Public registration is off in both user pools (`invitation_only` in `modules/aws/cognito`), and the website and apps are built with it closed (`VITE_SIGN_UP=closed`, `signUp: "closed"`). An operator creates the account in the pool of the person's region and puts it in exactly one group (`patient`, `doctor`, `staff` or `admin`). The group is not set by itself: the confirmation function only runs for public registrations.

```
aws cognito-idp admin-create-user --region <region> --user-pool-id <pool> --username <email> \
  --user-attributes Name=email,Value=<email> Name=email_verified,Value=true Name=name,Value="<full name>"
aws cognito-idp admin-add-user-to-group --region <region> --user-pool-id <pool> --username <email> --group-name <group>
```

Cognito sends a temporary password that is valid for seven days. A patient or doctor chooses an own password at the first sign-in in one of the apps (the public website has no sign-in), connects an authenticator app and accepts the terms. The admin and staff sign-in page has no set-up steps: for these two groups the operator also sets the final password (`admin-set-user-password --permanent`) and connects the authenticator (`initiate-auth`, `associate-software-token`, `verify-software-token`, `respond-to-auth-challenge` with `MFA_SETUP`) before handing the account over. To open registration again, change the pool setting and build the website and the apps with the open value.

### The chat connection

A signed-in page asks the communication service for a ticket (valid once, for a short time) and opens the regional WebSocket with it. `ws-authorizer` uses the ticket up; `failover-proxy` (the old name stayed) records the connection in `mediconnect-chat-connections` and removes it at the end. The communication service pushes a stored message to the recipient's connections. The ticket answer says `push: true` only where `AWS_WS_GATEWAY_ENDPOINT_US` or `_EU` is set. Without push nothing is lost: messages are stored, and pages read them when opened, on request and, during a call, every 15 seconds.

If messages do not arrive by themselves: look for `Live push failed` in the communication service and for errors of the two functions in CloudWatch. To switch push off, remove the two settings.

## Recovery from interrupted maintenance

Maintain a durable active checkpoint before work, at each milestone and during long gates. Include exact unfinished edits, commands, last verified results, evidence paths, next action and restrictions. Use atomic writes and preserve earlier checkpoints. The next operator must inspect actual process/target state before resuming; never automatically repeat an uncertain upload, activation or mutation.
