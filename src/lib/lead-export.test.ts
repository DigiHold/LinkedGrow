import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import nextHeaders from "next/headers";
import { NextRequest } from "next/server";
import { runMigrations } from "./db/migrate";

test("the leads CSV keeps the step and adds the outcome and the day it was recorded", async (t) => {
  process.env.TURSO_DATABASE_URL = "file::memory:";
  process.env.AUTH_SECRET = "lead-export-test-secret";
  process.env.AUTH_TRUST_HOST = "true";
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";

  const { db } = await import("./db");
  const client = db.$client;
  t.after(() => client.close());
  // Both leads exist before 009 adds the outcome history, as on an upgraded instance.
  const migrations = join(process.cwd(), "docker", "migrations");
  const beforeHistory = mkdtempSync(join(tmpdir(), "lg-export-"));
  for (const file of readdirSync(migrations).filter((name) => name < "009")) {
    copyFileSync(join(migrations, file), join(beforeHistory, file));
  }
  await runMigrations(client, beforeHistory);
  await client.executeMultiple(`
    INSERT INTO users (id, email) VALUES ('owner', 'owner@example.com');
    INSERT INTO linkedin_accounts (id, workspace_id, created_by, email, password_encrypted, country, created_at, updated_at)
      VALUES ('account', 'owner', 'owner', 'owner@example.com', 'x', 'PT', 1, 1);
    INSERT INTO agents (id, workspace_id, created_by, linkedin_account_id, name, created_at, updated_at)
      VALUES ('agent', 'owner', 'owner', 'account', 'Probe', 1, 1);
    INSERT INTO agent_leads (id, workspace_id, agent_id, profile_id, profile_url, full_name, step, found_at, outcome, outcome_at, created_at, updated_at)
      VALUES ('a', 'owner', 'agent', 'a', 'https://example.com/a', 'Ana, Silva', 'replied', unixepoch('2026-03-10'), 'customer', unixepoch('2026-03-15 23:59:59'), 1, 1),
             ('b', 'owner', 'agent', 'b', 'https://example.com/b', 'Jo', 'replied', unixepoch('2026-03-09'), NULL, NULL, 1, 1);
  `);
  await runMigrations(client, migrations);

  const { createSessionToken, sessionCookieName } = await import("./session-cookie");
  const token = await createSessionToken({
    id: "owner", email: "owner@example.com", name: null, image: null,
    plan: "free", twoFactorEnabled: false, isAdmin: false,
  }, process.env.AUTH_SECRET);
  const request = new NextRequest("http://localhost:3000/api/agents/agent/leads/export", {
    headers: { cookie: `${sessionCookieName()}=${token}`, host: "localhost:3000" },
  });
  t.mock.method(nextHeaders, "headers", async () => request.headers);
  // The rate limiter starts a cleanup interval when the route loads.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { GET } = await import("../app/api/agents/[id]/leads/export/route");
  const response = await GET(request, { params: Promise.resolve({ id: "agent" }) });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.text()).split("\r\n"), [
    "Name,Job title,Company,Location,Profile,Match score,Why it matched,Signal,Signal link,Step,Found on,Outcome,Outcome recorded on",
    '"Ana, Silva",,,,https://example.com/a,,,,,replied,2026-03-10,customer,2026-03-15',
    "Jo,,,,https://example.com/b,,,,,replied,2026-03-09,,",
  ]);

  // The request the Replies page sends when an outcome is picked.
  const { PATCH } = await import("../app/api/agents/[id]/leads/route");
  const mark = async (agent: string, lead: string, outcome: string) => {
    const marked = await PATCH(new NextRequest(`http://localhost:3000/api/agents/${agent}/leads`, {
      method: "PATCH",
      headers: request.headers,
      body: JSON.stringify({ action: "outcome", leadId: lead, outcome }),
    }), { params: Promise.resolve({ id: agent }) });
    assert.equal(marked.status, 200);
  };
  const history = () =>
    GET(new NextRequest(`${request.url}?history=1`, { headers: request.headers }), {
      params: Promise.resolve({ id: "agent" }),
    });

  await t.test("the outcome history keeps a booked call after the lead becomes a client", async (t) => {
    await client.executeMultiple(`
      INSERT INTO agents (id, workspace_id, created_by, linkedin_account_id, name, created_at, updated_at)
        VALUES ('other', 'owner', 'owner', 'account', 'Separate', 1, 1);
      INSERT INTO agent_leads (id, workspace_id, agent_id, profile_id, profile_url, full_name, step, found_at, created_at, updated_at)
        VALUES ('c', 'owner', 'other', 'c', 'https://example.com/c', 'Other lead', 'replied', 1, 1, 1),
               ('d', 'owner', 'agent', 'd', 'https://example.com/d', 'Never marked', 'replied', 1, 1, 1);
      UPDATE agent_leads SET signal_url = 'https://example.com/post?comment=(1,2)' WHERE id = 'b';
    `);
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-16T09:00:00Z") });
    await mark("agent", "b", "meeting");
    t.mock.timers.setTime(Date.parse("2026-03-17T14:30:00Z"));
    await mark("agent", "b", "customer");
    await mark("other", "c", "customer");

    const report = await history();
    assert.equal(report.status, 200);
    assert.equal(report.headers.get("Cache-Control"), "no-store");
    assert.deepEqual((await report.text()).split("\r\n"), [
      "Profile,Signal link,Outcome,Recorded at (UTC)",
      'https://example.com/b,"https://example.com/post?comment=(1,2)",customer,2026-03-17T14:30:00.000Z',
      'https://example.com/b,"https://example.com/post?comment=(1,2)",meeting,2026-03-16T09:00:00.000Z',
      // Marked before the upgrade, so only the last choice could be carried over.
      "https://example.com/a,,customer,2026-03-15T23:59:59.000Z",
    ]);
  });

  await t.test("picking the outcome a lead already has adds nothing", async () => {
    const before = await (await history()).text();
    // A teammate on a page loaded before the lead became a client.
    await mark("agent", "b", "customer");
    assert.equal(await (await history()).text(), before);
  });
});
