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
 */

export interface ShabbatWindow {
  /** ISO instant with offset, exactly as Hebcal returns it. */
  start: string;
  end: string;
}

export interface HebcalRangeItem {
  category: string;
  date: string;
  title?: string;
  memo?: string;
}

interface Stamp {
  category: 'candles' | 'havdalah';
  iso: string;
  ms: number;
}

export function buildShabbatWindows(items: HebcalRangeItem[]): ShabbatWindow[] {
  if (!Array.isArray(items)) return [];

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
      windows.push({ start: open.iso, end: s.iso });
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
