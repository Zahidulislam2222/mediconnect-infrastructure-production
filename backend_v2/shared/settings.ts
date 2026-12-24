import { z } from "zod";

// These standardized process variables are consumed directly by the AWS SDK,
// including before application modules initialize; their examples live in .env.example.
export const SDK_ENVIRONMENT_NAMES = ["AWS_EC2_METADATA_DISABLED", "AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE"] as const;

const resourceNameSchema = z
    .string()
    .min(3)
    .max(255)
    .regex(/^[A-Za-z0-9_.-]+$/, "must be a valid cloud resource name");

export type TableEnvironmentVariable =
    | "TABLE_AUDIT"
    | "TABLE_PATIENTS"
    | "TABLE_TRANSACTIONS"
    | "TABLE_WEBHOOK_EVENTS"
    | "TABLE_PRESCRIPTIONS"
    | "TABLE_GRAPH"
    | "TABLE_DRUG_INTERACTIONS"
    | "TABLE_CHAT_HISTORY"
    | "TABLE_CHAT_CONNECTIONS"
    | "TABLE_CONSENT_LEDGER"
    | "TABLE_KNOWLEDGE_BASE"
    | "TABLE_DICOM_STUDIES"
    | "TABLE_HL7_MESSAGES"
    | "TABLE_EHR"
    | "TABLE_INVENTORY"
    | "TABLE_SUBSCRIPTIONS"
    | "TABLE_DOCTOR_PAYOUTS";

export function requiredEnv(name: string): string {
    const parsed = z.string().trim().min(1).safeParse(process.env[name]);
    if (!parsed.success) {
        throw new Error(`Missing required configuration: ${name}`);
    }
    return parsed.data;
}

// Business modules use this alias so environment reads have one validated owner.
export const setting = requiredEnv;

/** A setting whose absence turns a feature off (for example an index that does not exist yet). Empty means unset. */
export function optionalSetting(name: string): string | undefined {
    const value = process.env[name]?.trim();
    return value ? value : undefined;
}

const parameterPath = z.string().regex(/^\/[A-Za-z0-9_./-]+$/,"must be a Parameter Store path");

/** Field-encryption (and, for the doctor service, prescription-signing) settings. Checked at startup so a missing
 * value fails the deployment instead of the first request that touches PHI (fresh review, 2026-12-04). */
export function getCryptoStartupSettings(options: { signing?: boolean } = {}) {
    const names = ['PHI_DATA_KEY_PARAMETER',
        ...(options.signing ? ['PRESCRIPTION_SIGNING_KEY_PARAMETER', 'PRESCRIPTION_VERIFY_KEYS_PARAMETER'] : [])];
    return Object.fromEntries(names.map(name => {
        const parsed = parameterPath.safeParse(setting(name));
        if (!parsed.success) throw new Error(`Invalid deployment configuration: ${name}`);
        return [name, parsed.data];
    }));
}

export function getSensitiveOperationSettings() {
    return z.object({ maxAuthAgeSeconds: z.coerce.number().int().positive() })
        .parse({ maxAuthAgeSeconds: setting('SENSITIVE_OPERATION_AUTH_MAX_AGE_SECONDS') });
}

export function getMonitoringSettings() {
    return z.object({ maxSessionSeconds: z.coerce.number().int().positive().max(2147483),
        highHeartRateThreshold: z.coerce.number().finite().positive() })
        .parse({ maxSessionSeconds: setting('MONITORING_MAX_SESSION_SECONDS'),
            highHeartRateThreshold: setting('MONITORING_HIGH_HEART_RATE_THRESHOLD') });
}

