import type { BrowserContext, CDPSession, Page } from "patchright";
import { db } from "../db.ts";
import { log, logError } from "../logger.ts";
import { closeSession, isSignedIn, openSession, type ProxyAllocation } from "../browser/driver.ts";
import { fingerprintFor, timezoneForCountry } from "../browser/fingerprint.ts";
import { allocationFor, isProduction } from "../proxy/allocation.ts";
import { NoSlotError, takeSlot, type SlotLease } from "../safety/slots.ts";
import { EDITION } from "../edition.ts";
import { sendCloudMail } from "../cloud-mail.ts";
import { decryptSecret } from "../crypto.ts";
import { ensureProfileCaptured, readOwnProfile, saveProfile } from "./profile.ts";
import {
  WINDOW_DUPLICATE_MESSAGE,
  WINDOW_EMAIL_MS,
  WINDOW_EMAIL_RETRY_MS,
  WINDOW_HEARTBEAT_MS,
  WINDOW_IDLE_SECONDS,
  WINDOW_KEYS,
  WINDOW_SIGNED_OUT_REASON,
  WINDOW_SWEEP_MS,
  isDue,
  isLinkedInHost,
  isSignedInUrl,
  shouldWriteFrame,
  streamWindowSize,
} from "./window-host.ts";

/**
 * The remote login window, the worker's half.
 *
 * An AppSumo workspace connects a LinkedIn account without giving us its
 * password (src/lib/remote-login.ts in the app). The worker opens Chrome on
 * that account's dedicated address, exactly as it would to sign in itself,
 * goes to LinkedIn's login page and streams it: Chrome's own screencast writes
 * the newest picture of the page into `remote_logins`, the dashboard polls it,
 * and whatever the owner clicks or types comes back through
 * `remote_login_inputs` and is replayed here. When LinkedIn lets them in, the
 * profile is read, the account turns active and the window closes.
 *
 * The owner signs in. We never see the password as a password: it travels as
 * the characters of a text input, stored encrypted by the app and decrypted
 * only to be replayed into LinkedIn's own field, and the row that carried it is
 * deleted in the same poll. Nothing here logs input.
 *
 * Each window runs on its own, in the background, because a person takes
 * minutes to sign in and the loop that found the window must keep finding the
 * next one.
 */

const LOGIN_URL = "https://www.linkedin.com/login";
const INPUT_POLL_MS = 150;
const SCREENCAST = { format: "jpeg", quality: 55, maxWidth: 1280, maxHeight: 900 } as const;

/** Windows running in this process, by LinkedIn account. */
const running = new Set<string>();

/** When the slower chores last ran, in this process. */
const clocks: { sweep?: number; email?: number } = {};

/**
 * Accounts whose sign out email just failed, with when. Each waits an hour
 * before it is tried again, so a bad address or a mail outage costs one try an
 * hour rather than one every minute.
 */
const emailFailedAt = new Map<string, number>();
let emailing = false;

/** Finished windows are kept this long, to read what happened to one, then deleted. */
const FINISHED_KEEP_SECONDS = 24 * 60 * 60;

interface WaitingWindow {
  id: string;
  accountId: string;
  country: string;
}

interface Frame {
  data: string;
  width: number;
  height: number;
}

type InputRow = { id: number; kind: string; x: number | null; y: number | null; text: string | null };

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * No window survives a restart: the Chrome that streamed it is gone. Run once
 * when the loop starts, so a person staring at a frozen picture is told to
 * open the window again instead of typing into nothing.
 */
export async function closeOrphanedWindows(): Promise<void> {
  await db().batch(
    [
      {
        sql: `UPDATE remote_logins
                 SET status = 'failed', frame = NULL, updated_at = ?,
                     message = 'LinkedGrow restarted while this window was open. Open it again to sign in.'
               WHERE status = 'live'`,
        args: [nowSeconds()],
      },
      {
        sql: `DELETE FROM remote_login_inputs
               WHERE login_id NOT IN (SELECT id FROM remote_logins WHERE status IN ('waiting', 'live'))`,
        args: [],
      },
    ],
    "write"
  );
}

/**
 * Windows that reached their end without the worker closing them, a waiting
 * one whose address never came for instance, finished windows older than a
 * day, and the inputs nobody will ever replay. Runs every 45 seconds, not on
 * every pass (windowPass).
 */
