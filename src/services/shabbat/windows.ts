/**
 * Shabbat / Yom Tov window builder (Phase 45, SHAB-05/06).
 *
 * Pure: no imports, no I/O. Turns a Hebcal /hebcal range response into ordered,
 * non-overlapping { start, end } windows.
 *
 * Rule: a window opens at a `candles` item when none is open; further `candles`
 * while open are ignored (2nd-night Yom Tov, Yom Tov flowing into Shabbat); the
 * window closes at the next `havdalah`. A trailing open window (no havdalah in
 * the fetched range) is dropped — the provider fetches a wide enough range.
 *
 * Phase 47: each window is stamped `kind` — 'yomtov' iff a holiday item flagged `yomtov` is
 * dated the location-local day after the window start (the candle lighting is the eve), else
 * 'shabbat' — and, for Yom Tov, the cleaned holiday name. The candle `memo` is NOT used (it
 * names the eve, e.g. 'Sukkot VII (Hoshana Raba)').
 */

export interface ShabbatWindow {
  /** ISO instant with offset, exactly as Hebcal returns it. */
  start: string;
  end: string;
  /** 'yomtov' iff the day after `start` is a Yom Tov holiday item; otherwise 'shabbat'. */
  kind?: 'shabbat' | 'yomtov';
  /** Cleaned holiday title, only when kind === 'yomtov'. */
  holiday?: string;
  /** Hebcal location.city, stamped by the provider for geo 'geoname' responses only. */
  place?: string;
  /** Hebcal location.tzid, stamped by the provider (used to format a faked test lighting). */
  tzid?: string;
}

export interface HebcalRangeItem {
  category: string;
  date: string;
  title?: string;
  memo?: string;
  yomtov?: boolean;
}

interface Stamp {
  category: 'candles' | 'havdalah';
  iso: string;
  ms: number;
}

/** 'Pesach VII' -> 'Pesach', 'Rosh Hashana 5788' -> 'Rosh Hashana' (one trailing roman numeral or year). */
export function holidayName(title: string): string {
  return title.replace(/\s+(?:[IVX]+|\d{4})$/, '').trim();
}

/** The location-local calendar date after the one in an offset ISO string (never the server tz). */
function nextLocalDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

export function buildShabbatWindows(items: HebcalRangeItem[]): ShabbatWindow[] {
  if (!Array.isArray(items)) return [];

  const yomtovByDate = new Map<string, string>();
  for (const item of items) {
    if (!item || item.category !== 'holiday' || item.yomtov !== true) continue;
    if (typeof item.date !== 'string' || typeof item.title !== 'string') continue;
    const day = item.date.slice(0, 10);
    if (!yomtovByDate.has(day)) yomtovByDate.set(day, item.title);
  }

  const stamps: Stamp[] = [];
  for (const item of items) {
    if (!item || (item.category !== 'candles' && item.category !== 'havdalah')) continue;
    if (typeof item.date !== 'string') continue;
    const ms = Date.parse(item.date);
    if (!Number.isFinite(ms)) continue;
    stamps.push({ category: item.category, iso: item.date, ms });
  }
  // Sort by instant (offsets differ across DST), never by string.
  stamps.sort((a, b) => a.ms - b.ms);

  const windows: ShabbatWindow[] = [];
  let open: Stamp | null = null;
  for (const s of stamps) {
    if (s.category === 'candles') {
      if (!open) open = s;
      continue;
    }
    // havdalah
    if (open) {
      const title = yomtovByDate.get(nextLocalDate(open.iso));
      windows.push(
        title !== undefined
          ? { start: open.iso, end: s.iso, kind: 'yomtov', holiday: holidayName(title) }
          : { start: open.iso, end: s.iso, kind: 'shabbat' },
      );
      open = null;
    }
  }
  return windows;
}

/** The window containing `now` (start <= now < end), or null. */
export function activeWindow(windows: ShabbatWindow[], now: Date): ShabbatWindow | null {
  const t = now.getTime();
  for (const w of windows) {
    if (Date.parse(w.start) <= t && t < Date.parse(w.end)) return w;
  }
  return null;
}

/** The first window that has not yet ended (end > now), or null. */
export function nextWindow(windows: ShabbatWindow[], now: Date): ShabbatWindow | null {
  const t = now.getTime();
  for (const w of windows) {
    if (Date.parse(w.end) > t) return w;
  }
  return null;
}
