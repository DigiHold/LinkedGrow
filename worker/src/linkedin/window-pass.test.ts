import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createClient } from "@libsql/client";
import { setDbForTests, db } from "../db.ts";
import {
  closeOrphanedWindows,
  loadWaiting,
  profileTakenElsewhere,
  readState,
  sweep,
} from "./window-pass.ts";

async function freshDb(): Promise<void> {
  setDbForTests(createClient({ url: ":memory:" }));
  await db().batch([
    `CREATE TABLE remote_logins (
       id TEXT PRIMARY KEY, linkedin_account_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
       status TEXT NOT NULL DEFAULT 'waiting', message TEXT, frame TEXT,
       frame_seq INTEGER NOT NULL DEFAULT 0, frame_width INTEGER, frame_height INTEGER,
       last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL)`,
    `CREATE TABLE remote_login_inputs (
       id INTEGER PRIMARY KEY AUTOINCREMENT, login_id TEXT NOT NULL, kind TEXT NOT NULL,
       x INTEGER, y INTEGER, text TEXT, created_at INTEGER NOT NULL)`,
    `CREATE TABLE linkedin_accounts (
       id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, country TEXT NOT NULL DEFAULT 'FR',
       profile_id TEXT, status TEXT NOT NULL DEFAULT 'pending')`,
    `CREATE TABLE proxy_allocations (
       id TEXT PRIMARY KEY, linkedin_account_id TEXT, status TEXT NOT NULL)`,
  ]);
}

/**
 * The Chrome that streamed a live window dies with the process. After a
 * restart the person must be told to open it again, the picture they are
 * looking at must go, and anything they typed must not wait for a replay that
 * will never come, because it may be their password.
 */
test("a restart closes the live windows and deletes their inputs", async () => {
  await freshDb();
  const later = Math.floor(Date.now() / 1000) + 600;
  await db().batch([
    { sql: `INSERT INTO remote_logins (id, linkedin_account_id, workspace_id, status, frame, created_at, updated_at, expires_at) VALUES ('live-1', 'a1', 'w1', 'live', 'jpeg', 1, 1, ?)`, args: [later] },
    { sql: `INSERT INTO remote_logins (id, linkedin_account_id, workspace_id, status, created_at, updated_at, expires_at) VALUES ('wait-1', 'a2', 'w1', 'waiting', 1, 1, ?)`, args: [later] },
    `INSERT INTO remote_login_inputs (login_id, kind, text, created_at) VALUES ('live-1', 'text', 'secret', 1)`,
    `INSERT INTO remote_login_inputs (login_id, kind, text, created_at) VALUES ('wait-1', 'text', 'kept', 1)`,
  ]);

  await closeOrphanedWindows();

  const { rows } = await db().execute(`SELECT id, status, frame, message FROM remote_logins ORDER BY id`);
  const live = rows.find((r) => r.id === "live-1");
  const waiting = rows.find((r) => r.id === "wait-1");
  assert.equal(live?.status, "failed");
  assert.equal(live?.frame, null);
  assert.match(String(live?.message), /Open it again/);
  assert.equal(waiting?.status, "waiting");

  const inputs = await db().execute(`SELECT login_id FROM remote_login_inputs`);
  assert.deepEqual(inputs.rows.map((r) => r.login_id), ["wait-1"]);
});

/** The connect pass signs in with a password, which a window account does not have. */
test("the connect pass never picks up a window account", () => {
  const src = readFileSync(new URL("./connect-pass.ts", import.meta.url), "utf8");
  assert.match(src, /COALESCE\(login_method, 'password'\) = 'password'/);
});

/** Typed text can be a password: it must never reach a log line. */
test("the window pass logs no input", () => {
  const src = readFileSync(new URL("./window-pass.ts", import.meta.url), "utf8");
  for (const call of src.match(/log(Error)?\([^;]*\);/g) ?? []) {
    assert.doesNotMatch(call, /input|text|\.data/, call);
  }
});

function windowRow(id: string, account: string, status: string, created: number, expires: number, updated = created) {
  return {
    sql: `INSERT INTO remote_logins (id, linkedin_account_id, workspace_id, status, created_at, updated_at, expires_at)
          VALUES (?, ?, 'w1', ?, ?, ?, ?)`,
    args: [id, account, status, created, updated, expires],
  };
}

/**
 * The 5 oldest waiting rows used to be read whatever their state, so 5 rows
 * that could not start (no address yet, a window already running) held back
 * every row behind them for as long as they stayed. Only the startable ones are
 * read now, oldest first.
 */