const exactOrigin = z.string().transform((value, context) => {
    try {
        const url = new URL(value);
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        const protocolAllowed = url.protocol === 'https:' ||
            (loopback && url.protocol === 'http:') ||
            (url.hostname === 'localhost' && url.protocol === 'capacitor:');
        if (!protocolAllowed || url.username || url.password || url.search || url.hash ||
            !['', '/'].includes(url.pathname) || url.hostname.includes('*')) throw new Error('Invalid origin');
        return url.protocol === 'capacitor:' ? `${url.protocol}//${url.host}` : url.origin;
    } catch {
        context.addIssue({ code: 'custom', message: 'Expected an exact HTTPS or explicit local-client origin' });
        return z.NEVER;
    }
});

export function getApiBrowserSettings() {
    const origins = z.array(exactOrigin);
    const cspOrigins = z.array(exactOrigin.refine(value => value.startsWith('https:'), 'CSP origins must use HTTPS'));
    return {
        origins: origins.parse([
            ...setting('ALLOWED_ORIGINS').split(',').map(value => value.trim()).filter(Boolean),
            ...z.array(z.string()).parse(JSON.parse(setting('CORS_ADDITIONAL_ORIGINS_JSON'))),
        ]),
        credentials: z.enum(['true', 'false']).parse(setting('CORS_CREDENTIALS')) === 'true',
        methods: z.array(z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']))
            .nonempty().parse(setting('CORS_ALLOWED_METHODS').split(',').map(value => value.trim())),
        headers: z.array(z.string().regex(/^[A-Za-z0-9-]+$/)).nonempty()
            .parse(setting('CORS_ALLOWED_HEADERS').split(',').map(value => value.trim())),
        hstsMaxAge: z.coerce.number().int().positive().parse(setting('HTTP_HSTS_MAX_AGE_SECONDS')),
        connectOrigins: cspOrigins.parse(JSON.parse(setting('HTTP_CSP_CONNECT_ORIGINS_JSON'))),
        scriptOrigins: cspOrigins.parse(JSON.parse(setting('HTTP_CSP_SCRIPT_ORIGINS_JSON'))),
        imageOrigins: cspOrigins.parse(JSON.parse(setting('HTTP_CSP_IMAGE_ORIGINS_JSON'))),
    };
}

/** A cancellation claim older than this belongs to a request that died; another cancellation may take it over. */
export function getCancellationSettings() {
    return z.object({ claimTtlSeconds: z.coerce.number().int().positive() })
        .parse({ claimTtlSeconds: setting('CANCELLATION_CLAIM_TTL_SECONDS') });
}

/** Refund-list pages read before a cancellation refund goes to manual review; only the refund path needs it. */
export function getCancellationRefundSettings() {
    return z.object({ refundMaxPages: z.coerce.number().int().positive() })
        .parse({ refundMaxPages: setting('CANCELLATION_REFUND_MAX_PAGES') });
}

/** Provider settings and bounded durable delivery recovery have one environment owner. */
export function getWebhookSettings() {
    return z.object({
        claimTtlSeconds: z.coerce.number().int().positive(),
        retentionSeconds: z.coerce.number().int().positive(),
        parameterPath: z.string().startsWith('/'),
        webhookParameterPath: z.string().startsWith('/'),
    }).refine(value => value.retentionSeconds > value.claimTtlSeconds,
        'Webhook retention must exceed the processing lease').parse({
        claimTtlSeconds: setting('WEBHOOK_CLAIM_TTL_SECONDS'),
        retentionSeconds: setting('WEBHOOK_EVENT_RETENTION_SECONDS'),
        parameterPath: setting('BILLING_STRIPE_PARAMETER_PATH'),
        webhookParameterPath: setting('WEBHOOK_STRIPE_PARAMETER_PATH'),
    });
}

/**
 * Protocol invariant (T8-37): the Stripe API version every handler is written for - the version the pinned SDK
 * (stripe@14) types describe. Invoice/subscription shapes change from 2025-03-31, so another configured version, or a
 * webhook endpoint sending another version, would be misread; both are refused instead.
 */
export const STRIPE_HANDLER_API_VERSION = '2023-10-16';

export function getStripeSettings() {
    return z.object({
        apiVersion: z.literal(STRIPE_HANDLER_API_VERSION, {
            error: `STRIPE_API_VERSION must be ${STRIPE_HANDLER_API_VERSION} (the version the handlers are written for)`,
        }),
        host: z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/),
        timeoutMs: z.coerce.number().int().positive(),
        maxNetworkRetries: z.coerce.number().int().nonnegative(),
    }).parse({
        apiVersion: setting('STRIPE_API_VERSION'), host: setting('STRIPE_API_HOST'),
        timeoutMs: setting('STRIPE_REQUEST_TIMEOUT_MS'), maxNetworkRetries: setting('STRIPE_MAX_NETWORK_RETRIES'),
    });
}

