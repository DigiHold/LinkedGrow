import { test } from "node:test";
import assert from "node:assert/strict";
import {
  WINDOW_EMAIL_MS,
  WINDOW_EMAIL_RETRY_MS,
  WINDOW_HEARTBEAT_MS,
  WINDOW_SWEEP_MS,
  isDue,
  isLinkedInHost,
  isSignedInUrl,
  streamWindowSize,
  shouldWriteFrame,
} from "./window-host.ts";

/**
 * The streamed Chrome is a login window, not a browser. A link on LinkedIn's
 * page that leads anywhere else is turned back, so nobody can browse the web
 * from our server on a customer's dedicated address.
 */
test("LinkedIn and its subdomains are allowed over https", () => {
  assert.equal(isLinkedInHost("https://www.linkedin.com/login"), true);
  assert.equal(isLinkedInHost("https://linkedin.com/feed/"), true);
  assert.equal(isLinkedInHost("https://fr.linkedin.com/checkpoint/challenge"), true);
});

test("lookalikes, other sites and blank pages are not", () => {
  assert.equal(isLinkedInHost("https://linkedin.com.evil.io/login"), false);
  assert.equal(isLinkedInHost("https://evillinkedin.com/login"), false);
  assert.equal(isLinkedInHost("http://www.linkedin.com/login"), false);
  assert.equal(isLinkedInHost("https://www.google.com/"), false);
  assert.equal(isLinkedInHost("about:blank"), false);
  assert.equal(isLinkedInHost("not a url"), false);
});

test("a frame is written at most every 300 ms", () => {
  assert.equal(shouldWriteFrame(0, 1_000), true);
  assert.equal(shouldWriteFrame(1_000, 1_299), false);
  assert.equal(shouldWriteFrame(1_000, 1_300), true);
  assert.equal(shouldWriteFrame(1_000, 1_100, 50), true);
});

/**
 * Signed in means LinkedIn let the person through: the session cookie is
 * there and the page is no longer the login form or one of its challenges.
 */
test("the login form and its challenges are not signed in", () => {
  assert.equal(isSignedInUrl("https://www.linkedin.com/feed/"), true);
  assert.equal(isSignedInUrl("https://www.linkedin.com/in/someone/"), true);
  assert.equal(isSignedInUrl("https://www.linkedin.com/login"), false);
  assert.equal(isSignedInUrl("https://www.linkedin.com/login?fromSignIn=true"), false);
  assert.equal(isSignedInUrl("https://www.linkedin.com/checkpoint/challenge/abc"), false);
  assert.equal(isSignedInUrl("https://www.linkedin.com/uas/login-submit"), false);
  assert.equal(isSignedInUrl("https://www.linkedin.com/authwall"), false);
  assert.equal(isSignedInUrl("https://www.google.com/"), false);
});

/**
 * The sweep, the sign out emails and the heartbeat each run on their own clock
 * inside a loop that turns every 2 seconds. Something never run is due at
 * once, and nothing is due again before its interval has passed.
 */
test("a task is due once its interval has passed since it last ran", () => {
  assert.equal(isDue(0, 1_000, 60_000), false);
  assert.equal(isDue(0, 60_000, 60_000), true);
  assert.equal(isDue(10_000, 69_999, 60_000), false);
  assert.equal(isDue(undefined, 5, 60_000), true);
});

test("the window's clocks are the ones the review asked for", () => {
  assert.equal(WINDOW_HEARTBEAT_MS, 5_000);
  assert.ok(WINDOW_SWEEP_MS >= 30_000 && WINDOW_SWEEP_MS <= 60_000);
  assert.equal(WINDOW_EMAIL_MS, 60_000);
  assert.equal(WINDOW_EMAIL_RETRY_MS, 60 * 60 * 1000);
});

/**
 * The sign in window streams from a laptop sized window, so the login page is
 * readable once the dashboard shows it. It is never taller or wider than the
 * screen the persona reports, less a taskbar: a window bigger than its own
 * screen does not exist on a real machine.
 */
test("a sign in window is a laptop window that fits the persona's screen", () => {
  assert.deepEqual(streamWindowSize({ width: 2560, height: 1440 }), { width: 1280, height: 900 });
  assert.deepEqual(streamWindowSize({ width: 1728, height: 1117 }), { width: 1280, height: 900 });
  assert.deepEqual(streamWindowSize({ width: 1512, height: 982 }), { width: 1280, height: 900 });
  assert.deepEqual(streamWindowSize({ width: 1536, height: 864 }), { width: 1280, height: 824 });
});
