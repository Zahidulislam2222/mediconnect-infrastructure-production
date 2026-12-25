# Availability, service levels and recovery

Reviewed 2026-12-25. This page sets the uptime targets, shows what has been measured, and names the work between the two. A target is not a promise; achieved figures appear only with their time window and number of requests.

## In short

| Question | Answer |
|---|---|
| Lowest acceptable level for any function | 99% a month: at most 7 hours 12 minutes of failure |
| Target at launch for sign-in, records, booking and video | 99.9%: at most 43 minutes |
| Target at scale for the same journeys | 99.95%: at most 21 minutes 36 seconds |
| Measured in the last 28 days | 99.35% of 4,751 requests answered without a server error; too few requests for a judgement |
| Biggest gaps | No outside probe, no proven alert to a person, one running copy per version |

## Service-level objectives

Measure successful eligible user operations divided by all eligible operations over a rolling 30-day window, per journey and region. Define success, timeouts, dependencies, excluded invalid traffic and measurement gaps before collection. A healthy process whose booking operation fails does not count as a successful booking.

| Journey | Launch availability target | Scale availability target | Proposed p95 latency |
|---|---|---|---|
| Sign-in and token refresh | 99.9% | 99.95% | 500 ms |
| Own records and appointments | 99.9% | 99.95% | 400 ms |
| Book, reschedule or cancel | 99.9% | 99.95% | 800 ms |
| Join consultation | 99.9% | 99.95% | 3 seconds to connected |
| Message delivery | 99.5% | 99.9% | 2 seconds end to end |
| Optional knowledge assistance | 99% | 99.5% | 8 seconds for the future serving tier |
| Public website/content | 99.9% | 99.99% | 1.5 seconds largest contentful paint |

The knowledge latency objective requires measured serving capacity; it is not a statement about the initial CPU-hosted model. Define separate acknowledgement, queue and completion latency when work is asynchronous. Track accessibility, correctness, freshness and privacy alongside availability.

## Error budgets

`error budget = 1 − SLO target`

| Availability | Time-equivalent budget over 30 days |
|---|---|
| 99% | 7 hours 12 minutes |
| 99.5% | 3 hours 36 minutes |
| 99.9% | 43 minutes 12 seconds |
| 99.95% | 21 minutes 36 seconds |
| 99.99% | 4 minutes 19.2 seconds |

These conversions apply to time-based availability. Request-based budgets count failed eligible operations; traffic-weighted failures cannot automatically be reported as wall-clock downtime.

## Measurement and release decisions

- Combine outside-in journey probes, service counters and provider outcome records. Keep missing telemetry visible.
- Separate latency, valid denials, provider unavailability and server errors; an outage must not disappear through reclassification.
- Record deployment markers and compare the canary with the preceding release.
- Use short/long burn-rate windows for fast outages and slow degradation. Page on user impact, not every isolated exception.
- At 50% of the monthly budget consumed, prioritize reliability and review risky releases; when exhausted, permit only recovery/security changes until the policy's recovery conditions are met.
- Count maintenance impact according to the published measurement policy. Announcing downtime does not make failed user operations successful.

