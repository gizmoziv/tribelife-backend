/**
 * Candle-lighting reminder preference helpers (Phase 47, D-01/D-02/D-05).
 *
 * Shared by the preferences route and the reminder job. No DB imports: pure functions over
 * already-loaded values so the API and the cron can never disagree about who is eligible.
 */
import { resolveShabbatLocation, type ShabbatLocationInput } from '../shabbat/location';

// ── Lead time ────────────────────────────────────────────────────────────

export const CANDLE_LEADS = [30, 60, 120] as const;
export type CandleLead = 30 | 60 | 120;

/** 30 | 60 | 120 pass through; anything else (null, 45, '60', NaN) falls back to the 1 hour default. */
export function normalizeCandleLead(v: unknown): CandleLead {
  return v === 30 || v === 60 || v === 120 ? v : 60;
}

// ── Eligibility ──────────────────────────────────────────────────────────

/**
 * True when the user explicitly saved a candle-lighting location (city or GPS). This is the very
 * test the cron applies (it skips users that resolve to the timezone fallback), so the Profile
 * toggle can never show ON for someone the cron would skip.
 */
export function isCandleLocationSet(u: ShabbatLocationInput): boolean {
  return resolveShabbatLocation(u).source !== 'timezone';
}

/** D-02: an explicit true/false always wins; no choice (null / no row) follows the default, ON iff a location is set. */
export function effectiveCandleReminder(locationSet: boolean, stored: boolean | null | undefined): boolean {
  return locationSet && (stored ?? true);
}

// ── Preferences API ──────────────────────────────────────────────────────

/** Additive response fields for GET/PUT /api/notifications/preferences (old clients ignore them). */
export function withCandleFields<T extends { candleReminderEnabled: boolean | null; candleReminderLeadMinutes: number }>(
  prefs: T,
  user: ShabbatLocationInput,
): T & { candleLocationSet: boolean; candleReminder: boolean; candleReminderLeadMinutes: CandleLead } {
  const candleLocationSet = isCandleLocationSet(user);
  return {
    ...prefs,
    candleLocationSet,
    candleReminder: effectiveCandleReminder(candleLocationSet, prefs.candleReminderEnabled),
    candleReminderLeadMinutes: normalizeCandleLead(prefs.candleReminderLeadMinutes),
  };
}

/**
 * Validates the Phase 47 fields of a raw PUT body BEFORE anything is written.
 * candleReminder: boolean -> candleReminderEnabled (any other type is ignored, never coerced);
 * turning it ON without a saved location is a 422. candleReminderLeadMinutes: present means it
 * must be exactly the number 30, 60 or 120, else 400.
 */
export function parseCandlePrefsUpdate(
  body: unknown,
  locationSet: boolean,
):
  | { ok: true; updates: { candleReminderEnabled?: boolean; candleReminderLeadMinutes?: CandleLead } }
  | { ok: false; status: 400 | 422; error: string } {
  const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const updates: { candleReminderEnabled?: boolean; candleReminderLeadMinutes?: CandleLead } = {};

  if (typeof raw.candleReminder === 'boolean') {
    if (raw.candleReminder && !locationSet) {
      return { ok: false, status: 422, error: 'Set your candle-lighting location first' };
    }
    updates.candleReminderEnabled = raw.candleReminder;
  }

  if (raw.candleReminderLeadMinutes !== undefined) {
    const lead = raw.candleReminderLeadMinutes;
    if (lead !== 30 && lead !== 60 && lead !== 120) {
      return { ok: false, status: 400, error: 'candleReminderLeadMinutes must be 30, 60 or 120' };
    }
    updates.candleReminderLeadMinutes = lead;
  }

  return { ok: true, updates };
}
