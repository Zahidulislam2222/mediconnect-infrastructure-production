# Imaging statement (DICOM)

Reviewed 2026-12-25. A description by the developers, not a certified conformance statement.

| Topic | Behaviour |
|---|---|
| Role | Receives files over HTTPS (upload and DICOMweb store), serves search, read, preview and delete of the signed-in person's own studies |
| Sending to an archive | As storage client (SCU); it asks for the image class and transfer syntax of the file itself. Off until an archive is set, and not tested with a partner |
| Data fields | Only the picture, its technical values and a few checked terms are kept; identifiers are replaced |
| Text inside the picture | Not removed. The answer says so (`burned_in_text_removed: false`) |
| De-identification profile | Follows the idea of PS3.15 Annex E; full conformance is not claimed |
| Transport | HTTPS |

See [health data standards](../../../docs/INTEROPERABILITY.md) and [API contracts](../../../docs/API-CONTRACTS.md).
