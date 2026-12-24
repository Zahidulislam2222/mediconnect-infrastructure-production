# Law and service-activation requirements

Reviewed 2026-12-25. MediConnect is designed for the United States and the European Union. This page is the engineering map of the rules that can apply: what each one asks for, what the platform already contains for it, and what the organization that operates it still has to do. It is not legal advice, a certificate or an approval. Which duties apply depends on the operator, the people served, the place and the intended use; a qualified lawyer decides that before real patients use the service.

**Position today:** accounts are by invitation and hold synthetic test data only. No agreement with a vendor for health data has been signed, no regulator or auditor has reviewed the platform, and no clinical service is offered.

## Who is responsible for what

| Role | Who | Main duties |
|---|---|---|
| Operator | The clinic or company that runs the service | Legal identity, licences, clinicians, contracts, notices, retention periods, incident decisions |
| Clinicians | Licensed professionals of the operator | Care, prescriptions, emergency handling, review of health content |
| Platform maintainer | This project | Secure code, documented controls, releases, fixes, truthful documentation |
| Vendors | Cloud, payment, messaging and AI companies | Their contract; see [vendors and agreements](../compliance/baa-readiness.md) |

## United States

| Rule | When it applies | What the platform contains | What the operator still needs |
|---|---|---|---|
| HIPAA Privacy, Security and Breach Notification Rules (45 CFR 160, 164) | Operator is a covered entity or business associate | Role and care-relationship checks, sign-in with a second factor, field encryption, audit records, export, erasure workflow | Risk analysis, signed business associate agreements, workforce training, policies, breach procedure |
| HIPAA Privacy Rule changes, final rule of 19 November 2026 | Same | Export in FHIR form for the patient | In effect from 19 January 2027, to be followed by 19 July 2027: check access times, fees and notices against the new text |
| HIPAA Security Rule update | Still a proposal (January 2025) at this review | Second factor and encryption are already in the design | Follow the rulemaking; the current rule applies until then |
| 42 CFR Part 2 | Substance-use treatment records | No separate handling | Do not store such records until consent and redisclosure rules are built |
| Information blocking (45 CFR 171) | Providers, health exchanges, certified software | FHIR reading and export | Assess the role; the software is not ONC-certified. Certification rules change on 28 December 2026 and 1 January 2027 |
| FTC Act and Health Breach Notification Rule (16 CFR 318) | Health apps outside HIPAA | No advertising or analytics trackers on the public pages | Truthful claims, notification procedure |
| State privacy and health-data laws, for example Washington My Health My Data and California CCPA/CPRA | Residents of those states | Consent records, export, erasure | State-by-state assessment, notices, consent wording |
| Telehealth practice and licensing | Every state in which a patient is | Clinician approval by an officer before patients can book | Licence checks for each state, supervision and consent rules |
| Controlled substances (Ryan Haight Act, DEA) | Prescribing such medicines by telehealth | The platform is not connected to a prescribing network | DEA published a final rule on special telemedicine registrations on 2 December 2026; do not enable before the operator has checked it |
| FDA rules on device software and clinical decision support (guidance of January 2026) | Functions that inform a diagnosis or treatment | The assistant and symptom checker give general information and fixed guidance | Intended-use assessment for each function |
| ADA, Section 504 and Section 1557 | Health providers, especially with federal funds | WCAG 2.2 AA as the target, automated checks | HHS moved its web and app dates to 11 May 2027 (15 or more employees) and 10 May 2028 (fewer); language access; check decision tools for discrimination |
| TCPA and CAN-SPAM | Text messages and marketing email | Reminders and service messages, notification preferences | Consent records for texts, sender identity |
| Subscription and renewal rules (ROSCA, state law) | Paid memberships | Plans, cancellation, refund states | Clear terms before payment, easy cancellation |
| PCI DSS | Card payments | Card data goes to the payment provider and never through MediConnect servers | Self-assessment with the provider |
| COPPA | Children under 13 | No children's accounts are offered | Decide on guardians before allowing minors |

## European Union

