# Health data standards and exchange

Reviewed 2026-12-25. Which standards the code speaks, how far, and what is not connected. No partner system exchanges data with MediConnect today, and no conformance certificate exists.

| State | Meaning |
|---|---|
| Works | Runs in the service and has tests |
| Works, not connected | Runs, but no outside partner uses it |
| Example | Uses built-in values, for development only |
| Off | Answers "not implemented" or needs a setting that is not set |

| Standard or function | What it does here | State |
|---|---|---|
| FHIR R4 | Capability statement; a patient reads the own `Patient` resource; allergies, immunizations, care plans, vitals, laboratory data and imaging references are shaped as FHIR in the service answers | Works, limited: not a general FHIR server |
| FHIR export for a patient | The export from the settings page is a FHIR bundle | Works |
| FHIR bulk export | An administrator exports `Patient`, `AllergyIntolerance` and `Immunization` as NDJSON, for small data sets | Works, not connected |
| SMART on FHIR | App launch and permissions | Off (501) |
| CDS Hooks | Four services: patient view, medicine choice, order choice, order signature, with basic rules | Works, not connected |
| HL7 v2 in | ADT A01 and A03, ORM O01, ORU R01, SIU S12, RDE O11, RDS O13; each message is answered with an ACK | Works, not connected |
| HL7 v2 out | ORM O01 and ORU R01 as text in the answer | Not sent anywhere |
| C-CDA | Care document (CCD) as XML | Works, export only |
| DICOMweb | Store, search, read and delete the own studies; picture preview | Works |
| DICOM to an archive (C-STORE) | Sends the cleaned scan | Off until an archive is set |
| RxNorm, NDC, NPI | Search in the public US services | Works |
| SNOMED CT | Search in the public browser service | Works; a licence is needed for real use |
| ICD-11 | WHO service with its own access data, otherwise 32 built-in codes | Example until set up |
| LOINC | 26 built-in laboratory codes | Example |
| Prescriptions | Signed inside the platform, picked up with a code | Works inside; no prescribing network |
| Prior authorization | Request and decision inside the platform | Works inside; no payer |
| Insurance eligibility | Eight built-in plans | Example |
| Public health reports | Case and laboratory reports are written down | Not sent |
| CMS Blue Button | Reads a person's own Medicare data after permission | Code present, access not set up |

## Imaging

An upload is read as DICOM. Only the picture, its technical values and a short list of checked terms are kept, and the scan gets new numbers. Text inside the picture is not removed, so this is no complete anonymisation. Details are in the [imaging statement](../backend_v2/dicom-service/docs/CONFORMANCE.md).

## Connecting a partner

1. Written purpose, agreement, contact and data list.
2. Test environment of the partner with synthetic people.
3. Mapping of every field, code system and time zone, reviewed by a clinician.
4. Access for this partner only, limits, audit, way to switch it off.
5. Tests with wrong, late, repeated and reordered messages.
6. Conformance test of the standard, then a small first use.

Next in the plan: SMART on FHIR, a wider set of FHIR resources and the European patient summary; see the [roadmap](ROADMAP.md).