export async function sweep(): Promise<void> {
  const now = nowSeconds();
  await db().batch(
    [
      {
        sql: `UPDATE remote_logins
                 SET status = 'expired', frame = NULL, updated_at = ?,
                     message = 'This window closed after 15 minutes. Open it again to sign in.'
               WHERE status IN ('waiting', 'live') AND expires_at <= ?`,
        args: [now, now],
      },
      {
        sql: `DELETE FROM remote_logins
               WHERE status IN ('done', 'failed', 'expired') AND updated_at < ?`,
        args: [now - FINISHED_KEEP_SECONDS],
      },
      {
        sql: `DELETE FROM remote_login_inputs
               WHERE login_id NOT IN (SELECT id FROM remote_logins WHERE status IN ('waiting', 'live'))`,
        args: [],
      },
    ],
    "write"
  );
}

/**
 * The waiting windows that can start now, oldest first.
 *
 * Filtered here rather than skipped in the loop: rows that cannot start, an
 * address still being bought or a window already running on the account, used
 * to fill the batch and hold back every row behind them. `requireAddress` is
 * false off production, where there is no dedicated address to wait for.
 */
export async function loadWaiting(
  runningIds: Iterable<string>,
  requireAddress: boolean
): Promise<WaitingWindow[]> {
  const skip = [...runningIds];
  // Joined on the workspace as well as the id, so a row can only ever drive
  // the account it was opened for.
  const { rows } = await db().execute({
    sql: `SELECT rl.id, rl.linkedin_account_id, la.country
            FROM remote_logins rl
            JOIN linkedin_accounts la
              ON la.id = rl.linkedin_account_id AND la.workspace_id = rl.workspace_id
           WHERE rl.status = 'waiting' AND rl.expires_at > ?
             ${
               requireAddress
                 ? `AND EXISTS (SELECT 1 FROM proxy_allocations pa
                                 WHERE pa.linkedin_account_id = rl.linkedin_account_id
                                   AND pa.status = 'active')`
                 : ""
             }
             ${skip.length ? `AND rl.linkedin_account_id NOT IN (${skip.map(() => "?").join(", ")})` : ""}
           ORDER BY rl.created_at, rl.id
           LIMIT 10`,
    args: [nowSeconds(), ...skip],
  });
  return rows.map((r) => ({
    id: String(r.id),
    accountId: String(r.linkedin_account_id),
    country: String(r.country),
  }));
}

/** Keeps a live window answering for the app (WINDOW_QUIET_SECONDS there). */
async function heartbeat(loginId: string): Promise<void> {
  await db().execute({
    sql: `UPDATE remote_logins SET updated_at = ? WHERE id = ? AND status = 'live'`,
    args: [nowSeconds(), loginId],
  });
}

async function setMessage(loginId: string, message: string): Promise<void> {
  await db().execute({
    sql: `UPDATE remote_logins SET message = ?, updated_at = ?
           WHERE id = ? AND status = 'waiting' AND COALESCE(message, '') != ?`,
    args: [message, nowSeconds(), loginId, message],
  });
}

/** Ends a window, unless the dashboard already ended it (a cancel). */
async function finish(
  loginId: string,
  status: "done" | "failed" | "expired",
  message: string
): Promise<void> {
  await db().batch(
    [
      {
        sql: `UPDATE remote_logins SET status = ?, message = ?, frame = NULL, updated_at = ?
               WHERE id = ? AND status IN ('waiting', 'live')`,
        args: [status, message, nowSeconds(), loginId],
      },
      { sql: `DELETE FROM remote_login_inputs WHERE login_id = ?`, args: [loginId] },
    ],
    "write"
  );
}

async function writeFrame(loginId: string, frame: Frame): Promise<void> {
  await db().execute({
    sql: `UPDATE remote_logins
             SET frame = ?, frame_seq = frame_seq + 1, frame_width = ?, frame_height = ?,
                 status = 'live', message = NULL, updated_at = ?
           WHERE id = ? AND status IN ('waiting', 'live')`,
    args: [frame.data, frame.width, frame.height, nowSeconds(), loginId],
  });
}

/**
 * What the dashboard says about this window right now, or null when the
 * window or its account is gone. Deleting the account releases its address
 * for somebody else, so a window left without one must close at once.
 */
export async function readState(
  loginId: string
): Promise<{ status: string; expiresAt: number; lastSeenAt: number } | null> {
  const { rows } = await db().execute({
    sql: `SELECT rl.status, rl.expires_at, COALESCE(rl.last_seen_at, rl.created_at) AS seen
            FROM remote_logins rl
            JOIN linkedin_accounts la
              ON la.id = rl.linkedin_account_id AND la.workspace_id = rl.workspace_id
           WHERE rl.id = ? LIMIT 1`,
    args: [loginId],
  });
  const row = rows[0];
  if (!row) return null;
  return {
    status: String(row.status),
    expiresAt: Number(row.expires_at),
    lastSeenAt: Number(row.seen),
  };
}

