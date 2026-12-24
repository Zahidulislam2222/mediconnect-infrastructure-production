# Delivery and scale roadmap

Reviewed 2026-12-23. Milestones are acceptance gates, not promised delivery dates. Current component evidence and open phases are recorded in [release status](RELEASE-STATUS.md).

## Immediate completion

| Workstream | Next acceptance |
|---|---|
| Public website | Release the waiting version; repeat the external-request, accessibility and responsive checks on the live pages |
| Backend and identity | Release the current version in both regions, then the signed-in role, ownership and MFA journeys and an erasure in the EU and of an account with visits, payments and files (a simple US one completed on 2026-12-24) |
| Booking, billing and pharmacy | Release the current version, then the sandbox payment, refund and webhook journeys on the live system |
| CMS | Run the rehearsed backup, restore and framework upgrade on the server; replace two missing legacy images |
| Knowledge | Review the retrieval content before the assistant may use it; decide whether the service is deployed |
| Security/recovery | Verify alert delivery and an encrypted off-device restore with the separately stored key; keep dependency advisories within policy |
| Documentation | Handover review by someone who did not build it; refresh the public technical document after the release |

Keep each incomplete gate open; documentation or source publication cannot substitute for live acceptance. Preserve React/Capacitor and existing Kotlin/Swift source and prior verification; then finish feature parity, actual providers, physical devices, signing and store acceptance separately.

## Future platform milestones

| Stage | Capacity objective | Exit evidence |
|---|---|---|
| Accepted initial service | Measured demand within approved resources | Full critical journeys, operator/legal activation, alerts/on-call, recovery and a measured SLO window |
| Regional foundation | 1,000 simultaneous synthetic users | Defined workload, tenant/region isolation, correctness, latency, resource and cost measurements |
| Multi-cell growth | 10,000 then 100,000 simultaneous users | Cell isolation, quotas, hot-key behavior, queue backpressure, failure/recovery and repeated soak tests |
| Large-scale validation | 1,000,000+ simultaneous users | Explicit traffic/media/model mix, independently reviewed capacity model, representative staged load, four-hour soak, failure injection and accepted cost envelope |

The target architecture uses independently bounded regional cells, asynchronous work, partition-aware storage, dedicated media and inference capacity, and protected control-plane operations. The existing shared VPS is not the 1M-user deployment. See [scaling](SCALABILITY.md) for demand equations and test gates.

## Reliability and economics

Critical-journey objectives are 99.9% at accepted launch and 99.95% at future scale; knowledge-service objectives are separately scoped. Publish achieved availability only from a defined observation window. Error-budget policy, regional failure handling and measured recovery are required before increasing scope. See [reliability](RELIABILITY.md).

Current work uses approved existing hosting, payments in test mode and a hosted language model with spending limits. Growth infrastructure, additional media capacity, providers and large load tests require separately reviewed cost/quotas and explicit approval. A future architecture is not authorization to provision resources or a claim that million-user operation is free.

## Definition of a completed milestone

Record criteria met/total, each gate result, exact revision/configuration, real flow exercised, independent review verdict, remote Git SHA and deployed artifact parity where applicable. Maintain the data/resource inventory, public status and private recovery narrative in the same task. Add a regression gate when a defect escapes.

A stricter start script for services on Cloud Run (`backend_v2/shared/runtime/federation-entrypoint.mjs`: checks its settings, replaces the identity token in one step, ends the service when the token cannot be renewed) is written and tested. No image uses it yet; switching needs its five `FEDERATION_*` settings in both regions.
