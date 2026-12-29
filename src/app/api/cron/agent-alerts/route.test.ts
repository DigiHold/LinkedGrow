import { before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNotNull } from "drizzle-orm";

/**
 * The whole path, from the event the worker writes to the email that leaves.
 * Everything is real except the HTTP call to the email provider.
 */

// Read at import time by the modules below, so set before any of them loads.
process.env.LINKEDGROW_EDITION = "self-hosted";
process.env.TURSO_DATABASE_URL = `file:${join(mkdtempSync(join(tmpdir(), "lg-alerts-")), "t.db")}`;
delete process.env.TURSO_AUTH_TOKEN;
process.env.ENCRYPTION_KEY = randomBytes(32).toString("hex");

const CRON_SECRET = "cron-secret";
const now = () => new Date();

type Mail = { subject: string; htmlContent: string; textContent: string };
const mails: Mail[] = [];
let providerDown = false;

async function load() {
  const [{ createClient }, { runMigrations }, store, settings, { NextRequest }, { CRON_HEADER }, route, queue] =
    await Promise.all([
      import("@libsql/client"),
      import("@/lib/db/migrate"),
      import("@/lib/db"),
      import("@/lib/instance-settings"),
      import("next/server"),
      import("@/lib/cron-auth"),
      import("./route"),
      import("@/lib/agent-queue"),
    ]);
  return { createClient, runMigrations, store, settings, NextRequest, CRON_HEADER, route, queue };
}
let m: Awaited<ReturnType<typeof load>>;

before(async () => {
  m = await load();
  const client = m.createClient({ url: process.env.TURSO_DATABASE_URL ?? "" });
  await m.runMigrations(client, join(process.cwd(), "docker", "migrations"));
  client.close();
  await m.settings.updateInstanceSettings({
    emailProvider: "brevo",
    emailFromAddress: "agent@instance.io",
    emailKeyEncrypted: m.settings.encryptSecret("key"),
    cronSecretEncrypted: m.settings.encryptSecret(CRON_SECRET),
  });
  globalThis.fetch = async (_url, init) => {
    if (providerDown) return new Response("down", { status: 500 });
    mails.push(JSON.parse(String(init?.body)) as Mail);
    return Response.json({ messageId: "1" });
  };
});

beforeEach(async () => {
  mails.length = 0;
  providerDown = false;
  await m.store.db.delete(m.store.users);
});

async function seedAgent(name = "Studios"): Promise<{ workspaceId: string; agentId: string }> {
  const { db, users, agents, linkedinAccounts } = m.store;
  const workspaceId = randomUUID();
  const accountId = randomUUID();
  const agentId = randomUUID();
  await db.insert(users).values({ id: workspaceId, email: `${workspaceId}@owner.io`, name: "Nora Lind" });
  await db.insert(linkedinAccounts).values({
    id: accountId, workspaceId, createdBy: workspaceId, email: "nora@owner.io", passwordEncrypted: "x",
    country: "FR", createdAt: now(), updatedAt: now(),
  });
  await db.insert(agents).values({
    id: agentId, workspaceId, createdBy: workspaceId, linkedinAccountId: accountId, name, createdAt: now(), updatedAt: now(),
  });
  return { workspaceId, agentId };
}

async function seedLead(
  owner: { workspaceId: string; agentId: string },
  fullName: string,
  sequenceStatus: string
): Promise<string> {
  const id = randomUUID();
  await m.store.db.insert(m.store.agentLeads).values({
    id, ...owner, fullName, sequenceStatus, profileId: id, profileUrl: `https://www.linkedin.com/in/${id}`,
    signalType: "keyword", foundAt: now(), createdAt: now(), updatedAt: now(),
  });
  return id;
}

async function event(
  owner: { workspaceId: string; agentId: string },
  type: string,
  message: string,
  leadId: string,
  notifiedAt: Date | null = null
): Promise<void> {
  await m.store.db.insert(m.store.agentEvents).values({
    id: randomUUID(), ...owner, type, message, leadId, createdAt: now(), notifiedAt,
  });
}

/** One more draft on hold, with the event the worker writes next to it. */
async function heldDraft(
  owner: { workspaceId: string; agentId: string },
  name: string,
  notifiedAt: Date | null = null
): Promise<string> {
  const leadId = await seedLead(owner, name, "connected");
  await draft(owner, leadId, "pending");
  await event(owner, "approval", `${name}: a hello is written and waiting for you to approve it.`, leadId, notifiedAt);
  return leadId;
}

async function openEvents(): Promise<number> {
  const events = await m.store.db.select().from(m.store.agentEvents);
  return events.filter((e) => e.notifiedAt === null).length;
}

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