/**
 * Replays what the owner did, oldest first, then deletes it.
 *
 * The page coordinates were checked against the frame by the app. The key is
 * checked again here, because a key the form does not need is a way to drive
 * the browser and this is the last place to refuse it.
 */
async function replayInputs(loginId: string, page: Page): Promise<void> {
  const { rows } = await db().execute({
    sql: `SELECT id, kind, x, y, text FROM remote_login_inputs
           WHERE login_id = ? ORDER BY id LIMIT 50`,
    args: [loginId],
  });
  if (!rows.length) return;
  const inputs: InputRow[] = rows.map((r) => ({
    id: Number(r.id),
    kind: String(r.kind),
    x: r.x === null ? null : Number(r.x),
    y: r.y === null ? null : Number(r.y),
    text: r.text === null ? null : String(r.text),
  }));
  const lastId = inputs[inputs.length - 1]?.id ?? 0;

  try {
    for (const input of inputs) {
      if (input.kind === "click" && input.x !== null && input.y !== null) {
        await page.mouse.click(input.x, input.y);
      } else if (input.kind === "text" && input.text) {
        // Stored encrypted by the app, the same way as an account's password.
        // A row that does not decrypt is dropped, never typed as it stands.
        let text: string | null = null;
        try {
          text = decryptSecret(input.text);
        } catch {
          text = null;
        }
        if (text) await page.keyboard.type(text, { delay: 30 });
      } else if (input.kind === "key" && input.text && WINDOW_KEYS.includes(input.text)) {
        await page.keyboard.press(input.text);
      } else if (input.kind === "scroll" && input.y !== null) {
        await page.mouse.wheel(0, input.y);
      }
    }
  } finally {
    // Deleted whether or not every one applied: a row carrying a password must
    // not outlive the poll that read it.
    await db().execute({
      sql: `DELETE FROM remote_login_inputs WHERE login_id = ? AND id <= ?`,
      args: [loginId, lastId],
    });
  }
}

/**
 * Whether another account of the same workspace is already this LinkedIn
 * profile. The window account is created with no email, so the email guard of
 * the password form cannot catch it; the profile read after sign in can.
 */
export async function profileTakenElsewhere(accountId: string, profileId: string): Promise<boolean> {
  const { rows } = await db().execute({
    sql: `SELECT 1 FROM linkedin_accounts other
            JOIN linkedin_accounts self ON self.id = ?
           WHERE other.workspace_id = self.workspace_id
             AND other.id != self.id
             AND other.profile_id = ?
           LIMIT 1`,
    args: [accountId, profileId],
  });
  return rows.length > 0;
}

/**
 * LinkedIn let them in: the account is theirs to use from now on, unless it is
 * a LinkedIn account the workspace already has.
 *
 * The profile is read first, so that case never turns active: the window fails
 * with the reason, the account stays pending for its owner to remove (its
 * address goes back with the normal delete), and the session cookies are
 * cleared so the Chrome profile kept on disk holds no second session on that
 * LinkedIn account.
 */
async function signedIn(
  loginId: string,
  accountId: string,
  context: BrowserContext,
  page: Page
): Promise<void> {
  const profile = await readOwnProfile(page).catch(() => null);
  if (profile && (await profileTakenElsewhere(accountId, profile.profileId))) {
    await context.clearCookies().catch(() => {});
    await db().execute({
      sql: `UPDATE linkedin_accounts SET status_reason = ?, updated_at = ?
             WHERE id = ? AND status != 'active'`,
      args: [WINDOW_DUPLICATE_MESSAGE, nowSeconds(), accountId],
    });
    await finish(loginId, "failed", WINDOW_DUPLICATE_MESSAGE);
    log("window sign in was an account already connected", { accountId });
    return;
  }

  const now = nowSeconds();
  await db().execute({
    sql: `UPDATE linkedin_accounts
             SET status = 'active', status_reason = NULL, challenge_state = 'none',
                 challenge_kind = NULL, challenge_asked_at = NULL, challenge_notified_at = NULL,
                 sign_in_attempts = 0, last_check_at = ?, updated_at = ?
           WHERE id = ?`,
    args: [now, now, accountId],
  });
  await finish(loginId, "done", "Signed in. Your LinkedIn account is connected.");
  // After the window is marked done, so the person is told at once. A profile
  // that could not be read above is read again here, and by every other pass
  // that holds a session, until it is.
  if (profile) await saveProfile(accountId, profile);
  else await ensureProfileCaptured(page, accountId);
  log("account signed in through the window", { accountId });
}

