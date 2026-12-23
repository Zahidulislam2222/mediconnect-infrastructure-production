import { getApiBrowserPolicy } from '../../shared/api-browser-policy';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import dotenv from 'dotenv';
import rateLimit from 'express-rate-limit';
import { GetParametersCommand } from "@aws-sdk/client-ssm";

import bookingRoutes from './routes/booking.routes';
import subscriptionRoutes from './routes/subscription.routes';
import { createBookingLimiter, createPaymentLimiter, createTransactionalLimiter } from './middleware/rate-limits';
import { handleStripeWebhook } from './controllers/webhook.controller';
import { authMiddleware } from './middleware/auth.middleware';
import { getRegionalSSMClient } from '../../shared/aws-config'; // 🟢 REGIONAL FACTORY
import { createRateLimitStore } from '../../shared/rate-limit-store'; // 🟢 FIX #9: Redis distributed rate limiting
import { safeLog, safeError } from '../../shared/logger';

import { getBookingStartupSettings, getCryptoStartupSettings, setting } from '../../shared/settings';
import { assertDataKeysReadable } from '../../shared/kms-crypto';

dotenv.config();

export const app = express();
app.set('trust proxy', 1); 

app.get('/health', (req, res) => res.status(200).json({ status: 'UP', type: 'liveness' }));
app.get('/ready', (req, res) => {
    if (isAppReady) {
        res.status(200).json({ status: 'READY', type: 'readiness', service: 'booking-service' });
    } else {
        res.status(503).json({ status: 'BOOTING', type: 'readiness', service: 'booking-service' });
    }
});

// ─── FIX #9: All rate limiters now use Redis store when available ─────────
// This ensures rate limits are enforced across all ECS tasks / K8s pods,
// preventing per-instance counter bypass during horizontal scaling.
// Falls back to in-memory store if REDIS_URL is not configured.
// ─────────────────────────────────────────────────────────────────────────
const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 500,
    message: { error: "System Busy: Please try again later." },
    store: createRateLimitStore('global:booking'),
});
app.use(globalLimiter);

// T8-85: transactional and payment limits key on the signed-in account, so authMiddleware runs before them (it
// verifies each token once; the routes' own authMiddleware then passes straight through).
const transactionalLimiter = createTransactionalLimiter(createRateLimitStore('booking:txn'));
const bookingLimiter = createBookingLimiter(createRateLimitStore('booking:create'));
const paymentLimiter = createPaymentLimiter(createRateLimitStore('booking:pay'));

const PORT = process.env.PORT || 8083;
let isAppReady = false;

// --- 1. ENTERPRISE CORS CONFIGURATION ---
const browserPolicy = getApiBrowserPolicy();
const corsOptions = browserPolicy.cors;

