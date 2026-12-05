import { getApiBrowserPolicy } from '../../shared/api-browser-policy';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import dotenv from 'dotenv';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createRateLimitStore } from '../../shared/rate-limit-store'; // 🟢 FIX #9: Redis distributed rate limiting

import { GetParametersCommand } from "@aws-sdk/client-ssm";
import { safeLog, safeError } from '../../shared/logger';
import { getRegionalSSMClient } from '../../shared/aws-config';

import { setting, getCryptoStartupSettings, requiredPositiveInteger } from '../../shared/settings';
import { assertDataKeysReadable } from '../../shared/kms-crypto';
import { assertSigningKeysReadable } from '../../shared/prescription-signing';

dotenv.config();

export const app = express();
app.set('trust proxy', 1);

// 🟢 1. HEALTH CHECKS (NO LIMITER)
app.get('/health', (req, res) => res.status(200).json({ status: 'UP', type: 'liveness' }));
app.get('/ready', (req, res) => {
    if (isAppReady) {
        res.status(200).json({ status: 'READY', type: 'readiness', service: 'doctor-service' });
    } else {
        res.status(503).json({ status: 'BOOTING', type: 'readiness', service: 'doctor-service' });
    }
});

// 🟢 2. DDoS Protection
// ─── FIX #9: Redis-backed distributed rate limiting ──────────────────────
const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 500,
    message: { error: "System Busy: Please try again later." },
    store: createRateLimitStore('global:doctor'),
});
app.use(globalLimiter);

const directoryLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 20,
    keyGenerator: (req: any, res: any) => {
        if (req.user?.sub) {
            return req.user.sub;
        }

        return ipKeyGenerator(req.ip);
    },
    message: { error: "Security Alert: High-frequency directory scraping detected." },
    standardHeaders: true,
    legacyHeaders: false,
    store: createRateLimitStore('doctor:directory'),
});

const PORT = process.env.PORT || 8082;
let isAppReady = false;

// --- 1. ENTERPRISE CORS CONFIGURATION ---
const browserPolicy = getApiBrowserPolicy();
const corsOptions = browserPolicy.cors;

// --- 2. SECURITY MIDDLEWARE ---
app.use(helmet(browserPolicy.helmet));

app.use(cors(corsOptions)); 
app.options('*', cors(corsOptions));

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

morgan.token('verified-user', (req: any) => {
    return req.user?.sub ? `User:${req.user.sub}` : 'Unauthenticated';
});

app.use(morgan((tokens, req, res) => {
    return [
        `[AUDIT]`, tokens.method(req, res), tokens.url(req, res),
        tokens.status(req, res), tokens['response-time'](req, res), 'ms',
        tokens['verified-user'](req, res), `IP:${req.ip}`
    ].join(' ');
}, { skip: (req) => req.method === 'OPTIONS' }));

