// Pure URL validators for TribeLife marketplace items (MKT-03). Zero imports —
// WHATWG `URL` is a Node global — so scripts/verify-marketplace-urls.ts can run
// without touching the database, Express, or the logger.

export const MARKETPLACE_URL_MAX_LENGTH = 2048;

function parseHttpsNoAuthority(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    if (u.username !== '' || u.password !== '' || u.port !== '') return null;
    return u;
  } catch {
    return null;
  }
}

/**
 * Accepts only https URLs on etsy.com or *.etsy.com (no userinfo, no explicit port).
 * Returns the normalised href to store, or null. etsy.me short links are rejected.
 */
export function normalizeEtsyUrl(raw: string): string | null {
  const u = parseHttpsNoAuthority(raw);
  if (!u) return null;
  const host = u.hostname.toLowerCase();
  if (host !== 'etsy.com' && !host.endsWith('.etsy.com')) return null;
  return u.href;
}

/**
 * Accepts only https URLs (no userinfo, no explicit port).
 * Returns the normalised href to store, or null.
 */
export function normalizeHttpsUrl(raw: string): string | null {
  const u = parseHttpsNoAuthority(raw);
  if (!u) return null;
  return u.href;
}
