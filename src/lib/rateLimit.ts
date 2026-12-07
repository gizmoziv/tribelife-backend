/**
 * rateLimit — shared express-rate-limit factory for every REST limiter.
 *
 * DB-free on purpose: it must NOT value-import middleware/auth (that pulls in
 * the DB pool), so it can be verified offline. JWT verification mirrors
 * requireAuth/optionalAuth exactly, minus the DB lookup.
 *
 * Key = `user:<id>` when the request carries a Bearer JWT that verifies against
 * JWT_SECRET (or req.user is already set), otherwise `ip:<real client IP>`
 * (see clientIp.ts — NOT req.ip, which on DO App Platform is the ingress).
 *
 * Store = Redis (rate-limit-redis) on a DEDICATED node-redis client when a
 * Redis URL is configured, so autoscaled instances share one count per key;
 * the in-memory store otherwise (local dev). Redis trouble NEVER blocks a
 * request: offline commands reject at once, every command times out after
 * 500 ms, and passOnStoreError lets the request through.
 */
import rateLimit, {
  type AugmentedRequest,
  type RateLimitInfo,
  type RateLimitRequestHandler,
} from 'express-rate-limit';
import { RedisStore, type RedisReply, type SendCommandFn } from 'rate-limit-redis';
import { createClient } from 'redis';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import logger from './logger';
import { getClientIp } from './clientIp';
import type { AuthRequest } from '../middleware/auth';

const log = logger.child({ module: 'rateLimit' });

export type RateLimitIdentity =
  | { keyType: 'user'; key: string; userId: number }
  | { keyType: 'ip'; key: string; ip: string };

const IDENTITY_LOCAL = 'rateLimitIdentity';

// ── JWT (same check as requireAuth / optionalAuth, no DB) ───────────────────

/**
 * Returns the userId from a valid `Authorization: Bearer <jwt>` header, else
 * null. A forged/expired token simply yields null (→ IP key); it grants no
 * access, requireAuth still authorizes downstream. Banned/deleted users still
 * key on their id.
 */
export function verifyBearerUserId(authorization: string | undefined): number | null {
  try {
    if (!authorization || !authorization.startsWith('Bearer ')) return null;
    const secret = process.env.JWT_SECRET;
    if (!secret) return null;
    const decoded = jwt.verify(authorization.slice(7), secret) as { userId?: unknown };
    if (typeof decoded.userId !== 'number' || !Number.isFinite(decoded.userId)) return null;
    return decoded.userId;
  } catch {
    return null;
  }
}

// ── Identity ────────────────────────────────────────────────────────────────

export function getCachedRateLimitIdentity(
  res: { locals?: Record<string, unknown> } | undefined,
): RateLimitIdentity | undefined {
  const v = res?.locals?.[IDENTITY_LOCAL];
  return v ? (v as RateLimitIdentity) : undefined;
}

/**
 * Who is this request, for limiting purposes? Tries, in order: req.user (set by
 * requireAuth), an identity cached earlier in this request, a verified Bearer
 * JWT, then the real client IP. Always caches the result on res.locals.
 */
export function resolveRateLimitIdentity(req: Request, res: Response): RateLimitIdentity {
  const authUserId = (req as AuthRequest).user?.id;
  let identity: RateLimitIdentity | undefined;
  if (typeof authUserId === 'number') {
    identity = { keyType: 'user', key: `user:${authUserId}`, userId: authUserId };
  } else {
    identity = getCachedRateLimitIdentity(res);
    if (!identity) {
      const bearerUserId = verifyBearerUserId(req.headers.authorization);
      if (bearerUserId !== null) {
        identity = { keyType: 'user', key: `user:${bearerUserId}`, userId: bearerUserId };
      } else {
        const ip = getClientIp(req);
        identity = { keyType: 'ip', key: `ip:${ip}`, ip };
      }
    }
  }
  if (res.locals) res.locals[IDENTITY_LOCAL] = identity;
  return identity;
}

// ── Logging helpers ─────────────────────────────────────────────────────────

/** Fields for the warn-level `rate_limited` event. Path is logged without its query. */
export function rateLimitedLogFields(
  limiter: string,
  identity: RateLimitIdentity,
  url: string,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    event: 'rate_limited',
    limiter,
    keyType: identity.keyType,
    path: url.split('?')[0],
  };
  if (identity.keyType === 'ip') fields.ip = identity.ip;
  else fields.userId = identity.userId;
  return fields;
}

/**
 * True only for the first rejected request in a window (used === limit + 1).
 * With Redis the count is an atomic INCR, so exactly one instance logs it per
 * window. The pino-http line still records every 429.
 */
export function isFirstRejection(info: { used: number; limit: number }): boolean {
  return info.used === info.limit + 1;
}