export function getSubscriptionProviderSettings() {
    return z.object({ parameterPath, plusPricePath: parameterPath, premiumPricePath: parameterPath }).parse({
        parameterPath: setting('SUBSCRIPTION_STRIPE_PARAMETER_PATH'),
        plusPricePath: setting('SUBSCRIPTION_PLUS_PRICE_PARAMETER_PATH'),
        premiumPricePath: setting('SUBSCRIPTION_PREMIUM_PRICE_PARAMETER_PATH'),
    });
}

/**
 * The Stripe Customer Portal for subscriptions (T3-9). The account's default portal configuration is shared with other
 * apps, so the portal is offered only with an explicit MediConnect configuration (its id is read from this Parameter
 * Store path); without one the portal is unavailable instead of falling back to the default. The return URL is the
 * website's subscription page.
 */
export function getSubscriptionPortalSettings(): { configurationPath: string | undefined; returnUrl: string } {
    const configured = optionalSetting('SUBSCRIPTION_PORTAL_CONFIGURATION_PARAMETER_PATH');
    return {
        configurationPath: configured === undefined ? undefined : parameterPath.parse(configured),
        returnUrl: `${exactOrigin.parse(setting('FRONTEND_URL'))}/subscription`,
    };
}

/**
 * Subscriptions run against Stripe TEST mode only (owner, 2026-12-12). A live secret key is refused unless this is
 * explicitly set to true; unset means false.
 */
export function getStripeLiveModeAllowed(): boolean {
    return z.enum(['true', 'false']).default('false').parse(optionalSetting('STRIPE_LIVE_MODE_ALLOWED')) === 'true';
}

/** Per-account limits per minute (T8-85), counted after sign-in, so accounts behind one address (a clinic, a hospital
 * network) are limited independently: transactional booking requests in general, new bookings (each one authorises a
 * card) and payment attempts. The limits stack; the strictest wins. */
export function getBookingRateLimitSettings() {
    const limit = z.coerce.number().int().positive().max(10000);
    return z.object({ perMinute: limit, createPerMinute: limit, paymentPerMinute: limit }).parse({
        perMinute: setting('BOOKING_RATE_LIMIT_PER_MINUTE'),
        createPerMinute: setting('BOOKING_CREATE_RATE_LIMIT_PER_MINUTE'),
        paymentPerMinute: setting('BOOKING_PAYMENT_RATE_LIMIT_PER_MINUTE'),
    });
}

/** Settings an approved erasure needs at the payment provider: missing ones stop the start, not the erasure. */
export function getErasureStartupSettings() {
    return {
        subscriptionsTable: requiredResourceName('TABLE_SUBSCRIPTIONS'),
        subscriptionKeyPath: setting('SUBSCRIPTION_STRIPE_PARAMETER_PATH'),
        billingKeyPath: setting('BILLING_STRIPE_PARAMETER_PATH'),
    };
}

