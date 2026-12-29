import "dotenv/config";
import { firstNameOf } from "./names.ts";
import { db, loadRunnableAgents, touchRun, pauseAgent, flagAccount, requestSignIn, recordEvent } from "./db.ts";
import type { AgentContext } from "./config.ts";
import { log, logError } from "./logger.ts";
import { assertCanSend, HaltedError } from "./guards.ts";
import { BudgetExceededError, NO_AI_KEY_MESSAGE, NoAiKeyError, classifyReply, models } from "./ai.ts";
import {
  openSession,
  closeSession,
  ProxyMismatchError,
  isSignedIn,
  sessionTargetFor,
} from "./browser/driver.ts";
import { groupKey, withAddress } from "./safety/ip-lock.ts";
import { NoSlotError, reportSlots, takeSlot } from "./safety/slots.ts";
import { currentRun } from "./safety/run-context.ts";
import { RunStalled, withWatchdog } from "./safety/watchdog.ts";
import { reapLeakedChromes } from "./safety/reaper.ts";
import { allocationFor, isProduction } from "./proxy/allocation.ts";
import { fulfilPendingAllocations } from "./proxy/fulfil.ts";
import { connectPass } from "./linkedin/connect-pass.ts";
import { closeOrphanedWindows, windowPass } from "./linkedin/window-pass.ts";
import { publishPass } from "./publish/pass.ts";
import { firstCommentPass } from "./publish/comments.ts";
import { publishingIsWaiting } from "./publish/store.ts";
import { insightsPass, copyLeadFaces } from "./insights/pass.ts";
import { isWithinBusinessHours } from "./safety/envelope.ts";
import { currentVisit } from "./safety/rhythm.ts";
import { runSequence } from "./linkedin/sequence.ts";
import { sourcePass } from "./linkedin/sourcing.ts";
import { browserActions } from "./linkedin/actions.ts";
import { ensureProfileCaptured } from "./linkedin/profile.ts";
import { refreshTier } from "./linkedin/tier.ts";
import { tierOf } from "./safety/reading.ts";
import { onlyContact } from "./safety/allowlist.ts";
import { commentPass } from "./engage/pass.ts";
import { onlyInCountries } from "./safety/geo-fence.ts";
import {
  RELATIONSHIP_STEPS,
  helloMessage,
  introMessage,
  converseMessage,
  askMessage,
} from "./messages/relationship.ts";
import { getStyleSamples } from "./linkedin/style.ts";
import { announce, stopAnnouncing } from "./store.ts";
import { sleep, randInt } from "./browser/human.ts";
import { EDITION } from "./edition.ts";
import { cronLoop } from "./cron/pass.ts";

if (EDITION !== "cloud" && (process.env.STRIPE_SECRET_KEY || process.env.QSTASH_TOKEN)) {
  throw new Error("cloud secrets present but LINKEDGROW_EDITION is not cloud");
}

/**
 * The worker plane's run loop.
 *
 * Plan section 7g replaces the CLI entry point with this. The engine below it
 * is the ported one and does not know it is running for many customers; that is
 * this file's job.
 *
 * What a pass does, in order, and why the order matters:
 *
 * 1. Read every runnable agent. Paused, stopped and blocked never leave the
 *    database, so a switch thrown in the dashboard takes effect on the next
 *    pass without a deploy.
 * 2. Group them by address. Section 5c: agents of one customer in one country
 *    share one address, and two of them acting in the same second is what makes
 *    a household look like a system. The lock is per address, not per agent.
 * 3. Skip anything outside its own business hours, in the account's timezone.
 * 4. Open the session, assert the address, run one bounded sequence pass.
 * 5. On any LinkedIn challenge: stop that account and every agent on it, at
 *    once, and never retry. Section 8a layer 6.
 */

const PASS_INTERVAL_MS = 5 * 60 * 1000;

/** Publishing checks more often than agents act, because somebody is waiting on it. */
const PUBLISH_INTERVAL_MS = 60 * 1000;

