# Data retention

Reviewed 2026-12-25. The first table is what runs today, read from the live settings. The second is the proposal an operator adapts and approves for its country, state and record types. HIPAA asks for 6 years for its own documentation; it sets no period for medical records. Those periods come from state or national law.

## What ends by itself

| Data | After | Region |
|---|---|---|
| Ticket for the live chat connection | About a minute | US, EU |
| Tagged identity photos | 1 day | US; the EU rule is written and not switched on yet |
| Video session details | 24 hours | US only; the EU rule is on the [roadmap](../docs/ROADMAP.md) |
| Payment event numbers | 30 days | US, EU |
| Assistant conversations | 90 days | US, EU |
| Daily counts of assistant use | 365 days | US, EU |
| Audit records of the clinical services | 7 years | US, EU |
| Credentials of doctors whose account was erased | 7 years | US only; the EU rule is on the roadmap |

The numbers are settings. Everything not listed stays until an erasure or a decision of the operator.

## Proposed schedule for an operator

| Data | Starting point for the decision | Decided by |
|---|---|---|
| Visits, prescriptions, laboratory results, referrals | Medical-record law of the state or country, often 6 to 10 years or longer for minors | Operator and lawyer |
| Prescriptions of controlled medicines | At least 2 years in US federal rules, more in some states | Pharmacist, lawyer |
| Images | Radiology and medical-record rules of the place | Operator |
| Bills and payments | Tax law, commonly 6 to 10 years | Accountant |
| Chat between patient and care team | Same as the medical record if it holds care decisions | Operator |
| Proof of consent | As long as the consent must be provable, then delete | Data protection officer |
| Audit records | At least 6 years where HIPAA applies | Security officer |
| Figures in the analytics store | Shortest period that serves the purpose; no automatic end is set today | Operator |
| Backups | 35 days or fewer for point-in-time recovery, then expiry | Operations |

## What an erasure does

A person asks for it; an administrator with a fresh second factor reviews legal holds and approves; the person starts it. It stops while a refund is still owed. The function is switched on for an approved case only.

| Result | Data |
|---|---|
| Deleted | Sign-in account, chat, assistant conversations, vitals, allergies, immunizations, health-record entries, care plans, social assessments, insurance checks and prior authorizations, HL7 messages, reminders, receipts and prescription files, documents, scans, recordings, identity photos, the person's rows in four analytics tables |
| Kept without the name | Visits, prescriptions, laboratory orders, referrals, medication reviews |
| Kept with the number replaced | Payments, public-health reports |
| Kept | Proof of consent without network address, audit records, the plan record |

Limits: a copy in an outside imaging archive is not reached, and emergency-access records stay. After a restore from a backup, erasures made since then must be applied again before the data is used. One erasure of a synthetic US account was completed on the live system on 2026-12-24.

Review this page once a year, after a legal change, after an incident and with every new data store. Related: [privacy](../docs/PRIVACY-AND-DATA.md), [law](../docs/COMPLIANCE-AND-LAW.md).
