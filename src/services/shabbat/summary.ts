/**
 * Shabbat Mode summary (Phase 45, SHAB-04, D-01/D-04): the ONE push sent after Havdalah.
 *
 * buildSummaryText  - pure text builder for the bucketed hold counts.
 * claimDueHolds     - atomic DELETE ... RETURNING of holds whose window ended >= 10 minutes
 *                     ago. Because the claim IS the delete, two backend instances running the
 *                     cron cannot both receive the same row (no double summary).
 */
import { lte } from 'drizzle-orm';
import { db } from '../../db';
import { shabbatHolds } from '../../db/schema';

/** D-04: summary fires a few minutes after Havdalah; 10 min also guarantees a new window cannot already be open. */
export const SUMMARY_DELAY_MS = 10 * 60 * 1000;

const TITLE = 'While you were away';

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Ordered messages -> mentions -> beacon_matches -> news; `other` folds in as "N other
 * updates". Null when nothing was held. Title is generic (covers Shabbat and Yom Tov).
 */
export function buildSummaryText(counts: Record<string, number>): { title: string; body: string } | null {
  const n = (k: string): number => {
    const v = Number(counts?.[k] ?? 0);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  };
  const parts: string[] = [];
  if (n('messages') > 0) parts.push(plural(n('messages'), 'message', 'messages'));
  if (n('mentions') > 0) parts.push(plural(n('mentions'), 'mention', 'mentions'));
  if (n('beacon_matches') > 0) parts.push(plural(n('beacon_matches'), 'beacon match', 'beacon matches'));
  if (n('news') > 0) parts.push(plural(n('news'), 'news alert', 'news alerts'));
  if (n('other') > 0) parts.push(plural(n('other'), 'other update', 'other updates'));
  if (parts.length === 0) return null;
  return { title: TITLE, body: parts.join(', ') };
}

/**
 * Atomically claim (delete + return) every hold whose window ended at least SUMMARY_DELAY_MS
 * before `now`. Single statement: DELETE FROM shabbat_holds WHERE window_end_at <= $cutoff
 * RETURNING user_id, counts. The cutoff is computed in JS so it is serialized the same way as
 * the window_end_at values written by the gate (no DB session-timezone dependence).
 */
export async function claimDueHolds(now: Date): Promise<{ userId: number; counts: Record<string, number> }[]> {
  const cutoff = new Date(now.getTime() - SUMMARY_DELAY_MS);
  const rows = await db
    .delete(shabbatHolds)
    .where(lte(shabbatHolds.windowEndAt, cutoff))
    .returning({ userId: shabbatHolds.userId, counts: shabbatHolds.counts });
  return rows.map((r) => ({ userId: r.userId, counts: (r.counts ?? {}) as Record<string, number> }));
}
