/**
 * Shabbat window provider (Phase 45, SHAB-05/06): cached, fail-open Hebcal range fetch.
 *
 * One 21-day range query per location key (start = today - 4 days, UTC) returns every
 * candles/havdalah item; buildShabbatWindows turns that into windows. The longest possible
 * window is ~3 days so a 4-day look-back always catches a window already in progress.
 *
 * Convention matches the candle card (D-06): M=on and Hebcal's default candle-lighting
 * minutes — no b= / i= params. Israel vs diaspora is inferred by Hebcal from the geonameid
 * country or tzid=Asia/Jerusalem.
 *
 * Caches: in-process Map (6h) -> Redis (24h, optional) -> Hebcal. On any upstream failure the
 * provider returns [] (a missed pause beats swallowing notifications) and negative-caches for
 * 300s. It NEVER throws.
 */
import { buildShabbatWindows, type HebcalRangeItem, type ShabbatWindow } from './windows';
import type { ShabbatLocation } from './location';
import { redisGet, redisSet } from '../../lib/redisCache';
import logger from '../../lib/logger';

const log = logger.child({ module: 'shabbat' });

const CACHE_NS = 'shabbat:windows:v2:';
const LOOKBACK_DAYS = 4;
const RANGE_DAYS = 21;
const FETCH_TIMEOUT_MS = 10_000;
const MEM_TTL_MS = 6 * 60 * 60 * 1000;
const REDIS_TTL_S = 24 * 60 * 60;
const NEGATIVE_TTL_S = 300;
const HEBCAL_BASE =
  'https://www.hebcal.com/hebcal?v=1&cfg=json&maj=on&min=off&mod=off&nx=off&ss=off&mf=off&s=off&c=on&M=on';

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

let fetchImpl: FetchLike = (url, init) => fetch(url, init);

/** Test hook: inject a fetch implementation (pass null to restore the global fetch). */
export function __setFetchForTest(f: FetchLike | null): void {
  fetchImpl = f ?? ((url, init) => fetch(url, init));
}

/** Test hook: clear the in-process cache. */
export function __clearMemCacheForTest(): void {
  mem.clear();
}

const mem = new Map<string, { windows: ShabbatWindow[]; expiresAt: number }>();

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function hebcalRangeUrl(loc: ShabbatLocation, start: Date, end: Date): string {
  const q = loc.query;
  const where =
    'geonameid' in q
      ? `&geonameid=${Number(q.geonameid)}`
      : `&latitude=${Number(q.lat)}&longitude=${Number(q.lon)}&tzid=${encodeURIComponent(q.tzid)}`;
  return `${HEBCAL_BASE}&start=${isoDate(start)}&end=${isoDate(end)}${where}`;
}

function rangeFor(now: Date): { start: Date; end: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - LOOKBACK_DAYS));
  const end = new Date(start.getTime() + RANGE_DAYS * 24 * 60 * 60 * 1000);
  return { start, end };
}

function isWindowArray(v: unknown): v is ShabbatWindow[] {
  return (
    Array.isArray(v) &&
    v.every((w) => w && typeof w.start === 'string' && typeof w.end === 'string')
  );
}

async function fetchWindows(loc: ShabbatLocation, start: Date, end: Date): Promise<ShabbatWindow[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(hebcalRangeUrl(loc, start, end), { signal: controller.signal });
    if (!res.ok) throw new Error(`hebcal status ${res.status}`);
    const json = (await res.json()) as {
      items?: HebcalRangeItem[];
      location?: { city?: unknown; geo?: unknown; tzid?: unknown };
    };
    const windows = buildShabbatWindows(json?.items ?? []);

    // place: only a trimmed 1..80 char city from a geo 'geoname' response (lat/lon responses
    // echo coordinates as the "city"). tzid: any geo type, strictly validated.
    const loc2 = json?.location;
    const city = typeof loc2?.city === 'string' ? loc2.city.trim() : '';
    const place = loc2?.geo === 'geoname' && city.length >= 1 && city.length <= 80 ? city : undefined;
    const tzid =
      typeof loc2?.tzid === 'string' && /^[A-Za-z0-9_+\-/]{1,64}$/.test(loc2.tzid) ? loc2.tzid : undefined;
    for (const w of windows) {
      if (place !== undefined) w.place = place;
      if (tzid !== undefined) w.tzid = tzid;
    }
    return windows;
  } finally {
    clearTimeout(timer);
  }
}

/** Windows (Shabbat + Yom Tov) covering [now - 4d, now + 17d] for the location. Never throws. */
export async function getShabbatWindows(loc: ShabbatLocation, now: Date): Promise<ShabbatWindow[]> {
  try {
    const { start, end } = rangeFor(now);
    const cacheKey = `${CACHE_NS}${loc.key}:${isoDate(start)}`;

    const hit = mem.get(cacheKey);
    if (hit && hit.expiresAt > now.getTime()) return hit.windows;

    const raw = await redisGet(cacheKey);
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isWindowArray(parsed)) {
          mem.set(cacheKey, { windows: parsed, expiresAt: now.getTime() + MEM_TTL_MS });
          return parsed;
        }
      } catch {
        // corrupt cache entry — fall through to a fresh fetch
      }
    }

    try {
      const windows = await fetchWindows(loc, start, end);
      if (windows.length === 0) throw new Error('hebcal returned no windows');
      mem.set(cacheKey, { windows, expiresAt: now.getTime() + MEM_TTL_MS });
      await redisSet(cacheKey, JSON.stringify(windows), REDIS_TTL_S);
      return windows;
    } catch (err) {
      log.warn({ err, locationKey: loc.key, event: 'shabbat_windows_unavailable' }, 'Hebcal window fetch failed; failing open');
      mem.set(cacheKey, { windows: [], expiresAt: now.getTime() + NEGATIVE_TTL_S * 1000 });
      await redisSet(cacheKey, '[]', NEGATIVE_TTL_S);
      return [];
    }
  } catch (err) {
    log.warn({ err, locationKey: loc.key, event: 'shabbat_windows_error' }, 'unexpected provider error; failing open');
    return [];
  }
}
