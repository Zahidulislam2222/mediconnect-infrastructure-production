import { getApiBrowserPolicy } from '../../shared/api-browser-policy';
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import dotenv from "dotenv";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { GetParametersCommand } from "@aws-sdk/client-ssm";

import { communicationRoutes } from "./routes/communication.routes";
import { aiRoutes } from "./routes/ai.routes";
import { emergencyFirst } from './middleware/emergency.middleware';
import { createRateLimitStore } from '../../shared/rate-limit-store';
import { createSignInLimiter } from '../../shared/record-limiter';
import chatbotRoutes from "./routes/chatbot.routes";
import { authMiddleware } from './middleware/auth.middleware';
import { getRegionalSSMClient } from '../../shared/aws-config';
import { safeLog, safeError } from '../../shared/logger';

import { setting, getCancellationSettings, getCryptoStartupSettings } from '../../shared/settings';
import { assertDataKeysReadable } from '../../shared/kms-crypto';

dotenv.config();

export const app = express();
app.set('trust proxy', 1);

app.get('/health', (req, res) => res.status(200).json({ status: 'UP', type: 'liveness' }));
app.get('/ready', (req, res) => {
    if (isAppReady) {
        res.status(200).json({ status: 'READY', type: 'readiness', service: 'communication-service' });
    } else {
        res.status(503).json({ status: 'BOOTING', type: 'readiness', service: 'communication-service' });
    }
});

const PORT = process.env.PORT || 8084;
let isAppReady = false;

// --- 1. ENTERPRISE CORS CONFIGURATION ---
const browserPolicy = getApiBrowserPolicy();
const corsOptions = browserPolicy.cors;

// --- 2. SECURITY MIDDLEWARE ---
app.use(helmet(browserPolicy.helmet));

app.use(cors(corsOptions)); // 🟢 Apply strict options
app.options('*', cors(corsOptions));

// An emergency is answered before any limit, and every other answer of those two routes says where to turn (C1).
app.use(emergencyFirst);

// After CORS, so that a browser can read the refusal.
// ─── FIX #9: Redis-backed distributed rate limiting ──────────────────────
const TOO_MANY = "Too many requests. Please try again later.", LIMIT_WINDOW_MS = 15 * 60 * 1000;
// Per address, like the other services: a clinic or a family shares one, and every open chat asks for new messages.
const globalLimiter = rateLimit({
    windowMs: LIMIT_WINDOW_MS,
    max: 500,
    message: { error: TOO_MANY },
    store: createRateLimitStore('global:comm'),
});
app.use(globalLimiter);
// Per signed-in person. What costs money has its own daily limits.
app.use(createSignInLimiter('person:comm', TOO_MANY, LIMIT_WINDOW_MS, 200));

// ─── BODY LIMIT FIX ─────────────────────────────────────────────────────
// ORIGINAL: 50mb limit for base64 clinical images.
// RISK: DoS attack via massive JSON payloads consuming memory/bandwidth.
// FIX: Reduced to 10mb (covers ~7.5MB raw images after base64 encoding).
// Full DICOM files should use the dedicated DICOM service, not this endpoint.
// ─────────────────────────────────────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));

// 🟢 HIPAA AUDIT FIX: Secure Identity Logging
morgan.token('verified-user', (req: any) => {
    return req.user?.sub || req.user?.id ? `User:${req.user.sub || req.user.id}` : 'Unauthenticated';
});

app.use(morgan((tokens, req, res) => {
    return [
        `[AUDIT]`, tokens.method(req, res), tokens.url(req, res)?.split('?')[0],
        tokens.status(req, res), tokens['response-time'](req, res), 'ms',
        tokens['verified-user'](req, res), `IP:${req.ip}`
    ].join(' ');
}, { skip: (req) => req.url === '/health' || req.method === 'OPTIONS' }));

