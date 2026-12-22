/**
 * Chatbot Routes
 * Every route needs a sign-in; without one the answer is 401. There is no public tier (T8-57): all visitors would share
 * one usage row, so one person could use up everyone's daily messages. Before opening a public tier, key visitors by a
 * verified session or hashed address first.
 */

import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.middleware';
import { sendMessage, getHistory, getUsage } from '../controllers/chatbot.controller';

const router = Router();

// Stated here so the rule does not depend on which router index.ts mounts first.
router.use(authMiddleware);

// Main chatbot endpoint
router.post('/message', sendMessage);

router.get('/history/:sessionId', getHistory);
router.get('/usage', getUsage);

export default router;
