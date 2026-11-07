// Phase 44 D-04: pins resolveRoomTarget (server-side room derivation).
//
// This script calls no querying function. Importing roomTarget pulls in
// config/timezoneZones, which constructs the lazy pg Pool without connecting
// (same as src/scripts/verify-timezone-resolution.ts). The verify command also
// overrides DATABASE_URL with an unroutable `.invalid` host so production can
// never be reached:
//   DATABASE_URL=postgres://fixture-no-db.invalid:1/none npx tsx scripts/verify-room-target.ts
import { resolveRoomTarget } from '../src/lib/roomTarget';

const TOTAL_CASES = 10;
let passCount = 0;
const failedIds: string[] = [];

function check(id: string, ok: boolean, actual?: unknown): void {
  if (ok) {
    passCount++;
    return;
  }
  failedIds.push(id);
  console.log(`FAIL ${id} actual=${JSON.stringify(actual)}`);
}

// Expected values are literals, never computed with getZoneForTimezone.
const CASES: Array<{ n: number; input: string | null; zoneSlug: string; timezoneRoom: string }> = [
  { n: 1, input: null, zoneSlug: 'utc', timezoneRoom: 'timezone:utc' },
  { n: 2, input: 'UTC', zoneSlug: 'utc', timezoneRoom: 'timezone:utc' },
  { n: 3, input: 'Invalid/Zone', zoneSlug: 'utc', timezoneRoom: 'timezone:utc' },
  { n: 4, input: 'America/New_York', zoneSlug: 'eastern-time', timezoneRoom: 'timezone:eastern-time' },
  { n: 5, input: 'Asia/Jerusalem', zoneSlug: 'jerusalem-time', timezoneRoom: 'timezone:jerusalem-time' },
];

for (const c of CASES) {
  const actual = resolveRoomTarget(c.input);
  check(`R${c.n}a`, actual.zoneSlug === c.zoneSlug, actual);
  check(`R${c.n}b`, actual.timezoneRoom === c.timezoneRoom, actual);
}

if (failedIds.length > 0) {
  console.log(`FAIL ${failedIds.length}/${TOTAL_CASES} cases failed: ${failedIds.join(', ')}`);
  process.exit(1);
}

console.log(`ROOM_TARGET_OK ${passCount}/${TOTAL_CASES}`);
// The pino-pretty transport loaded through timezoneZones can keep the event loop alive.
process.exit(0);
