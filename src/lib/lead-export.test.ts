import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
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
  await runMigrations(client, join(process.cwd(), "docker", "migrations"));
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
});