/** How often the first comment sweep runs, inside the publishing loop. */
const COMMENT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/** When it last ran. The first pass after a start does not wait for it. */
let lastCommentSweep = 0;

/** Reading back how posts did is never urgent, and the numbers move slowly. */
const INSIGHTS_INTERVAL_MS = 30 * 60 * 1000;

/**
 * The commenting loop, on the same tick as the agent pass.
 *
 * Five minutes is not a metronome here for the same reason it is not one there: the pass reads the
 * rhythm first and returns without opening anything when the account is not meant to be on
 * LinkedIn. The tick costs one indexed query, and outside a visit that is all it ever costs.
 */
const COMMENT_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Connecting is the only loop with somebody watching a spinner in real time.
 *
 * It used to ride the publishing loop, so a customer who had just typed their
 * password waited up to a minute before anything at all began, on top of the
 * minute the sign-in itself honestly takes. Two minutes of nothing reads as a
 * broken page, and it was read that way. Both passes underneath are a single
 * indexed query that returns nothing the rest of the time.
 */
const CONNECT_INTERVAL_MS = 8 * 1000;

async function runAgent(ctx: AgentContext): Promise<void> {
  /**
   * Is this account on LinkedIn right now?
   *
   * It used to be two clock windows: reading from 07:00 to 23:00 and writing
   * inside business hours. The reading one is what got a customer's account
   * restricted on 2026-08-08, because sixteen hours of availability plus a
   * five-minute loop is 189 passes a day at metronomic intervals, and no
   * dedicated address hides a shape like that. rhythm.ts replaces both with a
   * handful of irregular visits, and outside them nothing opens a browser at
   * all: not to read, and not to check whether there is anything to write.
   * Checking whether there was anything to write was half of those passes.
   */
  /**
   * The rhythm, inside the days and hours the customer actually chose.
   *
   * This passed nothing but the account id, so the plan came from a built-in
   * model of when a person opens LinkedIn and every customer got the same one.
   * Somebody who ticked two days had an agent browsing seven, somebody who set
   * 09:00 to 17:00 had it reading at 08:10 and 21:00, and somebody who ticked
   * Sunday got silence. All three are settings on their screen.
   */
  const visit = currentVisit(ctx.linkedinAccountId, ctx.timezone, {
    firstRun: ctx.lastRunAt === null,
    lastRunAt: ctx.lastRunAt,
    window: {
      days: ctx.cfg.businessHours.days,
      startMin: ctx.cfg.businessHours.startHour * 60,
      endMin: ctx.cfg.businessHours.endHour * 60,
    },
  });
  if (!visit) return;

  // Reading happens on every visit. Writing still waits for the account's own
  // business hours, because an invitation at 21:40 is a different signal from
  // reading a comment section at 21:40.
  const canWrite = isWithinBusinessHours(ctx.cfg);

  await assertCanSend(ctx);

  // No key, no pass, and the reason goes on the agent itself: the owner of a
  // self hosted instance reads the dashboard, not the journal.
  if (!(await models()).apiKey) {
    await pauseAgent(ctx, NO_AI_KEY_MESSAGE);
    return;
  }

  const proxy = await allocationFor(ctx.linkedinAccountId);
  if (!proxy && isProduction()) {
    // Never in production. An account sending from the server's own address is
    // an account seen from a datacentre, which is the fastest way to lose it.
    await pauseAgent(ctx, "No dedicated address is allocated to this account yet.");
    return;
  }

  const session = await openSession(sessionTargetFor(ctx), proxy);
  // Hand the browser to the watchdog. If this run stalls it is abandoned mid-flight, and the next
  // agent on this same LinkedIn account must not be able to open a second Chrome on this profile.
  const run = currentRun();
  let closed = false;
  const closeOnce = async () => {
    if (closed) return;
    closed = true;
    await closeSession(session);
  };
  if (run) run.closeBrowser = closeOnce;
  try {
    if (!(await isSignedIn(session.context))) {
      // Not a challenge, and not something a human has to fix: the password is
      // stored and the sign-in pass exists. Flagging it as challenged put the
      // account in a state that pass never looks at, which is how it sat signed
      // out for two days with nothing retrying.
      await requestSignIn(
        ctx,
        "The session ended, so the agent is signing back in on its own."
      );
      return;
    }

    // From here on the dashboard can narrate the pass while it happens.
    await announce(ctx, "opening LinkedIn");

    // Who this account is, once. It fills the name and picture the dashboard
    // shows, and the profile URL that publishing and the follower count both
    // read from. Cheap to call: one indexed SELECT says there is nothing to do.
    await ensureProfileCaptured(session.page, ctx.linkedinAccountId);

    /**
     * Every write funnels through here, so the guarantees are applied once
     * rather than checked at five call sites, any one of which could be
     * forgotten.
     *
     * The country fence is the inner wrapper and the test allowlist the outer
     * one, so a run restricted to a handful of profiles refuses them before the
     * fence would spend a profile visit working out where they live.
     */
    const fenced = onlyInCountries(browserActions(session.page), ctx, session.page);
    const actions =
      ctx.testRecipients.length > 0 ? onlyContact(fenced, ctx.testRecipients) : fenced;
    const key = groupKey(ctx.linkedinAccountId);

    // Finding people comes before writing to them, for two reasons. The queue
    // has to be filled by something, and until this call existed nothing filled
    // it. And sourcing is reading, so it is the safe half to do first while the
    // session is fresh, leaving the writes for later in the window.
    //
    // A brand-new agent has never run, so its first pass is the one the
    // customer is watching. It goes wider and it says so in the event feed.
    const neverRan = ctx.lastRunAt === null;
    try {
      // The visit's place in the day is what stops the first one spending the
      // whole day's reading in its first pass and leaving the other three
      // nothing to do.
      await sourcePass(ctx, session.page, {
        firstRun: neverRan,
        pace: { index: visit.index, count: visit.count },
      });
      // The faces of the people just found, into our own bucket, on the
      // session that found them.
      //
      // It used to be left to the insights pass, which returns early unless
      // some published post needs its numbers re-read. An account that does
      // outreach and never posts therefore copied no pictures at all, and
      // LinkedIn's own image URLs expire within days, so every lead ended up
      // faceless. Doing it here means the picture is stored in the same
      // minute the lead is found, and it needs no second session.
      await copyLeadFaces(session).catch((error: unknown) => {
        logError("could not copy the lead pictures", error, { agentId: ctx.agentId });
      });
      // Which LinkedIn subscription this account has, read off the page the
      // pass has just finished with. It costs no navigation, and until it
      // existed every account was held to the free reading budget including
      // the ones paying LinkedIn for a bigger one.
      await refreshTier(session.page, ctx.linkedinAccountId, ctx.timezone, tierOf(ctx.tier));
    } catch (error) {
      // Sourcing failing must never stop the sequence: there may already be
      // people in the queue who are owed a reply.
      logError("sourcing pass failed", error, { agentId: ctx.agentId });
    }

    if (!canWrite) {
      // Found people, wrote to nobody. They wait for the working day, which is
      // the point of having two windows.
      await touchRun(ctx);
      return;
    }

    /* A publish that arrived while sourcing ran. Sourcing held the browser
       for a quarter of an hour on 2026-08-24 while a due post logged "no slot
       free" every minute: the pre-pass check cannot see work that arrives
       mid-pass. The sequence is written on the next visit; the person who
       pressed Publish is not. */
    if (await publishingIsWaiting(ctx.linkedinAccountId).catch(() => false)) {
      log("yielding to a waiting publish before the sequence", { agentId: ctx.agentId });
      await touchRun(ctx);
      return;
    }

    // Watching mode ends the pass here, before anything can touch LinkedIn. It is deliberately a
    // hard stop rather than a flag threaded through the sequence: a condition checked in one place
    // cannot be forgotten in the tenth.
    if (ctx.observeOnly) {
      await recordEvent(
        ctx,
        "sourcing",
        "Watching only: leads are being collected and nothing is being sent."
      ).catch(() => {});
      await touchRun(ctx);
      return;
    }

    await runSequence(ctx.cfg, ctx, {
      actions,
      accountDailyCap: ctx.accountDailyInviteCap,
      notify: async (message, about) => {
        await recordEvent(ctx, about.type, message, about.leadId);
      },
      // Every action waits out the gap on the SHARED address, not on the agent.
      pauseMs: () => 0,
      // Each step of the relationship sequence writes differently, and the
      // differences are the product. Routing them through one generic
      // "write a DM" call is how they would quietly become the same message.
      /**
       * Reads what came back before deciding whether to answer it.
       *
       * Wired here rather than inside the sequence for the same reason
       * writeMessage is: the sequence stays free of model plumbing and can be
       * driven in a test with no key at all.
       */
      readReply: async (thread) =>
        withAddress(key, () => classifyReply(ctx, thread, ctx.cfg.business.description ?? "")),

      writeMessage: async (prospect, step, thread) => {
        // A message the customer wrote themselves is sent as they wrote it, and
        // costs no model call. Their own words beat anything generated, and the
        // whole point of the box on the Messages tab is that it is obeyed.
        const written = ctx.templates[step];
        if (written) {
          return { body: fillTemplate(written, prospect), angle: step };
        }
        return withAddress(key, async () => {
          const to = {
            firstName: prospect.first_name ?? firstNameOf(prospect.full_name),
            // Both feed the shape rotation, which is seeded per prospect so a
            // regeneration keeps its shape and two people never share one.
            fullName: prospect.full_name ?? undefined,
            source: prospect.source ?? undefined,
            headline: prospect.headline ?? undefined,
            signalText: prospect.context ?? undefined,
          };
          const body =
            step === RELATIONSHIP_STEPS.hello
              ? await helloMessage(ctx, ctx.sender, to)
              : step === RELATIONSHIP_STEPS.intro
              ? await introMessage(ctx, ctx.sender, to, thread)
              : step === RELATIONSHIP_STEPS.converse
                ? await converseMessage(ctx, ctx.sender, to, thread)
                : await askMessage(ctx, ctx.sender, to, thread);
          return { body, angle: step };
        });
      },
    });

    await touchRun(ctx);
  } finally {
    // The pass is over, so the dashboard stops saying the agent is working.
    // The reader also ignores anything more than a few minutes old, which is
    // what covers a session the watchdog cuts off before this line runs.
    await stopAnnouncing(ctx).catch(() => {});
    await closeOnce();
  }
}

