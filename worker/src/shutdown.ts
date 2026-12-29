import { setMaxListeners } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { log } from "./logger.ts";

/**
 * Leaving when asked to, before being killed.
 *
 * systemd and Docker send SIGTERM, wait, then SIGKILL, and a Chrome killed that
 * way can corrupt its profile and cost the account its session. The loops only
 * looked at the flag between two passes and slept out their whole interval
 * first, up to 30 minutes against a wait of 180 seconds, so the worker was
 * killed on nearly every restart, idle or not.
 *
 * On SIGTERM the waits end at once, no new browser opens (takeSlot refuses),
 * and a pass already running has the grace period to finish. Whatever is still
 * open after that is closed properly. Both together stay under the 180 seconds
 * of the systemd unit and of docker-compose.yml.
 */
const GRACE_MS = 150_000;
const CLOSE_MS = 20_000;

/** The one thing a browser has to offer to be closed on the way out. */
interface Closable {
  close(): Promise<void>;
  once(event: "close", listener: () => void): unknown;
}

const open = new Set<Closable>();
let stop = newSignal();
let deadline: NodeJS.Timeout | undefined;

function newSignal(): AbortController {
  const controller = new AbortController();
  // One listener per loop and per account group waiting, which passes the
  // default ceiling of 10 on a busy box.
  setMaxListeners(0, controller.signal);
  return controller;
}

/** True when the loops should wind down rather than start anything new. */
export function shuttingDown(): boolean {
  return stop.signal.aborted;
}

/** The wait between two passes. It ends the moment the worker is asked to stop. */
export async function idle(ms: number): Promise<void> {
  await wait(ms, undefined, { signal: stop.signal }).catch(() => {});
}

/** Keeps track of a browser for as long as it is open. */
export function closeOnShutdown(browser: Closable): void {
  open.add(browser);
  browser.once("close", () => open.delete(browser));
}

export function beginShutdown({
  graceMs = GRACE_MS,
  closeMs = CLOSE_MS,
  exit = () => process.exit(0),
}: { graceMs?: number; closeMs?: number; exit?: () => void } = {}): void {
  if (shuttingDown()) return;
  stop.abort();
  deadline = setTimeout(async () => {
    log("still working at the end of the grace period, closing what is open", { browsers: open.size });
    await Promise.race([Promise.allSettled([...open].map((browser) => browser.close())), wait(closeMs)]);
    exit();
  }, graceMs);
  // An idle worker has nothing left to run and leaves without waiting for this.
  deadline.unref();
}

/** Testing seam: the state is process wide and must not leak between tests. */
export function resetShutdownForTests(): void {
  clearTimeout(deadline);
  open.clear();
  stop = newSignal();
}
