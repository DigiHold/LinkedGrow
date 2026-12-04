import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { setDbForTests, db, payingClause, paywallClause, renewClause } from "../db.ts";
import {
  AWAKE_HOURS,
  LEAD_MAX_MS,
  LEAD_MIN_MS,
  MAX_JITTER_MS,
  MAX_PUBLISH_ATTEMPTS,
  MIN_NATIVE_LEAD_MS,
  accountForPost,
  actionFor,
  claimPost,
  failOrRequeue,
  jitterMsFor,
  DIRECT_HEAD_START_MS,
  leadMsFor,
  loadDuePosts,
  loadPostsToFinish,
  MAX_FIRST_COMMENT_ATTEMPTS,
  MAX_URL_SEARCHES,
  markHandedToScheduler,
  markPublished,
  mediaForPost,
  noteFirstCommentGaveUp,
  noteFirstCommentUnconfirmed,
  FIRST_COMMENT_GAVE_UP_NOTE,
  FIRST_COMMENT_UNCONFIRMED_NOTE,
  noteWaitingForAccount,
  releaseScheduled,
  releaseStaleClaims,
  unclaim,
  type DuePost,
} from "./store.ts";

/**
 * The publish queue against a real libsql, not a fake.
 *
 * What is worth testing here is the SQL: the claim that has to be atomic, the
 * paywall condition copied from the app's middleware, and the workspace
 * resolution through a team. A fake store would test an idea of those.
 */

const HOUR = 3600;

function seconds(offsetSeconds = 0): number {
  return Math.floor(Date.now() / 1000) + offsetSeconds;
}

async function freshDb(): Promise<void> {
  setDbForTests(createClient({ url: ":memory:" }));
  await db().batch([
    `CREATE TABLE users (
       id TEXT PRIMARY KEY, email TEXT, plan TEXT NOT NULL DEFAULT 'pro',
       has_used_trial INTEGER NOT NULL DEFAULT 0, stripe_subscription_id TEXT,
       is_lifetime_deal INTEGER NOT NULL DEFAULT 0, is_admin INTEGER NOT NULL DEFAULT 0,
       deal_expires_at INTEGER,
       auto_like_after_publish INTEGER DEFAULT 1)`,
    `CREATE TABLE teams (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL)`,
    `CREATE TABLE team_members (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, user_id TEXT NOT NULL)`,
    `CREATE TABLE posts (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, content TEXT NOT NULL,
       status TEXT NOT NULL DEFAULT 'draft', post_type TEXT DEFAULT 'text',
       scheduled_at INTEGER, published_at INTEGER,
       linkedin_account_id TEXT, publish_attempts INTEGER NOT NULL DEFAULT 0,
       publish_claimed_at INTEGER, first_comment_posted_at INTEGER,
       linkedin_scheduled_at INTEGER,
       linkedin_post_id TEXT, linkedin_post_url TEXT, first_comment TEXT,
       metadata TEXT, error_message TEXT,
       created_at INTEGER, updated_at INTEGER)`,
    `CREATE TABLE media (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, post_id TEXT,
       storage_key TEXT NOT NULL, storage_url TEXT NOT NULL, file_name TEXT,
       mime_type TEXT NOT NULL, sort_order INTEGER DEFAULT 0,
       status TEXT NOT NULL DEFAULT 'ready', created_at INTEGER)`,
    `CREATE TABLE linkedin_accounts (
       id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, country TEXT NOT NULL,
       profile_url TEXT, full_name TEXT, status TEXT NOT NULL DEFAULT 'active',
       created_at INTEGER NOT NULL)`,
    `CREATE TABLE agents (
       id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, linkedin_account_id TEXT,
       timezone TEXT NOT NULL DEFAULT 'Europe/Zurich')`,
  ]);
}

async function addUser(id: string, overrides: Record<string, unknown> = {}): Promise<void> {
  await db().execute({
    sql: `INSERT INTO users (id, email, plan, has_used_trial, stripe_subscription_id, is_lifetime_deal)
          VALUES (?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      `${id}@example.com`,
      String(overrides.plan ?? "pro"),
      Number(overrides.has_used_trial ?? 0),
      (overrides.stripe_subscription_id as string | null) ?? null,
      Number(overrides.is_lifetime_deal ?? 0),
    ],
  });
}

async function addPost(
  id: string,
  userId: string,
  overrides: Record<string, unknown> = {}
): Promise<void> {
  await db().execute({
    sql: `INSERT INTO posts (id, user_id, content, status, scheduled_at, linkedin_account_id,
                             publish_attempts, publish_claimed_at, first_comment, metadata,
                             created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      userId,
      String(overrides.content ?? "A post"),
      String(overrides.status ?? "queued"),
      (overrides.scheduled_at as number | null) ?? seconds(-60),
      (overrides.linkedin_account_id as string | null) ?? null,
      Number(overrides.publish_attempts ?? 0),
      (overrides.publish_claimed_at as number | null) ?? null,
      (overrides.first_comment as string | null) ?? null,
      (overrides.metadata as string | null) ?? null,
      seconds(-HOUR),
      seconds(-HOUR),
    ],
  });
}