export const BOOKING_STARTUP_ENV_NAMES = ['TABLE_PATIENTS', 'TABLE_TRANSACTIONS', 'TABLE_SUBSCRIPTIONS',
        'CANCELLATION_CLAIM_TTL_SECONDS', 'CANCELLATION_REFUND_MAX_PAGES', 'TABLE_WEBHOOK_EVENTS',
        'WEBHOOK_CLAIM_TTL_SECONDS', 'WEBHOOK_EVENT_RETENTION_SECONDS', 'BILLING_STRIPE_PARAMETER_PATH',
        'WEBHOOK_STRIPE_PARAMETER_PATH', 'STRIPE_API_VERSION', 'STRIPE_API_HOST',
        'STRIPE_REQUEST_TIMEOUT_MS', 'STRIPE_MAX_NETWORK_RETRIES', 'BOOKING_RATE_LIMIT_PER_MINUTE',
        'BOOKING_CREATE_RATE_LIMIT_PER_MINUTE', 'BOOKING_PAYMENT_RATE_LIMIT_PER_MINUTE',
        'SUBSCRIPTION_STRIPE_PARAMETER_PATH', 'SUBSCRIPTION_PLUS_PRICE_PARAMETER_PATH',
        'SUBSCRIPTION_PREMIUM_PRICE_PARAMETER_PATH', 'SUBSCRIPTION_PORTAL_CONFIGURATION_PARAMETER_PATH',
        'FRONTEND_URL'] as const;

/** Validate booking resources and cancellation bounds after secret bootstrap, before listening. */
export function getBookingStartupSettings() {
    for (const name of BOOKING_STARTUP_ENV_NAMES) {
        const value = process.env[name];
        if (value !== undefined && (value !== value.trim() || /__[A-Z0-9_]+__/.test(value))) {
            throw new Error(`Invalid deployment configuration: ${name}`);
        }
    }
    return {
        patientsTable: requiredResourceName('TABLE_PATIENTS'),
        transactionsTable: requiredResourceName('TABLE_TRANSACTIONS'),
        // Without it every booking would silently charge the full price (the discount lookup never blocks a booking).
        subscriptionsTable: requiredResourceName('TABLE_SUBSCRIPTIONS'),
        ...getCancellationSettings(),
        ...getCancellationRefundSettings(),
        webhookTable: requiredResourceName('TABLE_WEBHOOK_EVENTS'),
        webhook: getWebhookSettings(),
        stripe: getStripeSettings(),
        rateLimit: getBookingRateLimitSettings(),
        subscriptions: {
            ...getSubscriptionProviderSettings(),
            // Required at startup; a request-time absence still makes the portal unavailable, never the default.
            portalConfigurationPath: parameterPath.parse(setting('SUBSCRIPTION_PORTAL_CONFIGURATION_PARAMETER_PATH')),
            portalReturnUrl: getSubscriptionPortalSettings().returnUrl,
            liveModeAllowed: getStripeLiveModeAllowed(),
        },
    };
}

export function getVitalsSettings() {
    return z.object({ historyLimit: z.coerce.number().int().positive() })
        .parse({ historyLimit: setting('VITALS_HISTORY_LIMIT') });
}

export function getSocketTicketSettings() {
    return z.object({ lifetimeSeconds: z.coerce.number().int().positive().max(300) })
        .parse({ lifetimeSeconds: setting('WS_TICKET_LIFETIME_SECONDS') });
}

/** Where messages are pushed to the open pages of a region. Unset: messages are stored only, and pages ask for them. */
export const chatPushEndpoint = (region: 'US' | 'EU'): string | undefined => optionalSetting(`AWS_WS_GATEWAY_ENDPOINT_${region}`);

