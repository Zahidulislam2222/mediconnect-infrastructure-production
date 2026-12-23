import winston from 'winston';
import { setting } from './settings';

/** The lengths are bounded: without them the search is quadratic and one long word takes a tenth of a second. */
const EMAIL = /([a-zA-Z0-9_\-.+]{1,64})@([a-zA-Z0-9_\-.]{1,190})\.([a-zA-Z]{2,24})/g;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;
const PHONE = /(?:(?:\+|00)[1-9]\d{0,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{3,4}[\s.-]?\d{3,4}\b/g;
const BEARER = /\b(Bearer|Basic)\s{1,4}[\w.~+/=-]+/gi;
const PROVIDER_KEY = /\b(sk|rk|pk|whsec|AKIA|ASIA)(_[A-Za-z0-9_]{6,}|[A-Z0-9]{16})\b/g;
/** An id on its own; the phone pattern would break it and it names no person. */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SECRET_KEY = /password|passwd|token|secret|authorization|cookie|api[-_]?key|private[-_]?key|signature/i;
const IMAGE_KEY = /image|base64|^avatar$/i;
/** What is kept of an error. SDK errors also carry the request, its headers and the provider's raw answer. */
const ERROR_FIELDS = ['name', 'code', 'type', 'status', 'statusCode', 'message', 'stack'];
/** Bounds on one log line, so an error that points to itself or to a socket cannot exhaust the process. */
const LIMITS = { depth: 5, entries: 50, text: 4000 };

const scrub = (text: string): string => UUID.test(text) ? text : text.slice(0, LIMITS.text)
    .replace(EMAIL, (_match, user, domain, ending) => `${user.charAt(0)}***@${domain}.${ending}`)
    .replace(SSN, '***-**-****')
    .replace(BEARER, '$1 [REDACTED_SECURITY]')
    .replace(PROVIDER_KEY, '[REDACTED_SECURITY]')
    .replace(PHONE, '***-***-****');

/** A copy that is safe to write: no contact data, secrets or images, and bounded in size. */
function safeValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
    if (typeof value === 'string') return scrub(value);
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function' || typeof value === 'symbol') return undefined;
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[BINARY_LENGTH_${value.byteLength}]`;
    if (seen.has(value)) return '[REPEATED]';
    if (depth >= LIMITS.depth) return '[TRUNCATED]';
    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, LIMITS.entries).map(entry => safeValue(entry, depth + 1, seen));
    const names = value instanceof Error ? ERROR_FIELDS.filter(name => name in value) : Object.keys(value).slice(0, LIMITS.entries);
    return Object.fromEntries(names.map(name => [name, safeField(name, value, depth, seen)]));
}

function safeField(name: string, owner: object, depth: number, seen: WeakSet<object>): unknown {
    const value = (owner as Record<string, unknown>)[name];
    // A number under such a name is a count (inputTokens), except a password.
    if (SECRET_KEY.test(name) && value != null && (typeof value !== 'number' || /passw/i.test(name))) return '[REDACTED_SECURITY]';
    if (IMAGE_KEY.test(name) && typeof value === 'string' && value.length > 100) return `[BASE64_TRUNCATED_LENGTH_${value.length}]`;
    return safeValue(value, depth + 1, seen);
}

/**
 * Winston copies the fields of the first detail object onto the line itself and keeps the originals beside it; both are
 * cleaned. Until 2026-12-23 only the originals were, so the printed line held the unmasked fields.
 */
const maskPII = winston.format((info: any) => {
    const details = info[Symbol.for('splat')];
    const fromError = Array.isArray(details) && details[0] instanceof Error;
    const seen = new WeakSet<object>();
    let kept = 0;
    for (const name of Object.keys(info)) {
        if (name === 'level' || name === 'timestamp') continue;
        if (fromError && !ERROR_FIELDS.includes(name) || name !== 'message' && ++kept > LIMITS.entries) delete info[name];
        else info[name] = safeField(name, info, 0, seen);
    }
    if (Array.isArray(details)) info[Symbol.for('splat')] = details.map(detail => safeValue(detail));
    return info;
});

export const logger = winston.createLogger({
    level: setting("LOG_LEVEL"),
    format: winston.format.combine(
        winston.format.timestamp(),
        maskPII(), // Run masking BEFORE JSON formatting
        winston.format.json()
    ),
    transports: [
        new winston.transports.Console({
            format: winston.format.combine(
                winston.format.colorize(),
                winston.format.simple()
            )
        })
    ]
});

/** Create a named logger instance with PII masking. */
export const createLogger = (serviceName: string) => {
    return {
        log: (message: string, ...meta: any[]) => logger.info(`[${serviceName}] ${message}`, ...meta),
        error: (message: string, ...meta: any[]) => logger.error(`[${serviceName}] ${message}`, ...meta),
        info: (message: string, ...meta: any[]) => logger.info(`[${serviceName}] ${message}`, ...meta),
        warn: (message: string, ...meta: any[]) => logger.warn(`[${serviceName}] ${message}`, ...meta),
    };
};

export const safeLog = (message: string, ...meta: any[]) => {
    logger.info(message, ...meta);
};

export const safeError = (message: string, ...meta: any[]) => {
    logger.error(message, ...meta);
};
