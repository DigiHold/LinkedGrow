import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fingerprintFor } from "./fingerprint.ts";
import { launchSize } from "./driver.ts";

/**
 * A session that dies at the address check closes the browser it launched.
 *
 * Read off the source, the way the session rules in safety/human-input.test.ts are, because the
 * failure needs a real Chrome behind a dead proxy. On 2026-10-28 one account's address answered
 * neither lookup, the check threw before the comparison that closes the browser, and the agent pass
 * left a Chrome behind every five minutes: 27 of them on one profile by 11:00.
 */

const src = readFileSync(new URL("./driver.ts", import.meta.url), "utf8");

test("a session whose address cannot be read closes the browser it launched", () => {
  const call = src.indexOf("await publicIp(page)");
  assert.ok(call > 0, "the session never reads its own address");
  assert.match(
    src.slice(call, call + 700),
    /catch[\s\S]{0,500}?context\.close\(\)/,
    "a failed address lookup leaves the browser open"
  );
});

/**
 * Only the sign in window changes size. Every agent, publish and insights
 * session keeps the persona's emulated viewport and the window that matches
 * it, exactly as before the window existed. The sign in window runs with no
 * emulation at all, so the page follows its real window through every
 * navigation of a sign in (a window sized by emulation snaps back on the next
 * page) and its inner and outer sizes agree.
 */
test("agent sessions keep the persona's viewport and window", () => {
  process.env.SCREEN_SIZE = "2560x1440";
  const fp = fingerprintFor("acc-1", "FR", "Europe/Paris");
  const size = launchSize(fp);
  const expected = {
    width: Math.min(fp.viewport.width, 2560),
    height: Math.min(fp.viewport.height, 1440),
  };
  assert.deepEqual(size.viewport, expected);
  assert.deepEqual(size.window, expected);
});

test("a sign in window session is not emulated and opens at the size it asks for", () => {
  process.env.SCREEN_SIZE = "2560x1440";
  const fp = fingerprintFor("acc-1", "FR", "Europe/Paris");
  const size = launchSize(fp, { width: 1280, height: 900 });
  assert.equal(size.viewport, null);
  assert.deepEqual(size.window, { width: 1280, height: 900 });
});

test("a requested window is never larger than the display either", () => {
  process.env.SCREEN_SIZE = "1024x768";
  const fp = fingerprintFor("acc-1", "FR", "Europe/Paris");
  assert.deepEqual(launchSize(fp, { width: 1280, height: 900 }).window, { width: 1024, height: 768 });
});
