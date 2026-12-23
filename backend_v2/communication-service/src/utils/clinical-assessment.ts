import { z } from 'zod';

export class AIUnavailableError extends Error {
    constructor() {
        super('AI_ASSESSMENT_UNAVAILABLE');
        this.name = 'AIUnavailableError';
    }
}

/** What the symptom checker's model may choose from; anything else it writes is refused or ignored. */
const symptomResult = z.object({ result: z.enum(['emergency', 'self_harm', 'doctor_today', 'doctor_soon', 'self_care', 'not_enough']) });
export type SymptomResult = z.infer<typeof symptomResult>['result'];

export function parseSymptomResult(text: string): SymptomResult {
    try {
        // Accept JSON or a single JSON code fence, not arbitrary prose around JSON.
        const clean = text.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/, '$1').trim();
        return symptomResult.parse(JSON.parse(clean)).result;
    } catch {
        throw new AIUnavailableError();
    }
}