The operating owner approves these policies before activation and publishes observed SLO results only with the actual window, exclusions and data coverage. Vendor commitments: [Cloud Run](https://cloud.google.com/run/sla), [DynamoDB](https://aws.amazon.com/dynamodb/sla/), [Cognito](https://aws.amazon.com/cognito/sla/). Method: [Google SRE guidance](https://sre.google/workbook/implementing-slos/).

## Measured so far

| Window | Requests | Server errors | Without error |
|---|---|---|---|
| 2026-11-27 to 2026-12-04 | 2 to 22 per service | 8 | 12 of 14 services without any |
| 2026-11-26 to 2026-12-24, 28 days | 4,751 in all 14 regional services | 31 | 99.35% |

Source: request count and speed of Cloud Run, read from Cloud Monitoring on 2026-12-25. Almost all requests came from release checks and synthetic accounts, including checks of new versions before they had visitors. This is a server figure and not the experience of a person.

| Errors | Date | Cause | State |
|---|---|---|---|
| 8 | 4 December | A refused website address was answered as a server error | Fixed the same day |
| 5 | 5 December | Three calls of switched-off functions (501) and two short unavailable answers (503) | Switched-off functions answer 501 on purpose |
| 17 | 11 December | A missing permission and names encrypted twice, found in a signed-in test | Fixed the same day |
| 1 | 24 December | An older staff version, replaced that day | Replaced |

None of the 31 came from a version released on 24 December. The 95% speed was 91 to 536 ms, except for the administration service (1.7 seconds in the EU, 2.7 in the US), whose health page waits for services that have to start first. By the rule above, the error allowance of 99.9% is used up for that window: work on reliability comes before new functions in booking, patient and doctor.

## From today to 99.9%

The services depend on each other's vendors. With the published commitments of 99.95% for the compute service and 99.99% for the database, both together allow about 99.94%. With a sign-in service at 99.9% in the same chain it is about 99.84%, below the target. That is why a signed-in person must be able to work on without a new sign-in, and why the target needs more than a good vendor.

| Step | What it changes | Proof |
|---|---|---|
| 1. Outside probe for each journey and region, every minute | Failures are seen from outside | A month of data without gaps |
| 2. Alerts that reach a named person | Answer within 15 minutes | A test alert at night, with the time |
| 3. At least two copies in different zones, always warm | One zone or copy can fail; no waiting for a start | Switch one off under load |
| 4. Time limits and a reduced mode for the assistant, email and calendar | A helper can fail without stopping care | Switch each vendor off in a test |
| 5. Releases with a small first share of visitors and automatic return | A bad version reaches few people | One rehearsed return per quarter |
| 6. Restore and region exercises | Known recovery time | Measured times below the targets |
| 7. Several cells per region, a sign-in service with a higher commitment | 99.95% becomes possible | Three months above the target |

## Resilience architecture

| Mechanism | Purpose and release gate |
|---|---|
| Multi-zone compute and regional cells | Limit failure impact; prove zone/cell loss at accepted workload |
| Readiness distinct from liveness | Keep traffic away from a booting or dependency-unready service |
| Timeouts, bounded queues and load shedding | Protect core journeys when optional work/dependencies saturate |
| Idempotency and durable events | Recover lost replies and duplicate/reordered events without repeated mutations |
| Immutable releases and rollback | Restore the prior verified application/configuration without rebuilding live |
| Regional data policy | Keep recovery/failover inside the approved legal and contractual data boundary |

Source definitions alone do not establish these operating properties. Verify provider, quota, dependency and routing behavior through the real boundary.

## Disaster-recovery objectives

| Tier | Data | Target recovery point | Target recovery time |
|---|---|---|---|
| 1 | Identity, appointments, prescriptions, clinical records and audit | At most 5 minutes | 1 hour at launch; 15 minutes at scale |
| 2 | Messages, uploaded documents and imaging | At most 15 minutes | 4 hours |
| 3 | Editorial drafts, analytics and rebuildable knowledge indexes | At most 24 hours | 24 hours |

These targets need consistent backups, complete persistent-root inventories, key access and a measured restore. A knowledge index may be rebuildable, but its source documents, metadata, model/version identity and access policy still require recovery coverage.

No restore of the live records has been exercised yet; the content system was restored from a copy on a local machine.

Test isolated restores with denied access to unrelated production data, record achieved RPO/RTO and verify application behavior after recovery. Local historical restore evidence does not establish a current off-device recovery result. Quarterly drills and material storage/model/architecture changes trigger revalidation.

## Incident response

| Severity | Trigger | Proposed response and communication |
|---|---|---|
| Critical | Suspected disclosure, wrong patient/workspace access or critical journey outage | Named lead; acknowledgement within 15 minutes; updates every 30 minutes |
| High | Regional or important workflow degradation | Acknowledge within 30 minutes; hourly updates |
| Standard | Optional feature failure without critical impact | Business-hours response and tracked resolution |

Stabilize through the approved rollback/admission controls, preserve privacy-safe evidence, involve the designated legal/security contacts immediately when data may be affected, and follow the applicable notification rules in [law and compliance](COMPLIANCE-AND-LAW.md). Do not treat a maximum legal deadline as permission to delay incident escalation.

Record cause, user impact, recovery evidence, escaped gate and corrective action. Validate alert delivery, on-call ownership and public status communication before claiming operated coverage. Detailed procedures: [operations](OPERATIONS.md) and [incident and breach response](../compliance/incident-and-breach-response.md).
