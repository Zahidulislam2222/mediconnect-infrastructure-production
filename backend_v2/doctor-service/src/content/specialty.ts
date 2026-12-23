/** Used when a doctor registers without a specialty. The code is the SNOMED CT concept for general practice. */
export const DEFAULT_SPECIALTY = { name: 'General Practice', snomedCode: '394814009' } as const;

/** FHIR specialty: coded only for the default; what a doctor typed is text, not a SNOMED code. */
export const specialtyConcept = (specialization?: string | null) => {
    const name = specialization?.trim() || DEFAULT_SPECIALTY.name;
    return name === DEFAULT_SPECIALTY.name
        ? { coding: [{ system: 'http://snomed.info/sct', code: DEFAULT_SPECIALTY.snomedCode, display: name }], text: name }
        : { text: name };
};
