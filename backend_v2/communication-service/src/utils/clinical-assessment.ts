import { z } from 'zod';

export class AIUnavailableError extends Error {
    constructor() {
        super('AI_ASSESSMENT_UNAVAILABLE');
        this.name = 'AIUnavailableError';
    }
}

const assessment = z.object({
    risk: z.enum(['High', 'Medium', 'Low']),
    reason: z.string().trim().min(1),
});

/** What the symptom checker asks for: first whether this is an emergency at all, then the assessment. */
const symptomResult = z.union([
    z.object({ situation: z.enum(['emergency', 'self_harm', 'none']) }),
    assessment.extend({ situation: z.literal('symptoms').default('symptoms') }),
]);

function parseReply<T>(schema: z.ZodType<T>, text: string): T {
    try {
        // Accept JSON or a single JSON code fence, not arbitrary prose around JSON.
        const clean = text.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/, '$1').trim();
        return schema.parse(JSON.parse(clean));
    } catch {
        throw new AIUnavailableError();
    }
}
export const parseClinicalAssessment = (text: string) => parseReply(assessment, text);
export const parseSymptomResult = (text: string) => parseReply(symptomResult, text);
