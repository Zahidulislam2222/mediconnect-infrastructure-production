/**
 * MediConnect FHIR R4 Mapper & PII Scrubber
 * FHIR R4 serialization and heuristic redaction; regex matching is not HIPAA de-identification.
 * Last Updated: Feb 2026
 */

import { scrubPII } from './pii-scrubber';

/** The text scrubber lives in pii-scrubber.ts; re-exported for its existing callers. */
export { scrubPII };

/**
 * 1. Communication Resource (Chat/AI Messages)
 */
export const mapToFHIRCommunication = (
    senderId: string,
    senderRole: 'Patient' | 'Practitioner' | 'RelatedPerson' | 'Device',
    recipientId: string,
    recipientRole: 'Patient' | 'Practitioner' | 'RelatedPerson',
    text: string
) => {
    return {
        resourceType: "Communication",
        status: "completed",
        sent: new Date().toISOString(),
        sender: { reference: `${senderRole}/${senderId}` },
        recipient: [{ reference: `${recipientRole}/${recipientId}` }],
        payload: [{ contentString: scrubPII(text) }],
        category: [{
            coding: [{
                system: "http://terminology.hl7.org/CodeSystem/communication-category",
                code: "notification"
            }]
        }]
    };
};

/**
 * 2. DiagnosticReport: Symptom Analysis (Category: GE - General)
 */
export const mapToFHIRDiagnosticReport = (
    patientId: string,
    symptoms: string[],
    analysis: any,
    provider: string
) => {
    return {
        resourceType: "DiagnosticReport",
        status: "final",
        category: [{
            coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0074", code: "GE" }]
        }],
        code: {
            coding: [{ system: "http://loinc.org", code: "11450-4", display: "Problem list - Reported" }],
            text: "AI Symptom Analysis"
        },
        subject: { reference: `Patient/${patientId}` },
        effectiveDateTime: new Date().toISOString(),
        issued: new Date().toISOString(),
        performer: [{ display: provider }],
        conclusion: `${analysis.risk}: ${analysis.reason}`,
        contained: [{
            resourceType: "Observation",
            id: "reported-symptoms",
            status: "preliminary",
            code: { text: "Patient-reported symptoms" },
            subject: { reference: `Patient/${patientId}` },
            valueString: symptoms.join(", ")
        }],
        result: [{ reference: "#reported-symptoms" }]
    };
};

/**
 * 3. DiagnosticReport: Imaging (Category: IMG - Imaging)
 */
export const mapToFHIRImagingReport = (
    patientId: string,
    doctorId: string,
    analysis: string,
    provider: string,
    imageUrl?: string
) => {
    const report: any = {
        resourceType: "DiagnosticReport",
        status: "final",
        category: [{
            coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0074", code: "IMG", display: "Diagnostic Imaging" }]
        }],
        code: {
            coding: [{ system: "http://loinc.org", code: "18748-4", display: "Diagnostic imaging study" }],
            text: "AI-Assisted Image Analysis"
        },
        subject: { reference: `Patient/${patientId}` },
        resultsInterpreter: [{ reference: `Practitioner/${doctorId}` }],
        effectiveDateTime: new Date().toISOString(),
        issued: new Date().toISOString(),
        performer: [{ display: provider }],
        conclusion: scrubPII(analysis),
        conclusionCode: [{ coding: [{ system: "http://snomed.info/sct", code: "118247008", display: "Radiologic finding" }] }],
    };
    if (imageUrl) {
        report.media = [{ comment: "AI-analyzed medical image", link: { display: "Source image", reference: imageUrl } }];
    }
    return report;
};

/**
 * 4. RiskAssessment Resource (Predictive Analytics)
 */
export const mapToFHIRRiskAssessment = (
    patientId: string,
    doctorId: string,
    analysis: { riskScore: number, riskLevel: string, clinicalJustification: string },
    modelType: string
) => {
    return {
        resourceType: "RiskAssessment",
        status: "final",
        subject: { reference: `Patient/${patientId}` },
        performer: { reference: `Practitioner/${doctorId}` },
        occurrenceDateTime: new Date().toISOString(),
        basis: [{ display: `Clinical Vitals Input for ${modelType}` }],
        prediction: [{
            probabilityDecimal: analysis.riskScore / 100,
            qualitativeRisk: { text: analysis.riskLevel },
            rationale: analysis.clinicalJustification
        }]
    };
};

/**
 * Shared: Status Update Helper
 */
export const getFHIRStatusUpdate = (status: 'arrived' | 'fulfilled' | 'cancelled') => {
    return {
        status: status,
        lastUpdated: new Date().toISOString()
    };
};
