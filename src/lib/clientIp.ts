/**
 * clientIp — the ONE place that decides what a request's real client IP is.
 *
 * DB-free on purpose (imports only node:net, http types and the logger) so it
 * can be verified offline and imported from anywhere without side effects.
 *
 * Why not `req.ip` / trust proxy: the DigitalOcean support doc "Where can I
 * find the client IP address of a request connecting to my app?"
 * (https://docs.digitalocean.com/support/where-can-i-find-the-client-ip-address-of-a-request-connecting-to-my-app/,
 * "Last verified 29 Jan 2025") says: "App Platform adds a `do-connecting-ip`
 * HTTP header that contains the client's IP address for requests directed to
 * your app. While the `x-forwarded-for` header is often used for this purpose,
 * App Platform uses this header for the IP address of the DigitalOcean ingress
 * server that forwarded the request to your app."
 * So on App Platform X-Forwarded-For carries DO's INGRESS address, and no
 * `trust proxy` hop count can recover the real client from it — every user
 * would share a handful of ingress addresses.
 */
import net from 'node:net';
import type { IncomingHttpHeaders } from 'http';
import logger from './logger';

const log = logger.child({ module: 'clientIp' });

export const CLIENT_IP_HEADER = 'do-connecting-ip';

/**
 * Trim, unwrap an IPv4-mapped IPv6 address (::ffff:1.2.3.4 → 1.2.3.4) and
 * return the value only when it is a syntactically valid IP; otherwise null.
 * Anything that is not a valid IP is never trusted, keyed or logged.
 */
export function normalizeIp(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  let v = value.trim();
  if (!v) return null;
  if (/^::ffff:/i.test(v)) {
    const rest = v.slice(7);
    if (net.isIPv4(rest)) v = rest;
  }
  return net.isIP(v) !== 0 ? v : null;
}

/**
 * Parse the do-connecting-ip header value. Takes the LAST (rightmost)
 * comma-separated entry. This is the anti-spoofing rule: if DO's edge ever
 * appends to a client-supplied value instead of overwriting it, the edge's
 * value is the last one; and text that is not a valid IP is never trusted.
 */
export function parseClientIpHeader(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  const joined = Array.isArray(value) ? value.join(',') : value;
  const parts = joined
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  return normalizeIp(parts[parts.length - 1]);
}

let warnedMissingHeader = false;

/**
 * Real client IP for a request. Order: do-connecting-ip header, then Express
 * `req.ip` (local dev, no proxy), then the socket peer, then 'unknown'.
 * Never throws.
 */
export function getClientIp(req: {
  headers: IncomingHttpHeaders;
  ip?: string;
  socket?: { remoteAddress?: string };
}): string {
  try {
    const fromHeader = parseClientIpHeader(req.headers?.[CLIENT_IP_HEADER]);
    if (fromHeader) return fromHeader;

    // In production every request arrives through DO's ingress, so a missing
    // or invalid header means the DO header assumption broke. Warn once.
    if (process.env.NODE_ENV === 'production' && !warnedMissingHeader) {
      warnedMissingHeader = true;
      log.warn(
        { event: 'client_ip_header_missing', header: CLIENT_IP_HEADER },
        'do-connecting-ip header missing or invalid — falling back to req.ip',
      );
    }

    return (
      normalizeIp(req.ip) ??
      normalizeIp(req.socket?.remoteAddress) ??
      'unknown'
    );
  } catch {
    return 'unknown';
  }
}
