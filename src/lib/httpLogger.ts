/**
 * httpLogger — the pino-http request-line middleware (HARDEN-03), extracted
 * from server.ts so the IP-logging rule can be verified offline.
 *
 * DB-free on purpose: type-only import of AuthRequest, no routes/db/socket.
 *
 * Privacy rule: the client IP is NOT on every request line. It is recorded only
 * for suspicious ANONYMOUS traffic (status 401/403/404/429) and for anonymous
 * non-2xx responses under /api/admin. Authenticated requests, and everything
 * else, carry no ip field. The privacy policy ("IP Address" bullet in section 2)
 * discloses this: recorded only for security and abuse prevention.
 */
import pinoHttp, { type Options as PinoHttpOptions } from 'pino-http';
import crypto from 'crypto';
import type { Logger } from 'pino';
import type { RequestHandler } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { getClientIp } from './clientIp';
import { getCachedRateLimitIdentity } from './rateLimit';

const SUSPICIOUS_STATUSES = new Set([401, 403, 404, 429]);

/**
 * Should this response's request line include the client IP?
 * Lowercase the path: Express routing is case-insensitive.
 */
export function shouldLogClientIp(input: {
  status: number | undefined;
  path: string | undefined;
  authenticated: boolean;
}): boolean {
  if (input.authenticated) return false;
  const status = input.status;
  if (typeof status !== 'number') return false;
  if (SUSPICIOUS_STATUSES.has(status)) return true;
  const path = (input.path ?? '').split('?')[0].toLowerCase();
  if (/^\/api\/admin(\/|$)/.test(path) && (status < 200 || status > 299)) return true;
  return false;
}

/**
 * One structured pino line per HTTP request with method, path, status,
 * duration_ms, userId (if authed), userAgent, appVersion, reqId (and ip only per
 * shouldLogClientIp). Reuses the root pino logger via a child to keep output
 * unified (D-21). genReqId honors upstream x-request-id if present; echoes the id
 * in the response header for support-ticket correlation (D-26). The success/error
 * object hooks read AuthUser.id from req.user — AuthUser has field `id`, NOT
 * `userId` (auth.ts:13).
 *
 * Why customSuccessObject / customErrorObject instead of customProps:
 * pino-http v11 invokes `customProps` TWICE per request — once at request
 * start (bound onto req.log as child bindings, when req.user is still
 * undefined) and once at response end (merged into the final log call, when
 * req.user is populated). The resulting JSON line carried duplicate keys
 * (reqId / userId / userAgent each appeared twice, with the first userId
 * always null and the second one the real id) — ~30% wasted bytes per line
 * and a footgun for naive greps like `"userId":null`. The *Object hooks
 * only fire at response time, so the top-level shape HARDEN-03 requires is
 * preserved without duplication. (The `reqId` field is still emitted by
 * pino-http itself via `genReqId`; we re-emit req.id here for the top-level key.)
 *
 * Why the raw req goes into the response-time object (quietResLogger): pino-http
 * binds `req` with logger.child({ req }) at request START, when status and
 * req.user are not known yet, so a req serializer cannot decide about the IP
 * there. With quietResLogger: true and the raw req returned from the *Object
 * hooks, the wrapped req serializer runs when the response finishes, reads
 * raw.res.statusCode / raw.user, and the line carries exactly one `req` key.
 */
function buildLogObject(req: AuthRequest, val: object): object {
  const ua = (req.headers['user-agent'] as string | undefined) ?? null;
  // iOS app UA shape: "TribeLifeApp/<build> CFNetwork/<x> Darwin/<y>".
  // Android/Expo UA does not include this prefix → appVersion stays null.
  const appVersion = ua?.match(/TribeLifeApp\/(\S+)/)?.[1] ?? null;
  const cached = getCachedRateLimitIdentity((req as { res?: { locals?: Record<string, unknown> } }).res);
  const userId =
    req.user?.id ?? (cached?.keyType === 'user' ? cached.userId : null) ?? null;
  return {
    ...val,
    req,
    reqId: req.id,
    userId,
    userAgent: ua,
    appVersion,
  };
}

export function createHttpLogger(baseLogger: Logger): RequestHandler {
  return pinoHttp({
    // Cast: pino-http's Options.logger type narrows to the default pino levels
    // ('info' | 'error' | 'warn' | ...), but our root logger is typed as
    // Logger<string>. The runtime behavior is identical (same pino instance,
    // same level set) — the cast only satisfies the TS type-checker.
    // Use the narrowing `PinoHttpOptions['logger']` rather than `as never` so
    // the type-checker still flags future shape mismatches on pino/pino-http
    // upgrades instead of silently succeeding (WR-05).
    logger: baseLogger as PinoHttpOptions['logger'],
    quietResLogger: true,
    genReqId: (req, res) => {
      const id = (req.headers['x-request-id'] as string) ?? crypto.randomUUID();
      res.setHeader('x-request-id', id);
      return id;
    },
    customSuccessObject: (req, _res, val) => buildLogObject(req as AuthRequest, val),
    customErrorObject: (req, _res, _err, val) => buildLogObject(req as AuthRequest, val),
    // HARDEN-03 literal field-name spec: rename pino-http's default response-time
    // key `responseTime` → `duration_ms`. This is REQUIRED (not optional / not
    // contingent on runtime inspection) — the HARDEN-03 spec fixes the field
    // name, and Task 3 strictly asserts `"duration_ms"` presence + `"responseTime"`
    // absence. Note: customAttributeKeys only renames TOP-LEVEL attribute names
    // on the log record (e.g. `responseTime` → `duration_ms`); it does NOT rename
    // the inner fields produced by `serializers.req` / `serializers.res` below.
    // The serializers emit the nested shape `{ req: { method, path[, ip] },
    // res: { status }, duration_ms }` — assertions that target top-level `path`,
    // `status`, `ip` would fail. Assertions against `req.path` / `res.status` /
    // `req.ip` (nested) will pass. Top-level userId / userAgent / appVersion
    // are added at log time via buildLogObject above.
    customAttributeKeys: {
      responseTime: 'duration_ms',
    },
    customLogLevel: (_req, res, err) =>
      err || res.statusCode >= 500 ? 'error'
      : res.statusCode >= 400 ? 'warn'
      : 'info',
    autoLogging: {
      ignore: (req) =>
        req.url === '/health' ||
        /\.(js|css|png|svg|ico|woff2?|jpg|jpeg|gif|webp)$/i.test(req.url ?? ''),
    },
    serializers: {
      req: (q) => {
        const out: { method: string; path: string | undefined; ip?: string } = {
          method: q.method,
          path: q.url,
        };
        // q.raw is the real IncomingMessage; at response time it carries
        // res.statusCode and (when requireAuth ran) req.user.
        const raw = q.raw as AuthRequest & { res?: { statusCode?: number; locals?: Record<string, unknown> } };
        const authenticated =
          Boolean(raw?.user) || getCachedRateLimitIdentity(raw?.res)?.keyType === 'user';
        if (shouldLogClientIp({ status: raw?.res?.statusCode, path: q.url, authenticated })) {
          out.ip = getClientIp(raw);
        }
        return out;
      },
      res: (res) => ({
        status: res.statusCode,
      }),
    },
  });
}
