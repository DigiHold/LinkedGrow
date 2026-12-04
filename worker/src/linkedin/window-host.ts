/**
 * Pure helpers for the remote login window (window-pass.ts), kept apart so
 * they are tested without a browser.
 */

/**
 * Whether a page may stay on this address.
 *
 * The window streams LinkedIn's own sign in page from a Chrome on the
 * customer's dedicated address. It must not become a way to browse the web
 * from our server, so anything that is not LinkedIn over https is turned back.
 * The host is compared as a suffix on a dot boundary, so `linkedin.com.evil.io`
 * and `evillinkedin.com` are both refused.
 */
export function isLinkedInHost(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "linkedin.com" || host.endsWith(".linkedin.com");
}

/**
 * Whether the newest frame should be written now.
 *
 * Chrome sends a screencast frame on every repaint, sometimes thirty a second
 * while a field blinks its cursor. The dashboard polls about three times a
 * second, so writing more often than that only fills the database.
 */
export function shouldWriteFrame(lastWriteMs: number, nowMs: number, minGapMs = 300): boolean {
  return nowMs - lastWriteMs >= minGapMs;
}

/**
 * Whether a LinkedIn page is past the sign in.
 *
 * Paired with the session cookie by the caller: the cookie alone appears a
 * moment before a checkpoint, and the address alone says nothing on a page
 * LinkedIn serves to visitors. The login form, its submit endpoint, the
 * checkpoint challenges and the auth wall are all still the sign in.
 */
export function isSignedInUrl(url: string): boolean {
  if (!isLinkedInHost(url)) return false;
  const path = new URL(url).pathname;
  return !/^\/(login|checkpoint|uas|authwall|signup)(\/|$)/.test(path);
}
