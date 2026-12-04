import { test } from "node:test";
import assert from "node:assert/strict";
import {
  effectivePlanFor,
  canAccessFeatureFor,
  agentQuotaForEdition,
  hasAgentSubscriptionFor,
  isDealActive,
  mayConnectAccountFor,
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

test("cloud: a prepaid deal opens the agents until the day it ends", () => {
  const c = "cloud" as const;
  const now = Date.UTC(2026, 11, 1);
  const nextYear = new Date(Date.UTC(2027, 10, 30));
  const lastYear = new Date(Date.UTC(2025, 10, 30));
  assert.equal(isDealActive(nextYear, now), true);
  assert.equal(isDealActive(nextYear.getTime(), now), true);
  assert.equal(isDealActive(lastYear, now), false);
  assert.equal(isDealActive(null, now), false);
  assert.equal(isDealActive(undefined, now), false);
  assert.equal(
    hasAgentSubscriptionFor(c, { stripeSubscriptionId: null, isAdmin: false, dealExpiresAt: nextYear }, now),
    true
  );
  assert.equal(
    hasAgentSubscriptionFor(c, { stripeSubscriptionId: null, isAdmin: false, dealExpiresAt: lastYear }, now),
    false
  );
});

test("cloud: connecting an account needs a plan, a running deal, or address credits", () => {
  const c = "cloud" as const;
  const base = { stripeSubscriptionId: null, isAdmin: false, dealExpiresAt: null };
  assert.equal(mayConnectAccountFor(c, { ...base, addressCredits: 0 }), false);
  assert.equal(mayConnectAccountFor(c, { ...base, addressCredits: 3 }), true);
  assert.equal(mayConnectAccountFor(c, { ...base, stripeSubscriptionId: "sub_1", addressCredits: 0 }), true);
  assert.equal(mayConnectAccountFor("self-hosted", { ...base, addressCredits: 0 }), true);
});
