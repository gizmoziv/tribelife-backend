/**
 * Shabbat Mode location resolution (Phase 45, D-05 / D-13, SHAB-07).
 *
 * Same precedence as the candle card (todayService.getToday):
 *   candle_geonameid -> candle_lat/lon (+ tz-lookup tzid) -> profile timezone.
 *
 * Timezone fallback uses the IANA zone.tab principal-city coordinates for the user's OWN
 * zone (vendored in config/tzCoords.json) so America/Los_Angeles pauses on Los Angeles's
 * clock, not New York's. Zones missing from the table (aliases such as US/Eastern) or a
 * null timezone fall back to the card's region geonameid (geonameidFromTimezone).
 *
 * Pure: no I/O.
 */
import tzlookup from 'tz-lookup';
import tzCoords from '../../config/tzCoords.json';
import { geonameidFromTimezone } from '../../config/tribeRegions';

export interface ShabbatLocation {
  /** 'gid:281184' | 'll:32.08,34.78' | 'tz:America/Los_Angeles' */
  key: string;
  source: 'city' | 'gps' | 'timezone';
  /** candle_label, or the zone's principal city (e.g. 'Los Angeles') */
  label: string;
  query: { geonameid: number } | { lat: number; lon: number; tzid: string };
}

export interface ShabbatLocationInput {
  candleGeonameid: number | null;
  candleLat: number | null;
  candleLon: number | null;
  candleLabel: string | null;
  timezone: string | null;
}

const ZONES = tzCoords as Record<string, { lat: number; lon: number; city: string }>;
const SAVED_LABEL = 'your saved location';
const FALLBACK_LABEL = 'your timezone';

function isFiniteNum(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

export function resolveShabbatLocation(p: ShabbatLocationInput): ShabbatLocation {
  const label = p.candleLabel && p.candleLabel.trim() ? p.candleLabel.trim() : SAVED_LABEL;

  // 1. Manually chosen city.
  if (isFiniteNum(p.candleGeonameid) && p.candleGeonameid > 0) {
    return {
      key: `gid:${p.candleGeonameid}`,
      source: 'city',
      label,
      query: { geonameid: p.candleGeonameid },
    };
  }

  // 2. GPS coordinates. The tzid comes from the coordinates (the card's behaviour), else the
  //    profile timezone; if neither is usable fall through to the timezone path.
  if (isFiniteNum(p.candleLat) && isFiniteNum(p.candleLon)) {
    let tzid: string | null = null;
    try {
      tzid = tzlookup(p.candleLat, p.candleLon);
    } catch {
      tzid = p.timezone && ZONES[p.timezone] ? p.timezone : null;
    }
    if (tzid) {
      return {
        key: `ll:${p.candleLat.toFixed(2)},${p.candleLon.toFixed(2)}`,
        source: 'gps',
        label,
        query: { lat: Number(p.candleLat), lon: Number(p.candleLon), tzid },
      };
    }
  }

  // 3. Profile timezone -> principal city of THAT zone.
  const zone = p.timezone ?? null;
  if (zone && Object.prototype.hasOwnProperty.call(ZONES, zone)) {
    const z = ZONES[zone];
    return {
      key: `tz:${zone}`,
      source: 'timezone',
      label: z.city,
      query: { lat: z.lat, lon: z.lon, tzid: zone },
    };
  }

  // 4. Last resort: the candle card's region city.
  const gid = geonameidFromTimezone(zone);
  return {
    key: `gid:${gid}`,
    source: 'timezone',
    label: FALLBACK_LABEL,
    query: { geonameid: gid },
  };
}
