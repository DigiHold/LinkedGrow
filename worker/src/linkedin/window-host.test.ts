import { test } from "node:test";
import assert from "node:assert/strict";
import { isLinkedInHost, shouldWriteFrame, isSignedInUrl } from "./window-host.ts";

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
