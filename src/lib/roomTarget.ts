import { getZoneForTimezone } from '../config/timezoneZones';

export interface RoomTarget {
  zoneSlug: string;
  timezoneRoom: string;
}

/**
 * Derive the Local Chat room on the server from the profile timezone, never from a client
 * (Phase 44 D-04). Same rule as roomHandler registration, /me and firstJoinAnnounce.
 */
export function resolveRoomTarget(timezone: string | null | undefined): RoomTarget {
  const zoneSlug = getZoneForTimezone(timezone ?? 'UTC');
  return { zoneSlug, timezoneRoom: `timezone:${zoneSlug}` };
}