export function getPrivacySettings() {
    return z.object({
        maxPages: z.coerce.number().int().positive(),
        batchAttempts: z.coerce.number().int().positive().max(10),
        retryDelayMs: z.coerce.number().int().nonnegative(),
        leaseSeconds: z.coerce.number().int().positive(),
        uploadSettleSeconds: z.coerce.number().int().nonnegative(),
        policyVersion: z.string().min(1),
        executionEnabled: z.enum(['true', 'false']).transform(value => value === 'true'),
        usRegion: z.string().min(1), euRegion: z.string().min(1),
    }).parse({
        maxPages: setting('PRIVACY_MAX_PAGES'), batchAttempts: setting('PRIVACY_BATCH_ATTEMPTS'),
        retryDelayMs: setting('PRIVACY_RETRY_DELAY_MS'), leaseSeconds: setting('PRIVACY_LEASE_SECONDS'),
        uploadSettleSeconds: setting('PRIVACY_UPLOAD_SETTLE_SECONDS'),
        policyVersion: setting('PRIVACY_POLICY_VERSION'), executionEnabled: setting('PRIVACY_EXECUTION_ENABLED'),
        usRegion: setting('PRIVACY_US_REGION'), euRegion: setting('PRIVACY_EU_REGION'),
    });
}

/** Limits on the patient's own privacy requests (patient-service middleware/self-service-privacy.ts). */
export function getSelfServicePrivacySettings() {
    return z.object({ exportLimitPerHour: z.coerce.number().int().positive().max(100) })
        .parse({ exportLimitPerHour: setting('PRIVACY_EXPORT_LIMIT_PER_HOUR') });
}

const bigQueryIdentifier = z.string().regex(/^[A-Za-z0-9_]+$/);
const analyticsEndpoint = z.string().url().refine(value => {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
}, 'Analytics endpoint must use HTTPS without credentials, query or fragment');

/** Settings for analytics load jobs (shared/analytics-sink.ts). Only the dataset of the table being written is required,
 * so a service that never writes IoT rows needs no IoT settings (fresh review, 2026-12-04). */
export function getAnalyticsSinkSettings(region: 'US' | 'EU', kind: 'analytics' | 'ai' | 'iot') {
    const dataset = { analytics: `PRIVACY_BQ_ANALYTICS_${region}`, ai: `PRIVACY_BQ_AI_${region}`, iot: `PRIVACY_BQ_IOT_${region}` }[kind];
    return z.object({
        endpoint: analyticsEndpoint, location: z.string().min(1), datasetId: bigQueryIdentifier,
        iotTable: bigQueryIdentifier.optional(), batchWindowMs: z.coerce.number().int().min(1000).optional(),
        maxPolls: z.coerce.number().int().positive(), pollDelayMs: z.coerce.number().int().nonnegative(),
        timeoutMs: z.coerce.number().int().positive(),
    }).parse({
        endpoint: setting('PRIVACY_BQ_ENDPOINT'), location: setting(`PRIVACY_BQ_LOCATION_${region}`), datasetId: setting(dataset),
        iotTable: kind === 'iot' ? setting('IOT_ANALYTICS_TABLE') : undefined,
        batchWindowMs: kind === 'iot' ? setting('IOT_ANALYTICS_BATCH_WINDOW_MS') : undefined,
        maxPolls: setting('PRIVACY_BQ_MAX_POLLS'), pollDelayMs: setting('PRIVACY_BQ_POLL_DELAY_MS'), timeoutMs: setting('PRIVACY_BQ_TIMEOUT_MS'),
    });
}

export function getPrivacyAnalyticsSettings(region: 'US' | 'EU') {
    const identifier = bigQueryIdentifier;
    return z.object({
        endpoint: analyticsEndpoint, location: z.string().min(1),
        analyticsDataset: identifier, aiDataset: identifier, iotDataset: identifier, iotTable: identifier,
        maxPolls: z.coerce.number().int().positive(), pollDelayMs: z.coerce.number().int().nonnegative(),
        timeoutMs: z.coerce.number().int().positive(),
    }).parse({
        endpoint: setting('PRIVACY_BQ_ENDPOINT'), location: setting(`PRIVACY_BQ_LOCATION_${region}`),
        analyticsDataset: setting(`PRIVACY_BQ_ANALYTICS_${region}`), aiDataset: setting(`PRIVACY_BQ_AI_${region}`),
        iotDataset: setting(`PRIVACY_BQ_IOT_${region}`), iotTable: setting('IOT_ANALYTICS_TABLE'), maxPolls: setting('PRIVACY_BQ_MAX_POLLS'),
        pollDelayMs: setting('PRIVACY_BQ_POLL_DELAY_MS'), timeoutMs: setting('PRIVACY_BQ_TIMEOUT_MS'),
    });
}

