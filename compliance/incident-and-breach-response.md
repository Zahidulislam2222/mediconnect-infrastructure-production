# Incident and breach response

Reviewed 2026-12-25. The procedure an operator adopts, fills with names and practises. No drill has been recorded yet, and alert delivery to a person is still open.

## Levels

| Level | Examples | First answer | Updates |
|---|---|---|---|
| 1, critical | Suspected disclosure of health data, a person sees another person's record, sign-in or booking down | 15 minutes | Every 30 minutes |
| 2, high | One region or one important function down, payments uncertain | 30 minutes | Every hour |
| 3, normal | A helper function down, no effect on care | Next working day | When solved |

## Steps

1. **Notice.** Alert, message from a person, or a private vulnerability report.
2. **Lead.** One named person decides, one writes the time line.
3. **Contain.** Return to the version before, switch the function off, end sessions, block the key. The commands are in [operations](../docs/OPERATIONS.md).
4. **Keep the evidence.** Audit records and logs, with restricted access. Change nothing that is needed later.
5. **Assess.** Which data, how many people, which places, encrypted or not, still at risk?
6. **Tell.** The table below. A legal limit is the latest moment, not the plan.
7. **Repair and restore.** Fix, test, release, check in both regions.
8. **Learn.** Cause, effect, missing check, new check, owner and date.

## Who must be told

| Rule | Who | Latest |
|---|---|---|
| GDPR Articles 33 and 34 | Supervisory authority; the people, if the risk is high | 72 hours after becoming aware; people without undue delay |
| GDPR, processor | The controller | Without undue delay |
| HIPAA Breach Notification Rule | People and HHS; the media from more than 500 residents of a state | Without unreasonable delay, at most 60 days; smaller cases to HHS yearly |
| HIPAA, business associate | The covered entity | As agreed, at most 60 days |
| FTC Health Breach Notification Rule | People, FTC, in some cases the media | At most 60 calendar days; from 500 people the FTC at the same time |
| EU Cyber Resilience Act, if it applies to the apps | National response team and ENISA through the reporting platform | Early warning 24 hours, notification 72 hours, then the final report |
| NIS2, if it applies | National authority | Early warning 24 hours, notification 72 hours, report after one month |
| US state laws | People, attorney general | Depends on the state |
| Payment provider and card rules | Stripe | At once |

The operator's lawyer confirms the triggers and keeps this table current.

## Contact sheet to fill in

Incident lead and deputy, technical on-call, privacy officer, clinical lead, lawyer, press contact, cloud and payment support numbers, status page.

## Practice

Twice a year a table exercise with a disclosure case, four times a year a restore, once a year a region outage. Record date, people, times reached and what will change.

Related: [reliability](../docs/RELIABILITY.md), [recovery](disaster-recovery.md), [security reporting](../SECURITY.md).