async function addAccount(
  id: string,
  workspaceId: string,
  overrides: Record<string, unknown> = {}
): Promise<void> {
  await db().execute({
    sql: `INSERT INTO linkedin_accounts (id, workspace_id, country, profile_url, full_name, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      workspaceId,
      String(overrides.country ?? "FR"),
      (overrides.profile_url as string | null) ?? "https://www.linkedin.com/in/jane-doe-1a2b/",
      (overrides.full_name as string | null) ?? null,
      String(overrides.status ?? "active"),
      Number(overrides.created_at ?? seconds(-HOUR)),
    ],
  });
}

async function statusOf(postId: string): Promise<string> {
  const { rows } = await db().execute({
    sql: `SELECT status FROM posts WHERE id = ?`,
    args: [postId],
  });
  return String(rows[0]?.status ?? "");
}

function fakePost(overrides: Partial<DuePost> = {}): DuePost {
  return {
    id: "post-1",
    userId: "user-1",
    workspaceId: "user-1",
    content: "A post",
    postType: "text",
    firstComment: null,
    firstCommentPostedAt: null,
    scheduledAt: seconds(-60),
    attempts: 0,
    linkedinAccountId: null,
    metadata: null,
    wasScheduled: false,
    linkedinScheduledAt: null,
    autoLike: true,
    ...overrides,
  };
}

const ZONE = "Europe/Paris";

/** A post id whose own lead time is at least this long. Deterministic, so the test is too. */
function idWithLeadAtLeast(ms: number): string {
  for (let i = 0; i < 500; i++) {
    const id = `post-lead-${i}`;
    if (leadMsFor(id) >= ms) return id;
  }
  throw new Error("no id with a long enough lead");
}

/** A moment today at a given hour in the account's zone, as epoch milliseconds. */
function atLocalHour(hour: number): number {
  const now = new Date();
  // Walk back from a known UTC instant until its Paris hour matches. Cheaper
  // than pulling in a date library for one test helper.
  for (let offset = 0; offset < 48; offset++) {
    const candidate = new Date(now.getTime() + offset * 3600_000);
    const local = Number(
      new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hour: "2-digit", hour12: false }).format(
        candidate
      )
    );
    if (local % 24 === hour) return candidate.getTime();
  }
  throw new Error(`no instant with local hour ${hour}`);
}

test("the jitter is the same every time it is asked, and inside its bound", () => {
  const first = jitterMsFor("post-abc");
  assert.equal(first, jitterMsFor("post-abc"), "the same post drew a different delay twice");
  assert.ok(first >= 0 && first <= MAX_JITTER_MS, `jitter ${first} is outside the bound`);
  // Different posts must not all land on the same offset, or the whole fleet
  // publishes in the same second anyway.
  const spread = new Set(
    Array.from({ length: 40 }, (_, i) => jitterMsFor(`post-${i}`))
  );
  assert.ok(spread.size > 30, "the jitter barely varies between posts");
});

test("somebody who pressed Publish is not made to wait", () => {
  const now = Date.now();
  const pressed = fakePost({ scheduledAt: Math.floor(now / 1000), wasScheduled: false });
  assert.equal(actionFor(pressed, ZONE, now), "publish");
  assert.equal(
    actionFor({ ...pressed, scheduledAt: Math.floor(now / 1000) + 60 }, ZONE, now),
    "wait",
    "a post queued for a moment in the future went out early"
  );
});

test("the lead time is fixed per post, inside its bounds, and spread across posts", () => {
  const lead = leadMsFor("post-abc");
  assert.equal(lead, leadMsFor("post-abc"), "the same post planned itself twice differently");
  assert.ok(lead >= LEAD_MIN_MS && lead < LEAD_MAX_MS, `lead ${lead} is outside the bounds`);
  const spread = new Set(Array.from({ length: 40 }, (_, i) => leadMsFor(`p${i}`)));
  assert.ok(spread.size > 30, "every post would be written the same number of hours ahead");
});

test("tomorrow's post is written tonight, not at its minute", () => {
  const evening = atLocalHour(20);
  // A slot far enough ahead that the lead time has certainly elapsed.
  const post = fakePost({
    id: "post-tomorrow",
    wasScheduled: true,
    scheduledAt: Math.floor((evening + leadMsFor("post-tomorrow")) / 1000),
  });
  assert.equal(actionFor(post, ZONE, evening), "prepare");

  // An hour before its lead time is reached, there is nothing to do.
  assert.equal(actionFor(post, ZONE, evening - 3600_000), "wait");
});

test("nothing is composed in the middle of the night unless the slot is close", () => {
  const night = atLocalHour(4);
  assert.ok(
    AWAKE_HOURS.start > 4,
    "this test assumes 4am is outside the window it is checking"
  );
  const distant = fakePost({
    id: "post-night",
    wasScheduled: true,
    scheduledAt: Math.floor((night + leadMsFor("post-night")) / 1000),
  });
  assert.equal(actionFor(distant, ZONE, night), "wait", "a post was composed at 4am");

  // Same hour, but the slot is three hours away: missing it is worse than the
  // odd hour, so it goes ahead. The id is chosen so its own lead time has
  // certainly elapsed by then, which is a separate rule being held constant.
  const id = idWithLeadAtLeast(3 * 3600_000);
  const soon = fakePost({
    id,
    wasScheduled: true,
    scheduledAt: Math.floor((night + 3 * 3600_000) / 1000),
  });
  assert.equal(actionFor(soon, ZONE, night), "prepare");
});

test("a post scheduled for very soon skips LinkedIn's scheduler and waits for its slot", () => {
  const now = atLocalHour(10);
  const soon = fakePost({
    id: "post-soon",
    wasScheduled: true,
    scheduledAt: Math.floor((now + MIN_NATIVE_LEAD_MS - 60_000) / 1000),
  });
  assert.equal(actionFor(soon, ZONE, now), "wait", "it was handed to the scheduler too late");

  // The direct path opens early: the session is claimed DIRECT_HEAD_START
  // before the slot so the composing happens ahead of the hour, and the click
  // itself is held inside publishPost until slot + clickJitterMsFor. Opening
  // any earlier than the head start would hold a browser for nothing.
  const slotMs = soon.scheduledAt * 1000;
  assert.equal(
    actionFor(soon, ZONE, slotMs - DIRECT_HEAD_START_MS - 1),
    "wait",
    "it opened before its head start"
  );
  assert.equal(actionFor(soon, ZONE, slotMs - DIRECT_HEAD_START_MS), "publish");
  assert.equal(actionFor(soon, ZONE, slotMs), "publish");
});

test("a post LinkedIn already holds is only looked for after its slot", () => {
  const now = Date.now();
  const handed = fakePost({
    id: "post-handed",
    wasScheduled: true,
    scheduledAt: Math.floor((now + 3600_000) / 1000),
    linkedinScheduledAt: Math.floor(now / 1000),
  });
  assert.equal(actionFor(handed, ZONE, now), "wait", "it was written into the composer twice");
  assert.equal(
    actionFor(handed, ZONE, handed.scheduledAt * 1000 + 5 * 60_000),
    "confirm"
  );
});

test("only one worker can claim a post, and the claim spends an attempt", async () => {
  await freshDb();
  await addUser("user-1");
  await addAccount("acct-1", "user-1");
  await addPost("post-1", "user-1");

  const post = fakePost();
  const [first, second] = await Promise.all([
    claimPost(post, "acct-1"),
    claimPost(post, "acct-1"),
  ]);
  assert.equal(
    [first, second].filter(Boolean).length,
    1,
    "two workers both believed they owned the same post"
  );
  assert.equal(await statusOf("post-1"), "publishing");

  const { rows } = await db().execute(`SELECT publish_attempts FROM posts WHERE id = 'post-1'`);
  assert.equal(Number(rows[0]?.publish_attempts), 1, "the claim did not count as an attempt");
});

test("a failure goes back in the queue until the attempts run out, then says so", async () => {
  await freshDb();
  await addUser("user-1");
  await addPost("post-1", "user-1", { status: "publishing" });

  const post = { id: "post-1", attempts: 1, wasScheduled: false };
  assert.equal(await failOrRequeue(post, "upload timed out"), "requeued");
  assert.equal(await statusOf("post-1"), "queued");

  assert.equal(
    await failOrRequeue({ ...post, attempts: MAX_PUBLISH_ATTEMPTS }, "upload timed out"),
    "failed"
  );
  assert.equal(await statusOf("post-1"), "failed");

  const { rows } = await db().execute(`SELECT error_message FROM posts WHERE id = 'post-1'`);
  assert.equal(String(rows[0]?.error_message), "upload timed out", "the user was told nothing");
});

/**
 * The one that would have published somebody's post a day early.
 *
 * Every failure path used to put a post back as `queued`, which for a post
 * scheduled for tomorrow means "due right now". A single failed preparation
 * would have sent it out.
 */
test("a scheduled post never comes back as queued, whatever went wrong", async () => {
  await freshDb();
  await addUser("user-1");
  await addAccount("acct-1", "user-1");
  await addPost("post-1", "user-1", {
    status: "scheduled",
    scheduled_at: seconds(12 * HOUR),
  });

  const scheduled = fakePost({ wasScheduled: true });
  assert.equal(await claimPost(scheduled, "acct-1"), true);
  assert.equal(
    await statusOf("post-1"),
    "scheduled",
    "claiming a scheduled post changed its status"
  );

  await failOrRequeue({ id: "post-1", attempts: 1, wasScheduled: true }, "the composer moved");
  assert.equal(await statusOf("post-1"), "scheduled");

  await releaseScheduled("post-1", null);
  assert.equal(await statusOf("post-1"), "scheduled");

  const { rows } = await db().execute(
    `SELECT publish_claimed_at, publish_attempts FROM posts WHERE id = 'post-1'`
  );
  assert.equal(rows[0]?.publish_claimed_at, null, "the lock was left on");
  assert.equal(Number(rows[0]?.publish_attempts), 0, "a fallback cost the post an attempt");
});

test("handing a post to LinkedIn's scheduler records it and leaves it scheduled", async () => {
  await freshDb();
  await addUser("user-1");
  await addPost("post-1", "user-1", { status: "scheduled", scheduled_at: seconds(6 * HOUR) });

  await markHandedToScheduler("post-1");
  const { rows } = await db().execute(
    `SELECT status, linkedin_scheduled_at, publish_attempts FROM posts WHERE id = 'post-1'`
  );
  assert.equal(String(rows[0]?.status), "scheduled");
  assert.ok(Number(rows[0]?.linkedin_scheduled_at) > 0, "the handover was not recorded");
  assert.equal(Number(rows[0]?.publish_attempts), 0, "confirming starts without a budget");

  // And the next pass must not write it into the composer again.
  const [loaded] = await loadDuePosts();
  assert.ok(loaded);
  assert.equal(actionFor(loaded, ZONE, Date.now()), "wait");
});

test("a reason that is not the post's fault costs it no attempt", async () => {
  await freshDb();
  await addUser("user-1");
  await addAccount("acct-1", "user-1");
  await addPost("post-1", "user-1");

  await claimPost(fakePost(), "acct-1");
  await unclaim("post-1", "signed out");

  const { rows } = await db().execute(
    `SELECT status, publish_attempts, error_message FROM posts WHERE id = 'post-1'`
  );
  assert.equal(String(rows[0]?.status), "queued");
  assert.equal(
    Number(rows[0]?.publish_attempts),
    0,
    "a signed-out account spent one of the post's three attempts"
  );
  assert.equal(String(rows[0]?.error_message), "signed out");
});

test("unclaiming a post nobody claimed changes nothing", async () => {
  await freshDb();
  await addUser("user-1");
  await addPost("post-1", "user-1", { status: "queued", publish_attempts: 2 });

  await unclaim("post-1", "signed out");
  const { rows } = await db().execute(
    `SELECT publish_attempts, error_message FROM posts WHERE id = 'post-1'`
  );
  assert.equal(Number(rows[0]?.publish_attempts), 2, "attempts were given back twice");
  assert.equal(rows[0]?.error_message, null);
});

test("a post left claimed by a dead worker is freed, a fresh claim is left alone", async () => {
  await freshDb();
  await addUser("user-1");
  await addPost("post-dead", "user-1", {
    status: "publishing",
    publish_claimed_at: seconds(-3 * HOUR),
  });
  await addPost("post-live", "user-1", {
    status: "publishing",
    publish_claimed_at: seconds(-30),
  });
  // A scheduled one keeps its status and only loses the lock.
  await addPost("post-sched", "user-1", {
    status: "scheduled",
    scheduled_at: seconds(6 * HOUR),
    publish_claimed_at: seconds(-3 * HOUR),
  });

  const freed = await releaseStaleClaims();
  assert.equal(freed, 2, "the wrong number of posts was freed");
  assert.equal(await statusOf("post-dead"), "queued");
  assert.equal(await statusOf("post-live"), "publishing", "a running publish was interrupted");
  assert.equal(
    await statusOf("post-sched"),
    "scheduled",
    "a stuck scheduled post was turned into one due now"
  );
  const { rows } = await db().execute(
    `SELECT publish_claimed_at FROM posts WHERE id = 'post-sched'`
  );
  assert.equal(rows[0]?.publish_claimed_at, null, "the scheduled post kept its stale lock");
});

/**
 * The paywall is a cloud concern. The test runner sets no LINKEDGROW_EDITION,
 * which makes the default self hosted, so the cloud case names its edition and
 * the self hosted case proves the same rows go through untouched.
 */
async function seedPaywallUsers(): Promise<void> {
  await freshDb();
  await addUser("paying");
  await addUser("expired", { plan: "free", has_used_trial: 1 });
  await addUser("subscriber", {
    plan: "free",
    has_used_trial: 1,
    stripe_subscription_id: "sub_123",
  });
  await addUser("lifetime", { plan: "free", has_used_trial: 1, is_lifetime_deal: 1 });
  await addPost("post-paying", "paying");
  await addPost("post-expired", "expired");
  await addPost("post-subscriber", "subscriber");
  await addPost("post-lifetime", "lifetime");
}

test("in the cloud, a post from an expired trial is never published", async () => {
  await seedPaywallUsers();

  const due = (await loadDuePosts(25, "cloud")).map((p) => p.id).sort();
  assert.deepEqual(
    due,
    ["post-lifetime", "post-paying", "post-subscriber"],
    "the paywall let the wrong set of posts through"
  );
});

test("self hosted has no paywall, so a post from a user on no plan is due", async () => {
  await seedPaywallUsers();

  const due = (await loadDuePosts(25, "self-hosted")).map((p) => p.id).sort();
  assert.deepEqual(
    due,
    ["post-expired", "post-lifetime", "post-paying", "post-subscriber"],
    "a self hosted instance held a post back over a plan it does not bill"
  );
});

test("the paying clauses are empty when self hosted and the cloud SQL otherwise", () => {
  assert.equal(payingClause("self-hosted"), "");
  assert.equal(paywallClause("self-hosted"), "");
  assert.equal(payingClause("cloud"), "AND (u.plan IN ('pro', 'business') OR u.is_admin = 1)");
  assert.match(paywallClause("cloud"), /^AND NOT \(/);
  assert.match(paywallClause("cloud"), /u\.plan = 'free'/);
  assert.match(paywallClause("cloud"), /u\.stripe_subscription_id IS NULL OR u\.stripe_subscription_id = ''/);
  assert.match(paywallClause("cloud"), /COALESCE\(u\.is_lifetime_deal, 0\) = 0/);
});

test("the renewal clause renews every bound address when self hosted and the cloud's payers otherwise", async () => {
  await freshDb();
  assert.equal(renewClause("self-hosted"), "");
  assert.equal(
    renewClause("cloud"),
    "AND (u.is_admin = 1 OR (u.stripe_subscription_id IS NOT NULL AND u.stripe_subscription_id != '') OR COALESCE(u.deal_expires_at, 0) > unixepoch())"
  );
  // The renewal pass anchors the fragment on a true literal to read it as a
  // column; with no user row the cloud text must come out as not paying.
  const paying = async (edition: "self-hosted" | "cloud", user: string | null): Promise<number> => {
    const { rows } = await db().execute({
      sql: `SELECT CASE WHEN 1 ${renewClause(edition)} THEN 1 ELSE 0 END AS paying
              FROM (SELECT ? AS uid) x LEFT JOIN users u ON u.id = x.uid`,
      args: [user],
    });
    return Number(rows[0]?.paying);
  };
  await db().execute({
    sql: `INSERT INTO users (id, email, plan, stripe_subscription_id, is_lifetime_deal, is_admin)
          VALUES ('renew-free', 'free@example.com', 'free', NULL, 0, 0), ('renew-sub', 'sub@example.com', 'pro', 'sub_1', 0, 0),
                 ('renew-lifetime', 'ltd@example.com', 'business', NULL, 1, 0)`,
    args: [],
  });
  // A lifetime holder bought the posting tools once, not a dedicated address
  // every month. Nicolas, 2026-12-04: he never pays one out of his own pocket.
  assert.equal(await paying("cloud", "renew-lifetime"), 0);
  assert.equal(await paying("self-hosted", "renew-free"), 1);
  assert.equal(await paying("self-hosted", null), 1);
  assert.equal(await paying("cloud", "renew-sub"), 1);
  assert.equal(await paying("cloud", "renew-free"), 0);
  assert.equal(await paying("cloud", null), 0);
  // A prepaid deal pays for the address until the day it ends, and not after.
  const day = 86400;
  const nowSec = Math.floor(Date.now() / 1000);
  await db().execute({
    sql: `INSERT INTO users (id, email, plan, stripe_subscription_id, is_lifetime_deal, is_admin, deal_expires_at)
          VALUES ('renew-deal', 'deal@example.com', 'pro', NULL, 0, 0, ?), ('renew-deal-over', 'over@example.com', 'pro', NULL, 0, 0, ?)`,
    args: [nowSec + 30 * day, nowSec - day],
  });
  assert.equal(await paying("cloud", "renew-deal"), 1);
  assert.equal(await paying("cloud", "renew-deal-over"), 0);
});

test("the horizon reaches forward far enough to prepare, and no further", async () => {
  await freshDb();
  await addUser("user-1");
  // Inside the preparation window, so it must be visible even though its slot
  // is hours away. What happens to it is actionFor's decision, not this one's.
  await addPost("post-soon", "user-1", { status: "scheduled", scheduled_at: seconds(HOUR) });
  // Beyond every possible lead time, so there is nothing to do about it yet.
  await addPost("post-far", "user-1", { status: "scheduled", scheduled_at: seconds(40 * HOUR) });
  // Abandoned months ago; loading it would publish a stale post at cutover.
  await addPost("post-old", "user-1", { status: "scheduled", scheduled_at: seconds(-40 * 24 * HOUR) });

  const ids = (await loadDuePosts()).map((p) => p.id);
  assert.deepEqual(ids, ["post-soon"]);
});

test("a team member's post belongs to the owner's workspace", async () => {
  await freshDb();
  await addUser("owner");
  await addUser("member");
  await db().execute(`INSERT INTO teams (id, owner_id) VALUES ('team-1', 'owner')`);
  await db().execute(
    `INSERT INTO team_members (id, team_id, user_id) VALUES ('tm-1', 'team-1', 'member')`
  );
  await addPost("post-1", "member");

  const [post] = await loadDuePosts();
  assert.ok(post, "the member's post was not due");
  assert.equal(post.workspaceId, "owner", "the post was scoped to the member, not the workspace");
});

test("the account is the one chosen at publish time", async () => {
  await freshDb();
  await addUser("user-1");
  await addAccount("acct-old", "user-1", { created_at: seconds(-10 * HOUR) });
  await addAccount("acct-new", "user-1", { created_at: seconds(-HOUR) });

  // Nothing chosen: the oldest connected account, so the answer is stable.
  const fallback = await accountForPost(fakePost());
  assert.equal(fallback.account?.id, "acct-old");
  assert.equal(
    fallback.account?.timezone,
    "Europe/Paris",
    "a French account did not get a French clock"
  );

  // Chosen in the dashboard: honoured.
  const chosen = await accountForPost(fakePost({ linkedinAccountId: "acct-new" }));
  assert.equal(chosen.account?.id, "acct-new");
});

test("a post whose own account is out waits for it, and never borrows another", async () => {
  await freshDb();
  await addUser("user-1");
  await addAccount("acct-maria", "user-1", {
    full_name: "Maria Lecocq",
    created_at: seconds(-10 * HOUR),
  });
  await addAccount("acct-nicolas", "user-1", {
    full_name: "Nicolas Lecocq",
    status: "challenged",
    created_at: seconds(-HOUR),
  });

  const choice = await accountForPost(fakePost({ linkedinAccountId: "acct-nicolas" }));
  assert.equal(
    choice.account,
    null,
    "the post was published through somebody else's LinkedIn account"
  );
  assert.match(choice.waiting ?? "", /Nicolas Lecocq/);
});

test("a post whose chosen account was deleted waits rather than borrowing one", async () => {
  await freshDb();
  await addUser("user-1");
  await addAccount("acct-other", "user-1");

  const choice = await accountForPost(fakePost({ linkedinAccountId: "acct-removed" }));
  assert.equal(choice.account, null);
  assert.ok(choice.waiting, "nothing was said on a post that will never publish on its own");
});

test("a workspace with nothing connected has no account to publish through", async () => {
  await freshDb();
  await addUser("user-1");
  const choice = await accountForPost(fakePost());
  assert.equal(choice.account, null);
  assert.ok(choice.waiting);
});

test("an agent's own timezone wins over the one guessed from the country", async () => {
  await freshDb();
  await addUser("user-1");
  await addAccount("acct-1", "user-1", { country: "FR" });
  await db().execute(
    `INSERT INTO agents (id, workspace_id, linkedin_account_id, timezone)
     VALUES ('agent-1', 'user-1', 'acct-1', 'America/New_York')`
  );
  const { account } = await accountForPost(fakePost());
  assert.equal(account?.timezone, "America/New_York");
});

test("the attachment comes from the media table, and a video from the post's metadata", async () => {
  await freshDb();
  await addUser("user-1");
  await addPost("post-image", "user-1");
  await db().execute(
    `INSERT INTO media (id, user_id, post_id, storage_key, storage_url, file_name, mime_type, status)
     VALUES ('m1', 'user-1', 'post-image', 'k', 'https://cdn.test/a.png', 'a.png', 'image/png', 'ready')`
  );

  const image = await mediaForPost(fakePost({ id: "post-image" }));
  assert.equal(image?.url, "https://cdn.test/a.png");
  assert.equal(image?.mimeType, "image/png");

  const video = await mediaForPost(
    fakePost({
      id: "post-video",
      metadata: JSON.stringify({ video: { url: "https://cdn.test/v.mp4", mimeType: "video/mp4" } }),
    })
  );
  assert.equal(video?.url, "https://cdn.test/v.mp4");

  assert.equal(await mediaForPost(fakePost({ id: "post-text" })), null);
});

test("a post we could not find afterwards is published with the doubt written down", async () => {
  await freshDb();
  await addUser("user-1");
  await addPost("post-1", "user-1", { status: "publishing" });

  await markPublished("post-1", null, "could not confirm");
  const { rows } = await db().execute(
    `SELECT status, error_message, linkedin_post_url FROM posts WHERE id = 'post-1'`
  );
  assert.equal(String(rows[0]?.status), "published");
  assert.equal(String(rows[0]?.error_message), "could not confirm");

  // And a confirmed one carries no doubt.
  await markPublished("post-1", "https://www.linkedin.com/feed/update/urn:li:activity:1/");
  const after = await db().execute(`SELECT error_message FROM posts WHERE id = 'post-1'`);
  assert.equal(after.rows[0]?.error_message, null);
});

/**
 * A post whose owner has no connected account waits, and says so.
 *
 * It deliberately keeps its slot rather than failing, which was right and was
 * the whole of it: nothing was written anywhere the customer could see, so two
 * accounts sat with posts hours and days past their time showing "Scheduled"
 * and no reason at all.
 */
test("a post waiting for an account is told so, without losing its slot", async () => {
  await freshDb();
  await addUser("user-1");
  await addPost("post-1", "user-1", { status: "scheduled", scheduled_at: seconds(-60) });

  await noteWaitingForAccount("post-1", "Connect an account.");

  const { rows } = await db().execute("SELECT status, error_message, publish_attempts FROM posts WHERE id = 'post-1'");
  assert.equal(rows[0]?.status, "scheduled");
  assert.equal(rows[0]?.error_message, "Connect an account.");
  assert.equal(Number(rows[0]?.publish_attempts), 0);
});

test("the same line is not rewritten every minute", async () => {
  await freshDb();
  await addUser("user-1");
  await addPost("post-1", "user-1", { status: "scheduled", scheduled_at: seconds(-60) });

  await noteWaitingForAccount("post-1", "Connect an account.");
  const { rows: first } = await db().execute("SELECT updated_at FROM posts WHERE id = 'post-1'");
  await noteWaitingForAccount("post-1", "Connect an account.");
  const { rows: second } = await db().execute("SELECT updated_at FROM posts WHERE id = 'post-1'");

  assert.equal(Number(first[0]?.updated_at), Number(second[0]?.updated_at));
});

test("a published post is never annotated after the fact", async () => {
  await freshDb();
  await addUser("user-1");
  await addPost("post-1", "user-1", { status: "published" });

  await noteWaitingForAccount("post-1", "Connect an account.");

  const { rows } = await db().execute("SELECT error_message FROM posts WHERE id = 'post-1'");
  assert.equal(rows[0]?.error_message, null);
});

async function addPublished(
  id: string,
  publishedAgoSeconds: number,
  url: string | null,
  firstComment: string | null
): Promise<void> {
  await addPost(id, "user-1", { status: "published", first_comment: firstComment });
  await db().execute({
    sql: `UPDATE posts SET published_at = ?, linkedin_post_url = ? WHERE id = ?`,
    args: [seconds(-publishedAgoSeconds), url, id],
  });
}

test("a late first comment is only written while the post is fresh", async () => {
  await freshDb();
  await db().execute("ALTER TABLE posts ADD COLUMN first_comment_attempts INTEGER");
  await addUser("user-1");
  const comment = "The full breakdown with every number is in the guide";
  const url = "https://www.linkedin.com/feed/update/urn:li:activity:1/";
  await addPublished("fresh", 30 * 60, url, comment);
  // 2026-09-23: no URL at first, found five hours later, and the comment went up
  // under a post whose owner had already written it by hand.
  await addPublished("late-no-url", 5 * HOUR, null, comment);
  await addPublished("late-with-url", 5 * HOUR, url, comment);

  const posts = await loadPostsToFinish(10);
  const byId = new Map(posts.map((p) => [p.id, p]));

  assert.equal(byId.get("fresh")?.firstComment, comment);
  assert.equal(byId.get("fresh")?.commentOverdue, false);
  // Still served, because its address is still worth finding, but owing no comment.
  assert.equal(byId.get("late-no-url")?.firstComment, null);
  assert.equal(byId.get("late-no-url")?.commentOverdue, true);
  assert.equal(byId.has("late-with-url"), false);
});

/**
 * 2026-10-21: Enrique's post went out, its address was not on his activity page during the three
 * sweeps that followed, and those three tries were the whole budget. The post kept no address for
 * good, so its numbers were never read while LinkedIn showed it reactions and views.
 */
test("an address still missing after the three quick tries is looked for again, hours apart", async () => {
  await freshDb();
  await db().execute("ALTER TABLE posts ADD COLUMN first_comment_attempts INTEGER");
  await addUser("user-1");
  const comment = "The full breakdown with every number is in the guide";
  await addPublished("spent-long-ago", 2 * 24 * HOUR, null, null);
  await addPublished("spent-just-now", 30 * 60, null, comment);
  await addPublished("out-of-searches", 3 * 24 * HOUR, null, null);
  await db().execute(
    `UPDATE posts SET first_comment_attempts = ${MAX_FIRST_COMMENT_ATTEMPTS}, updated_at = ${seconds(-7 * HOUR)}
      WHERE id = 'spent-long-ago'`
  );
  await db().execute(
    `UPDATE posts SET first_comment_attempts = ${MAX_FIRST_COMMENT_ATTEMPTS}, updated_at = ${seconds(-10 * 60)}
      WHERE id = 'spent-just-now'`
  );
  await db().execute(
    `UPDATE posts SET first_comment_attempts = ${MAX_URL_SEARCHES}, updated_at = ${seconds(-24 * HOUR)}
      WHERE id = 'out-of-searches'`
  );

  const posts = await loadPostsToFinish(10);
  const byId = new Map(posts.map((p) => [p.id, p]));

  assert.equal(byId.has("spent-long-ago"), true);
  assert.equal(byId.get("spent-long-ago")?.firstComment, null);
  // Its last try is ten minutes old, so it waits, and its comment budget stays spent.
  assert.equal(byId.has("spent-just-now"), false);
  assert.equal(byId.has("out-of-searches"), false);

  // A later search never writes the comment, even inside the comment window.
  await db().execute(`UPDATE posts SET updated_at = ${seconds(-7 * HOUR)} WHERE id = 'spent-just-now'`);
  const again = await loadPostsToFinish(10);
  const late = again.find((p) => p.id === "spent-just-now");
  assert.equal(late?.firstComment, null);
  assert.ok((late?.attempts ?? 0) >= MAX_FIRST_COMMENT_ATTEMPTS);
});

test("a comment that may have gone up says so, and is never offered back to the customer", async () => {
  await freshDb();
  await addUser("user-1");
  await addPost("post-1", "user-1", { status: "published" });
  await db().execute(`UPDATE posts SET first_comment_posted_at = ${seconds()} WHERE id = 'post-1'`);

  // Marked as sent before the click, so the give up note, which tells the
  // customer to add it themselves, must not land on top of it.
  await noteFirstCommentGaveUp("post-1");
  let { rows } = await db().execute("SELECT error_message FROM posts WHERE id = 'post-1'");
  assert.equal(rows[0]?.error_message, null);

  await noteFirstCommentUnconfirmed("post-1");
  ({ rows } = await db().execute("SELECT error_message FROM posts WHERE id = 'post-1'"));
  assert.equal(rows[0]?.error_message, FIRST_COMMENT_UNCONFIRMED_NOTE);
  assert.notEqual(FIRST_COMMENT_UNCONFIRMED_NOTE, FIRST_COMMENT_GAVE_UP_NOTE);
});