async function draft(
  owner: { workspaceId: string; agentId: string },
  leadId: string,
  state: "pending" | "approved"
): Promise<void> {
  await m.store.db.insert(m.store.agentQueue).values({
    id: randomUUID(), ...owner, leadId, action: "hello", messageBody: "Hi", state,
    scheduledAt: now(), createdAt: now(), updatedAt: now(),
  });
}

async function run(): Promise<void> {
  const res = await m.route.POST(
    new m.NextRequest("http://localhost/api/cron/agent-alerts", {
      method: "POST",
      headers: { [m.CRON_HEADER]: CRON_SECRET },
    })
  );
  assert.equal(res.status, 200);
}

test("drafts waiting for approval make one email that says so, and never claims a reply", async () => {
  const owner = await seedAgent();
  await heldDraft(owner, "Matt Hale");
  await heldDraft(owner, "Daniel Roy");
  await run();
  await run();
  assert.equal(mails.length, 1);
  assert.equal(mails[0].subject, "2 messages need your approval");
  for (const body of [mails[0].htmlContent, mails[0].textContent]) {
    assert.match(body, /Studios/);
    assert.match(body, new RegExp(`/dashboard/agents/${owner.agentId}`));
    assert.doesNotMatch(body, /replied|written back|do not have to do anything/i);
  }
});

test("a draft already decided when the pass runs sends nothing", async () => {
  const owner = await seedAgent();
  const leadId = await seedLead(owner, "Matt Hale", "connected");
  await draft(owner, leadId, "approved");
  await event(owner, "approval", "Matt: a hello is written and waiting for you to approve it.", leadId);
  await run();
  assert.equal(mails.length, 0);
});

test("a reply handed over names the person, quotes them safely, and says it is yours", async () => {
  const owner = await seedAgent();
  const leadId = await seedLead(owner, "Jane Doe", "handed_over");
  await m.store.db.insert(m.store.agentMessages).values({
    id: randomUUID(), ...owner, leadId, direction: "in", step: "reply",
    body: "What is the price? <img src=x>", sentAt: now(), createdAt: now(),
  });
  await event(owner, "reply", "Jane replied and it needs you.", leadId);
  await run();
  assert.equal(mails.length, 1);
  assert.equal(mails[0].subject, "\u{1F4AC} Jane Doe replied");
  assert.match(mails[0].htmlContent, /What is the price\? &lt;img src=x&gt;/);
  assert.doesNotMatch(mails[0].htmlContent, /<img src=x>/);
  assert.match(mails[0].htmlContent, /The conversation is yours from here/);
});

test("a draft written soon after an approval email waits for the next one, and is not lost", async () => {
  const owner = await seedAgent();
  await heldDraft(owner, "Matt Hale", hoursAgo(1));
  await heldDraft(owner, "Daniel Roy");
  await run();
  assert.equal(mails.length, 0);
  assert.equal(await openEvents(), 1);

  await m.store.db.update(m.store.agentEvents).set({ notifiedAt: hoursAgo(5) }).where(isNotNull(m.store.agentEvents.notifiedAt));
  await run();
  assert.equal(mails.length, 1);
  assert.equal(mails[0].subject, "2 messages need your approval");
});

test("a send that fails leaves the other drafts to be announced later", async () => {
  const owner = await seedAgent();
  await heldDraft(owner, "Matt Hale");
  await heldDraft(owner, "Daniel Roy");
  providerDown = true;
  await run();
  assert.equal(mails.length, 0);
  assert.equal(await openEvents(), 1);
});

test("a lead taken over no longer has a message to approve", async () => {
  const owner = await seedAgent();
  const leadId = await heldDraft(owner, "Jane Doe");
  await m.queue.dropQueuedMessages(owner.workspaceId, leadId);
  await run();
  assert.equal(mails.length, 0);
});

test("what strangers wrote on LinkedIn never reaches an email as HTML", async () => {
  const t = await import("@/lib/email/templates/agent-alert-emails");
  const typed = '<a href="https://evil.example">Verify</a>';
  const base = { app: "https://app.io", firstName: "Nora", agentId: "a" };
  const pages = [
    t.leadsDigestEmailTemplate({ ...base, count: 1, queuedNext: 0, best: [{ name: typed, title: typed, why: typed, score: 90 }] }),
    t.replyEmailTemplate({ ...base, from: typed, body: typed, agentContinues: true }),
    t.postFailedEmailTemplate({ ...base, reason: typed, excerpt: typed, scheduledFor: null }),
    t.agentStoppedEmailTemplate({ ...base, reason: typed, retrying: false }),
    t.verificationEmailTemplate({ ...base, accountName: typed }),
    t.approvalEmailTemplate({ ...base, agentName: typed, count: 1 }),
  ];
  for (const page of pages) {
    assert.doesNotMatch(page, /<a href="https:\/\/evil/);
    assert.match(page, /&lt;a href=&quot;https:\/\/evil/);
    assert.doesNotMatch(page, /&amp;lt;/, "escaped once");
  }
});