test("waiting windows are read only when their account has an address and no window running", async () => {
  await freshDb();
  const later = Math.floor(Date.now() / 1000) + 600;
  const statements = [];
  for (let i = 1; i <= 12; i++) {
    statements.push({ sql: `INSERT INTO linkedin_accounts (id, workspace_id) VALUES (?, 'w1')`, args: [`a${i}`] });
    statements.push(windowRow(`l${i}`, `a${i}`, "waiting", 100 + i, later));
  }
  // a1 and a2 have no address yet, a3's is still being bought, a4 is running.
  for (let i = 3; i <= 12; i++) {
    statements.push({
      sql: `INSERT INTO proxy_allocations (id, linkedin_account_id, status) VALUES (?, ?, ?)`,
      args: [`p${i}`, `a${i}`, i === 3 ? "ordering" : "active"],
    });
  }
  // A window past its end is not started, whatever its address.
  statements.push({ sql: `INSERT INTO linkedin_accounts (id, workspace_id) VALUES ('a13', 'w1')`, args: [] });
  statements.push({ sql: `INSERT INTO proxy_allocations (id, linkedin_account_id, status) VALUES ('p13', 'a13', 'active')`, args: [] });
  statements.push(windowRow("l13", "a13", "waiting", 1, 2));
  await db().batch(statements, "write");

  const rows = await loadWaiting(["a4"], true);
  assert.deepEqual(
    rows.map((r) => r.id),
    ["l5", "l6", "l7", "l8", "l9", "l10", "l11", "l12"]
  );

  // Off production there is no address to wait for.
  const anywhere = await loadWaiting([], false);
  assert.equal(anywhere.length, 10);
  assert.equal(anywhere[0]?.id, "l1");
});

/**
 * Finished windows are kept a day, long enough to read what happened to one,
 * then deleted. The sweep also ends a window whose 15 minutes ran out while no
 * worker was watching it.
 */
test("the sweep expires overdue windows and deletes finished ones after a day", async () => {
  await freshDb();
  const now = Math.floor(Date.now() / 1000);
  const old = now - 2 * 86_400;
  const recent = now - 3_600;
  await db().batch(
    [
      windowRow("done-old", "a1", "done", old, old, old),
      windowRow("failed-old", "a2", "failed", old, old, old),
      windowRow("expired-old", "a3", "expired", old, old, old),
      windowRow("done-recent", "a4", "done", recent, recent, recent),
      windowRow("overdue", "a5", "waiting", recent, now - 1, recent),
      windowRow("open", "a6", "live", now, now + 600, now),
      `INSERT INTO remote_login_inputs (login_id, kind, text, created_at) VALUES ('overdue', 'text', 'x', 1)`,
    ],
    "write"
  );

  await sweep();

  const { rows } = await db().execute(`SELECT id, status FROM remote_logins ORDER BY id`);
  assert.deepEqual(
    rows.map((r) => `${r.id}:${r.status}`),
    ["done-recent:done", "open:live", "overdue:expired"]
  );
  const inputs = await db().execute(`SELECT COUNT(*) AS n FROM remote_login_inputs`);
  assert.equal(Number(inputs.rows[0]?.n), 0);
});

/**
 * Deleting an account deletes its windows. A window whose account row went
 * away by any other path must still close at once: its address is about to be
 * handed to somebody else.
 */
test("a window whose account is gone reads as closed", async () => {
  await freshDb();
  const later = Math.floor(Date.now() / 1000) + 600;
  await db().batch(
    [
      `INSERT INTO linkedin_accounts (id, workspace_id) VALUES ('a1', 'w1')`,
      windowRow("l1", "a1", "live", 1, later),
      windowRow("l2", "gone", "live", 1, later),
    ],
    "write"
  );
  assert.equal((await readState("l1"))?.status, "live");
  assert.equal(await readState("l2"), null);
  assert.equal(await readState("missing"), null);
});

/**
 * The same LinkedIn account signed in twice through two rows would run two
 * sessions on it from two addresses. Only another row of the same workspace
 * counts: two customers may each connect the same person's profile.
 */
test("a profile already connected elsewhere in the workspace is found", async () => {
  await freshDb();
  await db().batch(
    [
      `INSERT INTO linkedin_accounts (id, workspace_id, profile_id, status) VALUES ('a1', 'w1', 'jane', 'active')`,
      `INSERT INTO linkedin_accounts (id, workspace_id) VALUES ('a2', 'w1')`,
      `INSERT INTO linkedin_accounts (id, workspace_id) VALUES ('b1', 'w2')`,
    ],
    "write"
  );
  assert.equal(await profileTakenElsewhere("a2", "jane"), true);
  assert.equal(await profileTakenElsewhere("a2", "john"), false);
  assert.equal(await profileTakenElsewhere("a1", "jane"), false);
  assert.equal(await profileTakenElsewhere("b1", "jane"), false);
});

/**
 * Typed text is stored encrypted by the app (the input route), so the worker
 * types the decrypted characters, never the stored ones.
 */
test("typed text is decrypted before it is typed", () => {
  const src = readFileSync(new URL("./window-pass.ts", import.meta.url), "utf8");
  assert.match(src, /decryptSecret\(/);
});