export function getBillingSettings() {
    return z.object({
        parameterPath: z.string().startsWith('/'),
        currency: z.string().regex(/^[a-z]{3}$/),
        minorUnitScale: z.coerce.number().int().positive(),
    }).parse({
        parameterPath: setting('BILLING_STRIPE_PARAMETER_PATH'),
        currency: setting('BILLING_CURRENCY'),
        minorUnitScale: setting('BILLING_MINOR_UNIT_SCALE'),
    });
}

export function requiredPositiveInteger(name: string): number {
    const parsed = z.coerce.number().int().positive().safeParse(requiredEnv(name));
    if (!parsed.success) {
        throw new Error(`Invalid positive integer configuration: ${name}`);
    }
    return parsed.data;
}

/**
 * EHR uploads (T8-50): the largest file a presigned upload may carry and the content types it may declare.
 * EHR_UPLOAD_MAX_BYTES is a positive integer; EHR_UPLOAD_CONTENT_TYPES is a comma-separated list of MIME types.
 */
export function getEhrUploadSettings(): { maxBytes: number; contentTypes: ReadonlySet<string> } {
    const contentTypes = new Set(requiredEnv('EHR_UPLOAD_CONTENT_TYPES').split(',').map(type => type.trim().toLowerCase()).filter(Boolean));
    if (contentTypes.size === 0 || [...contentTypes].some(type => !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type))) {
        throw new Error('Invalid content type list configuration: EHR_UPLOAD_CONTENT_TYPES');
    }
    return { maxBytes: requiredPositiveInteger('EHR_UPLOAD_MAX_BYTES'), contentTypes };
}

export interface AssistantSettings {
    enabled: boolean;
    /** Messages and tokens per UTC day by plan; "public" (the strictest) and "free" always exist. */
    limits: Record<string, { messages: number; tokens: number }>;
    /** Model calls without an answer one person may cause per UTC day; after that their allowance is used up. */
    maxUnansweredCalls: number;
    messageMaxLength: number;
    historyMessages: number;
    /** Longest earlier message put into a prompt. */
    historyItemMaxLength: number;
    knowledgeMaxEntries: number;
    /** The optional retrieval service. Off by default: turn it on only after its content was reviewed and holds nothing but approved health texts. */
    libraryEnabled: boolean;
    libraryMaxLength: number;
    retrievalTimeoutMs: number;
    cacheTtlSeconds: number;
    sessionTtlDays: number;
    usageTtlDays: number;
}

