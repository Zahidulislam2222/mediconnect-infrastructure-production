# Capacity and reliability targets

Reviewed 2026-12-25. The short version of the engineering targets. The plans own the detail.

| Target | Value | Plan |
|---|---|---|
| Simultaneous people | More than 1,000,000, in five measured stages | [Capacity plan](../docs/SCALABILITY.md) |
| Availability of the important journeys | 99.9% at launch, 99.95% at scale, each month, journey and region | [Reliability](../docs/RELIABILITY.md) |
| Lowest acceptable level for every function | 99% | [Reliability](../docs/RELIABILITY.md) |
| Data loss after a disaster | At most 5 minutes for records and visits | [Recovery](../compliance/disaster-recovery.md) |
| Time to recover | 1 hour at launch, 15 minutes at scale for records and visits | [Recovery](../compliance/disaster-recovery.md) |

These are targets. What has been measured so far is in [reliability](../docs/RELIABILITY.md#measured-so-far) and what is live in [release status](../docs/RELEASE-STATUS.md).

[`scripts/capacity-plan.mjs`](../scripts/capacity-plan.mjs) turns the [planning input](capacity-plan.example.json) into requests per service. It ends with status 2 as long as no measured value per copy is entered, and creates nothing.
