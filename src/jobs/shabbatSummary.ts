/**
 * Shabbat Mode summary cron (Phase 45, SHAB-04) - every 5 minutes.
 *
 * Each tick atomically claims every hold whose window ended >= 10 minutes ago
 * (DELETE ... RETURNING, so two backend instances cannot double-send) and sends exactly ONE
 * "While you were away: ..." push per claimed user, with badge = getUnreadBadgeCount (computed
 * inside sendPushToUser). A user with no hold row gets nothing.
 *
 * The summary bypasses the Shabbat gate (options.bypassShabbatGate): back-to-back days are
 * merged into one window, so a new window cannot open within 10 minutes of a window's end, and
 * bypassing also guarantees a summary is never re-ledgered as 'other'.
 *
 * A claimed row is deleted BEFORE the send. If the send fails the user misses one summary
 * (never a duplicate) - the same trade the news push history makes (D-03 there).
 */
import cron from 'node-cron';
import type { ScheduledTask } from 'node-cron';
import { eq } from 'drizzle-orm';
import logger from '../lib/logger';
import { db } from '../db';
import { userProfiles } from '../db/schema';
import { sendPushToUser } from '../services/pushNotifications';
import { buildSummaryText, claimDueHolds } from '../services/shabbat/summary';

const log = logger.child({ module: 'shabbat' });

export async function runShabbatSummary(now: Date = new Date()): Promise<{ claimed: number; sent: number; failed: number }> {
  const claimed = await claimDueHolds(now);
  let sent = 0;
  let failed = 0;

  for (const row of claimed) {
    try {
      const text = buildSummaryText(row.counts);
      if (!text) continue; // nothing held (all-zero counts) -> no summary
      const [profile] = await db
        .select({ expoPushToken: userProfiles.expoPushToken })
        .from(userProfiles)
        .where(eq(userProfiles.userId, row.userId))
        .limit(1);
      await sendPushToUser(
        profile?.expoPushToken,
        text.title,
        text.body,
        { type: 'shabbat_summary' },
        row.userId,
        { bypassShabbatGate: true },
      );
      sent++;
    } catch (err) {
      failed++;
      log.error({ err, userId: row.userId, event: 'shabbat_summary_user_failed' }, 'summary push failed for user');
    }
  }

  if (claimed.length > 0) {
    log.info({ event: 'shabbat_summary_run', claimed: claimed.length, sent, failed }, 'Shabbat summary run complete');
  }
  return { claimed: claimed.length, sent, failed };
}

export function startShabbatSummaryCron(): ScheduledTask {
  const task = cron.schedule(
    '*/5 * * * *',
    async () => {
      try {
        await runShabbatSummary();
      } catch (err) {
        log.error({ err, event: 'shabbat_summary_cron_failed' }, 'Cron run failed at top level');
      }
    },
    { timezone: 'UTC' },
  );

  log.info({ event: 'shabbat_summary_scheduled', schedule: '*/5 * * * *' }, 'Cron scheduled');
  return task;
}
