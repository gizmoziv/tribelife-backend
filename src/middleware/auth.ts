import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../db';
import { users, userProfiles, AccessStatus } from '../db/schema';
import { eq } from 'drizzle-orm';

if (!process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required');
}
const JWT_SECRET = process.env.JWT_SECRET;

export interface AuthUser {
  id: number;
  email: string;
  name: string;
  handle: string | null;
  avatarUrl: string | null;
  isPremium: boolean;
  premiumExpiresAt: Date | null;
  timezone: string | null;
  acceptedTermsAt: Date | null;
  handleUpdatedAt: Date | null;
  bio: string | null;
  bannedAt: Date | null;
  isStaff: boolean;
  // ── Candle-lighting location (TRIBE-06) ───────────────────────────────────
  candleGeonameid: number | null;
  candleLat: number | null;
  candleLon: number | null;
  candleLabel: string | null;
  candleSource: string | null;
  // Phase 34: null | 'pending' | 'approved' | 'rejected'. null and 'approved'
  // are treated identically by requireApprovedAccess (D-03 — ungated).
  accessStatus: AccessStatus | null;
  // Phase 44 (D-10): set only by POST /api/intro + backfill.
  hasPostedInChat: boolean;
}

export const HANDLE_COOLDOWN_DAYS = 30;
export const HANDLE_COOLDOWN_MS = HANDLE_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

// User-facing message returned (as `error`) on every banned-user 403. The mobile
// client renders `data.error` verbatim in its "Sign-in Failed" alert, so this is
// what the user actually reads — and because it's server-controlled, even the
// already-shipped 1.4.7 app shows it without a new release. The machine-readable
// `code: 'account_suspended'` rides alongside for future clients to branch on.
export const ACCOUNT_SUSPENDED_MESSAGE =
  'Your account has been suspended for violating our community guidelines.';

// Phase 34 (D-17): user-facing messages for the requireApprovedAccess gate,
// same rendering convention as ACCOUNT_SUSPENDED_MESSAGE above.
export const ACCESS_PENDING_MESSAGE = 'Your access request is under review.';
export const ACCESS_REJECTED_MESSAGE = 'Your access request was not approved.';

export function needsOnboarding(user: Pick<AuthUser, 'handle' | 'acceptedTermsAt'>): boolean {
  if (!user.handle) return true;
  if (user.handle.startsWith('_temp_')) return true;
  if (!user.acceptedTermsAt) return true;
  return false;
}

export interface AuthRequest extends Request {
  user?: AuthUser;
}

/**
 * Load the AuthUser row by userId. Returns null when the row doesn't exist.
 * Single source of truth for the users + user_profiles join shape — used by
 * both requireAuth (which 401s on null) and optionalAuth (which silently
 * no-ops on null). Adding a column to userProfiles requires updating only
 * THIS function, not both middlewares.
 */
export async function loadAuthUser(userId: number): Promise<AuthUser | null> {
  const result = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      handle: userProfiles.handle,
      avatarUrl: userProfiles.avatarUrl,
      isPremium: userProfiles.isPremium,
      premiumExpiresAt: userProfiles.premiumExpiresAt,
      timezone: userProfiles.timezone,
      acceptedTermsAt: userProfiles.acceptedTermsAt,
      handleUpdatedAt: userProfiles.handleUpdatedAt,
      bio: userProfiles.bio,
      bannedAt: users.bannedAt,
      isStaff: users.isStaff,
      candleGeonameid: userProfiles.candleGeonameid,
      candleLat: userProfiles.candleLat,
      candleLon: userProfiles.candleLon,
      candleLabel: userProfiles.candleLabel,
      candleSource: userProfiles.candleSource,
      accessStatus: userProfiles.accessStatus,
      hasPostedInChat: userProfiles.hasPostedInChat,
    })
    .from(users)
    .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
    .where(eq(users.id, userId))
    .limit(1);
  return (result[0] as AuthUser | undefined) ?? null;
}

/**
 * Phase 34 (D-17): defense-in-depth gate for protected write endpoints.
 * MUST be mounted AFTER requireAuth (reads req.user.accessStatus, which
 * requireAuth/loadAuthUser already populates — no extra DB query here).
 *
 * Deliberately NOT merged into requireAuth: a 'pending'/'rejected' user must
 * still reach their own auth.me()/access-request-submit/referral-validate
 * endpoints — those are the user's only exit path (RESEARCH Pitfall 1).
 *
 * null and 'approved' are treated identically (next()) — this is the
 * invariant that keeps D-03 true for every pre-existing user.
 */
export function requireApprovedAccess(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  const status = req.user?.accessStatus;
  if (status === 'pending') {
    res.status(403).json({ error: ACCESS_PENDING_MESSAGE, code: 'access_pending' });
    return;
  }
  if (status === 'rejected') {
    res.status(403).json({ error: ACCESS_REJECTED_MESSAGE, code: 'access_rejected' });
    return;
  }
  next();
}

export async function requireAuth(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or invalid authorization header' });
    return;
  }

  const token = authHeader.slice(7);

  try {
    const payload = jwt.verify(token, JWT_SECRET) as { userId: number };
    const user = await loadAuthUser(payload.userId);

    if (!user) {
      res.status(401).json({ error: 'User not found' });
      return;
    }

    // Platform ban: a banned user's existing JWT stays cryptographically valid
    // for its full 30-day life, so we reject here on every authed request —
    // this is what actually boots an active spammer rather than waiting for the
    // token to expire.
    if (user.bannedAt) {
      res.status(403).json({ error: ACCOUNT_SUSPENDED_MESSAGE, code: 'account_suspended' });
      return;
    }

    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export function signToken(userId: number): string {
  const expiresIn = (process.env.JWT_EXPIRES_IN ?? '30d') as any;
  return jwt.sign({ userId }, JWT_SECRET, { expiresIn });
}
