import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { runMigrations } from "./db/migrate";

test("an assistant reads and marks how a lead turned out", async (t) => {
  process.env.TURSO_DATABASE_URL = "file::memory:";
  process.env.AUTH_SECRET = "mcp-outcome-test-secret";
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";

  const { db } = await import("./db");
  const client = db.$client;
  t.after(() => client.close());
  await runMigrations(client, join(process.cwd(), "docker", "migrations"));
  // The rate limiters start a cleanup interval when the route loads.
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse("2026-03-16T09:00:00Z") });
  const { generateApiKey } = await import("./api-auth");
  const { key, prefix, hash } = generateApiKey();
  await client.executeMultiple(`
    INSERT INTO users (id, email) VALUES ('owner', 'owner@example.com'), ('stranger', 'stranger@example.com');
    INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix) VALUES ('key', 'owner', 'Assistant', '${hash}', '${prefix}');
    INSERT INTO linkedin_accounts (id, workspace_id, created_by, email, password_encrypted, country, created_at, updated_at)
      VALUES ('account', 'owner', 'owner', 'owner@example.com', 'x', 'PT', 1, 1),
             ('elsewhere', 'stranger', 'stranger', 'stranger@example.com', 'x', 'PT', 1, 1);
    INSERT INTO agents (id, workspace_id, created_by, linkedin_account_id, name, created_at, updated_at)
      VALUES ('agent', 'owner', 'owner', 'account', 'Probe', 1, 1),
             ('foreign', 'stranger', 'stranger', 'elsewhere', 'Foreign', 1, 1);
    INSERT INTO agent_leads (id, workspace_id, agent_id, profile_id, profile_url, full_name, step, found_at, created_at, updated_at)
      VALUES ('a', 'owner', 'agent', 'a', 'https://example.com/a', 'Ana Silva', 'replied', 1, 1, 1),
             ('b', 'owner', 'agent', 'b', 'https://example.com/b', 'Jo', 'replied', 1, 1, 1),
             ('orphan', 'owner', NULL, 'o', 'https://example.com/o', 'Agent deleted', 'replied', 1, 1, 1),
             ('theirs', 'stranger', 'foreign', 't', 'https://example.com/t', 'Not yours', 'replied', 1, 1, 1);
    INSERT INTO agent_messages (id, workspace_id, agent_id, lead_id, direction, body, sent_at, created_at)
      VALUES ('m', 'owner', 'agent', 'a', 'in', 'Tuesday works', 1, 1);
  `);

  const { POST } = await import("../app/api/mcp/route");
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await POST(new NextRequest("http://localhost:3000/api/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));
    const { result, error } = await response.json();
    assert.equal(error, undefined, error?.message);
    return { text: result.content[0].text as string, isError: result.isError as boolean };
  };
  const rows = async (sql: string) =>
    (await client.execute(sql)).rows.map((row) => Object.values(row));
  const history = () => rows("SELECT lead_id, outcome, recorded_at FROM agent_lead_outcomes ORDER BY id");
  const events = () => rows("SELECT agent_id, lead_id, type, message FROM agent_events ORDER BY rowid");

  await t.test("a lead nobody marked says so", async () => {
    assert.match((await call("get_lead", { id: "a" })).text, /^outcome: not marked$/m);
    assert.match((await call("list_replies", {})).text, /^outcome: not marked$/m);
    assert.equal((await call("list_leads", { outcome: "meeting" })).text.includes("id: a"), false);
  });

  await t.test("a booked call that becomes a client keeps both steps", async () => {
    assert.equal((await call("mark_outcome", { leadId: "a", outcome: "meeting" })).isError, false);
    t.mock.timers.setTime(Date.parse("2026-03-17T14:30:00Z"));
    assert.equal((await call("mark_outcome", { leadId: "a", outcome: "customer" })).isError, false);
    assert.deepEqual(await history(), [
      ["a", "meeting", Date.parse("2026-03-16T09:00:00Z") / 1000],
      ["a", "customer", Date.parse("2026-03-17T14:30:00Z") / 1000],
    ]);
    assert.deepEqual(await events(), [
      ["agent", "a", "mcp", "Your assistant marked a lead: booked a call"],
      ["agent", "a", "mcp", "Your assistant marked a lead: became a client"],
    ]);
  });

  await t.test("every read tool shows it, and list_leads can filter on it", async () => {
    assert.match(
      (await call("get_lead", { id: "a" })).text,
      /^outcome: customer, marked 2026-03-17T14:30:00\.000Z$/m
    );
    assert.match((await call("list_replies", {})).text, /^outcome: customer$/m);
    const clients = (await call("list_leads", { outcome: "customer" })).text;
    assert.match(clients, /^id: a$/m);
    assert.match(clients, /^outcome: customer$/m);
    assert.doesNotMatch(clients, /^id: b$/m);
    // An outcome that does not exist must not come back as every lead.
    assert.equal((await call("list_leads", { outcome: "won" })).isError, true);
  });

  await t.test("the outcome a lead already has changes nothing", async () => {
    const before = [await history(), await events(), await rows("SELECT outcome_at, updated_at FROM agent_leads WHERE id = 'a'")];
    assert.equal((await call("mark_outcome", { leadId: "a", outcome: "customer" })).isError, false);
    assert.deepEqual(
      [await history(), await events(), await rows("SELECT outcome_at, updated_at FROM agent_leads WHERE id = 'a'")],
      before
    );
  });

  await t.test("a refused call writes nothing", async () => {
    const before = [await history(), await events()];
    for (const args of [
      { leadId: "b", outcome: "won" },
      { leadId: "b" },
      { outcome: "customer" },
      { leadId: "missing", outcome: "customer" },
      { leadId: "theirs", outcome: "customer" },
      { leadId: "orphan", outcome: "customer" },
    ]) {
      assert.equal((await call("mark_outcome", args)).isError, true, JSON.stringify(args));
    }
    assert.deepEqual([await history(), await events()], before);
    assert.deepEqual(
      await rows("SELECT id FROM agent_leads WHERE outcome IS NOT NULL"),
      [["a"]]
    );
  });
});