// ── Dedicated limiter Redis client ──────────────────────────────────────────

/**
 * Why a dedicated connection instead of reusing redisCache's client: that
 * client keeps the offline queue (commands would WAIT while it reconnects,
 * stalling requests) and it gives up after 10 retries. Limiting is optional
 * here, so this client rejects offline commands immediately and reconnects
 * forever. It must never terminate the process (unlike the socket adapter).
 */
type LimiterClient = ReturnType<typeof createClient>;

let limiterClient: LimiterClient | null = null;

function getLimiterRedisClient(): LimiterClient | null {
  if (limiterClient) return limiterClient;
  const url =
    process.env.NODE_ENV === 'production'
      ? process.env.REDIS_URL
      : process.env.REDIS_URL_DEV;
  if (!url) return null;

  const client = createClient({
    url,
    // App-level PING every 60 s keeps DO managed Redis from closing the idle
    // connection (~5 min idle timeout); same fix as redisCache.ts / socket adapter.
    pingInterval: 60_000,
    // Offline commands reject at once (ClientOfflineError) → fail open, no queue.
    disableOfflineQueue: true,
    socket: {
      keepAlive: 30_000,
      connectTimeout: 10_000,
      // Never returns an Error → reconnects forever, so limiting heals itself.
      reconnectStrategy: (retries: number) => Math.min(2 ** retries * 50, 5_000),
    },
  });

  // MUST be registered before connect(): an unlistened 'error' crashes the process.
  client.on('error', (err: Error) => {
    log.error({ err, event: 'rate_limit_redis_error' }, 'Rate-limit Redis client error');
  });
  client.on('ready', () => {
    log.info({ event: 'rate_limit_redis_ready' }, 'Rate-limit Redis ready');
  });
  client.on('reconnecting', () => {
    log.warn({ event: 'rate_limit_redis_reconnecting' }, 'Rate-limit Redis reconnecting');
  });
  client.on('end', () => {
    log.warn({ event: 'rate_limit_redis_end' }, 'Rate-limit Redis connection ended');
  });

  client.connect().catch((err: Error) => {
    log.error(
      { err, event: 'rate_limit_redis_connect_failed' },
      'Rate-limit Redis connect failed — limiting fails open until it reconnects',
    );
  });

  limiterClient = client;
  return client;
}

// ── Store ───────────────────────────────────────────────────────────────────

export const REDIS_COMMAND_TIMEOUT_MS = 500;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('rate-limit redis command timed out')),
      ms,
    );
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export function createRedisStore(prefix: string, sendCommand: SendCommandFn): RedisStore {
  const store = new RedisStore({ sendCommand, prefix });
  // rate-limit-redis 4.3.1 calls SCRIPT LOAD in its constructor without a
  // rejection handler. If Redis is not ready yet those promises reject
  // unhandled, and Node >= 15 would crash the process. The store self-heals on
  // the next increment (it reloads the script), so swallow the boot rejection.
  store.incrementScriptSha.catch(() => undefined);
  store.getScriptSha.catch(() => undefined);
  return store;
}

// ── Factory ─────────────────────────────────────────────────────────────────

export function createRateLimiter(opts: {
  name: string;
  windowMs: number;
  limit: number;
  message: string;
  /** Verification hook: replaces the real Redis sender. */
  redisSendCommand?: SendCommandFn;
}): RateLimitRequestHandler {
  const { name, windowMs, limit, message, redisSendCommand } = opts;
  const prefix = `tribelife:${process.env.NODE_ENV ?? 'development'}:rl:${name}:`;

  let baseSender: SendCommandFn | undefined = redisSendCommand;
  if (!baseSender) {
    const client = getLimiterRedisClient();
    if (client) {
      baseSender = (...args: string[]) =>
        client.sendCommand(args) as Promise<RedisReply>;
    }
  }

  const store = baseSender
    ? createRedisStore(prefix, (...args: string[]) =>
        withTimeout(baseSender!(...args), REDIS_COMMAND_TIMEOUT_MS),
      )
    : undefined; // undefined → express-rate-limit's per-instance memory store

  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    passOnStoreError: true,
    store,
    keyGenerator: (req, res) => resolveRateLimitIdentity(req, res).key,
    handler: (req, res, _next, options) => {
      const identity = resolveRateLimitIdentity(req, res);
      const info = (req as AugmentedRequest)[options.requestPropertyName] as
        | RateLimitInfo
        | undefined;
      if (info && isFirstRejection(info)) {
        log.warn(rateLimitedLogFields(name, identity, req.originalUrl), 'Rate limit exceeded');
      }
      res.status(429).json({ error: message });
    },
  });
}
