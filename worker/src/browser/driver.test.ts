import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fingerprintFor, userAgentFor } from "./fingerprint.ts";
import { launchSize, majorVersion } from "./driver.ts";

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

/**
 * The user agent says the version of the installed Chrome, as the client hints do.
 *
 * It was fixed at 141 while the server ran 151, so every request carried both numbers.
 */
test("the version is read from Google Chrome and from Chromium", () => {
  assert.equal(majorVersion("Google Chrome 151.0.7922.71 \n"), 151);
  assert.equal(majorVersion("Chromium 143.0.7499.169 built on Debian GNU/Linux 12 (bookworm)\n"), 143);
  assert.equal(majorVersion("command not found"), null);
});

test("a Chrome update changes the version in the user agent and nothing else", () => {
  const fp = fingerprintFor("acc-1", "FR", "Europe/Paris");
  const before = userAgentFor(fp, 151);
  assert.match(before, /^Mozilla\/5\.0 \((Macintosh|Windows NT)[^)]*\) .* Chrome\/151\.0\.0\.0 Safari\/537\.36$/);
  assert.equal(userAgentFor(fp, 152), before.replace("Chrome/151.", "Chrome/152."));
});

test("no Chrome version is written in the browser layer", () => {
  for (const file of ["./driver.ts", "./fingerprint.ts"]) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"), /Chrome\/\d/);
  }
});
