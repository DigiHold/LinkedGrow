import { and, desc, eq, inArray, gt } from "drizzle-orm";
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
 * session. So an open window is handed back rather than doubled.
 */
export async function openWindowFor(
  linkedinAccountId: string,
  workspaceId: string,
  now = new Date()
): Promise<{ loginId: string; reused: boolean }> {
  const [open] = await db
    .select({ id: remoteLogins.id })
    .from(remoteLogins)
    .where(
      and(
        eq(remoteLogins.linkedinAccountId, linkedinAccountId),
        eq(remoteLogins.workspaceId, workspaceId),
        inArray(remoteLogins.status, ["waiting", "live"]),
        gt(remoteLogins.expiresAt, now)
      )
    )
    .limit(1);
  if (open) return { loginId: open.id, reused: true };

  const id = crypto.randomUUID();
  await db.insert(remoteLogins).values({
    id,
    linkedinAccountId,
    workspaceId,
    status: "waiting",
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + WINDOW_TTL_SECONDS * 1000),
  });
  return { loginId: id, reused: false };
}
