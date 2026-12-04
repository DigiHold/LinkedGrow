import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, gt } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { remoteLoginInputs, remoteLogins } from "@/lib/db/schema";
import { loadSessionUser } from "@/lib/auth-user";
import { rateLimit } from "@/lib/rate-limit";
import { encryptApiKey } from "@/lib/encryption";
import { isWindowAnswering, parseWindowInput } from "@/lib/remote-login";

/**
 * One thing the owner did in the remote login window: a click, some typed
 * text, a key, a scroll. The worker replays it on LinkedIn's page and deletes
 * the row in the same poll.
 *
 * The text can be the LinkedIn password on its way to LinkedIn's own field.
 * It is stored encrypted, with the same key and function as an account's
 * password, read once by the worker, deleted, and never logged or returned.
 * Only a live window owned by the caller's workspace accepts input, only while
 * its worker is still answering (isWindowAnswering), and only the inputs a
 * login form needs (parseWindowInput).
 */

/** Typing is one request per burst of keys, so this is generous on purpose. */
const INPUT_LIMIT = { maxRequests: 900, windowMs: 60 * 1000 };

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const limit = rateLimit(`li-window-input:${session.user.id}`, INPUT_LIMIT);
    if (!limit.success) {
      return NextResponse.json({ error: "Too many requests" }, { status: 429 });
    }
    const data = await loadSessionUser(session.user.id);
    if (!data) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const workspaceId = data.teamOwnerId ?? data.user.id;

    const now = new Date();
    const [window] = await db
      .select({
        id: remoteLogins.id,
        width: remoteLogins.frameWidth,
        height: remoteLogins.frameHeight,
        updatedAt: remoteLogins.updatedAt,
      })
      .from(remoteLogins)
      .where(
        and(
          eq(remoteLogins.linkedinAccountId, id),
          eq(remoteLogins.workspaceId, workspaceId),
          eq(remoteLogins.status, "live"),
          gt(remoteLogins.expiresAt, now)
        )
      )
      .orderBy(desc(remoteLogins.createdAt))
      .limit(1);
    if (!window || !window.width || !window.height) {
      return NextResponse.json({ error: "The window is not open" }, { status: 409 });
    }
    // Refused rather than queued: whatever is typed into a window nobody is
    // replaying would wait in the table, and it may be the password.
    if (!isWindowAnswering(window.updatedAt, now)) {
      return NextResponse.json(
        { error: "The sign in window stopped answering. Close it and open it again." },
        { status: 409 }
      );
    }

    const body = await request.json().catch(() => null);
    const input = parseWindowInput(body, { width: window.width, height: window.height });
    if (!input) {
      return NextResponse.json({ error: "That input is not accepted" }, { status: 400 });
    }

    await db.insert(remoteLoginInputs).values({
      loginId: window.id,
      kind: input.kind,
      x: input.kind === "click" ? input.x : null,
      y: input.kind === "click" ? input.y : input.kind === "scroll" ? input.dy : null,
      text:
        input.kind === "text"
          ? encryptApiKey(input.text)
          : input.kind === "key"
            ? input.key
            : null,
      createdAt: now,
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: "Could not send that" }, { status: 500 });
  }
}
