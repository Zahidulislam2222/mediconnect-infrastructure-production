# Vendors and agreements

Reviewed 2026-12-25. Every outside company the code can call, what it receives, and the agreement needed before real health data. **No business associate or data processing agreement has been signed for health data.** Until then only synthetic data may be used.

The role of the operator (covered entity, business associate, controller or processor) is a legal decision for each contract. In the usual case a clinic is the responsible party and the platform company works for it.

| Vendor or service | Used for | What it receives | Place | State | Agreement before real data |
| --- | --- | --- | --- | --- | --- |
| Amazon Web Services | Sign-in, records, files, messages, queues, identity photos, diploma text | Health and account data, encrypted in storage | US accounts in the US, EU accounts in the EU | In use, US and EU regions | US: business associate agreement. EU: processing terms |
| Amazon Chime SDK | Video visits | Live audio and video; a recording only with consent | US calls in the US, EU calls in the EU | In use | Covered service check in the AWS agreement |
| Google Cloud | Runs the services; figures for the dashboards | Requests in transit; figures with replaced patient numbers | US accounts in the US, EU accounts in the EU | In use, US and EU regions | US: business associate agreement. EU: processing terms |
| Stripe | Card payments and plans | Payment data typed at Stripe; reference numbers from us | Decided by Stripe; not fixed to a region by us | In use, test mode only | Processing terms; keep health details out of descriptions |
| Anthropic, with OpenRouter as the backup | Assistant, symptom checker, visit summary, picture description | Typed text after removal of recognised personal details; pictures for the description function | Not fixed to a region yet, so assume outside the EU | In use for synthetic data | Agreement that covers health data, no training use, region. OpenRouter must be off without one |
| Google Calendar | A doctor's own calendar, if connected | Patient name, reason and time of a visit | Decided by Google | Optional per doctor | Agreement, or leave the names out |
| CMS Blue Button | A patient's own Medicare data | The patient's permission | US | Code present, not set up | CMS production approval |
| RxNorm, NDC, NPI, SNOMED CT browser, ICD-11 | Looking up medicines, codes and clinicians | Search words, no patient | US and international registers | In use | Licence check for SNOMED CT |
| Imaging archive (PACS) | Copy of a scan | Cleaned scan | Chosen by its operator | Off unless a server is set | Depends on who runs it |

## What the platform does for the agreements

| Requirement | Implementation | Limit to know |
|---|---|---|
| Encryption in storage | Storage encryption by the cloud, plus AES-256-GCM on names, birth dates, contact data, chat text and connected-account tokens | One active data key; changing the key is not built yet |
| Encryption on the way | HTTPS only | |
| Access control | Sign-in with a second factor, roles, ownership and care relationship | |
| Audit records | Who, whom, what and when, kept for 7 years in most services | The administration service writes a simpler record without an end date; write-once storage is on the roadmap |
| Unusual access | More than about 50 record actions by one person in 5 minutes raise an event | Counted in each running copy; delivery of the alert to a person has not been proven |
| Emergency access | Reason required, 60 minutes by default and 120 at most, recorded | Opens only the list of scans |
| Return and deletion | Export for the patient, reviewed erasure | See [retention](data-retention-policy.md) for what stays |
| Private log lines | Contact data, identity numbers, tokens and secrets are masked | Access lines hold the user number and network address |

## Clauses the operator needs

Permitted uses, safeguards, subcontractors, reporting times, help with access and deletion requests, return or destruction at the end, inspection, storage regions, support access from other countries, and no use of data for training models.

Related: [law](../docs/COMPLIANCE-AND-LAW.md), [privacy](../docs/PRIVACY-AND-DATA.md), [incident procedure](incident-and-breach-response.md).
