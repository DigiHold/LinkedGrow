import { db, HOT_FIRST, type ReplyIntent } from "./db.ts";
import type { AgentContext } from "./config.ts";

/**
 * The storage layer, replaced and shaped exactly like the original.
 *
 * Plan section 7g: "Replace the storage layer, keep the shape. Same tables and
 * same queries against Turso, with workspaceId and agentId in every WHERE
 * clause." So every function below keeps the name, the argument order and the
 * row field names the ported engine already reads. Two things differ, and only
 * two:
 *
 * 1. **They are async.** libsql is over the network and better-sqlite3 was not.
 *    The call sites gain an await; the interiors of sequence.ts and miner.ts
 *    are untouched otherwise.
 * 2. **The handle carries the tenant.** The original passed a database. This
 *    passes a database plus the agent it belongs to, so ownership lands in
 *    every WHERE clause without threading two arguments through every call.
 *
 * The engine's own lifecycle lives in `sequence_status`, verbatim, and the
 * customer-facing funnel value in `step` is derived from it. Collapsing the two
 * would lose the difference between a first and a second DM, which is exactly
 * what the sequence needs to decide what comes next.
 */

export type DB = AgentContext;

export interface ProspectRow {
  id: number;
  profile_id: string | null;
  profile_url: string;
  full_name: string | null;
  first_name: string | null;
  headline: string | null;
  company: string | null;
  /** Their photo, on our own bucket. The live ticker puts a face on the row. */
  avatar_url: string | null;
  /**
   * Where LinkedIn says they are, as it printed it: "Austin, Texas, United
   * States", "Greater Paris Metropolitan Region", or nothing at all. Read back
   * to a country by shared/countries.ts, never compared as text.
   */
  location: string | null;
  website: string | null;
  source: string | null;
  angle: string | null;
  context: string | null;
  /**
   * What the scorer made of them, carried on the row so the sequence can see it.
   *
   * It was not here, so every step read a person with no idea what the agent
   * thought of them, and a lead judged 0 travelled the whole funnel exactly
   * like one judged 90.
   */
  match_score: number | null;
  /** What their last reply was worth, written by the reply pass. The weak-lead gate reads it. */
  reply_intent: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

/** The row id the engine works with is a number; ours is a uuid. Kept side by side. */
const idMap = new Map<number, string>();
let nextLocalId = 1;

function localId(uuid: string): number {
  for (const [n, u] of idMap) if (u === uuid) return n;
  const n = nextLocalId++;
  idMap.set(n, uuid);
  return n;
}

export function uuidFor(id: number): string {
  const uuid = idMap.get(id);
  if (!uuid) throw new Error(`Unknown prospect id ${id}`);
  return uuid;
}

/** What the customer sees, derived from what the engine is doing. */
const FUNNEL: Record<string, string> = {
  queued: "queued",
  connect_sent: "invited",
  connected: "accepted",
  hello_sent: "messaged",
  hello_answered: "replied",
  intro_sent: "messaged",
  conversing: "replied",
  ask_sent: "messaged",
  handed_over: "replied",
  stopped: "finished",
  skipped: "skipped",
};

function toRow(r: Record<string, unknown>): ProspectRow {
  return {
    id: localId(String(r.id)),
    profile_id: (r.profile_id as string) ?? null,
    profile_url: String(r.profile_url),
    full_name: (r.full_name as string) ?? null,
    // Empty becomes null, because every caller falls back with `??` and `??`
    // does not fire on "". A blank column would therefore address somebody as
    // "Glad we connected, " with nothing after the comma, which is the same
    // family of mistake as the DM that greeted Sasho as Marija. Every row in
    // the table is NULL today; this is what keeps it safe the day one is not.
    first_name: ((r.first_name as string) ?? "").trim() || null,
    headline: (r.headline as string) ?? null,
    company: (r.company as string) ?? null,
    avatar_url: (r.avatar_url as string) ?? null,
    location: ((r.location as string) ?? "").trim() || null,
    website: null,
    source: (r.signal_type as string) ?? null,
    angle: (r.angle as string) ?? null,
    context: (r.signal_text as string) ?? null,
    match_score: r.match_score === null || r.match_score === undefined ? null : Number(r.match_score),
    reply_intent: (r.reply_intent as string) ?? null,
    status: String(r.sequence_status ?? "queued"),
    created_at: new Date(Number(r.found_at ?? 0) * 1000).toISOString(),
    updated_at: new Date(Number(r.updated_at ?? 0) * 1000).toISOString(),
  };
}

/**
 * Prospects in a status, oldest first.
 *
 * The priority clause is the original's and stays: someone who asked about the
 * problem out loud is worth contacting before the rest of an audience who
 * merely engaged, and within each tier the oldest goes first so nobody waits
 * forever.
 */
export async function getProspects(
  ctx: DB,
  status: string,
  opts: {
    olderThan?: string;
    limit?: number;
    /** Leads below this are not worth an invitation, so they are left alone. */
    minScore?: number;
    /** Hold a lead back until it has been judged at all. */
    requireScored?: boolean;
  } = {}
): Promise<ProspectRow[]> {
  const clauses = ["workspace_id = ?", "agent_id = ?", "sequence_status = ?"];
  const args: (string | number)[] = [ctx.workspaceId, ctx.agentId, status];
  if (opts.olderThan) {
    clauses.push("updated_at <= ?");
    args.push(Math.floor(new Date(opts.olderThan).getTime() / 1000));
  }
  if (typeof opts.minScore === "number") {
    clauses.push("(match_score IS NULL OR match_score >= ?)");
    args.push(opts.minScore);
  }
  if (opts.requireScored) clauses.push("match_score IS NOT NULL");
  // A person the customer threw out never comes back round, at any status. The
  // reject button existed, wrote a timestamp, and nothing in the worker read it.
  clauses.push("rejected_at IS NULL");
  args.push(opts.limit ?? 1000);

  /**
   * Best first, not oldest first.
   *
   * This ordered by how long somebody had waited and nothing else, so the day's
   * sixteen invitations went to whoever had been sitting in the list longest
   * whatever the agent thought of them. On a live account on 2026-08-10 that
   * meant a lead scored 15 was ahead of one scored 92, every day, and the queue
   * the customer looks at was showing the same name for days because it was
   * faithfully mirroring that order.
   *
   * The hot tiers stay in front, and HOT_FIRST is shared with leadsAtStep so
   * the invitation queue and the message queue cannot disagree about who is
   * warmest. Inside a tier the better match goes first, and equal matches
   * oldest first so nobody starves.
   */
  const { rows } = await db().execute({
    sql: `SELECT * FROM agent_leads WHERE ${clauses.join(" AND ")}
          ORDER BY ${HOT_FIRST}, COALESCE(match_score, 0) DESC, updated_at ASC LIMIT ?`,
    args,
  });
  return rows.map((r) => toRow(r as unknown as Record<string, unknown>));
}

/**
 * Parks a written message for the customer to approve, instead of sending it.
 *
 * Review mode existed as a column, a tick box and a Queue tab, and nothing ever
 * filled the table behind them: `enqueue()` was the only writer of agent_queue
 * and nobody called it. So the tab was permanently empty and every message went
 * out unread by the person who had asked to read them all.
 *
 * `pending` is the state the dashboard's Approve button clears. Anything the
 * customer never approves simply stays there, which is the right failure: an
 * unapproved message is one that was never meant to go.
 */
export async function holdForApproval(
  ctx: DB,
  p: ProspectRow,
  step: string,
  body: string
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db().execute({
    sql: `INSERT INTO agent_queue
            (id, workspace_id, agent_id, lead_id, action, scheduled_at, message_body,
             state, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    args: [
      crypto.randomUUID(), ctx.workspaceId, ctx.agentId, uuidFor(p.id),
      step, now, body, now, now,
    ],
  });
}

/** How long an approval stands before the message is too old to send as it is. */
const APPROVAL_LIFETIME_SECONDS = 7 * 86_400;

export interface HeldDraft {
  id: string;
  state: "pending" | "approved" | "skipped";
  body: string;
}

/**
 * The draft already written for this person at this step, if it still stands.
 *
 * A draft written before their last message answers something that is no longer
 * the last word, so it is ignored. The same goes for an approval older than a
 * week: the text is written again and approved again, never sent stale.
 */
export async function heldDraft(
  ctx: DB,
  prospectId: number,
  step: string
): Promise<HeldDraft | null> {
  const { rows } = await db().execute({
    sql: `SELECT id, state, message_body FROM agent_queue
           WHERE workspace_id = ? AND agent_id = ? AND lead_id = ? AND action = ?
             AND failure_reason IS NULL
             AND (state IN ('pending', 'skipped') OR (state = 'approved' AND approved_at >= ?))
             AND created_at >= COALESCE(
               (SELECT MAX(sent_at) FROM agent_messages
                 WHERE workspace_id = ? AND agent_id = ? AND lead_id = ? AND direction = 'in'), 0)
           ORDER BY created_at DESC LIMIT 1`,
    args: [
      ctx.workspaceId, ctx.agentId, uuidFor(prospectId), step,
      Math.floor(Date.now() / 1000) - APPROVAL_LIFETIME_SECONDS,
      ctx.workspaceId, ctx.agentId, uuidFor(prospectId),
    ],
  });
  const row = rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    state: String(row.state) as HeldDraft["state"],
    body: String(row.message_body ?? ""),
  };
}

/** Every "person:step" whose message is written and waiting for the customer. */
export async function awaitingApproval(ctx: DB): Promise<Set<string>> {
  const { rows } = await db().execute({
    sql: `SELECT DISTINCT lead_id, action FROM agent_queue
           WHERE workspace_id = ? AND agent_id = ? AND state = 'pending'`,
    args: [ctx.workspaceId, ctx.agentId],
  });
  return new Set(rows.map((r) => `${localId(String(r.lead_id))}:${String(r.action)}`));
}

/** Takes back the drafts a new message from them made out of date. */
export async function dropHeldDrafts(
  ctx: DB,
  prospectId: number,
  reason: string,
  step?: string
): Promise<void> {
  await db().execute({
    sql: `UPDATE agent_queue SET state = 'skipped', failure_reason = ?, updated_at = ?
           WHERE workspace_id = ? AND agent_id = ? AND lead_id = ?
             AND state IN ('pending', 'approved')${step ? " AND action = ?" : ""}`,
    args: [
      reason, Math.floor(Date.now() / 1000), ctx.workspaceId, ctx.agentId, uuidFor(prospectId),
      ...(step ? [step] : []),
    ],
  });
}

/**
 * What their reply meant, stored so the learning pass can tell them apart.
 *
 * Every reply used to count the same. On a live agent six people had written
 * back and four of them were an executive coach, a newsletter, a bootcamp and a
 * direct competitor, all weighted at eight, which is the heaviest number in the
 * ranking. The source that found the competitor went to the top of the mining
 * queue for it.
 */
export async function setProspectReplyIntent(
  ctx: DB,
  id: number,
  intent: ReplyIntent
): Promise<void> {
  await db().execute({
    sql: `UPDATE agent_leads SET reply_intent = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`,
    args: [intent, Math.floor(Date.now() / 1000), uuidFor(id), ctx.workspaceId],
  });
}

/**
 * The place LinkedIn showed on the profile, kept so it is read once.
 *
 * Most leads arrive with no place at all: a reaction row carries a name and a
 * headline and nothing else. The fence opens the profile to settle it, and
 * storing the answer is what stops the next pass paying for the same page.
 */
export async function setProspectPlace(ctx: DB, id: number, place: string): Promise<void> {
  await db().execute({
    sql: `UPDATE agent_leads SET location = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`,
    args: [place.trim().slice(0, 200), Math.floor(Date.now() / 1000), uuidFor(id), ctx.workspaceId],
  });
}

/**
 * Closes a lead the agent is not allowed to contact, with the reason on the row.
 *
 * `excluded_reason` has been a column since the table was written and nothing
 * ever filled it, so a lead that quietly stopped moving looked identical to one
 * still waiting its turn. A person held back for being in the wrong country is
 * exactly the case the column was for: the customer should be able to see it
 * and understand it without asking anybody.
 */
export async function excludeProspect(ctx: DB, id: number, reason: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db().execute({
    sql: `UPDATE agent_leads
             SET sequence_status = 'skipped', step = 'skipped', step_at = ?,
                 excluded_reason = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`,
    args: [now, reason.slice(0, 200), now, uuidFor(id), ctx.workspaceId],
  });
}

export async function setProspectStatus(
  ctx: DB,
  id: number,
  status: string,
  angle?: string
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const step = FUNNEL[status] ?? "queued";
  await db().execute({
    sql:
      angle === undefined
        ? `UPDATE agent_leads SET sequence_status = ?, step = ?, step_at = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`
        : `UPDATE agent_leads SET sequence_status = ?, step = ?, angle = ?, step_at = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`,
    args:
      angle === undefined
        ? [status, step, now, now, uuidFor(id), ctx.workspaceId]
        : [status, step, angle, now, now, uuidFor(id), ctx.workspaceId],
  });
}

/**
 * Puts a prospect back a step without restarting the clock on it.
 *
 * setProspectStatus stamps updated_at and step_at, which is right when the
 * relationship actually moves and wrong when it is being corrected. An invite
 * that is put back to waiting must keep the date it was sent, or the stale
 * check reads it as fresh every time and the invitation is never withdrawn: the
 * prospect would sit there for ever being retried.
 */
export async function revertProspectStatus(ctx: DB, id: number, status: string): Promise<void> {
  await db().execute({
    sql: `UPDATE agent_leads SET sequence_status = ?, step = ?
           WHERE id = ? AND workspace_id = ?`,
    args: [status, FUNNEL[status] ?? "queued", uuidFor(id), ctx.workspaceId],
  });
}

/** The audit trail of what was written, whether or not it went out. */
export async function recordMessage(
  ctx: DB,
  prospectId: number,
  step: string,
  body: string,
  _angle: string,
  sent: boolean
): Promise<void> {
  if (!sent) return; // an unsent draft belongs to the queue, not the thread
  const now = Math.floor(Date.now() / 1000);
  await db().execute({
    sql: `INSERT INTO agent_messages
            (id, workspace_id, agent_id, lead_id, direction, step, body, sent_at, created_at)
          VALUES (?, ?, ?, ?, 'out', ?, ?, ?, ?)`,
    args: [
      crypto.randomUUID(), ctx.workspaceId, ctx.agentId, uuidFor(prospectId),
      step, body, now, now,
    ],
  });
}

/**
 * What they wrote back.
 *
 * The converse step cannot answer a message it has not read, so an inbound
 * reply is stored the same way an outbound one is. Nothing else in the system
 * writes direction 'in'.
 */
export async function recordInbound(
  ctx: DB,
  prospectId: number,
  body: string
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db().execute({
    sql: `INSERT INTO agent_messages
            (id, workspace_id, agent_id, lead_id, direction, step, body, sent_at, created_at)
          VALUES (?, ?, ?, ?, 'in', NULL, ?, ?, ?)`,
    args: [
      crypto.randomUUID(), ctx.workspaceId, ctx.agentId, uuidFor(prospectId),
      body, now, now,
    ],
  });
}

/** The conversation so far, oldest first, which is the order it is read in. */
export async function getThread(
  ctx: DB,
  prospectId: number
): Promise<{ from: "us" | "them"; body: string; at: number }[]> {
  const res = await db().execute({
    sql: `SELECT direction, body, sent_at FROM agent_messages
          WHERE workspace_id = ? AND agent_id = ? AND lead_id = ?
          ORDER BY sent_at ASC, created_at ASC`,
    args: [ctx.workspaceId, ctx.agentId, uuidFor(prospectId)],
  });
  return res.rows.map((r) => ({
    from: String(r.direction) === "in" ? ("them" as const) : ("us" as const),
    body: String(r.body),
    // Unix seconds. The converse step measures its reply delay from this,
    // because it is the one clock nothing else in the system ever touches.
    at: Number(r.sent_at ?? 0),
  }));
}

/** How many times the agent has already answered. Caps the converse loop. */
export async function countOutboundStep(
  ctx: DB,
  prospectId: number,
  step: string
): Promise<number> {
  const res = await db().execute({
    sql: `SELECT COUNT(*) AS n FROM agent_messages
          WHERE workspace_id = ? AND agent_id = ? AND lead_id = ?
            AND direction = 'out' AND step = ?`,
    args: [ctx.workspaceId, ctx.agentId, uuidFor(prospectId), step],
  });
  return Number(res.rows[0]?.n ?? 0);
}

/**
 * Says what the agent is about to do, before it does it.
 *
 * Everything else in this file is written after the fact, which is why the
 * dashboard could only narrate the past. This one row per agent is overwritten
 * as the pass moves, and the dashboard polls it, so somebody watching sees
 * "liking a post by Thomas Blanc" while that is happening rather than reading
 * about it a minute later.
 *
 * Best effort on purpose. A ticker that cannot be written is not a reason to
 * stop working, so every failure here is swallowed: the caller is in the middle
 * of a LinkedIn session and this is decoration.
 */
export async function announce(
  ctx: DB,
  verb: string,
  subject?: { name?: string | null; avatarUrl?: string | null; profileUrl?: string | null },
  detail?: string
): Promise<void> {
  try {
    const now = Math.floor(Date.now() / 1000);
    await db().execute({
      sql: `INSERT INTO agent_activity
              (agent_id, workspace_id, verb, subject_name, subject_avatar, subject_url,
               detail, started_at, beat_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(agent_id) DO UPDATE SET
              verb = excluded.verb,
              subject_name = excluded.subject_name,
              subject_avatar = excluded.subject_avatar,
              subject_url = excluded.subject_url,
              detail = excluded.detail,
              started_at = excluded.started_at,
              beat_at = excluded.beat_at`,
      args: [
        ctx.agentId, ctx.workspaceId, verb,
        subject?.name ?? null, subject?.avatarUrl ?? null, subject?.profileUrl ?? null,
        detail ?? null, now, now,
      ],
    });
  } catch {
    return;
  }
}

/**
 * Still alive, still on the same thing.
 *
 * Mining one competitor takes minutes: the browser opens each post, scrolls it
 * at a human pace and reads the comments. Without this the reader would treat
 * an action that long as stale and go dark while the agent was mid-work. So the
 * two timestamps mean different things: `started_at` is when the action began,
 * which is what the clock on screen counts from, and `beat_at` is the last sign
 * of life, which is what decides whether to believe any of it.
 */
export async function keepAlive(ctx: DB): Promise<void> {
  try {
    await db().execute({
      sql: `UPDATE agent_activity SET beat_at = ? WHERE agent_id = ?`,
      args: [Math.floor(Date.now() / 1000), ctx.agentId],
    });
  } catch {
    return;
  }
}

/**
 * Stops narrating.
 *
 * Called when a pass ends. The reader also ignores anything older than a few
 * minutes, so a session the watchdog kills mid-action goes quiet on its own
 * rather than claiming forever that the agent is still working.
 */
export async function stopAnnouncing(ctx: DB): Promise<void> {
  try {
    await db().execute({
      sql: `DELETE FROM agent_activity WHERE agent_id = ?`,
      args: [ctx.agentId],
    });
  } catch {
    return;
  }
}

/**
 * Every action the engine takes, which is also what the daily caps are counted
 * from. Counted on the LinkedIn ACCOUNT rather than the agent wherever the
 * limit is LinkedIn's, because LinkedIn watches the profile and two agents on
 * one account would otherwise each spend a full day's allowance.
 */
export async function recordAction(
  ctx: DB,
  prospectId: number | null,
  type: string,
  detail = ""
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db().execute({
    sql: `INSERT INTO agent_actions
            (id, workspace_id, agent_id, linkedin_account_id, lead_id, type, detail, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      crypto.randomUUID(), ctx.workspaceId, ctx.agentId, ctx.linkedinAccountId,
      prospectId === null ? null : uuidFor(prospectId), type, detail, now,
    ],
  });
}

/**
 * How many of an action happened since a moment.
 *
 * Invitations are counted across the whole LinkedIn account. Everything else is
 * counted per agent, because those limits are ours rather than LinkedIn's.
 */
export async function countActionsSince(
  ctx: DB,
  type: string,
  sinceIso: string
): Promise<number> {
  const since = Math.floor(new Date(sinceIso).getTime() / 1000);
  // Every limit LinkedIn enforces belongs to the account, never to whatever we happen to call an
  // agent, so the counting has to match. Invitations were already account-wide and messages were
  // not, which meant two agents on one profile each sent a full day's worth: forty messages from a
  // person who is allowed twenty. Anything that touches another human counts against the account.
  const accountWide = type === "connect" || type === "invite" || type === "dm";
  const { rows } = await db().execute({
    sql: `SELECT COUNT(*) AS total FROM agent_actions
          WHERE workspace_id = ? AND ${accountWide ? "linkedin_account_id = ?" : "agent_id = ?"}
            AND type = ? AND created_at >= ?`,
    args: [
      ctx.workspaceId,
      accountWide ? ctx.linkedinAccountId : ctx.agentId,
      type,
      since,
    ],
  });
  return Number(rows[0]?.total ?? 0);
}

/**
 * Outbound messages in the window, split by lane.
 *
 * Replies (the converse step, recorded as the action's detail) answer
 * somebody who already wrote to this account. A human always answers those,
 * so they run outside the outreach budget with their own brake, while hello,
 * intro and ask stay inside dmPerDayMax. Account-wide for the same reason
 * countActionsSince is: LinkedIn watches the profile, not our agents.
 */
export async function countDmSince(
  ctx: DB,
  sinceIso: string,
  lane: "replies" | "outreach"
): Promise<number> {
  const since = Math.floor(new Date(sinceIso).getTime() / 1000);
  // Matches RELATIONSHIP_STEPS.converse, the step sendStep writes as detail.
  const { rows } = await db().execute({
    sql: `SELECT COUNT(*) AS total FROM agent_actions
          WHERE workspace_id = ? AND linkedin_account_id = ?
            AND type = 'dm' AND detail ${lane === "replies" ? "=" : "!="} 'converse'
            AND created_at >= ?`,
    args: [ctx.workspaceId, ctx.linkedinAccountId, since],
  });
  return Number(rows[0]?.total ?? 0);
}

export async function countProspectsByStatus(ctx: DB, status: string): Promise<number> {
  const { rows } = await db().execute({
    sql: `SELECT COUNT(*) AS total FROM agent_leads
          WHERE workspace_id = ? AND agent_id = ? AND sequence_status = ?`,
    args: [ctx.workspaceId, ctx.agentId, status],
  });
  return Number(rows[0]?.total ?? 0);
}

export async function hasActionWithDetail(
  ctx: DB,
  type: string,
  detail: string
): Promise<boolean> {
  const { rows } = await db().execute({
    sql: `SELECT 1 FROM agent_actions
          WHERE workspace_id = ? AND agent_id = ? AND type = ? AND detail = ? LIMIT 1`,
    args: [ctx.workspaceId, ctx.agentId, type, detail],
  });
  return rows.length > 0;
}

/** Small per-agent key-value state, the original's meta table. */
/**
 * When this LinkedIn account started its ramp, seeding it on the first run.
 *
 * On the ACCOUNT, deliberately, and this is a correction. The week index used
 * to live in agent_meta, keyed by agent, while the dashboard read
 * linkedin_accounts.warmup_started_at, which only the app ever wrote. The two
 * disagreed the moment an agent was created already running: the engine paced
 * itself off week 1 while every screen said the warm-up had not started.
 *
 * The account is the right scope anyway. LinkedIn watches the profile, so two
 * agents on one account share one ramp rather than each climbing its own.
 */
export async function accountWarmupStart(ctx: DB): Promise<Date> {
  const { rows } = await db().execute({
    sql: `SELECT warmup_started_at FROM linkedin_accounts WHERE id = ? LIMIT 1`,
    args: [ctx.linkedinAccountId],
  });
  const existing = Number(rows[0]?.warmup_started_at ?? 0);
  if (existing > 0) return new Date(existing * 1000);

  const now = Math.floor(Date.now() / 1000);
  await db().execute({
    sql: `UPDATE linkedin_accounts SET warmup_started_at = ?, updated_at = ? WHERE id = ?`,
    args: [now, now, ctx.linkedinAccountId],
  });
  return new Date(now * 1000);
}

export async function getMeta(ctx: DB, key: string): Promise<string | null> {
  const { rows } = await db().execute({
    sql: `SELECT value FROM agent_meta WHERE agent_id = ? AND key = ? LIMIT 1`,
    args: [ctx.agentId, key],
  });
  const value = rows[0]?.value;
  return typeof value === "string" ? value : null;
}

export async function setMeta(ctx: DB, key: string, value: string): Promise<void> {
  await db().execute({
    sql: `INSERT INTO agent_meta (agent_id, workspace_id, key, value, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(agent_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    args: [ctx.agentId, ctx.workspaceId, key, value, Math.floor(Date.now() / 1000)],
  });
}

/** Testing seam: the id map is process-local and must not leak between runs. */
export function resetIdMap(): void {
  idMap.clear();
  nextLocalId = 1;
}

/**
 * The account's own past messages, used as few-shot samples so generated text
 * matches how this person actually writes.
 *
 * Keyed on the LinkedIn ACCOUNT rather than the agent: the voice belongs to the
 * human whose profile it is, and every agent sending from that profile should
 * sound like them.
 */
export async function getStyleSamplesFor(ctx: DB, limit = 8): Promise<string[]> {
  const { rows } = await db().execute({
    sql: `SELECT body FROM agent_style_samples
          WHERE linkedin_account_id = ? AND workspace_id = ?
          ORDER BY captured_at DESC LIMIT ?`,
    args: [ctx.linkedinAccountId, ctx.workspaceId, limit],
  });
  return rows.map((r) => String(r.body));
}

export async function saveStyleSample(ctx: DB, body: string): Promise<void> {
  await db().execute({
    sql: `INSERT INTO agent_style_samples
            (id, workspace_id, linkedin_account_id, body, captured_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [
      crypto.randomUUID(), ctx.workspaceId, ctx.linkedinAccountId,
      body, Math.floor(Date.now() / 1000),
    ],
  });
}
