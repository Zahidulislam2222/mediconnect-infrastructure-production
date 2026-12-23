/**
 * Chatbot Routes
 * Every route needs a sign-in; without one the answer is 401. There is no public tier (T8-57): all visitors would share
 * one usage row, so one person could use up everyone's daily messages. Before opening a public tier, key visitors by a
 * verified session or hashed address first.
 */

import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.middleware';
import { requireAssistantAccess } from '../middleware/verification.middleware';
import { answerEmergencyFirst, sendMessage, getHistory, getUsage } from '../controllers/chatbot.controller';

const router = Router();

// Stated here so the rule does not depend on which router index.ts mounts first.
router.use(authMiddleware);

// Main chatbot endpoint
// The emergency check stands before the identity check: someone who has not uploaded a photo ID still gets the guidance.
router.post('/message', answerEmergencyFirst, requireAssistantAccess, sendMessage);

router.get('/history/:sessionId', requireAssistantAccess, getHistory);
router.get('/usage', requireAssistantAccess, getUsage);

export default router;
