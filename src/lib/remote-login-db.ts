import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { db } from "./db";
import { remoteLogins } from "./db/schema";
import { WINDOW_TTL_SECONDS } from "./remote-login";

/**
 * The remote login window's rows, for the API routes. The rules live in
 * src/lib/remote-login.ts and the worker side in worker/src/linkedin/
 * window-pass.ts; this file only reads and writes `remote_logins`.
 *
 * Every function takes the workspace as well as the account, and both are in
 * the WHERE, so a window is never read or opened across workspaces.
 */

export type WindowRow = typeof remoteLogins.$inferSelect;

/** The newest window of an account, whatever its state. */
export async function latestWindow(
  linkedinAccountId: string,
  workspaceId: string
): Promise<WindowRow | null> {
  const [row] = await db
    .select()
    .from(remoteLogins)
    .where(
      and(
        eq(remoteLogins.linkedinAccountId, linkedinAccountId),
        eq(remoteLogins.workspaceId, workspaceId)
      )
    )
    .orderBy(desc(remoteLogins.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * A window that is still worth showing: waiting for its address or live, and
 * not past its end. A window whose end passed while the worker was away still
 * reads `waiting` in the row, so the clock is checked here too.
 */
export function isOpen(row: WindowRow, now = new Date()): boolean {
  return (row.status === "waiting" || row.status === "live") && row.expiresAt > now;
}

/**
 * The account's open window, or a new one.
 *
 * Pressing the button twice, or two tabs, must not open two Chrome sessions on
 * one LinkedIn account, which is exactly what LinkedIn reads as a stolen
 * session. So an open window is handed back rather than doubled, and the
 * decision is one statement: the insert only happens when no window of the
 * account is waiting or live, so two requests landing together cannot both
 * pass the check. The partial unique index `uq_remote_logins_open`
 * (docker/migrations/006_remote_login.sql) refuses a second open row even if
 * something else ever tries.
 *
 * A window still marked open past its end would block the new one through
 * that index, so it is closed first, as the sweep would have.
 */
export async function openWindowFor(
  linkedinAccountId: string,
  workspaceId: string,
  now = new Date()
): Promise<{ loginId: string; reused: boolean }> {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const id = crypto.randomUUID();

  await db.batch([
    db
      .update(remoteLogins)
      .set({
        status: "expired",
        frame: null,
        message: "This window closed after 15 minutes. Open it again to sign in.",
        updatedAt: now,
      })
      .where(
        and(
          eq(remoteLogins.linkedinAccountId, linkedinAccountId),
          eq(remoteLogins.workspaceId, workspaceId),
          inArray(remoteLogins.status, ["waiting", "live"]),
          lte(remoteLogins.expiresAt, now)
        )
      ),
    db.run(sql`
      INSERT OR IGNORE INTO remote_logins
        (id, linkedin_account_id, workspace_id, status, frame_seq, created_at, updated_at, expires_at)
      SELECT ${id}, ${linkedinAccountId}, ${workspaceId}, 'waiting', 0,
             ${nowSeconds}, ${nowSeconds}, ${nowSeconds + WINDOW_TTL_SECONDS}
       WHERE NOT EXISTS (
         SELECT 1 FROM remote_logins
          WHERE linkedin_account_id = ${linkedinAccountId}
            AND status IN ('waiting', 'live')
       )`),
  ]);

  const [open] = await db
    .select({ id: remoteLogins.id })
    .from(remoteLogins)
    .where(
      and(
        eq(remoteLogins.linkedinAccountId, linkedinAccountId),
        eq(remoteLogins.workspaceId, workspaceId),
        inArray(remoteLogins.status, ["waiting", "live"])
      )
    )
    .orderBy(desc(remoteLogins.createdAt))
    .limit(1);
  if (!open) throw new Error("The sign in window could not be opened");
  return { loginId: open.id, reused: open.id !== id };
}