// ─── RATE LIMIT FIX: AI endpoint rate limiter ────────────────────────────
// ORIGINAL: /ai/* endpoints had no per-user rate limiting, only the global
// 100 req/15min limiter. AI calls are billed (Anthropic/OpenRouter; global daily cap in ai-provider.ts)
// and could be abused to burn API credits or cause provider throttling.
// FIX: 5 req/min per authenticated user on all /ai/* routes.
// ─────────────────────────────────────────────────────────────────────────
const aiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minute
    max: 5,
    keyGenerator: (req: any) => {
        // Key by authenticated user ID for fair per-user limiting
        if (req.user?.id || req.user?.sub) {
            return `ai:${req.user.id || req.user.sub}`;
        }
        return `ai:${ipKeyGenerator(req.ip)}`;
    },
    message: { error: "AI rate limit exceeded. Maximum 5 AI requests per minute." },
    standardHeaders: true,
    legacyHeaders: false,
    store: createRateLimitStore('comm:ai'),
});

// Auth runs first so aiLimiter can key by req.user.id (not just IP)
app.use("/ai", authMiddleware, aiLimiter, aiRoutes);

// Chatbot: signed-in users only (401 otherwise), limited per user and tier
app.use("/chatbot", chatbotRoutes);

// Chat and video: signed in and identity verified
app.use("/", communicationRoutes);

// --- 4. 100% COMPLIANT VAULT SYNC ---
async function loadSecrets() {
    const region = setting("AWS_REGION");
    const ssm = getRegionalSSMClient(region);

    try {
        safeLog(`Synchronizing Communication secrets with AWS Vault [${region}]...`);

        // 🟢 BATCH 1: Identity Only (This service doesn't need Stripe or DB Tables config)
        const cmd1 = new GetParametersCommand({
            Names:[
                '/mediconnect/prod/cognito/user_pool_id',
                '/mediconnect/prod/cognito/client_id_patient',
                '/mediconnect/prod/cognito/client_id_doctor',
                '/mediconnect/prod/cognito/user_pool_id_eu',
                '/mediconnect/prod/cognito/client_id_eu_patient',
                '/mediconnect/prod/cognito/client_id_eu_doctor'
            ],
            WithDecryption: true
        });

        const res1 = await ssm.send(cmd1);

        const allParams = res1.Parameters || [];

        if (allParams.length === 0) throw new Error("No secrets found in Parameter Store.");
        allParams.forEach((p: any) => {
            // 1. Identity US Mapping (Strict Matching)
            if (p.Name === '/mediconnect/prod/cognito/user_pool_id') process.env.COGNITO_USER_POOL_ID_US = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_patient') process.env.COGNITO_CLIENT_ID_US_PATIENT = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_doctor') process.env.COGNITO_CLIENT_ID_US_DOCTOR = p.Value;

            // 2. Identity EU Mapping
            if (p.Name === '/mediconnect/prod/cognito/user_pool_id_eu') process.env.COGNITO_USER_POOL_ID_EU = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_eu_patient') process.env.COGNITO_CLIENT_ID_EU_PATIENT = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_eu_doctor') process.env.COGNITO_CLIENT_ID_EU_DOCTOR = p.Value;
        });

        // 🟢 CRITICAL SAFETY BRIDGE (Aligns with aws.ts getters)
        process.env.COGNITO_USER_POOL_ID = process.env.COGNITO_USER_POOL_ID_US;
        process.env.COGNITO_CLIENT_ID = process.env.COGNITO_CLIENT_ID_US_PATIENT;

        safeLog("AWS Vault Sync Complete. All Communication Service keys mapped.");
    } catch (e: any) {
        safeError(`FATAL: Vault Sync Failed.`, e.message);
        process.exit(1);
    }
}

const startServer = async () => {
    try {
        await loadSecrets();
        getCryptoStartupSettings();
        getCancellationSettings();
        await assertDataKeysReadable(); // reads the key: a missing parameter or IAM Deny fails here, not per request
        app.listen(Number(PORT), '0.0.0.0', () => {
            isAppReady = true;
            safeLog(`Communication Service Production Ready on port ${PORT}`);
        });
    } catch (error: any) {
        safeError("CRITICAL: Failed to start Communication Service", { error: error?.message });
        process.exit(1);
    }
};

if (require.main === module) {
    void startServer();
}