/**
 * Keeps the streamed Chrome on LinkedIn. A link that leads elsewhere is sent
 * back to the login page, and a popup is closed before it loads anything.
 */
function fence(context: BrowserContext, page: Page): void {
  context.on("page", (other) => {
    if (other !== page) other.close().catch(() => {});
  });
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = frame.url();
    if (/^https?:/.test(url) && !isLinkedInHost(url)) {
      page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
    }
  });
}

/**
 * Puts the streamed Chrome's window at the size the session asked for.
 *
 * The launch already asks for it, but a profile that has run agent sessions
 * remembers its last window, maximised or full size, and Chrome may restore
 * that instead. So the window is set through Chrome's own window control
 * before anything is streamed: out of a maximised or full screen state first,
 * which Chrome requires before it accepts a size, then the size. The page has
 * no viewport emulation in this session, so it follows.
 */
async function fitWindow(
  cdp: CDPSession,
  size: { width: number; height: number }
): Promise<void> {
  const { windowId, bounds } = await cdp.send("Browser.getWindowForTarget");
  if (bounds.windowState && bounds.windowState !== "normal") {
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
  }
  await cdp.send("Browser.setWindowBounds", {
    windowId,
    bounds: { width: size.width, height: size.height },
  });
}

async function runWindow(
  window: WaitingWindow,
  address: ProxyAllocation | null,
  lease: SlotLease,
  stopping: () => boolean
): Promise<void> {
  let session: Awaited<ReturnType<typeof openSession>> | null = null;
  try {
    await setMessage(window.id, "Opening LinkedIn on your account's own address.");
    const timezone = timezoneForCountry(window.country);
    // A laptop window on the persona's own screen, so the page is readable in
    // the dashboard. Only this session changes size (driver.ts, launchSize).
    const size = streamWindowSize(fingerprintFor(window.accountId, window.country, timezone).screen);
    session = await openSession(
      { linkedinAccountId: window.accountId, country: window.country, timezone, window: size },
      address
    );
    const { context, page } = session;
    fence(context, page);
    const cdp = await context.newCDPSession(page);
    await fitWindow(cdp, size);
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });

    // A profile that still holds a good session lands on the feed straight
    // away, and there is nothing for the person to do.
    if ((await isSignedIn(context)) && isSignedInUrl(page.url())) {
      await signedIn(window.id, window.accountId, context, page);
      return;
    }

    // Held in an object because the screencast callback writes it and the loop
    // below reads it, which a plain variable hides from the type checker.
    const pending: { frame: Frame | null } = { frame: null };
    let lastWrite = 0;
    let lastBeat = Date.now();
    cdp.on("Page.screencastFrame", (event) => {
      pending.frame = {
        data: event.data,
        width: Math.round(event.metadata.deviceWidth ?? 0),
        height: Math.round(event.metadata.deviceHeight ?? 0),
      };
      cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
    });
    await cdp.send("Page.startScreencast", SCREENCAST);

    try {
      for (;;) {
        if (stopping()) {
          await finish(
            window.id,
            "failed",
            "LinkedGrow is restarting. Open the window again in a minute."
          );
          return;
        }
        const state = await readState(window.id);
        // Cancelled from the dashboard, ended by the sweep, or its account was
        // deleted.
        if (!state || (state.status !== "waiting" && state.status !== "live")) return;

        const now = nowSeconds();
        if (state.expiresAt <= now) {
          await finish(
            window.id,
            "expired",
            "This window closed after 15 minutes. Open it again to sign in."
          );
          return;
        }
        if (state.status === "live" && now - state.lastSeenAt > WINDOW_IDLE_SECONDS) {
          await finish(
            window.id,
            "expired",
            "This window closed because the page showing it was closed. Open it again to sign in."
          );
          return;
        }

        const frame = pending.frame;
        if (frame && frame.width > 0 && frame.height > 0 && shouldWriteFrame(lastWrite, Date.now())) {
          pending.frame = null;
          lastWrite = Date.now();
          lastBeat = lastWrite;
          await writeFrame(window.id, frame);
        } else if (state.status === "live" && isDue(lastBeat, Date.now(), WINDOW_HEARTBEAT_MS)) {
          // A page that does not move sends no frame, so a still login form
          // would otherwise look exactly like a dead worker to the app.
          lastBeat = Date.now();
          await heartbeat(window.id);
        }

        await replayInputs(window.id, page);

        if ((await isSignedIn(context)) && isSignedInUrl(page.url())) {
          await signedIn(window.id, window.accountId, context, page);
          return;
        }
        await sleep(INPUT_POLL_MS);
      }
    } finally {
      await cdp.send("Page.stopScreencast").catch(() => {});
    }
  } catch (error) {
    logError("sign in window failed", error, { accountId: window.accountId });
    await finish(
      window.id,
      "failed",
      "The window stopped before you could sign in. Open it again to try once more."
    ).catch(() => {});
  } finally {
    if (session) await closeSession(session);
    lease.release();
    running.delete(window.accountId);
  }
}

