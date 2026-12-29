import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { setDbForTests } from "../db.ts";
import { takeSlot } from "../safety/slots.ts";
import { commentPass } from "./pass.ts";

// openSession ran outside the try, so a dead address kept the slot and no loop could open that account again.
test("an account whose browser did not open gets its slot back", async () => {
  const db = createClient({ url: ":memory:" });
  await db.executeMultiple(`
    CREATE TABLE agents (id TEXT, linkedin_account_id TEXT, comment_enabled INTEGER, status TEXT, comment_facts TEXT,
      last_run_at INTEGER, timezone TEXT, workday_start INTEGER, workday_end INTEGER, workday_days TEXT);
    CREATE TABLE linkedin_accounts (id TEXT, workspace_id TEXT, country TEXT, profile_url TEXT, full_name TEXT);
    CREATE TABLE proxy_allocations (linkedin_account_id TEXT, status TEXT, host TEXT, port INTEGER,
      username_encrypted TEXT, password_encrypted TEXT, last_exit_ip TEXT);
    CREATE TABLE comment_drafts (id TEXT, agent_id TEXT, linkedin_account_id TEXT, activity_id TEXT, post_url TEXT,
      post_author TEXT, post_author_url TEXT, post_excerpt TEXT, comment TEXT, original_comment TEXT, verify_ok INTEGER,
      verify_note TEXT, status TEXT, minutes_old_at_draft INTEGER, created_at INTEGER, decided_at INTEGER,
      posted_at INTEGER, we_liked INTEGER, comment_likes INTEGER, comment_replies INTEGER, insights_read_at INTEGER, error TEXT);
    INSERT INTO agents (id, linkedin_account_id, comment_enabled, status, timezone) VALUES ('a1', 'acc1', 1, 'active', 'Europe/Paris');
    INSERT INTO linkedin_accounts VALUES ('acc1', 'w1', 'FR', 'https://www.linkedin.com/in/nora', 'Nora Lind');
    INSERT INTO proxy_allocations (linkedin_account_id, status, host, port) VALUES ('acc1', 'active', '127.0.0.1', 9);
  `);
  setDbForTests(db);
  // Chrome refuses to start without a writable home, and openSession says so before launching it.
  const home = process.env.HOME;
  process.env.HOME = "/dev/null/home";
  try {
    await commentPass({ ignoreVisit: true });
  } finally {
    process.env.HOME = home;
    setDbForTests(null);
  }
  takeSlot("acc1").release();
});
