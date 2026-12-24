# Capacity plan: 1,000,000+ simultaneous users

Reviewed 2026-12-25. The design target is **more than one million people using MediConnect at the same moment**. This page shows the load that means, the design that carries it, what has to change from today and how each step is proven. The target is not reached and has not been tested; a number counts only after a measured test.

## Where the platform stands

| | Today | Target |
|---|---|---|
| Running copies of a service | One at most per version and region, none when idle | Hundreds, spread over zones and cells |
| Requests one copy handles at once | Limit 80 | Measured per service |
| Regions | US and EU, separate accounts and data | The same, each split into independent cells |
| Traffic so far | 4,751 requests in 28 days, mostly release checks; the peak was not measured | 100,000 requests per second and 150,000 with reserve |
| Load test at scale | None | Five stages, below |

Two choices already made carry over: services keep no user state between requests, and US and EU data never share a database. The small limits are deliberate: they cap the cost of an invitation-only platform.

## The load behind the number

Planning values, to be replaced by measured ones. Each person counts once, by main activity.

| Activity | Share | People at 1,000,000 | What it needs |
|---|---|---|---|
| Public pages and articles | 60% | 600,000 | Content network close to the reader |
| Own records and dashboards | 25% | 250,000 | Sign-in checks, regional reads |
| Chat and waiting room | 7% | 70,000 | Open connections, message delivery |
| Booking and payment | 4% | 40,000 | Safe writes, no double booking |
| Video visit | 3% | 30,000 | 15,000 calls of two people on a media network |
| Assistant | 1% | 10,000 | Queue and model capacity |

| Arithmetic | Result |
|---|---|
| 1,000,000 people × 6 requests a minute ÷ 60 | 100,000 requests per second |
| with 50% reserve | 150,000 requests per second |
| at 80% reads and 20% writes | 80,000 reads and 20,000 writes per second |
| if that load lasted a full day | 8.64 billion requests |
| Lowest number of storage partitions for 20,000 one-unit writes at 1,000 per partition | 20, only if keys spread evenly |
| 15,000 calls, 2 people, 1.5 Mbit/s each way | 45 Gbit/s into the media network |

`requests per second = active people × requests per person per minute ÷ 60` and `requests in progress = arrival rate × average duration`. The [calculator](../architecture/capacity-plan.example.json) does the split per service:

```bash
node scripts/capacity-plan.mjs architecture/capacity-plan.example.json
```

It leaves the number of copies open until a measured value per copy is entered.

## The design: cells

```mermaid
flowchart TD
    People[People] --> Edge[Content network and firewall]
    Edge --> Router[Region and cell routing]
    Router --> US1[US cell 1]
    Router --> US2[US cell 2 ... n]
    Router --> EU1[EU cell 1]
    Router --> EU2[EU cell 2 ... n]
    US1 --> USD[US data, queues, cache, audit]
    US2 --> USD2[Own data, queues, cache, audit]
    EU1 --> EUD[EU data, queues, cache, audit]
    EU2 --> EUD2[Own data, queues, cache, audit]
```

A cell is a complete copy of the platform for a fixed group of clinics. A fault stays inside its cell, and growth means adding a tested cell. As a planning size, a cell for 100,000 simultaneous people handles 10,000 requests per second and 15,000 at its peak: ten cells plus two spare ones for the target. The real size comes from stage 4 below. A person's cell never changes the data region.

## What changes in the code and platform

| Area | Today | Needed before growth |
|---|---|---|
| Copies | One at most, none when idle | At least two in different zones, automatic growth, warm start |
| Request limits | Counted in each copy unless a shared store is set | Shared store for all copies |
| Unusual-access counter | In the memory of one copy | Shared store and delivered alerts |
| Large reports, bulk export, duplicate search | Read whole tables; for small data only | Background jobs with an index and a result file |
| Chat connections | One gateway per region | Per cell, with controlled reconnects after a fault |
| Keys for busy doctors and clinics | One key per doctor | Spread keys, tested with uneven load |
| Public pages | One server | Content network with several locations |
| Assistant | Daily spending limit for all | Queue, limit per clinic, second provider under contract |
| Events between services | Direct writes; an event stream is present and off | Queue with repeat, order and dead-letter handling |
| Database copies | One region per person, point-in-time recovery | The same per cell, plus tested restore times |

## Proof in five stages

| Stage | Simultaneous people | What is tested | Passed when |
|---|---|---|---|
| 1 | One service at a time | Requests per copy, memory, speed | Repeatable numbers entered in the calculator |
| 2 | 1,000 | All journeys with synthetic people | Right person, right region, no double booking or payment |
| 3 | 10,000 | Sign-in waves, busy doctors, reconnects | Targets held, limits of vendors known |
| 4 | 100,000 | One full cell, loss of a zone | Size of a cell measured, safe release and return |
| 5 | 1,000,000+ | Several cells for at least four hours, then loss of a cell, the cache, the assistant | Targets held, stable memory, no lost or repeated payment, cost recorded |

Speed targets for ordinary requests are 300 ms for 95% and 800 ms for 99% of them. Journey targets are in [reliability](RELIABILITY.md).

## Cost and approval

Each stage has a priced plan first: compute, storage, transfer, sign-in, media minutes, messages, assistant, monitoring and the load generators, from current price lists. A spending limit and a stop procedure exist before the test starts, and the owner approves it in writing. This page approves nothing. The factors are in [cost and capacity](COST-AND-CAPACITY.md).

Sources: [DynamoDB partition design](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-design.html) · [AWS cell-based architecture](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/reducing-scope-of-impact-with-cell-based-architecture.html) · [roadmap](ROADMAP.md)
