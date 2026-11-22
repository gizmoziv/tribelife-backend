/**
 * ⛔ HUMAN-RUN ONLY — this connects to the LIVE PRODUCTION database (DATABASE_URL via
 *    PgBouncer). Do NOT run from an agent or automation.
 *
 * Check products ALREADY in esek_products against the Esek blocked words, without waiting
 * for the next sync. Uses the SAME matcher as the sync (src/services/esek/esekFilter.ts),
 * which matches whole words in the product TITLE only.
 *
 * Words: ESEK_BLOCKED_WORDS (env) by default; --words "a,b,c" overrides it (preview a list
 * before setting it).
 *
 *   DRY RUN (default, read-only):
 *     npm run esek:blocked-check
 *     npm run esek:blocked-check -- --words "foo,bar baz"
 *   APPLY (writes — delists matched rows, one transaction):
 *     npm run esek:blocked-check -- --apply --yes
 *
 * Safety:
 *   - Dry run reads inside an explicit `BEGIN READ ONLY` … `COMMIT` on ONE checked-out pool
 *     client. It NEVER uses `SET default_transaction_read_only` (that leaked through the
 *     PgBouncer transaction pool and broke prod once).
 *   - Refuses an empty word list. Prints the DB host (no credentials) before connecting.
 *   - --apply requires --yes; refuses when every live row would be delisted unless --allow-all.
 *   - --apply sets delisted = true, updated_at = now() for exactly the matched shopify_ids
 *     that are still delisted = false; the UPDATE row count must equal the match count,
 *     otherwise ROLLBACK and exit non-zero.
 *
 * Note: the next sync (05:30 UTC) would delist these same rows anyway (it applies the same
 * filter) — this script just does it sooner. Removing a word from ESEK_BLOCKED_WORDS re-lists
 * its products on the next sync (the upsert clears delisted).
 */

import 'dotenv/config';
import { pool } from '../src/db';
import { buildBlockedMatchers, parseBlockedWords } from '../src/services/esek/esekFilter';
import {
  classifyRows,
  countByWord,
  dbHostLabel,
  formatMatchTable,
  parseCliArgs,
  type CheckRow,
} from '../src/services/esek/esekBlockedCheck';

const APPLY_PAUSE_MS = 5000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface LiveRow {
  shopify_id: string;
  title: string;
  handle: string;
  product_type: string | null;
  vendor: string | null;
  tags: unknown;
}

function toCheckRow(r: LiveRow): CheckRow {
  return {
    shopifyId: String(r.shopify_id),
    title: r.title,
    handle: r.handle,
    productType: r.product_type,
    vendor: r.vendor,
    tags: Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string') : null,
  };
}

async function main(): Promise<number> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if ('error' in parsed) {
    console.error(`[esek-blocked-check] ${parsed.error}`);
    console.error('Usage: esek-blocked-check [--words "a,b,c"] [--apply --yes [--allow-all]]');
    return 2;
  }
  const { args } = parsed;

  const source = args.words !== undefined ? '--words' : 'ESEK_BLOCKED_WORDS';
  const words = parseBlockedWords(args.words !== undefined ? args.words : process.env.ESEK_BLOCKED_WORDS);
  if (words.length === 0) {
    console.error(`[esek-blocked-check] Refusing: blocked word list is empty (source: ${source}).`);
    return 2;
  }
  const matchers = buildBlockedMatchers(words);

  const host = dbHostLabel(process.env.DATABASE_URL);
  console.log('============================================================');
  console.log(`  DATABASE HOST : ${host}`);
  console.log(`  MODE          : ${args.apply ? 'APPLY (WRITES)' : 'DRY RUN (read-only)'}`);
  console.log(`  WORDS (${source}) : ${words.join(', ')}`);
  console.log('============================================================');
  if (args.apply) {
    console.log(`Check the host above. Continuing in ${APPLY_PAUSE_MS / 1000}s — Ctrl+C to abort.`);
    await sleep(APPLY_PAUSE_MS);
  }

  const client = await pool.connect();
  try {
    // ── Read (explicit read-only transaction, single client) ─────────────────
    let liveRows: CheckRow[];
    await client.query('BEGIN READ ONLY');
    try {
      const res = await client.query<LiveRow>(
        `SELECT shopify_id, title, handle, product_type, vendor, tags
           FROM esek_products
          WHERE delisted = false
          ORDER BY id`,
      );
      liveRows = res.rows.map(toCheckRow);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }

    // ── Report ───────────────────────────────────────────────────────────────
    const matches = classifyRows(liveRows, matchers);
    console.log(`\nLive rows checked : ${liveRows.length}`);
    console.log(`Would delist      : ${matches.length}`);
    if (matches.length > 0) {
      console.log('\nBy word:');
      for (const [word, n] of countByWord(matches)) console.log(`  ${word}: ${n}`);
      console.log(`\n${formatMatchTable(matches)}`);
    }

    if (!args.apply) {
      console.log('\nDry run only — nothing was written. Re-run with --apply --yes to delist these rows.');
      return 0;
    }

    // ── Apply guards ─────────────────────────────────────────────────────────
    if (!args.yes) {
      console.error('\n[esek-blocked-check] Refusing --apply without --yes. Nothing was written.');
      return 2;
    }
    if (matches.length === 0) {
      console.log('\nNothing to delist.');
      return 0;
    }
    if (matches.length === liveRows.length && !args.allowAll) {
      console.error(
        `\n[esek-blocked-check] Refusing: ${matches.length}/${liveRows.length} live rows match — that would delist the ENTIRE catalog. ` +
          'Check your word list, or pass --allow-all if this is truly intended. Nothing was written.',
      );
      return 2;
    }

    // ── Apply (ONE transaction) ──────────────────────────────────────────────
    const ids = matches.map((m) => m.shopifyId);
    await client.query('BEGIN');
    try {
      const upd = await client.query(
        `UPDATE esek_products
            SET delisted = true, updated_at = now()
          WHERE shopify_id = ANY($1::bigint[])
            AND delisted = false`,
        [ids],
      );
      const updated = upd.rowCount ?? 0;
      console.log(`\nUPDATE affected ${updated} row(s); expected ${ids.length}.`);
      if (updated !== ids.length) {
        await client.query('ROLLBACK');
        console.error('[esek-blocked-check] Row count mismatch — ROLLED BACK. Nothing was written.');
        return 1;
      }
      await client.query('COMMIT');
      console.log(`COMMITTED. Delisted ${updated} product(s).`);
      return 0;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  } finally {
    client.release();
  }
}

main()
  .then(async (code) => {
    await pool.end().catch(() => {});
    process.exit(code);
  })
  .catch(async (err) => {
    console.error('[esek-blocked-check] failed:', err);
    await pool.end().catch(() => {});
    process.exit(1);
  });
