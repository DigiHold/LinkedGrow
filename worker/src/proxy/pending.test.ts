import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { db, setDbForTests } from "../db.ts";
import { claimFromPool, nextAttemptAfter, pendingToFulfil } from "./fulfil.ts";

async function freshDb(): Promise<void> {
  setDbForTests(createClient({ url: ":memory:" }));
  await db().batch([
    `CREATE TABLE users (
       id TEXT PRIMARY KEY, plan TEXT NOT NULL DEFAULT 'free',
       stripe_subscription_id TEXT, is_lifetime_deal INTEGER NOT NULL DEFAULT 0,
       is_admin INTEGER NOT NULL DEFAULT 0, deal_source TEXT,
       address_credits INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE linkedin_accounts (
       id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, proxy_allocation_id TEXT, updated_at INTEGER)`,
    `CREATE TABLE proxy_allocations (
       id TEXT PRIMARY KEY, workspace_id TEXT, country TEXT NOT NULL,
       provider_ref TEXT, status TEXT NOT NULL, linkedin_account_id TEXT,
       expires_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER)`,
  ]);
}

async function waiting(id: string, user: string, createdAt: number, providerRef: string | null = null) {
  await db().execute({
    sql: `INSERT INTO linkedin_accounts (id, workspace_id) VALUES (?, ?)`,
    args: [`acct-${id}`, user],
  });
  await db().execute({
    sql: `INSERT INTO proxy_allocations (id, workspace_id, country, provider_ref, status, linkedin_account_id, created_at)
          VALUES (?, ?, 'FR', ?, 'ordering', ?, ?)`,
    args: [id, user, providerRef, `acct-${id}`, createdAt],
  });
}

/**
 * On 2026-12-04, 5 of the 11 addresses waiting to be bought belonged to
 * accounts that no longer paid. The pass bought in creation order with no
 * other test, so the $20 just put on the supplier balance would have gone to
 * them first, before the 2 paying customers behind them in the queue.
 */
test("only an account that still pays gets an address bought for it", async () => {
  await freshDb();
  const now = Math.floor(Date.now() / 1000);
  await db().batch([
    `INSERT INTO users (id, stripe_subscription_id) VALUES ('subscriber', 'sub_1')`,
    `INSERT INTO users (id, is_lifetime_deal) VALUES ('lifetime', 1)`,
    `INSERT INTO users (id) VALUES ('cancelled')`,
    `INSERT INTO users (id, deal_source) VALUES ('appsumo', 'appsumo')`,
    `INSERT INTO users (id, deal_source, address_credits) VALUES ('appsumo-credit', 'appsumo', 1)`,
  ]);
  await waiting("a-cancelled", "cancelled", 1);
  await waiting("b-subscriber", "subscriber", 2);
  await waiting("c-lifetime", "lifetime", 3);
  await waiting("d-appsumo", "appsumo", 4);
  await waiting("e-appsumo-credit", "appsumo-credit", 5);

  // The lifetime holder gets nothing bought either: a licence paid for the
  // posting tools once, not for an address every month (Nicolas, 2026-12-04).
  // An AppSumo licence is for life too, so it is served only with a credit,
  // and pays with it.
  const rows = await pendingToFulfil("cloud");
  assert.deepEqual(
    rows.map((r) => [r.id, r.funding]),
    [["b-subscriber", "plan"], ["e-appsumo-credit", "credit"]]
  );
  // A self hosted instance bills nobody: everything waiting is its operator's.
  assert.equal((await pendingToFulfil("self-hosted")).length, 5);
});

/**
 * A Pro customer deleted his LinkedIn account on 2026-12-01 while its address
 * was still waiting, and the waiting row stayed behind with nobody attached.
 * Buying for it would pay for an address no account can use.
 */
test("a waiting row whose LinkedIn account is gone is never bought", async () => {
  await freshDb();
  await db().execute(`INSERT INTO users (id, stripe_subscription_id) VALUES ('subscriber', 'sub_1')`);
  await db().execute({
    sql: `INSERT INTO proxy_allocations (id, workspace_id, country, provider_ref, status, linkedin_account_id, created_at)
          VALUES ('orphan', 'subscriber', 'US', NULL, 'ordering', NULL, 1)`,
    args: [],
  });
  await waiting("kept", "subscriber", 2);
  const rows = await pendingToFulfil("cloud");
  assert.deepEqual(rows.map((r) => r.id), ["kept"]);
});

/**
 * A lifetime holder with address credits gets the address, paid by a credit
 * rather than by Nicolas; one without credits gets nothing bought.
 */
test("a workspace with address credits is served, and says it pays by credit", async () => {
  await freshDb();
  await db().batch([
    `INSERT INTO users (id, stripe_subscription_id) VALUES ('subscriber', 'sub_1')`,
    `INSERT INTO users (id, is_lifetime_deal, address_credits) VALUES ('ltd-credits', 1, 2)`,
    `INSERT INTO users (id, is_lifetime_deal, address_credits) VALUES ('ltd-empty', 1, 0)`,
  ]);
  await waiting("a-subscriber", "subscriber", 1);
  await waiting("b-ltd-credits", "ltd-credits", 2);
  await waiting("c-ltd-empty", "ltd-empty", 3);
  const rows = await pendingToFulfil("cloud");
  assert.deepEqual(
    rows.map((r) => [r.id, r.ownerId, r.funding]),
    [
      ["a-subscriber", "subscriber", "plan"],
      ["b-ltd-credits", "ltd-credits", "credit"],
    ]
  );
});

test("an order that was already paid is still finished, whoever owns it now", async () => {
  // Its money has left: the only thing left to do is collect the address.
  await freshDb();
  await db().execute(`INSERT INTO users (id) VALUES ('cancelled')`);
  await waiting("paid", "cancelled", 1, "5141348");
  const rows = await pendingToFulfil("cloud");
  assert.deepEqual(rows.map((r) => [r.id, r.providerRef]), [["paid", "5141348"]]);
});

/**
 * The same pass failed 42,059 times in 24 hours after v1 was switched off,
 * every attempt a call to the supplier. A row that fails waits longer each
 * time, up to half an hour, and a success clears it.
 */
test("a row that keeps failing is tried less and less often", () => {
  const now = 1_000_000;
  assert.equal(nextAttemptAfter(1, now), now + 60_000);
  assert.equal(nextAttemptAfter(2, now), now + 120_000);
  assert.equal(nextAttemptAfter(3, now), now + 240_000);
  assert.equal(nextAttemptAfter(20, now), now + 30 * 60_000);
});

/**
 * On 2026-12-26 an account that asked for a new address was given back the one it had just returned,
 * which the supplier had cut five weeks before.
 */
test("an address that has lapsed is never handed out as a spare", async () => {
  await freshDb();
  const now = Math.floor(Date.now() / 1000);
  await waiting("order", "subscriber", 1);
  const spare = (id: string, expires: number) =>
    db().execute({
      sql: `INSERT INTO proxy_allocations (id, country, provider_ref, status, expires_at, created_at)
            VALUES (?, 'FR', 'ref', 'active', ?, 1)`,
      args: [id, expires],
    });
  await spare("lapsed", now - 86_400);
  await spare("lapsing", now + 86_400);
  assert.equal(await claimFromPool({ id: "order", country: "FR" }), false);

  await spare("good", now + 20 * 86_400);
  assert.equal(await claimFromPool({ id: "order", country: "FR" }), true);
  const { rows } = await db().execute("SELECT proxy_allocation_id FROM linkedin_accounts WHERE id = 'acct-order'");
  assert.equal(rows[0]?.proxy_allocation_id, "good");
});
