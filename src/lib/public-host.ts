import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Server side fetches of a URL a user typed, guarded against SSRF.
 *
 * Checking the hostname as text was not enough. A public name can resolve to
 * 127.0.0.1 (127.0.0.1.nip.io does), a public page can redirect to an internal
 * address, and on a self hosted box a bare Compose service name such as `db`
 * reaches a container no visitor should see. A scanner signed up as
 * "ssrfprobe" on 2026-12-20 and went straight for the site reader, which
 * followed redirects on its own. So every address a name resolves to is
 * checked, and every redirect hop goes through the same check again.
 *
 * What stays open is DNS rebinding between the lookup and the connection,
 * which closing would take a custom dispatcher for fetch.
 */

const BLOCKED_NAME = /(^localhost$|\.localhost$|\.local$|\.internal$|\.home\.arpa$)/i;

function ipv4Blocked(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** The 8 groups of an IPv6 address, with an embedded dotted IPv4 tail folded in. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().split("%")[0] ?? "";
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted[1].split(".").map(Number);
    text = text.slice(0, -dotted[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(fill, 0)).fill("0"), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

function ipv6Blocked(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return true;
  const embeddedV4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
  const zeroHead = g.slice(0, 5).every((x) => x === 0);
  if (zeroHead && g[5] === 0xffff) return ipv4Blocked(embeddedV4); // ::ffff:a.b.c.d
  if (zeroHead && g[5] === 0) return true; // ::, ::1 and the deprecated ::a.b.c.d
  return (
    (g[0] & 0xfe00) === 0xfc00 || // unique local
    (g[0] & 0xffc0) === 0xfe80 || // link local
    (g[0] & 0xff00) === 0xff00 || // multicast
    (g[0] === 0x64 && g[1] === 0xff9b) || // NAT64 reaches any IPv4 behind it
    g[0] === 0x2002 // 6to4 embeds an IPv4 that may be private
  );
}

/** True for any address a server must never fetch on a user's behalf. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return ipv4Blocked(ip);
  if (version === 6) return ipv6Blocked(ip);
  return true;
}

/** True only when the name, or every address it resolves to, is public. */
export async function isPublicHost(hostname: string): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host || BLOCKED_NAME.test(host)) return false;
  if (isIP(host)) return !isPrivateAddress(host);
  // A name with no dot is a local network or Compose service name, never a website.
  if (!host.includes(".")) return false;
  try {
    const addresses = await lookup(host, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every((a) => !isPrivateAddress(a.address));
  } catch {
    return false;
  }
}

export class BlockedUrlError extends Error {}

/**
 * fetch() for a user supplied URL: http and https only, a public host on every
 * hop, redirects followed by hand up to `maxRedirects`.
 */
export async function fetchPublicUrl(url: URL, init: RequestInit, maxRedirects = 3): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop++) {
    if (current.protocol !== "https:" && current.protocol !== "http:") {
      throw new BlockedUrlError("Only HTTP and HTTPS addresses are allowed");
    }
    if (!(await isPublicHost(current.hostname))) {
      throw new BlockedUrlError("That address is not allowed");
    }
    const response = await fetch(current.toString(), { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location || hop >= maxRedirects) throw new BlockedUrlError("Too many redirects");
    current = new URL(location, current);
  }
}
