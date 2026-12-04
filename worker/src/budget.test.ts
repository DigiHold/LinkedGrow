import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import type { AgentContext } from "./config.ts";
import { setDbForTests, db, paysByCreditColumn } from "./db.ts";
import { invalidateInstance } from "./instance.ts";
import { assertBudget, BudgetExceededError, CREDIT_ACCOUNT_MONTHLY_CEILING_USD, monthlyPool } from "./ai.ts";

/**
 * Who pays for a second agent on one LinkedIn account.
 *
 * A subscriber pays for every agent it adds, so each one brings its own monthly
 * share of the pool. A workspace that pays its account months with credits
 * (the AppSumo licence: no subscription, not an admin) pays one credit per
 * account and nothing per agent, so the agents it stacks on that account share
 * the one pool. Before 2026-12-04 two or three agents on one account doubled
 * or tripled the AI that one credit exposed on Nicolas's key. The same day
 * Nicolas set that one pool at $9 a month, under the $12 a subscriber's agent
 * brings.
 */

test("a workspace paying by credit gets the same $9 pool with 1, 2 or 3 agents on the account", () => {
  assert.equal(CREDIT_ACCOUNT_MONTHLY_CEILING_USD, 9);
  assert.equal(monthlyPool(12, 1, true), 9);
  assert.equal(monthlyPool(12, 2, true), 9);
  assert.equal(monthlyPool(12, 3, true), 9);
  // A lower instance cap still wins: the credit ceiling only ever lowers the pool.
  assert.equal(monthlyPool(6, 2, true), 6);
});

test("a subscriber keeps one share of the pool per agent on the account", () => {
  assert.equal(monthlyPool(12, 1, false), 12);
  assert.equal(monthlyPool(12, 2, false), 24);
  assert.equal(monthlyPool(12, 3, false), 36);
  // An account the count has not reached yet still gets one share, as before.
  assert.equal(monthlyPool(12, 0, false), 12);
});

/** The columns the clause reads, with one workspace for each way of paying. */
async function seedUsers(): Promise<void> {
  setDbForTests(createClient({ url: ":memory:" }));
  await db().execute(`CREATE TABLE users (
    id TEXT PRIMARY KEY, plan TEXT NOT NULL DEFAULT 'pro', stripe_subscription_id TEXT,
    is_lifetime_deal INTEGER NOT NULL DEFAULT 0, is_admin INTEGER NOT NULL DEFAULT 0, deal_source TEXT)`);
  await db().execute(`INSERT INTO users (id, plan, stripe_subscription_id, is_lifetime_deal, is_admin, deal_source) VALUES
    ('admin', 'business', NULL, 0, 1, NULL),
    ('subscriber', 'pro', 'sub_1', 0, 0, NULL),
    ('appsumo', 'business', NULL, 0, 0, 'appsumo'),
    ('appsumo-blank', 'business', '', 0, 0, 'appsumo'),
    ('lifetime-subscriber', 'pro', 'sub_2', 1, 0, NULL)`);
}

async function paysByCredit(edition: "cloud" | "self-hosted", userId: string): Promise<number> {
  const { rows } = await db().execute({
    sql: `SELECT ${paysByCreditColumn(edition)} AS credit FROM (SELECT ? AS uid) x LEFT JOIN users u ON u.id = x.uid`,
    args: [userId],
  });
  return Number(rows[0]?.credit);
}

test("in the cloud, a workspace pays by credit when it is neither an admin nor a subscriber", async () => {
  await seedUsers();
  assert.equal(await paysByCredit("cloud", "admin"), 0);
  assert.equal(await paysByCredit("cloud", "subscriber"), 0);
  assert.equal(await paysByCredit("cloud", "lifetime-subscriber"), 0);
  assert.equal(await paysByCredit("cloud", "appsumo"), 1);
  // An emptied subscription id is no subscription, the same reading as renewClause.
  assert.equal(await paysByCredit("cloud", "appsumo-blank"), 1);
  setDbForTests(null);
});

test("self hosted, nobody pays by credit, so every pool is sized as before", async () => {
  assert.equal(paysByCreditColumn("self-hosted"), "0");
  await seedUsers();
  for (const id of ["admin", "subscriber", "appsumo", "appsumo-blank", "lifetime-subscriber"]) {
    assert.equal(await paysByCredit("self-hosted", id), 0, id);
  }
  setDbForTests(null);
});

/** Two agents on one account, $8 spent this month by the other agent, nothing today by this one. */
async function seedSpend(): Promise<void> {
  setDbForTests(createClient({ url: ":memory:" }));
  invalidateInstance();
  // Both editions resolve to a $1 daily cap and a $12 monthly cap here: the
  // cloud from its constants, self hosted from this row.
  await db().execute(`CREATE TABLE instance_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    agent_daily_cap_usd REAL NOT NULL DEFAULT 1.0, account_monthly_cap_usd REAL NOT NULL DEFAULT 12.0)`);
  await db().execute(`INSERT INTO instance_settings (id, agent_daily_cap_usd, account_monthly_cap_usd) VALUES (1, 1, 12)`);
  await db().execute(`CREATE TABLE agent_ai_usage (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, linkedin_account_id TEXT NOT NULL,
    model TEXT NOT NULL, purpose TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
    cost_usd REAL NOT NULL, created_at INTEGER NOT NULL)`);
  await db().execute({
    sql: `INSERT INTO agent_ai_usage VALUES ('u1', 'ws', 'agent-b', 'acct', 'model', 'score', 0, 0, 8, ?)`,
    args: [Math.floor(Date.now() / 1000) - 3 * 86_400],
  });
}

function ctx(paysByCredit: boolean): AgentContext {
  return { agentId: "agent-a", workspaceId: "ws", linkedinAccountId: "acct", agentsOnAccount: 2, paysByCredit } as AgentContext;
}

test("the budget check applies the shared pool to a credit account and the doubled one to a subscriber", async () => {
  await seedSpend();
  const overMonth = (e: unknown): boolean => e instanceof BudgetExceededError && e.window === "month";
  // A subscriber with 2 agents: $24 pool, discovery stops at $19.20, so $8 passes.
  await assertBudget(ctx(false), "score");
  // Paying by credit: one $9 pool, discovery stops at $7.20, so $8 is over.
  await assert.rejects(assertBudget(ctx(true), "score"), overMonth);
  // The conversation reserve is untouched: a reply still runs up to the full $9.
  await assertBudget(ctx(true), "converse");
  // $9.50 spent: the credit account's replies stop too, the subscriber's discovery does not.
  await db().execute({
    sql: `INSERT INTO agent_ai_usage VALUES ('u2', 'ws', 'agent-b', 'acct', 'model', 'converse', 0, 0, 1.5, ?)`,
    args: [Math.floor(Date.now() / 1000) - 2 * 86_400],
  });
  await assert.rejects(assertBudget(ctx(true), "converse"), overMonth);
  await assertBudget(ctx(false), "score");
  setDbForTests(null);
  invalidateInstance();
});
