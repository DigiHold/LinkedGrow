import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * Asserted on the source, like fulfil.test.ts: what matters is the order of a
 * few statements around money, and a mock of the supplier would be written
 * with the same assumptions as the code.
 */
const src = readFileSync(new URL("./renew-proxies.ts", import.meta.url), "utf8");

test("an address paid by credit is renewed only while a credit is left", () => {
  assert.match(src, /address_credits/, "the pass never reads the workspace's credits");
  assert.match(
    src,
    /deserves\s*=\s*bound && String\(row\.status\) === "active" && \(paying \|\| credits > 0\)/,
    "a workspace with credits is not considered for renewal, or one without is"
  );
});

test("the credit is taken before the renewal is paid and given back if it fails", () => {
  const take = src.indexOf("takeAddressCredit(");
  const make = src.indexOf('"prolong/make/isp"');
  const giveBack = src.indexOf("giveBackAddressCredit(");
  assert.ok(take > 0 && take < make, "the credit is not taken before the renewal is paid");
  assert.ok(giveBack > make, "a renewal that failed keeps the credit it took");
});

test("the renewal sends the supplier's address id as it came, never through Number()", () => {
  assert.doesNotMatch(src, /Number\(item\.id\)/, "a v2 id is a hex string and Number() makes it NaN");
  assert.match(src, /prolongBody\(\[String\(item\.id\)\], PERIOD\)/, "the renewal does not send the supplier's id");
});
