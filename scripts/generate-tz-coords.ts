// Phase 45-01: generates src/config/tzCoords.json (IANA zone -> principal-city coordinates).
//
// Source: the IANA tz database `zone.tab` (public domain). Re-run only when the zone list changes:
//   npx tsx scripts/generate-tz-coords.ts [/path/to/zone.tab]
// Default path: /usr/share/zoneinfo/zone.tab. Output is sorted by key so diffs stay small.
//
// zone.tab columns: country-code <TAB> ISO-6709 coordinates <TAB> TZ name [<TAB> comments]
// Coordinates are +-DDMM+-DDDMM or +-DDMMSS+-DDDMMSS.
import * as fs from 'fs';
import * as path from 'path';

interface Coord { lat: number; lon: number; city: string }

function parseIso6709(s: string): { lat: number; lon: number } | null {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/.exec(s);
  if (!m) return null;
  const lat = (Number(m[2]) + Number(m[3]) / 60 + Number(m[4] ?? 0) / 3600) * (m[1] === '-' ? -1 : 1);
  const lon = (Number(m[6]) + Number(m[7]) / 60 + Number(m[8] ?? 0) / 3600) * (m[5] === '-' ? -1 : 1);
  return { lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4 };
}

const input = process.argv[2] ?? '/usr/share/zoneinfo/zone.tab';
const out: Record<string, Coord> = {};
for (const line of fs.readFileSync(input, 'utf8').split('\n')) {
  if (!line || line.startsWith('#')) continue;
  const [, coords, zone] = line.split('\t');
  if (!coords || !zone) continue;
  const c = parseIso6709(coords);
  if (!c) {
    console.error(`skip unparsable line: ${line}`);
    continue;
  }
  const city = zone.split('/').pop()!.replace(/_/g, ' ');
  out[zone] = { lat: c.lat, lon: c.lon, city };
}

const sorted: Record<string, Coord> = {};
for (const k of Object.keys(out).sort()) sorted[k] = out[k];
const target = path.join(__dirname, '..', 'src', 'config', 'tzCoords.json');
fs.writeFileSync(target, JSON.stringify(sorted, null, 2) + '\n');
console.log(`wrote ${Object.keys(sorted).length} zones to ${target}`);