/**
 * One agent's failure is one agent's failure.
 *
 * A thrown error here must never take the fleet down, and each kind of failure
 * has exactly one correct response: a challenge stops the account, a budget
 * ceiling stops the agent for the day, a wrong address stops the session before
 * it touches LinkedIn.
 */
/**
 * Fills a hand-written message with what is known about the person.
 *
 * Unknown placeholders are removed rather than left in: a message arriving with
 * a literal {jobTitle} in it is worse than one missing the phrase, and the
 * validator's "unresolved template token" rule exists for exactly that reason.
 * The tidy-up afterwards is what stops "Hi , " when a first name is missing.
 */
function fillTemplate(
  template: string,
  prospect: { first_name: string | null; full_name: string | null; company: string | null; headline: string | null }
): string {
  const first = prospect.first_name ?? firstNameOf(prospect.full_name);
  return template
    .replace(/\{name\}/g, first)
    .replace(/\{firstName\}/g, first)
    .replace(/\{fullName\}/g, prospect.full_name ?? first)
    .replace(/\{company\}/g, prospect.company ?? "")
    .replace(/\{jobTitle\}/g, prospect.headline ?? "")
    .replace(/\{[a-zA-Z]+\}/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,.!?])/g, "$1")
    .replace(/([,.!?])\1+/g, "$1")
    .trim();
}

