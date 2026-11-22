/**
 * Candle-lighting reminder preference helpers (Phase 47, D-01/D-02/D-05).
 *
 * Shared by the preferences route and the reminder job. No DB imports: pure functions over
 * already-loaded values so the API and the cron can never disagree about who is eligible.
 */

// ── Lead time ────────────────────────────────────────────────────────────

export const CANDLE_LEADS = [30, 60, 120] as const;
export type CandleLead = 30 | 60 | 120;

/** 30 | 60 | 120 pass through; anything else (null, 45, '60', NaN) falls back to the 1 hour default. */
export function normalizeCandleLead(v: unknown): CandleLead {
  return v === 30 || v === 60 || v === 120 ? v : 60;
}
