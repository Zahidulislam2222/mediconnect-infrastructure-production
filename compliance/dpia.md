# Data protection impact assessment, working draft

Reviewed 2026-12-25. GDPR Article 35 asks for this assessment before health data is processed on a large scale. This draft describes the platform so that an operator can finish it. It has not been reviewed or signed by a data protection officer, and no real personal health data is processed. The ratings are estimates of the engineering team.

## 1. The processing

| | |
|---|---|
| Purpose | Appointments, records, prescriptions, messages, video visits, bills and general health information |
| People | Patients, clinicians, clinic staff |
| Controller | The clinic or company that offers the care, to be named |
| Processor | The company that runs the platform, to be named; see [vendors](baa-readiness.md) |
| Lawful basis, proposal | Article 6(1)(b) or (c), with Article 9(2)(h) for care; consent only where it is really free |
| Place | EU accounts: database, files and services in EU regions. Outside companies and the places where they work are in the [vendor list](baa-readiness.md) |
| Period | [Data retention](data-retention-policy.md) |

## 2. The data

| Group | Examples | Special category |
|---|---|---|
| Identity | Name, birth date, contact data, identity photo | Photo comparison can be biometric |
| Health | Vitals, allergies, prescriptions, laboratory results, care plans, scans | Yes |
| Conversations | Chat, visit notes, recordings with consent | Yes |
| Payments | Amount, state, reference of the payment company | No |
| Assistant | Questions, answers, daily count | Often yes |
| Technical | Access records, network address | No |

## 3. Necessity

Only an approved clinician with a care relationship sees a record. Text is cleaned of recognised personal details before it reaches the assistant. Figures use a replaced patient number, which is still personal data. Vitals and symptom levels in the figures need a purpose and a period before use with patients.

## 4. Risks

| Risk | Without measures | Measures present | Left | Still to do |
|---|---|---|---|---|
| A person sees another person's record | High | Second factor, roles, ownership and care checks on the server, tests for refusals | Medium | Outside penetration test |
| Stolen staff account | High | Second factor, audit records, limits | Medium | Alert that reaches a person, shorter idle time for shared computers |
| Data reaches the wrong region | High | Region taken from the account and compared with the sign-in | Low | Check of vendor support access |
| The assistant gives dangerous advice | High | Fixed emergency texts, approved sources, second check, no actions | Medium | Clinician's sign-off, review of real failures |
| Personal details reach the model company | High | Removal of recognised patterns, warning | Medium | Signed agreement, region, no training use |
| Names inside a scan picture | Medium | Data fields are cleaned; the picture is not | Medium | Detection of text in pictures or a person's check |
| Data is kept too long | Medium | Automatic end for some data, reviewed erasure | Medium | Approved periods, end for figures |
| Loss of data | High | Recovery to any moment of 35 days, versions of files | Medium | Exercised restore |
| Audit records are changed | Medium | Written by the services only | Medium | Write-once storage |

## 5. Rights

| Right | Way | State |
|---|---|---|
| Information | Privacy notice | Text for the operator to complete |
| Access and portability | Export from the settings page, FHIR bundle | Works for patients |
| Correction | Profile page; clinical entries through the clinician | Works |
| Erasure | Request, review, execution | Works; switched on for approved cases |
| Restriction | An administrator suspends the account; reading and export stay | Works |
| Objection, withdrawal | Consent settings | Works; the operator defines the effects |
| Human decision | No automatic decision about care | By design |

## 6. Decision

Open until the operator names the controller, finishes the measures of section 4 and asks its data protection officer. If a high risk stays, Article 36 asks for a consultation with the authority first.

Review once a year, after an incident and before every new kind of data, vendor or model.