/**
 * Consecutive failed passes per agent, so one transient never emails anybody.
 *
 * A single failed pass is almost always self-healing: a deploy restart that
 * kills the browser mid-pass, a proxy 502, the Chrome profile still locked a
 * second after a restart. On 2026-08-11 one such restart wrote an "error"
 * event at 13:21 and the customer got a "Your agent stopped" mail about an
 * account that was working perfectly, because the alert cron's recovery check
 * lost a timing race against the slow next pass. The mail's own words are "it
 * will try again shortly", so the honest bar is: only tell a human once the
 * agent has actually failed TWICE in a row, which a transient never does.
 *
 * In-memory on purpose. A restart clears it, and a restart is exactly the
 * event we never want to alert on: the fresh process starts at zero, its first
 * transient is swallowed, and only an account that keeps failing pass after
 * pass climbs to the threshold.
 */
const consecutiveFailures = new Map<string, number>();
export const ALERT_AFTER_FAILURES = 2;

/** Whether this many consecutive failed passes is worth telling a human about. */
export function shouldAlertOnFailure(consecutive: number): boolean {
  return consecutive >= ALERT_AFTER_FAILURES;
}

/**
 * Whether this failure is the one that writes the error event. Exactly at the
 * threshold, never past it: a sustained outage used to write one event per
 * failed pass, the alert cron mails one email per event, and on 2026-08-15 a
 * pile of leaked Chrome processes turned that into 17 stopped-agent emails
 * about one outage. One streak, one event; a clean pass resets the streak.
 */
