import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createClient } from "@libsql/client";
import { setDbForTests, db } from "../db.ts";
import { closeOrphanedWindows } from "./window-pass.ts";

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
