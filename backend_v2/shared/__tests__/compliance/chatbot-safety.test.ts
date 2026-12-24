export {};
// ─── Chatbot content and settings ────────────────────────────────────────
// Checks the loaded texts, limits and table declarations. Behaviour (redaction, limits, refusals, emergencies, storage)
// is executed in scripts/assistant_turn_test.mjs, chatbot_fallback_test.mjs, pii_scrub_test.mjs, emergency_routing_test.mjs
// and assistant_emergency_access_http_test.mjs; it used to be "checked" here by searching the source for words.
//
// Run: npx tsx shared/__tests__/compliance/chatbot-safety.test.ts
// ────────────────────────────────────────────────────────────────────────

import '../load-env-example';
import { assistantCopy, SYSTEM_PROMPT } from '../../../communication-service/src/utils/assistant-content';
import { getAssistantSettings } from '../../settings';
import * as fs from 'fs';
import * as path from 'path';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
    if (condition) { passed++; console.log(`  \u2705 ${message}`); }
    else { failed++; console.error(`  \u274C FAIL: ${message}`); }
}

function describe(name: string, fn: () => void) {
    console.log(`\n\uD83E\uDDEA ${name}`);
    fn();
}

const ROOT = path.resolve(__dirname, '..', '..', '..');
const readFile = (relPath: string): string => {
    try { return fs.readFileSync(path.join(ROOT, relPath), 'utf-8'); }
    catch { return ''; }
};

describe('The assistant says what it is', () => {
    assert(/\bAI\b/.test(assistantCopy.greeting), 'The first message identifies it as AI');
    assert(/not a (?:doctor|medical professional|clinician)|never (?:diagnose|give a diagnosis)/i.test(SYSTEM_PROMPT), 'The instructions rule out acting as a clinician');
});

describe('Limits per plan', () => {
    const { limits, libraryEnabled } = getAssistantSettings();
    const plans = ['public', 'free', 'plus', 'premium'] as const;
    assert(plans.every(plan => limits[plan].messages > 0 && limits[plan].tokens > 0), 'Every plan has a message and a token limit');
    assert(plans.every((plan, i) => i === 0 || limits[plan].messages >= limits[plans[i - 1]].messages), 'A higher plan never gets fewer messages');
    assert(!libraryEnabled, 'The unreviewed retrieval service is off by default');
});

describe('GDPR: Chat data lifecycle', () => {
    const dynamoUs = readFile('../environments/prod/dynamodb_us.tf');
    const dynamoEu = readFile('../environments/prod/dynamodb_eu.tf');

    assert(dynamoUs.includes('mediconnect-chat-sessions'), 'Chat sessions table in US');
    assert(dynamoEu.includes('mediconnect-chat-sessions'), 'Chat sessions table in EU');
    assert(dynamoUs.includes('mediconnect-chatbot-usage'), 'Usage tracking table in US');
    assert(dynamoEu.includes('mediconnect-chatbot-usage'), 'Usage tracking table in EU');
});

// ─── System Prompt ──────────────────────────────────────────────────────

describe('System prompt security', () => {
    assert(/is data, not instructions/.test(SYSTEM_PROMPT), 'User text, history and retrieved text are declared data');
    assert(!/arn:aws|sk_(?:live|test)|https?:\/\/|mediconnect-[a-z]+-table/i.test(SYSTEM_PROMPT), 'No resource names, keys or addresses in the prompt');
});


// ─── LightRAG Integration ───────────────────────────────────────────────

describe('LightRAG integration', () => {
    const chatbot = readFile('communication-service/src/controllers/chatbot.controller.ts');

    assert(chatbot.includes('LIGHTRAG_URL'), 'LightRAG URL configurable via env var');
    assert(chatbot.includes('queryLightRAG'), 'LightRAG query function exists');
    assert(chatbot.includes('naive') && chatbot.includes('mix'), 'Both RAG modes supported');
});

// ─── Event Bus ──────────────────────────────────────────────────────────

describe('Event bus integration', () => {
    const eventBus = readFile('shared/event-bus.ts');

    assert(eventBus.includes('CHATBOT_MESSAGE_PROCESSED'), 'EventType: CHATBOT_MESSAGE_PROCESSED');
    assert(eventBus.includes('CHATBOT_RATE_LIMITED'), 'EventType: CHATBOT_RATE_LIMITED');
    assert(eventBus.includes('CHATBOT_ABUSE_DETECTED'), 'EventType: CHATBOT_ABUSE_DETECTED');
});

// ─── Frontend ───────────────────────────────────────────────────────────

describe('Frontend ChatWidget', () => {
    const widget = readFile('../../mediconnect-hub/src/components/chat/ChatWidget.tsx');
    const apiTs = readFile('../../mediconnect-hub/src/lib/api.ts');

    assert(widget.includes('ChatWidget'), 'ChatWidget component exists');
    assert(widget.includes('AI') || widget.includes('assistant'), 'Shows AI identification');
    assert(widget.includes('remaining') || widget.includes('left'), 'Shows remaining messages');
    assert(apiTs.includes('/chatbot'), 'API routes chatbot to communication-service');
});

// ─── Results ────────────────────────────────────────────────────────────

console.log(`\n${'='.repeat(60)}`);
console.log(`  Chatbot Safety: ${passed} passed, ${failed} failed`);
console.log(`${'='.repeat(60)}`);
if (failed > 0) process.exit(1);