export function shouldRecordFailureEvent(consecutive: number): boolean {
  return consecutive === ALERT_AFTER_FAILURES;
}

/** Records a self-recovering failure, and only surfaces it once it stops recovering. */
async function noteTransient(ctx: AgentContext, message: string): Promise<void> {
  const n = (consecutiveFailures.get(ctx.agentId) ?? 0) + 1;
  consecutiveFailures.set(ctx.agentId, n);
  if (!shouldRecordFailureEvent(n)) {
    log(
      n < ALERT_AFTER_FAILURES
        ? "transient pass failure, not alerting yet"
        : "still failing, this outage is already recorded",
      { agentId: ctx.agentId, count: n }
    );
    return;
  }
  await recordEvent(ctx, "error", message).catch(() => {});
}

async function safely(ctx: AgentContext): Promise<void> {
  try {
    await withWatchdog(() => runAgent(ctx));
    // A clean pass clears the streak, so a later isolated failure starts over.
    consecutiveFailures.delete(ctx.agentId);
  } catch (error) {
    if (error instanceof RunStalled) {
      // The session's own finally still closes the browser; this only stops the pass waiting on it.
      log("agent stopped responding, cut off", { agentId: ctx.agentId, reason: error.message });
      await noteTransient(
        ctx,
        "The agent stopped responding and was restarted. It picks up on the next run."
      );
      return;
    }
    if (error instanceof HaltedError) {
      log("agent skipped", { agentId: ctx.agentId, reason: error.message });
      return;
    }
    if (error instanceof BudgetExceededError) {
      await recordEvent(ctx, "budget", error.message);
      return;
    }
    if (error instanceof NoAiKeyError) {
      await pauseAgent(ctx, error.message);
      return;
    }
    if (error instanceof ProxyMismatchError) {
      await pauseAgent(
        ctx,
        "The dedicated address for this account could not be verified, so nothing was sent."
      );
      return;
    }
    logError("agent pass failed", error, { agentId: ctx.agentId });
    // A pass cut short by our own shutdown is expected, never a customer alert.
    if (shuttingDown()) {
      log("pass failed during shutdown, not alerting", { agentId: ctx.agentId });
      return;
    }
    await noteTransient(ctx, "Something went wrong on the last run. It will try again shortly.");
  }
}

