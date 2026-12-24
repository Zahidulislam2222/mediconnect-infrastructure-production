# Roadmap

Reviewed 2026-12-25. Steps are ordered by what they protect: people first, then operation, then growth. A step is finished when its proof exists; there are no promised dates.

## Now: close the open points of the live platform

| Step | Finished when |
|---|---|
| Alerts reach a named person, probes from outside | A test alert is answered in 15 minutes; a month of probe data exists |
| Restore exercise for records, files and articles | Times are measured and below the [targets](RELIABILITY.md#disaster-recovery-objectives) |
| Content system upgrade on the server | The rehearsed steps ran, articles compared, two missing cover images replaced |
| Storage rules in the EU like in the US | Identity photos and old versions end by themselves in both regions |
| Doctor journeys and chat in the EU with two accounts | The same live check as in the US |
| Backend tests on every pull request | A failing test stops a merge |
| Payment journeys in the live system, test mode | Payment, refund and late answers checked |

## Next: ready for a first clinic

| Step | Finished when |
|---|---|
| Operator, lawyer, data protection officer, clinical lead | Names and decisions of [law and service activation](COMPLIANCE-AND-LAW.md#before-the-first-real-patient) are recorded |
| Vendor agreements | Signed, or the vendor is switched off |
| Outside penetration test | Serious findings fixed and tested again |
| Security steps: malware scan, change of the data key, write-once audit | Each has a test and a described procedure |
| Clinical sign-off | Emergency texts, symptom checker and articles approved by a clinician |
| Two warm copies in different zones | 99.9% held for a month, seen from outside |
| Signed Windows app, phone apps in the stores | Installed without warnings; tested on real phones and with a screen reader |
| Languages | English first; then German, French and Spanish, as in the emergency texts |

## Later: growth

| Stage | Simultaneous people | Needs |
|---|---|---|
| Regional base | 1,000 | Shared limits, background jobs for large reports, measured requests per copy |
| Growth | 10,000 | Even spread of busy keys, queues, content network |
| First full cell | 100,000 | Cell routing, loss of a zone without failure, 99.95% |
| Large scale | 1,000,000+ | Ten or more cells, four-hour test, approved cost plan |

The load, the design and the tests are in the [capacity plan](SCALABILITY.md), the cost factors in the [cost model](COST-AND-CAPACITY.md).

## Exchange with other systems

SMART on FHIR, more FHIR resources, European patient summary (exchange duty from 26 March 2029), laboratory and pharmacy networks, payer checks. Each connection follows the steps in [health data standards](INTEROPERABILITY.md#connecting-a-partner).

## What finished means

The wished behaviour is written down, tests and scans passed, the real journey was used, someone else reviewed it, the live version equals the reviewed one, and the documents say so. A document or a merged change alone finishes nothing.
