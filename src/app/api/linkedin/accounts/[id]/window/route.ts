import { NextRequest, NextResponse } from "next/server";
import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { linkedinAccounts, proxyAllocations, remoteLogins } from "@/lib/db/schema";
import { loadSessionUser } from "@/lib/auth-user";
import { rateLimit } from "@/lib/rate-limit";
import { mayConnectAccount } from "@/lib/plans";
import { requestAllocation } from "@/lib/proxy/allocate";
import { ProxyProviderError } from "@/lib/proxy/provider";
import { isOpen, latestWindow, openWindowFor } from "@/lib/remote-login-db";

/**
 * One account's remote login window.
 *
 * GET is the dashboard's poll: the state of the newest window and, when it
 * changed since the frame the dashboard already has, the newest picture of
 * LinkedIn's page. POST opens a window again for an account that signed in
 * this way and needs to sign in again. DELETE closes the open one.
 *
 * The frame is a picture of the person's own LinkedIn screen, so it is served
 * only to the workspace that owns the account, ownership in the WHERE, and
 * never cached anywhere.
 */

async function resolve(id: string) {
  const session = await auth();
  if (!session?.user?.id) return { error: "Unauthorized" as const, status: 401 };
  const data = await loadSessionUser(session.user.id);
  if (!data) return { error: "Unauthorized" as const, status: 401 };
  const workspaceId = data.teamOwnerId ?? data.user.id;

  const [account] = await db
    .select({
      id: linkedinAccounts.id,
      country: linkedinAccounts.country,
      status: linkedinAccounts.status,
      loginMethod: linkedinAccounts.loginMethod,
    })
    .from(linkedinAccounts)
    .where(and(eq(linkedinAccounts.id, id), eq(linkedinAccounts.workspaceId, workspaceId)))
    .limit(1);
  if (!account) return { error: "Not found" as const, status: 404 };
  return { userId: session.user.id, data, workspaceId, account };
}

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Polled about three times a second while the window is on screen, so it is
 * cheap: one indexed read, and a write only every ten seconds to say somebody
 * is still watching.
 */
const POLL_LIMIT = { maxRequests: 400, windowMs: 60 * 1000 };
const SEEN_EVERY_MS = 10_000;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const resolved = await resolve(id);
    if ("error" in resolved) {
      return NextResponse.json({ error: resolved.error }, { status: resolved.status });
    }
    const limit = rateLimit(`li-window-poll:${resolved.userId}`, POLL_LIMIT);
    if (!limit.success) {
      return NextResponse.json({ error: "Too many requests" }, { status: 429, headers: NO_STORE });
    }

    const row = await latestWindow(id, resolved.workspaceId);
    if (!row) {
      return NextResponse.json({ status: "none" }, { headers: NO_STORE });
    }

    const now = new Date();
    const open = isOpen(row, now);
    if (open) {
      await db
        .update(remoteLogins)
        .set({ lastSeenAt: now })
        .where(
          and(
            eq(remoteLogins.id, row.id),
            or(
              isNull(remoteLogins.lastSeenAt),
              lt(remoteLogins.lastSeenAt, new Date(now.getTime() - SEEN_EVERY_MS))
            )
          )
        );
    }

    const afterRaw = Number(request.nextUrl.searchParams.get("after") ?? "-1");
    const after = Number.isInteger(afterRaw) ? afterRaw : -1;
    // A row the worker never got to close still says waiting or live after
    // its end: the clock decides what the person is told.
    const status =
      (row.status === "waiting" || row.status === "live") && !open ? "expired" : row.status;

    return NextResponse.json(
      {
        status,
        message: row.message,
        seq: row.frameSeq,
        width: row.frameWidth,
        height: row.frameHeight,
        frame: open && row.frame && row.frameSeq > after ? row.frame : null,
      },
      { headers: NO_STORE }
    );
  } catch (error) {
    return NextResponse.json({ error: "Could not read the window" }, { status: 500 });
  }
}

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const resolved = await resolve(id);
    if ("error" in resolved) {
      return NextResponse.json({ error: resolved.error }, { status: resolved.status });
    }
    const { data, workspaceId, account } = resolved;

    // Every window is a Chrome session on a real LinkedIn account, so opening
    // one is capped well above a person retrying and well below a loop.
    const limit = rateLimit(`li-window-open:${workspaceId}`, {
      maxRequests: 12,
      windowMs: 60 * 60 * 1000,
    });
    if (!limit.success) {
      return NextResponse.json({ error: "Too many sign in windows. Try again later." }, { status: 429 });
    }

    if (account.loginMethod !== "window") {
      return NextResponse.json(
        { error: "This account signs in with its password." },
        { status: 400 }
      );
    }
    if (account.status === "active") {
      return NextResponse.json({ error: "This account is already signed in." }, { status: 409 });
    }

    // A window opens on the account's own address. One that lapsed (credits
    // ran out) is ordered again, which only a workspace that pays for it may do.
    // An address still being bought counts as present: its credit was spent
    // when it was ordered, and asking for another would charge twice.
    const [address] = await db
      .select({ id: proxyAllocations.id })
      .from(proxyAllocations)
      .where(
        and(
          eq(proxyAllocations.linkedinAccountId, id),
          inArray(proxyAllocations.status, ["ordering", "active"])
        )
      )
      .limit(1);
    if (!address) {
      const owner = data.owner ?? data.user;
      const mayConnect = mayConnectAccount({
        stripeSubscriptionId: owner.stripeSubscriptionId,
        isAdmin: data.user.isAdmin,
        addressCredits: owner.addressCredits,
      });
      if (!mayConnect) {
        return NextResponse.json(
          { error: "Add credits to bring this account back.", needsCheckout: true },
          { status: 403 }
        );
      }
      await requestAllocation(workspaceId, id, account.country);
    }

    const { loginId, reused } = await openWindowFor(id, workspaceId);
    return NextResponse.json({ loginId, reused }, { status: reused ? 200 : 201 });
  } catch (error) {
    if (error instanceof ProxyProviderError) {
      return NextResponse.json({ error: error.message }, { status: 502 });
    }
    return NextResponse.json({ error: "Could not open the window" }, { status: 500 });
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const resolved = await resolve(id);
    if ("error" in resolved) {
      return NextResponse.json({ error: resolved.error }, { status: resolved.status });
    }

    // The worker reads its row's status on every poll and closes the session
    // as soon as it is no longer waiting or live.
    await db
      .update(remoteLogins)
      .set({ status: "failed", message: "Cancelled", frame: null, updatedAt: new Date() })
      .where(
        and(
          eq(remoteLogins.linkedinAccountId, id),
          eq(remoteLogins.workspaceId, resolved.workspaceId),
          inArray(remoteLogins.status, ["waiting", "live"])
        )
      );
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: "Could not close the window" }, { status: 500 });
  }
}
