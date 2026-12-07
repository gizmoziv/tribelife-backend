import 'dotenv/config';
import 'express-async-errors';
import path from 'path';
import express from 'express';
import logger from './lib/logger';

const log = logger.child({ module: 'server' });
import { createServer } from 'http';
import cors from 'cors';
import helmet from 'helmet';
import { createRateLimiter } from './lib/rateLimit';
import { createHttpLogger } from './lib/httpLogger';
import errorHandler from './middleware/errorHandler';

import authRouter from './routes/auth';
import chatRouter from './routes/chat';
import chatsRouter from './routes/chats';
import beaconsRouter from './routes/beacons';
import notificationsRouter from './routes/notifications';
import usersRouter from './routes/users';
import supportRouter from './routes/support';
import unsubscribeRouter from './routes/unsubscribe';
import revenuecatRouter from './routes/revenuecat';
import moderationRouter from './routes/moderation';
import adminRouter from './routes/admin';
import uploadRouter from './routes/upload';
import avatarsRouter from './routes/avatars';
import globeRouter from './routes/globe';
import newsRouter from './routes/news';
import tribeRouter from './routes/tribe';
import reactionsRouter from './routes/reactions';
import referralsRouter from './routes/referrals';
import accessRequestsRouter from './routes/accessRequests';
import groupsRouter from './routes/groups';
import pinsRouter from './routes/pins';
import jobsRouter from './routes/jobs';
import marketplaceRouter from './routes/marketplace';
import linkPreviewRouter from './routes/linkPreview';
import introRouter from './routes/intro';
import orgsRouter from './routes/orgs';
import orgsPublicRouter from './routes/orgsPublic';
import versionRouter from './routes/version';
import wellKnownRouter from './routes/wellKnown';
import deepLinkFallbackRouter from './routes/deepLinkFallback';
import { startBeaconMatcherCron } from './jobs/beaconMatcher';
import { startNewsIngesterCron } from './jobs/newsIngester';
import { startNewsPushRetentionCron } from './jobs/newsPushRetention';
import { startJobsScraperCron } from './jobs/jobsScraper';
import { startAtsFeedsCron } from './jobs/atsFeeds';
import { startEsekSyncCron } from './jobs/esekSync';
import { startAliasReaperCron } from './jobs/aliasReaper';
import { startShabbatSummaryCron } from './jobs/shabbatSummary';
import { startCandleReminderCron } from './jobs/candleReminder';
import { createSocketServer } from './socket';
import { pool } from './db';
import { registerShutdownSignals } from './lib/shutdown';
import { setIO } from './lib/socketRegistry';
import { moderationEnforced } from './lib/moderationEnforcement';

const app = express();
const httpServer = createServer(app);

// ── Middleware ─────────────────────────────────────────────────────────────
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://www.googletagmanager.com"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      imgSrc: ["'self'", "data:", "https:"],
      fontSrc: ["'self'", "data:", "https://fonts.gstatic.com"],
      connectSrc: ["'self'", "ws:", "wss:", "https://www.google-analytics.com", "https://analytics.google.com", "https://region1.google-analytics.com"],
    },
  },
}));

const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',').map(o => o.trim());
if (!allowedOrigins || allowedOrigins.length === 0) {
  if (process.env.NODE_ENV === 'production') {
    log.fatal('ALLOWED_ORIGINS not set in production');
    process.exit(1);
  }
  log.warn('ALLOWED_ORIGINS not set -- allowing all origins (dev mode)');
}
app.use(cors({
  origin: allowedOrigins && allowedOrigins.length > 0
    ? (origin, callback) => {
        if (!origin) return callback(null, true); // Allow mobile/native (no Origin header)
        if (allowedOrigins.includes(origin)) return callback(null, true);
        // Disallowed origin is a client problem (403), not a server fault (500).
        // Tagging statusCode keeps bot/scanner probes out of the 5xx error surface.
        const e = new Error(`CORS: origin ${origin} not allowed`) as Error & {
          statusCode?: number;
          expose?: boolean;
        };
        e.statusCode = 403;
        e.expose = true;
        callback(e);
      }
    : true,
  credentials: true,
}));
app.use(express.json({ limit: '100kb' }));

