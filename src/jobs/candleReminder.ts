/**
 * Candle-lighting reminder cron (Phase 47) - every minute, UTC.
 *
 * Ships dark (D-11): for real users it only runs when CANDLE_REMINDERS_ENABLED === 'true'
 * (set AFTER 1.9.2 is 100% live and MIN_CLIENT_VERSION is raised, D-12). With the flag unset
 * but CANDLE_REMINDER_TEST_USER_IDS set it runs for the listed users only (the D-13 UAT test
 * switch, mode 'test'); with neither it returns null and nothing is scheduled.
 *
 * Exactly-once across restarts and instances comes from the atomic claim inside
 * runCandleReminders, not from this file; the in-process guard below only stops one pod from
 * stacking ticks when a run is slow.
 */
import cron from 'node-cron';
import type { ScheduledTask } from 'node-cron';
import logger from '../lib/logger';
import { runCandleReminders, type CandleRunResult } from '../services/candle/reminders';

const log = logger.child({ module: 'candle-reminder' });

/** '12, 345,abc,-1,12' -> [12, 345]: positive integers only, deduped, order kept. */
export function parseCandleTestUserIds(raw: string | undefined): number[] {
  const out: number[] = [];
  for (const part of (raw ?? '').split(',')) {
    const t = part.trim();
    if (!/^\d+$/.test(t)) continue;
    const n = Number(t);
    if (Number.isSafeInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

let running = false;

/** One guarded tick; 'skipped' while the previous tick in this process is still running. */
export async function runCandleReminderTick(
  now: Date = new Date(),
  opts: { onlyUserIds?: number[]; testUserIds?: number[] } = {},
): Promise<CandleRunResult | 'skipped'> {
  if (running) {
    log.warn({ event: 'candle_reminder_tick_skipped' }, 'previous candle reminder tick still running; skipping');
    return 'skipped';
  }
  running = true;
  try {
    return await runCandleReminders(now, opts);
  } finally {
    running = false;
  }
}

export function startCandleReminderCron(): ScheduledTask | null {
  const testUserIds = parseCandleTestUserIds(process.env.CANDLE_REMINDER_TEST_USER_IDS);
  let mode: 'all' | 'test';
  if (process.env.CANDLE_REMINDERS_ENABLED === 'true') {
    mode = 'all';
  } else if (testUserIds.length > 0) {
    mode = 'test';
    log.warn(
      { event: 'candle_reminder_test_switch_on', testUsers: testUserIds.length },
      'candle reminder D-13 TEST switch is ON (listed users only; remove CANDLE_REMINDER_TEST_USER_IDS after UAT)',
    );
  } else {
    log.warn({ event: 'candle_reminder_disabled' }, 'candle reminder cron DISABLED (set CANDLE_REMINDERS_ENABLED=true to enable)');
    return null;
  }

  const opts = mode === 'test' ? { onlyUserIds: testUserIds, testUserIds } : { testUserIds };
  const task = cron.schedule(
    '* * * * *',
    async () => {
      try {
        await runCandleReminderTick(new Date(), opts);
      } catch (err) {
        log.error({ err, event: 'candle_reminder_cron_failed' }, 'Cron run failed at top level');
      }
    },
    { timezone: 'UTC' },
  );

  log.info(
    { event: 'candle_reminder_scheduled', schedule: '* * * * *', mode, testUsers: testUserIds.length },
    'Cron scheduled',
  );
  return task;
}
