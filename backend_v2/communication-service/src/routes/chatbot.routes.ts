/**
 * Chatbot Routes
 * Every route needs a sign-in; without one the answer is 401. There is no public tier (T8-57): all visitors would share
 * one usage row, so one person could use up everyone's daily messages. Before opening a public tier, key visitors by a
 * verified session or hashed address first.
 */

import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.middleware';
import { chatLimiter } from '../middleware/chat-limiter';
import { requireAssistantAccess } from '../middleware/verification.middleware';
import { sendMessage, getHistory, getUsage } from '../controllers/chatbot.controller';

const router = Router();

// Stated here so the rule does not depend on which router index.ts mounts first.
router.use(authMiddleware);

// Main chatbot endpoint
// Someone who has not uploaded a photo ID still gets the emergency guidance: emergencyFirst (index.ts) answers before this.
router.post('/message', chatLimiter, requireAssistantAccess, sendMessage);

router.get('/history/:sessionId', requireAssistantAccess, getHistory);
router.get('/usage', requireAssistantAccess, getUsage);

export default router;
