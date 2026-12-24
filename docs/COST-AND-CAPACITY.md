# Cost and capacity model

Reviewed 2026-12-25. How cost follows use, and how it is kept under control. Prices change and depend on contract and region, so this page names the factors and not amounts.

## Principle

At low use the platform costs little, because services stop when nobody uses them and storage is billed by use. Growth adds cost per request, per stored item, per call minute and per assistant answer. Free allowances of vendors are shared, limited and can change; they are never part of a promise.

| Part | Grows with | Control in place | Next control |
|---|---|---|---|
| Services | Requests × time, memory | At most one running copy per version, none when idle | Budget per cell, automatic growth with a ceiling |
| Records | Reads, writes, stored size, recovery copies | Paged answers, shared reads | Archive of old records, index review |
| Files and images | Size, versions, transfer | Size limits, private access | Expiry of old versions |
| Sign-in | Active people per month | Invitations | Contract price per active person |
| Video | People × minutes | A call only for a booked visit | Limit per clinic |
| Text messages and email | Messages | Preferences of each person | Limit per clinic |
| Assistant | Words in and out | Daily limit per person and one spending limit for all | Limit per clinic, answers from the store of approved texts |
| Payments | Successful payments | Test mode | Contract fee |
| Monitoring | Stored log size | Short, masked log lines | Sampling, storage periods |
| Public website | Transfer | Small files, long cache | Content network |

## Formula for a plan

`month = (requests × cost per request) + (stored GB × price) + (call minutes × price) + (assistant answers × average words × price) + (active people × sign-in price) + fixed services`

Example of the quantities for 100,000 simultaneous people during 8 busy hours on 22 days, at 6 requests a minute: 10,000 requests per second, 288 million a day, about 6.3 billion a month. Multiply by the measured time per request of stage 1 in the [capacity plan](SCALABILITY.md) before adding a price.

## Rules

1. No paid resource, limit increase, message campaign or load test without a written amount and approval.
2. Budget alerts tell a person; they stop nothing. Hard limits are set in the software where the vendor has none.
3. A release may not raise the cost per booking or per answer by more than 10% without a reason in its record.
4. Test and live accounts are separate, and test payment keys cannot take real money.
