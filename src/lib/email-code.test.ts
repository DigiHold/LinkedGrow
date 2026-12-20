import { test } from "node:test";
import assert from "node:assert/strict";
import { checkEmailCode, hashEmailCode, newEmailCode, EMAIL_CODE_MAX_ATTEMPTS } from "./email-code";

const SECRET = "email-code-test-secret";
const NOW = 1_800_000_000_000;
const later = new Date(NOW + 60_000);

test("a new code is always 6 digits", () => {
  for (let i = 0; i < 200; i++) assert.match(newEmailCode(), /^\d{6}$/);
});

test("the right code passes, a wrong one or another account's does not", () => {
  const state = { hash: hashEmailCode("u1", "123456", SECRET), expiresAt: later, attempts: 0 };
  assert.equal(checkEmailCode(state, "u1", "123456", SECRET, NOW), "ok");
  assert.equal(checkEmailCode(state, "u1", "654321", SECRET, NOW), "wrong");
  assert.equal(checkEmailCode(state, "u2", "123456", SECRET, NOW), "wrong");
});

test("an expired, cleared or exhausted code never passes, even when right", () => {
  const hash = hashEmailCode("u1", "123456", SECRET);
  assert.equal(checkEmailCode({ hash, expiresAt: new Date(NOW - 1), attempts: 0 }, "u1", "123456", SECRET, NOW), "expired");
  assert.equal(checkEmailCode({ hash: null, expiresAt: later, attempts: 0 }, "u1", "123456", SECRET, NOW), "expired");
  assert.equal(
    checkEmailCode({ hash, expiresAt: later, attempts: EMAIL_CODE_MAX_ATTEMPTS }, "u1", "123456", SECRET, NOW),
    "locked",
  );
});