| Rule | When it applies | What the platform contains | What the operator still needs |
|---|---|---|---|
| GDPR (EU) 2016/679, Articles 6 and 9 for health data | People in the EU | A separate EU region for accounts and records, consent proof, export, reviewed erasure | Controller and processor roles, lawful basis and health-data condition, records of processing, impact assessment, data protection officer, processor contracts |
| International transfers (GDPR chapter V) | Vendors or staff outside the EU | Health records of EU accounts stay in the EU stores; the list of vendors shows what leaves | Standard clauses or the EU-US Data Privacy Framework; the framework is valid but under appeal (case C-703/25 P; no judgment found at this review) |
| ePrivacy rules | Cookies and electronic messages | No tracking cookies on the public pages | Consent where a new cookie needs it |
| AI Act (EU) 2024/1689, changed by (EU) 2026/1744 | Assistant, symptom checker, picture description | The assistant says that it is software; human contact and emergency routes; content rules and tests | Transparency duties (Article 50) apply since 2 August 2026. High-risk duties apply from 2 December 2027 (Annex III) and 2 August 2028 (Annex I): classify each function before use with patients |
| Medical Devices Regulation (EU) 2017/745 | Software with a medical purpose | None of the functions is offered as a medical device | Decide the class; rule 11 can apply to triage and decision support |
| European Health Data Space (EU) 2025/327 | Electronic health record systems and data holders | FHIR R4 as the exchange format | In force since 26 March 2025; exchange of patient summaries and prescriptions from 26 March 2029, images, laboratory results and discharge reports from 26 March 2031 |
| Cyber Resilience Act (EU) 2024/2847 | Apps and software placed on the EU market | Private vulnerability reporting, dependency checks, signed or checksummed downloads | Reporting of exploited vulnerabilities since 11 September 2026; full duties from 11 December 2027. Assess whether the open-source exemption fits |
| NIS2 (EU) 2022/2555 | Medium and large health providers and some digital providers | Security documentation, incident procedure | National registration and reporting duties |
| European Accessibility Act (EU) 2019/882 | Consumer e-commerce services | WCAG 2.2 AA as the target | Applies since 28 June 2025: accessibility statement and conformity information |
| Consumer rights and payment rules | Paid plans | Test mode with strong customer authentication by the provider | Withdrawal right, clear prices, invoices |
| Patients' rights in cross-border care, national health law | Each member state | Clinician approval | Licences, prescription rules and language per country |

"Contains" means the function exists in the code. [Release status](RELEASE-STATUS.md) says what is live and how it was checked.

## Before the first real patient

1. Name the operator: legal entity, address, contact, representative and data protection officer where required.
2. Choose the countries and states, the patient ages and the services offered.
3. Classify every clinical and AI function (FDA, MDR, AI Act) in writing.
4. Finish the risk analysis and the [data protection impact assessment](../compliance/dpia.md).
5. Sign the agreements of the [vendor list](../compliance/baa-readiness.md); switch off every vendor without one.
6. Approve the [retention periods](../compliance/data-retention-policy.md) for each place and record type.
7. Publish reviewed terms, privacy notice, prices, complaint route and accessibility statement.
8. Appoint on-call staff and practise the [incident procedure](../compliance/incident-and-breach-response.md) and a [restore](../compliance/disaster-recovery.md).
9. Order an external penetration test and fix what it finds.
10. Let a clinician sign off the emergency texts, the symptom checker and the health articles.

Each step needs a name, a date and the evidence. A missing step keeps the function switched off.

## Notices to people

Notices name the responsible party, purposes, kinds of data, recipients, transfers, storage periods, rights and contact. Consent to marketing is separate from care. The platform never promises perfect security, universal legal compliance or clinical accuracy.

## Sources

Read for this review: [European Commission: AI Act](https://digital-strategy.ec.europa.eu/en/policies/regulatory-framework-ai) and [Article 50](https://digital-strategy.ec.europa.eu/en/faqs/transparency-obligations-under-article-50-ai-act) · [European Commission: European Health Data Space](https://health.ec.europa.eu/ehealth-digital-health-and-care/european-health-data-space-regulation-ehds_en) · [European Commission: Cyber Resilience Act reporting](https://digital-strategy.ec.europa.eu/en/policies/cra-reporting) · [Federal Register: HIPAA Privacy Rule, 2026-23429](https://www.federalregister.gov/d/2026-23429) · [Federal Register: DEA telemedicine, 2026-24421](https://www.federalregister.gov/d/2026-24421) · [Federal Register: HHS accessibility dates](https://www.federalregister.gov/documents/2026/05/11/2026-09266/extension-of-compliance-dates-for-nondiscrimination-on-the-basis-of-disability-accessibility-of-web) · [FDA: clinical decision support](https://www.fda.gov/regulatory-information/search-fda-guidance-documents/clinical-decision-support-software)

Standing references: [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng) · [Accessibility Act](https://eur-lex.europa.eu/eli/dir/2019/882/oj/eng) · [HHS: HIPAA and cloud computing](https://www.hhs.gov/hipaa/for-professionals/special-topics/health-information-technology/cloud-computing/index.html) · [FTC: Health Breach Notification Rule](https://www.ftc.gov/legal-library/browse/rules/health-breach-notification-rule) · [Washington: My Health My Data](https://www.atg.wa.gov/protecting-washingtonians-personal-health-data-and-privacy) · [California: CCPA](https://oag.ca.gov/privacy/ccpa)

Taken from search results and not read in full at the court or agency: the state of case C-703/25 P, the state-law references and the FTC page. The Security Rule entry rests on the Federal Register, which lists the [proposal of 6 January 2025](https://www.federalregister.gov/d/2024-30983) and no final rule. The certification dates are in [2026-21943](https://www.federalregister.gov/d/2026-21943).

Laws change. Check every date again at the source before a decision. Related: [privacy](PRIVACY-AND-DATA.md), [security](SECURITY-ARCHITECTURE.md), [AI rules](AI-GOVERNANCE.md).