// --- 2. SECURITY MIDDLEWARE ---
app.use(helmet(browserPolicy.helmet));

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// 🟢 STRIPE WEBHOOK: Must remain raw before express.json
app.post('/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);

app.use(express.json({ limit: '2mb' }));

// 🟢 HIPAA AUDIT FIX: Secure Identity Logging (Extracts from JWT, not headers)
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

for (const path of ['/appointments', '/billing', '/prior-auth', '/eligibility', '/subscriptions/cancel', '/subscriptions/portal']) {
    app.use(path, authMiddleware, transactionalLimiter);
}
// A new booking authorises a card: its own lower limit stacks with the transactional one. Other /appointments requests
// (lists, check-in, cancellation) keep only the general limit.
app.post('/appointments', authMiddleware, bookingLimiter);
// Card-testing protection on every payment attempt; stacks with the transactional limiter, the stricter wins.
for (const path of ['/billing/pay', '/subscriptions/create', '/subscriptions/upgrade']) {
    app.use(path, authMiddleware, paymentLimiter);
}

// T3-9: status is read on every page, so it has only the global limiter.
app.use('/subscriptions', subscriptionRoutes);
app.use('/', bookingRoutes);

// --- 4. 100% COMPLIANT VAULT SYNC ---
async function loadSecrets() {
    const region = setting("AWS_REGION");
    const ssm = getRegionalSSMClient(region);
    try {
        safeLog('Synchronizing Booking secrets with AWS Vault...');
        const cmd1 = new GetParametersCommand({
            Names: [
                '/mediconnect/prod/cognito/user_pool_id', '/mediconnect/prod/cognito/client_id_patient', '/mediconnect/prod/cognito/client_id_doctor',
                '/mediconnect/prod/cognito/user_pool_id_eu', '/mediconnect/prod/cognito/client_id_eu_patient', '/mediconnect/prod/cognito/client_id_eu_doctor'
            ],
            WithDecryption: true
        });
        const cmd2 = new GetParametersCommand({
            Names:[
                '/mediconnect/prod/db/patient_table', '/mediconnect/prod/db/doctor_table',
                '/mediconnect/stripe/keys', '/mediconnect/stripe/webhook_secret',
                // 🟢 ADDED MISSING GOOGLE SECRETS
                '/mediconnect/prod/google/client_id',   
                '/mediconnect/prod/google/client_secret'
            ],
            WithDecryption: true
        });
        const [res1, res2] = await Promise.all([ssm.send(cmd1), ssm.send(cmd2)]);
        const allParams = [...(res1.Parameters || []), ...(res2.Parameters ||[])];

        allParams.forEach(p => {
            // Identity US
            if (p.Name === '/mediconnect/prod/cognito/user_pool_id') process.env.COGNITO_USER_POOL_ID_US = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_patient') process.env.COGNITO_CLIENT_ID_US_PATIENT = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_doctor') process.env.COGNITO_CLIENT_ID_US_DOCTOR = p.Value;
            // Identity EU
            if (p.Name === '/mediconnect/prod/cognito/user_pool_id_eu') process.env.COGNITO_USER_POOL_ID_EU = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_eu_patient') process.env.COGNITO_CLIENT_ID_EU_PATIENT = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_eu_doctor') process.env.COGNITO_CLIENT_ID_EU_DOCTOR = p.Value;
            
            if (p.Name === '/mediconnect/prod/db/patient_table') process.env.TABLE_PATIENTS = p.Value;
            if (p.Name === '/mediconnect/prod/db/doctor_table') process.env.TABLE_DOCTORS = p.Value;
            
            // Stripe
            if (p.Name === '/mediconnect/stripe/keys') process.env.STRIPE_SECRET_KEY = p.Value;
            if (p.Name === '/mediconnect/stripe/webhook_secret') process.env.STRIPE_WEBHOOK_SECRET = p.Value;

            // 🟢 GOOGLE MAPPINGS
            if (p.Name === '/mediconnect/prod/google/client_id') process.env.GOOGLE_CLIENT_ID = p.Value;
            if (p.Name === '/mediconnect/prod/google/client_secret') process.env.GOOGLE_CLIENT_SECRET = p.Value;
        });
        // Safety Fallbacks
        process.env.COGNITO_USER_POOL_ID = process.env.COGNITO_USER_POOL_ID_US;
        process.env.COGNITO_CLIENT_ID = process.env.COGNITO_CLIENT_ID_US_PATIENT;
        safeLog('Booking Vault Complete.');
    } catch (e: any) {
        safeError('FATAL: Parameter Store could not be read', { error: e?.name });
        process.exit(1);
    }
}

/** Settings whose absence would otherwise surface only mid-request (a 500 on check-in, or refunds silently queued). */
export function validateStartupSettings(): void {
    getBookingStartupSettings();
    getCryptoStartupSettings();
}

export async function initializeBookingSettings(): Promise<void> {
    await loadSecrets();
    validateStartupSettings();
}

const startServer = async () => {
    try {
        await initializeBookingSettings();
        await assertDataKeysReadable(); // reads the key: a missing parameter or IAM Deny fails here, not per request
        app.listen(Number(PORT), '0.0.0.0', () => {
            isAppReady = true;
            safeLog(`Booking Service Production Ready on port ${PORT}`);
        });
    } catch (error) {
        safeError('FATAL: Failed to start Booking Service', { error: (error as Error)?.message });
        process.exit(1);
    }
};

if (require.main === module) {
    void startServer();
}