/** AI assistant switch, limits and timeouts, read on use. Any missing or invalid value throws (the assistant fails closed). */
export function getAssistantSettings(): AssistantSettings {
    const enabled = requiredEnv('ASSISTANT_ENABLED');
    if (enabled !== 'true' && enabled !== 'false') throw new Error('Invalid configuration: ASSISTANT_ENABLED');
    const library = requiredEnv('ASSISTANT_LIBRARY_ENABLED');
    if (library !== 'true' && library !== 'false') throw new Error('Invalid configuration: ASSISTANT_LIBRARY_ENABLED');
    const limits: AssistantSettings['limits'] = {};
    for (const entry of requiredEnv('ASSISTANT_PLAN_LIMITS').split(';')) {
        const match = /^\s*([a-z]+):([1-9]\d{0,5}):([1-9]\d{0,8})\s*$/.exec(entry);
        if (!match || limits[match[1]]) throw new Error('Invalid configuration: ASSISTANT_PLAN_LIMITS');
        limits[match[1]] = { messages: Number(match[2]), tokens: Number(match[3]) };
    }
    if (!limits.public || !limits.free) throw new Error('Invalid configuration: ASSISTANT_PLAN_LIMITS');
    // The whole service shares AI_DAILY_CALL_CAP, and an answer takes two calls (answer and validation): one person may use a share of it.
    const share = requiredUnitInterval('ASSISTANT_MAX_DAILY_SHARE');
    if (share === 0) throw new Error('Invalid configuration: ASSISTANT_MAX_DAILY_SHARE');
    const mostCalls = requiredPositiveInteger('AI_DAILY_CALL_CAP') * share, mostMessages = Math.max(1, Math.floor(mostCalls / 2));
    for (const limit of Object.values(limits)) limit.messages = Math.min(limit.messages, mostMessages);
    return {
        enabled: enabled === 'true', limits, maxUnansweredCalls: Math.max(1, Math.floor(mostCalls)),
        messageMaxLength: requiredPositiveInteger('ASSISTANT_MESSAGE_MAX_LENGTH'),
        historyMessages: requiredPositiveInteger('ASSISTANT_HISTORY_MESSAGES'),
        historyItemMaxLength: requiredPositiveInteger('ASSISTANT_HISTORY_ITEM_MAX_LENGTH'),
        knowledgeMaxEntries: requiredPositiveInteger('ASSISTANT_KNOWLEDGE_MAX_ENTRIES'),
        libraryEnabled: library === 'true',
        libraryMaxLength: requiredPositiveInteger('ASSISTANT_LIBRARY_MAX_LENGTH'),
        retrievalTimeoutMs: requiredPositiveInteger('ASSISTANT_RETRIEVAL_TIMEOUT_MS'),
        cacheTtlSeconds: requiredPositiveInteger('ASSISTANT_CACHE_TTL_SECONDS'),
        sessionTtlDays: requiredPositiveInteger('ASSISTANT_SESSION_TTL_DAYS'),
        usageTtlDays: requiredPositiveInteger('ASSISTANT_USAGE_TTL_DAYS'),
    };
}

export function requiredUnitInterval(name: string): number {
    const parsed = z.coerce.number().min(0).max(1).safeParse(requiredEnv(name));
    if (!parsed.success) {
        throw new Error(`Invalid 0..1 configuration: ${name}`);
    }
    return parsed.data;
}

export function requiredResourceName(name: TableEnvironmentVariable): string {
    const parsed = resourceNameSchema.safeParse(process.env[name]);
    if (!parsed.success) {
        throw new Error(`Missing or invalid required configuration: ${name}`);
    }
    return parsed.data;
}

export const TABLE_NAMES = {
    get drugInteractions(): string {
        return requiredResourceName("TABLE_DRUG_INTERACTIONS");
    },
    get chatHistory(): string {
        return requiredResourceName("TABLE_CHAT_HISTORY");
    },
    get chatConnections(): string {
        return requiredResourceName("TABLE_CHAT_CONNECTIONS");
    },
    get consentLedger(): string {
        return requiredResourceName("TABLE_CONSENT_LEDGER");
    },
    get knowledgeBase(): string {
        return requiredResourceName("TABLE_KNOWLEDGE_BASE");
    },
    get dicomStudies(): string {
        return requiredResourceName("TABLE_DICOM_STUDIES");
    },
    get hl7Messages(): string {
        return requiredResourceName("TABLE_HL7_MESSAGES");
    },
    get ehr(): string {
        return requiredResourceName("TABLE_EHR");
    },
    get inventory(): string {
        return requiredResourceName("TABLE_INVENTORY");
    },
} as const;

/** The bucket of a region: the EU one is the configured name with "-eu", unless the setting already names it. */
export const regionalBucket = (name: string, region: string): string =>
    region.toUpperCase() === 'EU' && !name.endsWith('-eu') ? `${name}-eu` : name;