async function pass(): Promise<void> {
  await reapLeakedChromes();
  const agents = await loadRunnableAgents();
  if (!agents.length) {
    log("nothing to run");
    return;
  }

  // Grouped by address, sequential inside a group and parallel across groups:
  // one address does one thing at a time, and different customers never wait
  // for each other.
  const byAddress = new Map<string, AgentContext[]>();
  for (const ctx of agents) {
    const key = groupKey(ctx.linkedinAccountId);
    const list = byAddress.get(key) ?? [];
    list.push(ctx);
    byAddress.set(key, list);
  }
  log("pass starting", { agents: agents.length, addresses: byAddress.size });

  await Promise.all(
    [...byAddress.values()].map(async (group) => {
      // One slot for the whole group, because every agent in it drives the same
      // LinkedIn account and therefore shares one browser and one address.
      const first = group[0];
      if (!first) return;

      // Somebody pressing Publish beats an agent reading comment sections. The
      // two share one browser per account and used to take it first-come, so an
      // agent mid-pass could keep a person waiting a quarter of an hour with
      // nothing wrong. Sourcing gives up one pass out of a day instead.
      if (await publishingIsWaiting(first.linkedinAccountId).catch(() => false)) {
        log("standing aside, something is waiting to be published", {
          linkedinAccountId: first.linkedinAccountId,
        });
        return;
      }

      let lease;
      try {
        lease = takeSlot(first.linkedinAccountId);
      } catch (error) {
        if (error instanceof NoSlotError) {
          // Not an error worth alarming about: the next pass is minutes away
          // and an agent acting a few times an hour cannot tell the difference.
          log("no slot free, deferring to the next pass", {
            linkedinAccountId: first.linkedinAccountId,
          });
          return;
        }
        throw error;
      }

      try {
        for (const ctx of group) {
          await safely(ctx);
          // Even between two agents on one address, a pause.
          if (group.length > 1) await sleep(randInt(20_000, 60_000));
          // And between two agents, the same courtesy as before the first: a
          // person waiting on Publish is not made to wait for the next agent.
          if (await publishingIsWaiting(first.linkedinAccountId).catch(() => false)) {
            log("standing aside mid-pass, something is waiting to be published", {
              linkedinAccountId: first.linkedinAccountId,
            });
            break;
          }
        }
      } finally {
        // Released only here, after every agent on this account has finished
        // and its browser is closed. Releasing earlier would let a second
        // account open a browser while this one is still writing its profile.
        lease.release();
      }
    })
  );
  reportSlots();
}

async function agentLoop(): Promise<void> {
  for (;;) {
    if (shuttingDown()) return;
    try {
      await pass();
    } catch (error) {
      logError("pass failed", error);
    }
    await sleep(PASS_INTERVAL_MS);
  }
}

/**
 * The publishing loop, separate and faster.
 *
 * A person who presses Publish is watching the screen, so five minutes is too
 * long to leave them looking at a spinner; and a content-only customer has no
 * agent at all, so the pass above would never open a session for them. The two
 * loops cannot collide over a browser because slots are per LinkedIn account
 * and taken by both.
 */
async function publishLoop(): Promise<void> {
  for (;;) {
    if (shuttingDown()) return;
    try {
      await publishPass();
    } catch (error) {
      logError("publish pass failed", error);
    }
    // After the queue, never instead of it: a first comment that is owed is
    // owed by a post that is already live, so it waits its turn behind the
    // posts somebody is watching for. And not every minute: the sweep opens a
    // browser and holds this loop while it types, and the loop's whole reason
    // to run every minute is the person watching a spinner after pressing
    // Publish. Five minutes is soon enough for a comment that is already late.
    if (Date.now() - lastCommentSweep >= COMMENT_SWEEP_INTERVAL_MS) {
      lastCommentSweep = Date.now();
      try {
        await firstCommentPass();
      } catch (error) {
        logError("first comment sweep failed", error);
      }
    }
    await sleep(PUBLISH_INTERVAL_MS);
  }
}

