import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { db, setDbForTests } from "../db.ts";
import { giveBackAddressCredit, takeAddressCredit } from "./credits.ts";

async function freshDb(): Promise<void> {
  setDbForTests(createClient({ url: ":memory:" }));
  await db().execute(
    `CREATE TABLE users (id TEXT PRIMARY KEY, address_credits INTEGER NOT NULL DEFAULT 0, updated_at INTEGER)`
  );
}

/**
 * A lifetime holder pays for the dedicated address by the month, with credits
 * bought up front (Nicolas, 2026-12-04: he never pays one himself). One
 * credit is taken the moment an address is bought or renewed, never before
 * the balance is checked and never twice for the same month.
 */
test("a credit is taken only while one is left", async () => {
  await freshDb();
  await db().execute(`INSERT INTO users (id, address_credits) VALUES ('ltd', 2), ('empty', 0)`);
  assert.equal(await takeAddressCredit("ltd"), true);
  assert.equal(await takeAddressCredit("ltd"), true);
  assert.equal(await takeAddressCredit("ltd"), false);
  assert.equal(await takeAddressCredit("empty"), false);
  const { rows } = await db().execute(`SELECT address_credits AS n FROM users WHERE id = 'ltd'`);
  assert.equal(Number(rows[0]?.n), 0);
});

test("a credit taken for a purchase that never happened goes back", async () => {
  await freshDb();
  await db().execute(`INSERT INTO users (id, address_credits) VALUES ('ltd', 1)`);
  assert.equal(await takeAddressCredit("ltd"), true);
  await giveBackAddressCredit("ltd");
  const { rows } = await db().execute(`SELECT address_credits AS n FROM users WHERE id = 'ltd'`);
  assert.equal(Number(rows[0]?.n), 1);
});
