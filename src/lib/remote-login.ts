import type { Edition } from "./edition";

/**
 * The remote login window: the rules, with no database and no browser.
 *
 * An AppSumo workspace on the cloud connects a LinkedIn account by signing in
 * itself, on LinkedIn's own page, streamed from the Chrome the worker runs on
 * that account's dedicated address. LinkedGrow never asks for the password and
 * never stores it (AppSumo QA, 2026-12-04: typing a LinkedIn password into a
 * text field of ours disqualifies the listing).
 *
 * The dashboard sends what the person does, a click, some typed text, a key, a
 * scroll, and the worker replays it on the page. This file decides which of
 * those are allowed through, which is the whole security surface of the
 * window: it must be able to fill a login form and nothing else.
 */

export type LoginMethod = "window" | "password";

/**
 * Which way a workspace connects a LinkedIn account.
 *
 * Only an AppSumo workspace on the cloud gets the window. Every other account,
 * existing or new, keeps the form it has today (Nicolas, 2026-12-04), and a
 * self hosted instance never holds a deal.
 */
export function loginMethodFor(
  edition: Edition,
  owner: { dealSource?: string | null }
): LoginMethod {
  return edition === "cloud" && owner.dealSource === "appsumo" ? "window" : "password";
}

/** How long a window stays open in total. */
export const WINDOW_TTL_SECONDS = 15 * 60;

/** How long a live window survives once the dashboard stops watching it. */
export const WINDOW_IDLE_SECONDS = 90;

/**
 * How long a live window may go without a word from the worker.
 *
 * Chrome's screencast sends no frame while the page is still, so a frame is
 * no proof of life. The worker touches the row every 5 seconds instead
 * (worker/src/linkedin/window-pass.ts), and 20 seconds of silence means it is
 * gone: input sent then would wait in a table for a replay that never comes,
 * and it may be a password.
 */
export const WINDOW_QUIET_SECONDS = 20;

/**
 * Where a click on the picture lands on LinkedIn's page.
 *
 * Scaled to the frame's own size, which is the page's CSS pixels, and never to
 * the picture's pixels: the picture can be shrunk by the screencast and is
 * shown at whatever width the dialog has, while the worker clicks in the
 * page's coordinates. Clamped inside the frame, so a click on the very edge is
 * still accepted by parseWindowInput. Null while the picture has no size.
 */
export function framePoint(
  click: { x: number; y: number },
  shown: { left: number; top: number; width: number; height: number },
  frame: { width: number; height: number }
): { x: number; y: number } | null {
  if (shown.width <= 0 || shown.height <= 0 || frame.width <= 0 || frame.height <= 0) {
    return null;
  }
  const x = Math.floor(((click.x - shown.left) / shown.width) * frame.width);
  const y = Math.floor(((click.y - shown.top) / shown.height) * frame.height);
  return {
    x: Math.min(Math.max(x, 0), frame.width - 1),
    y: Math.min(Math.max(y, 0), frame.height - 1),
  };
}

/** Whether the worker behind a live window was heard from recently enough. */
export function isWindowAnswering(updatedAt: Date, now = new Date()): boolean {
  return now.getTime() - updatedAt.getTime() <= WINDOW_QUIET_SECONDS * 1000;
}

/** The keys a login form needs. Anything else is a way to drive a browser. */
export const WINDOW_KEYS = [
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Escape",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
] as const;
export type WindowKey = (typeof WINDOW_KEYS)[number];

export type WindowInput =
  | { kind: "click"; x: number; y: number }
  | { kind: "text"; text: string }
  | { kind: "key"; key: WindowKey }
  | { kind: "scroll"; dy: number };

const MAX_TEXT = 200;
const MAX_SCROLL = 2000;

function isWindowKey(value: unknown): value is WindowKey {
  return typeof value === "string" && (WINDOW_KEYS as readonly string[]).includes(value);
}

/**
 * One input from the dashboard, checked against the page it lands on, or
 * null when it is not something a person signing in would send.
 *
 * Coordinates are CSS pixels of the page the worker reported with the frame,
 * so a click can never land outside what the person was shown. Text excludes
 * control characters, because Enter and Tab have their own key events and a
 * newline typed into a field is never part of a login.
 */
export function parseWindowInput(
  body: unknown,
  frame: { width: number; height: number }
): WindowInput | null {
  if (typeof body !== "object" || body === null) return null;
  const input = body as Record<string, unknown>;

  switch (input.kind) {
    case "click": {
      const { x, y } = input;
      if (!Number.isInteger(x) || !Number.isInteger(y)) return null;
      const px = x as number;
      const py = y as number;
      if (px < 0 || py < 0 || px >= frame.width || py >= frame.height) return null;
      return { kind: "click", x: px, y: py };
    }
    case "text": {
      const { text } = input;
      if (typeof text !== "string") return null;
      const length = [...text].length;
      if (length === 0 || length > MAX_TEXT) return null;
      if (/[\u0000-\u001f\u007f]/.test(text)) return null;
      return { kind: "text", text };
    }
    case "key":
      return isWindowKey(input.key) ? { kind: "key", key: input.key } : null;
    case "scroll": {
      const { dy } = input;
      if (!Number.isInteger(dy)) return null;
      const value = dy as number;
      if (Math.abs(value) > MAX_SCROLL) return null;
      return { kind: "scroll", dy: value };
    }
    default:
      return null;
  }
}