/**
 * A window account LinkedIn signed out, emailed to its owner once.
 *
 * It cannot sign itself back in, there is no password, so somebody has to
 * know. `challenge_notified_at` is cleared whenever the account signs out
 * (requestReSignIn in db.ts) and set here once the email has gone, so each
 * sign out sends one email and no more. An account whose email failed is left
 * out for an hour (emailFailedAt), so it cannot take the batch from the others.
 */
async function emailSignedOutOwners(): Promise<void> {
  if (EDITION !== "cloud") return;
  const nowMs = Date.now();
  for (const [accountId, failedAt] of emailFailedAt) {
    if (isDue(failedAt, nowMs, WINDOW_EMAIL_RETRY_MS)) emailFailedAt.delete(accountId);
  }
  const resting = [...emailFailedAt.keys()];
  const { rows } = await db().execute({
    sql: `SELECT la.id, u.email
            FROM linkedin_accounts la
            JOIN users u ON u.id = la.workspace_id
           WHERE la.login_method = 'window'
             AND la.status = 'pending'
             AND la.status_reason = ?
             AND la.challenge_notified_at IS NULL
             ${resting.length ? `AND la.id NOT IN (${resting.map(() => "?").join(", ")})` : ""}
           LIMIT 10`,
    args: [WINDOW_SIGNED_OUT_REASON, ...resting],
  });
  for (const row of rows) {
    const accountId = String(row.id);
    const email = String(row.email ?? "");
    if (!email) continue;
    try {
      await sendCloudMail({
        fromName: "LinkedGrow",
        to: email,
        subject: "Sign in to LinkedIn again to keep LinkedGrow running",
        html: `<p>Hi,</p>
<p>LinkedIn ended the session of one of your connected accounts, so its agents and its scheduled posts are waiting until you sign in again.</p>
<p>Open <a href="https://linkedgrow.ai/dashboard/settings/linkedin-accounts">Settings, LinkedIn accounts</a> and press Sign in again. You sign in on LinkedIn's own page, and LinkedGrow never sees or stores your password.</p>
<p>Nicolas<br>LinkedGrow</p>`,
      });
      await db().execute({
        sql: `UPDATE linkedin_accounts SET challenge_notified_at = ? WHERE id = ?`,
        args: [nowSeconds(), accountId],
      });
    } catch (error) {
      emailFailedAt.set(accountId, Date.now());
      logError("could not email a signed out window account", error, { accountId });
    }
  }
}

/**
 * One pass, every 2 seconds: start every waiting window that can start, then
 * the slower chores on their own clocks.
 *
 * Starting windows comes first, because a person is looking at that one. The
 * sweep runs every 45 seconds, and the sign out emails every minute in the
 * background, so a slow mail provider never holds a window back.
 *
 * The window itself runs in the background too, so a person taking five
 * minutes to find their phone for LinkedIn's code holds no other window back.
 */
export async function windowPass(stopping: () => boolean): Promise<void> {
  for (const window of await loadWaiting(running, isProduction())) {
    // Never from the server's own address: LinkedIn would learn a location
    // the account will never use again. loadWaiting already asked for an
    // address on production; this is null only when its credentials do not
    // decrypt, and the dashboard keeps saying the address is being prepared.
    const address = await allocationFor(window.accountId);
    if (!address && isProduction()) continue;

    let lease: SlotLease;
    try {
      lease = takeSlot(window.accountId);
    } catch (error) {
      if (error instanceof NoSlotError) continue;
      throw error;
    }
    running.add(window.accountId);
    log("opening a sign in window", { accountId: window.accountId });
    void runWindow(window, address, lease, stopping);
  }

  const nowMs = Date.now();
  if (isDue(clocks.sweep, nowMs, WINDOW_SWEEP_MS)) {
    clocks.sweep = nowMs;
    await sweep();
  }
  if (!emailing && isDue(clocks.email, nowMs, WINDOW_EMAIL_MS)) {
    clocks.email = nowMs;
    emailing = true;
    void emailSignedOutOwners()
      .catch((error) => logError("sign out emails failed", error))
      .finally(() => {
        emailing = false;
      });
  }
}
