/**
 * Pure helpers for the remote login window (window-pass.ts), kept apart so
 * they are tested without a browser.
 *
 * The constants mirror src/lib/remote-login.ts in the app, which the worker
 * cannot import. Change one and change the other.
 */

/** A live window survives this long once the dashboard stops watching it. */
export const WINDOW_IDLE_SECONDS = 90;

/** The keys a login form needs, checked again here before any is pressed. */
export const WINDOW_KEYS: readonly string[] = [
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Escape",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
];

/**
 * What a window account says once LinkedIn ends its session.
 *
 * A password account signs back in on its own. A window account has no
 * password to sign in with, so it waits for its owner, and the sentence is
 * also how the window loop recognises an account to email about.
 */
export const WINDOW_SIGNED_OUT_REASON =
  "LinkedIn ended the session. Sign in again from Settings, LinkedIn accounts.";

/**
 * What a window says when the person signed in to a LinkedIn account the
 * workspace already has. Two rows on one LinkedIn account would run two
 * sessions on it from two addresses, so this one never turns active.
 */
export const WINDOW_DUPLICATE_MESSAGE =
  "This LinkedIn account is already connected to LinkedGrow. Remove this one.";

/**
 * How often a live window tells the app it is still there. Pairs with
 * WINDOW_QUIET_SECONDS in src/lib/remote-login.ts, after which the app refuses
 * input to a window whose worker went quiet.
 */
export const WINDOW_HEARTBEAT_MS = 5_000;

/** How often finished and overdue windows are tidied up. */
export const WINDOW_SWEEP_MS = 45_000;

/** How often signed out window accounts are looked for, to email their owner. */
export const WINDOW_EMAIL_MS = 60_000;

/** How long an account whose email failed waits before it is tried again. */
export const WINDOW_EMAIL_RETRY_MS = 60 * 60 * 1000;

/**
 * The window a sign in window streams from.
 *
 * A laptop window, so the login page is readable in the dashboard: the window
 * sessions otherwise open at the persona's full screen size, about 2500 pixels
 * wide, and LinkedIn's login card then filled a sixth of the picture. Never
 * wider or taller than the screen the persona reports, less a taskbar, because
 * a window bigger than its own screen does not exist on a real machine. The
 * screen itself is left alone.
 */
export function streamWindowSize(screen: { width: number; height: number }): {
  width: number;
  height: number;
} {
  return {
    width: Math.min(1280, screen.width),
    height: Math.min(900, screen.height - 40),
  };
}

/**
 * Whether something on its own clock is due. A task that never ran (no last
 * time) is due at once.
 */
export function isDue(lastMs: number | undefined, nowMs: number, everyMs: number): boolean {
  return lastMs === undefined || nowMs - lastMs >= everyMs;
}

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
