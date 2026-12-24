import { Response } from "express";
import { AIUnavailableError } from "./clinical-assessment";
import { UnsupportedImageError } from "./ai-provider";
import { assistantCopy, guessLanguage } from "./assistant-content";
import { DailyAllowanceUsed } from "../services/daily-allowance";

/**
 * Answers a failed AI request with the existing service contract: 503 { status: 'unavailable' } when no model answer
 * is available (caps, keys, provider outage, refusal), 429 when the person's daily allowance is used up, 400 for an image
 * the model cannot take. Returns false for any
 * other error so the caller keeps its own handling.
 */
export function sendAIFailure(res: Response, error: unknown): boolean {
    if (error instanceof UnsupportedImageError) {
        res.status(400).json({ success: false, code: 'UNSUPPORTED_IMAGE_FORMAT', error: 'Use a JPEG, PNG, GIF or WebP image.' });
        return true;
    }
    if (error instanceof DailyAllowanceUsed) {
        const transcript = res.req?.body?.transcript; // the only text of these tools that shows a language; the others get English
        res.status(429).json({ success: false, error: 'RATE_LIMIT_EXCEEDED', message: assistantCopy.tools.limit[guessLanguage(typeof transcript === 'string' ? transcript : '')] });
        return true;
    }
    if (error instanceof AIUnavailableError) {
        res.status(503).json({ success: false, status: 'unavailable', code: 'AI_ASSESSMENT_UNAVAILABLE' });
        return true;
    }
    return false;
}
