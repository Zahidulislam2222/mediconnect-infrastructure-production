/**
 * Request counts of the limiters of every service. They live in Redis, so all instances share them, and in this process while
 * Redis is not connected, slow or failing: a limit that cannot be counted centrally must neither hold up nor refuse a person,
 * and must not disappear either.
 */
import { MemoryStore, Options, Store } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { getRedisClient, isRedisConnected } from './redis';

/** Longest wait for one count. A fixed safety limit: it decides how long every request may be delayed by a slow Redis. */
const REDIS_WAIT_MS = 500;
/** The shared client stops reconnecting after a while; ask it again at most this often. */
const RECONNECT_EVERY_MS = 30_000;
let nextReconnect = 0;

function redisStore(prefix: string): RedisStore | undefined {
    const client = getRedisClient();
    // ioredis sendCommand adapter for rate-limit-redis
    return client ? new RedisStore({ sendCommand: (...args: string[]) => (client.call as any)(...args), prefix: `mediconnect:${prefix}:` }) : undefined;
}

function reconnectIfGivenUp(): void {
    const client = getRedisClient();
    if (client?.status !== 'end' || Date.now() < nextReconnect) return;
    nextReconnect = Date.now() + RECONNECT_EVERY_MS;
    client.connect().catch(() => { /* logged by the client; the next request after the pause asks again */ });
}

/**
 * Store for express-rate-limit; undefined when no Redis is configured (it then counts in memory by itself).
 * @param prefix - separates this limiter's keys in Redis, e.g. 'global:booking'
 */
export function createRateLimitStore(prefix: string): Store | undefined {
    const shared = redisStore(prefix);
    if (!shared) return undefined;
    // The store loads its scripts right away. Without this, that failing at start would end the process; it loads them again when used.
    for (const script of [shared.incrementScriptSha, shared.getScriptSha]) script.catch(() => {});
    const local = new MemoryStore();

    const withFallback = async <T>(inRedis: () => Promise<T>, inMemory: () => Promise<T>): Promise<T> => {
        if (!isRedisConnected()) { reconnectIfGivenUp(); return inMemory(); }
        let timer: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([inRedis(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Redis did not answer in time')), REDIS_WAIT_MS); })]);
        } catch {
            return inMemory();
        } finally {
            clearTimeout(timer);
        }
    };
    return {
        init: (options: Options) => { shared.init(options); local.init(options); },
        increment: key => withFallback(() => shared.increment(key), () => local.increment(key)),
        decrement: key => withFallback(() => shared.decrement(key), () => local.decrement(key)),
        resetKey: key => withFallback(() => shared.resetKey(key), () => local.resetKey(key)),
    };
}
