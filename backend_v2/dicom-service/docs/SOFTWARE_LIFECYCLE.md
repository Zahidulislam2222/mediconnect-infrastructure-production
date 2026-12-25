# Imaging service: lifecycle and risks

Reviewed 2026-12-25. The developers' own view, with IEC 62304 and ISO 14971 as a guide. No regulator or notified body has reviewed it, and the safety class is a decision of the operator's qualified reviewer: the preview of a scan must not be used for a diagnosis.

| Risk | Measure | Still open |
|---|---|---|
| A broken or huge file stops the service | Size limit, memory limit of the container, errors without details | Load test |
| Personal data in a scan leaves the service | Fields outside the checked list are dropped before storage | Text inside the picture |
| A person opens another person's scan | Search and read are limited to the own studies, tests for refusals | Outside test |
| A scan is assigned to the wrong person | Upload goes to the signed-in patient only | Rules for uploads by staff |
| Wrong use for diagnosis | Notice with every description | Intended-use assessment |

Change process: written criteria, tests, scans, review by someone who did not write the change, release with a way back. See [operations](../../../docs/OPERATIONS.md).