// ── HTTP request logging (HARDEN-03) ─────────────────────────────────────
// One structured pino line per request (see src/lib/httpLogger.ts for the shape
// and the privacy rule: the client IP is logged only for suspicious anonymous
// traffic). Mounted before the /api limiter so 429s are logged too.
app.use(createHttpLogger(logger.child({ module: 'http' })));

// Global /api limiter: 120 req / 60 s keyed on the verified user id, else the
// real client IP. The client IP comes from src/lib/clientIp.ts (do-connecting-ip,
// per DigitalOcean docs), NOT from req.ip — on App Platform req.ip is DO's
// ingress address. Counts live in Redis when configured (shared across
// instances) and fail open. 'trust proxy' above is kept only for
// req.protocol / req.hostname (e.g. the www redirect).
app.use('/api', createRateLimiter({
  name: 'global',
  windowMs: 60_000,
  limit: 120,
  message: 'Too many requests, please try again later.',
}));

// ── REST Routes ────────────────────────────────────────────────────────────
app.use('/api/version', versionRouter);
app.use('/api/auth', authRouter);
app.use('/api/chat', chatRouter);
app.use('/api/chats', chatsRouter);
app.use('/api/orgs', orgsPublicRouter); // public reads first (RESEARCH.md Pitfall #1)
app.use('/api/orgs', orgsRouter);
app.use('/api/beacons', beaconsRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/users', usersRouter);
app.use('/api/support', supportRouter);
app.use('/api/unsubscribe', unsubscribeRouter);
app.use('/api/revenuecat', revenuecatRouter);
app.use('/api/moderation', moderationRouter);
app.use('/api/admin', adminRouter);
app.use('/api/upload', uploadRouter);
app.use('/api/avatars', avatarsRouter);
app.use('/api/globe', globeRouter);
app.use('/api/news', newsRouter);
app.use('/api/tribe', tribeRouter);
app.use('/api/reactions', reactionsRouter);
app.use('/api/referrals', referralsRouter);
app.use('/api/access-requests', accessRequestsRouter);
app.use('/api/chat/groups', groupsRouter);
app.use('/api/pins', pinsRouter);
app.use('/api/jobs', jobsRouter);
app.use('/api/marketplace', marketplaceRouter);
app.use('/api/link-preview', linkPreviewRouter);
app.use('/api/intro', introRouter);

// ── Resolve public directory for static files ────────────────────────────
const fs = require('fs');
const publicDirPrimary = path.resolve(__dirname, '../public');
const publicDirAlt = path.resolve(process.cwd(), 'public');
const resolvedPublicDir = fs.existsSync(publicDirPrimary) ? publicDirPrimary : publicDirAlt;
log.info({ resolvedPublicDir, publicDirPrimary, publicDirAlt }, 'Static files dir resolved');

app.get('/health', (_req, res) => res.json({ ok: true, ts: Date.now() }));

// ── SEO: Redirect old/dead routes to homepage ────────────────────────────
const deadRoutes = ['/fundraising', '/spaces', '/jobs', '/discussions'];
for (const route of deadRoutes) {
  app.get(route, (_req, res) => res.redirect(301, '/'));
}

// ── SEO: Redirect www to non-www ─────────────────────────────────────────
app.use((req, res, next) => {
  const host = req.hostname;
  if (host.startsWith('www.')) {
    return res.redirect(301, `https://${host.slice(4)}${req.originalUrl}`);
  }
  next();
});

// ── Deep Link Verification & Fallback (MUST be before SPA catch-all) ────
app.use('/.well-known', wellKnownRouter);
app.use(deepLinkFallbackRouter);

// ── Marketing website (SPA) ──────────────────────────────────────────────
app.use(express.static(resolvedPublicDir));
// SPA fallback: serve index.html for non-file, non-API routes
app.get('*', (_req, res, next) => {
  // Skip if the request looks like a file (has an extension)
  if (_req.path.includes('.')) {
    return next();
  }
  res.sendFile(path.join(resolvedPublicDir, 'index.html'));
});

// ── Global error handler (HARDEN-01) ─────────────────────────────────────
// 4-arg Express error middleware — MUST be the final app.use() call. Catches
// uncaught errors from sync AND async route handlers (express-async-errors
// loaded on line 2 propagates async rejections to next(err)). Logs full
// error via pino + returns { error: string } with appropriate status.
app.use(errorHandler);

// ── Boot ───────────────────────────────────────────────────────────────────
async function bootstrap(): Promise<void> {
  const io = await createSocketServer(httpServer);
  app.set('io', io);
  setIO(io);

  // News-ingester cron schedule is DB-configurable (Phase 2 CONFIG-01) —
  // read news_config.news_ingest_cron_schedule and validate before listen()
  // so an invalid prod value fails fast inside bootstrap().catch below,
  // not after we've started accepting traffic. See D-13.
  const newsIngesterTask = await startNewsIngesterCron();

  const PORT = process.env.PORT ?? 4000;
  httpServer.listen(PORT, () => {
    log.info({ port: PORT }, 'TribeLife backend running');
    if (!moderationEnforced()) {
      log.warn('[moderation] ⚠ ENFORCEMENT DISABLED — SHADOW mode (log-only, no user impact). Set MODERATION_ENFORCEMENT_ENABLED=true to enforce.');
    }
    const beaconMatcherTask = startBeaconMatcherCron();
    const newsPushRetentionTask = startNewsPushRetentionCron();
    const jobsScraperTask = startJobsScraperCron(); // Phase 24 — null unless JOBS_SCRAPER_ENABLED=true (paused pending JewishJobs permission)
    const atsFeedsTask = startAtsFeedsCron(); // Phase 24 — null unless ATS_FEEDS_ENABLED=true (legal Greenhouse/Lever org feeds)
    const esekSyncTask = startEsekSyncCron(); // Phase 32 — null unless ESEK_SYNC_ENABLED=true
    const aliasReaperTask = startAliasReaperCron(); // daily reap of unused group-slug aliases (30-day TTL)
    const shabbatSummaryTask = startShabbatSummaryCron(); // Phase 45 — every 5 min: one "While you were away" push per user, 10 min after their Havdalah
    const candleReminderTask = startCandleReminderCron(); // Phase 47 — null unless CANDLE_REMINDERS_ENABLED=true or CANDLE_REMINDER_TEST_USER_IDS is set

    // HARDEN-02: register SIGTERM/SIGINT graceful shutdown.
    // MUST be inside the listen() callback — at this moment all resources
    // (io, crons, HTTP accepting) are live. Registering earlier would mean
    // httpServer.close() in the handler runs on a server not yet bound.
    const cronTasks = [newsIngesterTask, beaconMatcherTask, newsPushRetentionTask, aliasReaperTask, shabbatSummaryTask];
    if (jobsScraperTask) cronTasks.push(jobsScraperTask); // only when the scraper cron is enabled
    if (atsFeedsTask) cronTasks.push(atsFeedsTask); // only when ATS feeds cron is enabled
    if (esekSyncTask) cronTasks.push(esekSyncTask); // only when Esek sync cron is enabled
    if (candleReminderTask) cronTasks.push(candleReminderTask); // only when the candle reminder cron is enabled (flag or D-13 test ids)
    registerShutdownSignals({
      httpServer,
      io,
      pool,
      cronTasks,
    });
  });
}

bootstrap().catch((err) => {
  log.fatal({ err }, 'Bootstrap failed');
  process.exit(1);
});
