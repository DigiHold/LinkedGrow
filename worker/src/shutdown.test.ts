import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginShutdown, closeOnShutdown, idle, resetShutdownForTests, shuttingDown } from "./shutdown.ts";
import { NoSlotError, slotsInUse, takeSlot } from "./safety/slots.ts";

class FakeBrowser extends EventEmitter {
  closed = 0;
  async close(): Promise<void> {
    this.closed++;
    this.emit("close");
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

test("the wait between two passes ends the moment the worker is asked to stop", async () => {
  const started = Date.now();
  const waits = Promise.all(Array.from({ length: 20 }, () => idle(30 * 60_000)));
  beginShutdown({ graceMs: 60_000, exit: () => {} });
  await waits;
  await idle(30 * 60_000);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(shuttingDown(), true);
  resetShutdownForTests();
});

test("no account gets a browser once the worker is stopping", () => {
  beginShutdown({ graceMs: 60_000, exit: () => {} });
  assert.throws(() => takeSlot("account-1"), NoSlotError);
  assert.equal(slotsInUse(), 0);
  resetShutdownForTests();
  takeSlot("account-1").release();
});

test("a browser still open at the end of the grace period is closed before the exit", async () => {
  const done = new FakeBrowser();
  const working = new FakeBrowser();
  closeOnShutdown(done);
  closeOnShutdown(working);
  await done.close();
  const exits: number[] = [];
  beginShutdown({ graceMs: 10, exit: () => exits.push(working.closed) });
  await settle();
  assert.deepEqual(exits, [1], "it leaves once, after the open browser has closed");
  assert.equal(done.closed, 1, "one that closed on its own is left alone");
  resetShutdownForTests();
});

test("a browser that will not close does not keep the worker from leaving", async () => {
  const stuck = Object.assign(new EventEmitter(), { close: () => new Promise<void>(() => {}) });
  closeOnShutdown(stuck);
  let exits = 0;
  beginShutdown({ graceMs: 5, closeMs: 5, exit: () => { exits++; } });
  await settle();
  assert.equal(exits, 1);
  resetShutdownForTests();
});

// The loops slept out their interval first, so restarts ended in a SIGKILL after 180 seconds.
test("an idle worker leaves by itself within seconds of SIGTERM", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lg-worker-"));
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/worker.ts"], {
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      PROFILE_ROOT: join(dir, "profiles"),
      TURSO_DATABASE_URL: `file:${join(dir, "empty.db")}`,
      LINKEDGROW_EDITION: "self-hosted",
      APP_INTERNAL_URL: "http://127.0.0.1:9",
      DOTENV_CONFIG_PATH: join(dir, "none"),
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  while (!output.includes("worker starting")) await settle();
  await new Promise((resolve) => setTimeout(resolve, 2_000));

  const asked = Date.now();
  child.kill("SIGTERM");
  const giveUp = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const result = await exited;
  clearTimeout(giveUp);
  assert.deepEqual(result, { code: 0, signal: null }, output.slice(-1500));
  assert.ok(Date.now() - asked < 10_000);
});
