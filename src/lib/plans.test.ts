import { test } from "node:test";
import assert from "node:assert/strict";
import {
  effectivePlanFor,
  canAccessFeatureFor,
  agentQuotaForEdition,
  hasAgentSubscriptionFor,
  mayConnectAccountFor,
  ACCOUNT_CREDIT_PACKS,
  ADDRESS_CREDIT_PACKS,
  effectiveAgentQuotaFor,
  isWithinLimitFor,
  isUnlimitedQuota,
} from "./plans";

test("self hosted: everything is business and unlimited", () => {
  const e = "self-hosted" as const;
  assert.equal(effectivePlanFor(e, { plan: "free", isAdmin: false }), "business");
  assert.equal(canAccessFeatureFor(e, "free", "abTesting"), true);
  assert.equal(agentQuotaForEdition(e, "free"), Number.MAX_SAFE_INTEGER);
  assert.equal(hasAgentSubscriptionFor(e, { stripeSubscriptionId: null, isAdmin: false }), true);
  assert.equal(effectiveAgentQuotaFor(e, "free", 0), Number.MAX_SAFE_INTEGER);
  assert.equal(isWithinLimitFor(e, "free", "postsPerMonth", 5), true);
  assert.equal(isUnlimitedQuota(Number.MAX_SAFE_INTEGER), true);
});

test("cloud: today's answers are unchanged", () => {
  const c = "cloud" as const;
  assert.equal(effectivePlanFor(c, { plan: "free", isAdmin: false }), "free");
  assert.equal(effectivePlanFor(c, { plan: "free", isAdmin: true }), "business");
  assert.equal(canAccessFeatureFor(c, "pro", "abTesting"), false);
  assert.equal(canAccessFeatureFor(c, "business", "abTesting"), true);
  assert.equal(agentQuotaForEdition(c, "pro"), 2);
  assert.equal(hasAgentSubscriptionFor(c, { stripeSubscriptionId: null, isAdmin: false }), false);
  assert.equal(hasAgentSubscriptionFor(c, { stripeSubscriptionId: "sub_1", isAdmin: false }), true);
  assert.equal(effectiveAgentQuotaFor(c, "business", 2), 5);
  assert.equal(effectiveAgentQuotaFor(c, "free", 4), 0);
  assert.equal(isWithinLimitFor(c, "free", "postsPerMonth", 5), false);
  assert.equal(isWithinLimitFor(c, "pro", "postsPerMonth", 5), true);
  assert.equal(isUnlimitedQuota(3), false);
});

test("cloud: an AppSumo licence opens the agents for life, nothing else does", () => {
  const c = "cloud" as const;
  assert.equal(hasAgentSubscriptionFor(c, { stripeSubscriptionId: null, isAdmin: false, dealSource: "appsumo" }), true);
  assert.equal(hasAgentSubscriptionFor(c, { stripeSubscriptionId: null, isAdmin: false, dealSource: null }), false);
});

test("cloud: connecting an account needs a plan or credits, a licence alone never buys an address", () => {
  const c = "cloud" as const;
  const base = { stripeSubscriptionId: null, isAdmin: false, dealSource: null };
  assert.equal(mayConnectAccountFor(c, { ...base, addressCredits: 0 }), false);
  assert.equal(mayConnectAccountFor(c, { ...base, addressCredits: 3 }), true);
  assert.equal(mayConnectAccountFor(c, { ...base, stripeSubscriptionId: "sub_1", addressCredits: 0 }), true);
  assert.equal(mayConnectAccountFor(c, { ...base, isAdmin: true, addressCredits: 0 }), true);
  // The licence holder, whatever else the row carries, connects only on a credit.
  const licence = { ...base, dealSource: "appsumo" };
  assert.equal(mayConnectAccountFor(c, { ...licence, addressCredits: 0 }), false);
  assert.equal(mayConnectAccountFor(c, { ...licence, addressCredits: 1 }), true);
  assert.equal(mayConnectAccountFor("self-hosted", { ...base, addressCredits: 0 }), true);
});

test("credit packs: an AppSumo credit is a whole account month at $29, a lifetime address month stays $5", () => {
  for (const pack of ACCOUNT_CREDIT_PACKS) assert.equal(pack.usd, pack.months * 29);
  assert.deepEqual(ADDRESS_CREDIT_PACKS.map((p) => [p.months, p.usd]), [[6, 30], [12, 55]]);
});