/**
 * Getting a newly connected account onto LinkedIn, while its owner watches.
 *
 * The address comes first, because the sign-in cannot start without one and
 * refuses to run from the server's own. Then the sign-in, which is also where
 * LinkedIn's verification code lands, and that code is dead thirty seconds
 * after it is read off a phone.
 *
 * Nothing called signIn at all until 2026-07-31: an account sat at "waiting for
 * its first sign-in" for ever, and the dialog span for ever above it.
 */
async function connectLoop(): Promise<void> {
  for (;;) {
    if (shuttingDown()) return;
    try {
      await fulfilPendingAllocations();
    } catch (error) {
      logError("allocation pass failed", error);
    }
    try {
      await connectPass();
    } catch (error) {
      logError("sign-in pass failed", error);
    }
    await sleep(CONNECT_INTERVAL_MS);
  }
}

/**
 * The remote login window: an owner signing in on LinkedIn's own page,
 * streamed from Chrome on their account's address (window-pass.ts).
 *
 * Its own loop rather than a step of the connect loop, because a sign in by
 * password holds that loop for a minute or two and a person who just pressed
 * Connect is staring at a window that has to open now. Each window then runs
 * in the background, so this loop is only ever a few queries long.
 */
const WINDOW_INTERVAL_MS = 2 * 1000;

async function windowLoop(): Promise<void> {
  await closeOrphanedWindows().catch((error: unknown) => {
    logError("could not close the windows left by the last run", error);
  });
  for (;;) {
    if (shuttingDown()) return;
    try {
      await windowPass(shuttingDown);
    } catch (error) {
      logError("sign in window pass failed", error);
    }
    await sleep(WINDOW_INTERVAL_MS);
  }
}

/**
 * Reading back how the published posts are doing, so the analytics page is
 * true. The slowest of the three: nothing here is urgent, and an account with
 * no recent posts never opens a browser for it.
 */
async function commentLoop(): Promise<void> {
  for (;;) {
    if (shuttingDown()) return;
    try {
      await commentPass();
    } catch (error) {
      logError("comment pass failed", error);
    }
    await sleep(COMMENT_INTERVAL_MS);
  }
}

async function insightsLoop(): Promise<void> {
  for (;;) {
    if (shuttingDown()) return;
    try {
      await insightsPass();
    } catch (error) {
      logError("insights pass failed", error);
    }
    await sleep(INSIGHTS_INTERVAL_MS);
  }
}

/**
 * Set the moment systemd asks the worker to stop.
 *
 * Nothing listened for SIGTERM, so every deploy killed whatever was in the
 * browser at that second. The unit already waits 180 seconds for a clean exit,
 * precisely so Chrome can flush its cookies, but that patience was spent
 * waiting for a process that had no intention of leaving and then SIGKILLed
 * anyway. A sign-in interrupted this way looks exactly like a sign-in that
 * failed, and it spends one of the account's three attempts.
 *
 * Read before each pass rather than mid-pass: the work already running is
 * allowed to finish inside the window it has, and no new browser opens.
 */
let stopping = false;

/** True when the loops should wind down rather than start anything new. */
function shuttingDown(): boolean {
  return stopping;
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log("shutting down, letting the current pass finish", { signal });
  });
}

async function main(): Promise<void> {
  log("worker starting", { env: process.env.WORKER_ENV ?? "development" });
  // No loop ever returns, and none may take the others down: a thrown error
  // inside one is already handled per pass, and Promise.all here only keeps the
  // process alive.
  await Promise.all([agentLoop(), connectLoop(), windowLoop(), publishLoop(), insightsLoop(), commentLoop(), cronLoop(sleep, shuttingDown)]);
}

if (import.meta.filename === process.argv[1]) {
  main().catch((error) => {
    logError("worker died", error);
    process.exit(1);
  });
}
