import { test } from "node:test";
import assert from "node:assert/strict";
import { balanceCoverage } from "./balance-topup.ts";

test("the low balance email says what the balance still pays for", () => {
  assert.match(balanceCoverage(14.4), /still pays for at least 4 more address purchases or renewals \(\$2\.50 to \$3\.50 each/);
  assert.match(balanceCoverage(4), /at least 1 more address purchase or renewal \(/);
  assert.match(balanceCoverage(3), /may not pay for the next address purchase or renewal/);
  assert.match(balanceCoverage(0), /no longer pays for a single address purchase or renewal/);
});
