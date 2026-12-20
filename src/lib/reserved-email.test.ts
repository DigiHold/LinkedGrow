import { test } from "node:test";
import assert from "node:assert/strict";
import { isThrowawayEmail } from "./reserved-email";

test("reserved test domains and public throwaway inboxes are refused, real ones are not", () => {
  for (const e of ["a@example.com", "a@sub.example.org", "a@box.test", "lgprobe1@mailinator.com", "x@YOPMAIL.com", "y@eu.mailinator.com"]) {
    assert.equal(isThrowawayEmail(e), true, e);
  }
  for (const e of ["owner@gmail.com", "ceo@acme.io", "me@notmailinator.com", "a@example.company"]) {
    assert.equal(isThrowawayEmail(e), false, e);
  }
});