// --- 4. SECRETS LOADER ---
async function loadSecrets() {
    const region = setting("AWS_REGION");
    const ssm = getRegionalSSMClient(region);
    try {
        safeLog(`Synchronizing Doctor secrets with AWS Vault...`);
        const cmd1 = new GetParametersCommand({
            Names: [
                '/mediconnect/prod/cognito/user_pool_id', '/mediconnect/prod/cognito/client_id_doctor', '/mediconnect/prod/cognito/client_id_patient',
                '/mediconnect/prod/cognito/user_pool_id_eu', '/mediconnect/prod/cognito/client_id_eu_doctor', '/mediconnect/prod/cognito/client_id_eu_patient'
            ],
            WithDecryption: true
        });
        const cmd2 = new GetParametersCommand({
            Names:[
                '/mediconnect/prod/db/doctor_table',
                '/mediconnect/prod/s3/doctor_identity_bucket',
                '/mediconnect/prod/sns/topic_arn_us', 
                '/mediconnect/prod/sns/topic_arn_eu',  
                '/mediconnect/prod/google/client_id',   
                '/mediconnect/prod/google/client_secret'   
            ],
            WithDecryption: true
        });
        const [res1, res2] = await Promise.all([ssm.send(cmd1), ssm.send(cmd2)]);
        const allParams = [...(res1.Parameters || []), ...(res2.Parameters || [])];

        allParams.forEach(p => {
            if (p.Name === '/mediconnect/prod/cognito/user_pool_id') process.env.COGNITO_USER_POOL_ID_US = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_doctor') process.env.COGNITO_CLIENT_ID_US_DOCTOR = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_patient') process.env.COGNITO_CLIENT_ID_US_PATIENT = p.Value;

            if (p.Name === '/mediconnect/prod/cognito/user_pool_id_eu') process.env.COGNITO_USER_POOL_ID_EU = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_eu_doctor') process.env.COGNITO_CLIENT_ID_EU_DOCTOR = p.Value;
            if (p.Name === '/mediconnect/prod/cognito/client_id_eu_patient') process.env.COGNITO_CLIENT_ID_EU_PATIENT = p.Value;
            
            if (p.Name === '/mediconnect/prod/db/doctor_table') process.env.DYNAMO_TABLE = p.Value;
            if (p.Name === '/mediconnect/prod/s3/doctor_identity_bucket') process.env.BUCKET_NAME = p.Value;

            if (p.Name === '/mediconnect/prod/sns/topic_arn_us') process.env.SNS_TOPIC_ARN_US = p.Value;
            if (p.Name === '/mediconnect/prod/sns/topic_arn_eu') process.env.SNS_TOPIC_ARN_EU = p.Value;
            if (p.Name === '/mediconnect/prod/google/client_id') process.env.GOOGLE_CLIENT_ID = p.Value;
            if (p.Name === '/mediconnect/prod/google/client_secret') process.env.GOOGLE_CLIENT_SECRET = p.Value;
        });
        process.env.COGNITO_USER_POOL_ID = process.env.COGNITO_USER_POOL_ID_US;
        process.env.COGNITO_CLIENT_ID = process.env.COGNITO_CLIENT_ID_US_DOCTOR;
        safeLog("Doctor Vault Complete.");
    } catch (e: any) { process.exit(1); }
}

const startServer = async () => {
    try {
        // 🟢 1. WAIT for AWS to inject the real database names into process.env
        await loadSecrets(); 

        const { default: doctorRoutes } = await import('./routes/doctor.routes');
        const { default: clinicalRoutes } = await import('./modules/clinical/clinical.routes');

        // 🟢 3. Attach the routes to Express
        app.use('/doctors', directoryLimiter);
        // ─── Gap #5 FIX: Rate limit Tier 3 clinical endpoints ─────────────
        app.use('/referrals', directoryLimiter);
        app.use('/med-reconciliation', directoryLimiter);
        app.use('/', doctorRoutes);
        app.use('/', clinicalRoutes);

        // 4. Handle 404s
        app.use('*', (req, res) => {
            res.status(404).json({ 
                error: "Route Not Found", 
                message: `Cannot ${req.method} ${req.originalUrl}` 
            });
        });

        // 5. Start listening once encryption and signing settings are present
        getCryptoStartupSettings({ signing: true });
        // Read on use by account erasure; checked here so a deployment without it fails at startup, not at erasure.
        requiredPositiveInteger('DOCTOR_ERASURE_STALE_MINUTES');
        await Promise.all([assertDataKeysReadable(), assertSigningKeysReadable()]); // reads the keys, not only their names
        app.listen(Number(PORT), '0.0.0.0', () => {
            isAppReady = true;
            safeLog(`🚀 Doctor Service Production Ready on port ${PORT} `);
        });
    } catch (error: any) {
        safeError('❌ FATAL: Application failed to start', { error: error?.message });
        process.exit(1); 
    }
};

if (require.main === module) {
    void startServer();
}
// git push
