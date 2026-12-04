import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { linkedinAccounts } from "@/lib/db/schema";
import { loadSessionUser } from "@/lib/auth-user";
import { EDITION } from "@/lib/edition";
import { rateLimit, getClientIP } from "@/lib/rate-limit";
import { agentQuotaFor, effectivePlan, mayConnectAccount } from "@/lib/plans";
import { isProxyCountry } from "@/lib/proxy-countries";
import { requestAllocation } from "@/lib/proxy/allocate";
import { ProxyProviderError } from "@/lib/proxy/provider";
import { loginMethodFor } from "@/lib/remote-login";
import { openWindowFor } from "@/lib/remote-login-db";

/**
 * Connect a LinkedIn account through the remote login window.
 *
 * The other door, POST /api/linkedin/accounts, takes an email and a password.
 * This one takes a country and nothing else: the account is created with no
 * credentials at all, its dedicated address is ordered, and a window opens in
 * which the owner signs in on LinkedIn's own page (src/lib/remote-login.ts).
 *
 * The gates are the password form's, unchanged: a session, the connection
 * rate limit, a plan or credits that pay for the address, and the agent
 * quota. On top, only a workspace whose login method is the window may use it,
 * so every other workspace keeps exactly the flow it has today.
 *
 * The proxy allowlists /api/linkedin/, so this route guards itself.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Same budget and same key as the password form: one connection attempt
    // is one connection attempt, whichever door it uses.
    const limited = rateLimit(`li-connect:${getClientIP(request)}`, {
      maxRequests: 10,
      windowMs: 60 * 60 * 1000,
    });
    if (!limited.success) {
      return NextResponse.json({ error: "Too many attempts. Try again later." }, { status: 429 });
    }

    const data = await loadSessionUser(session.user.id);
    if (!data) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }
    const owner = data.owner ?? data.user;
    if (loginMethodFor(EDITION, owner) !== "window") {
      return NextResponse.json(
        { error: "This workspace connects accounts with the sign in form." },
        { status: 403 }
      );
    }

    const mayConnect = mayConnectAccount({
      stripeSubscriptionId: owner.stripeSubscriptionId,
      isAdmin: data.user.isAdmin,
      addressCredits: owner.addressCredits,
    });
    if (!mayConnect) {
      return NextResponse.json(
        { error: "Add credits before connecting an account.", needsCheckout: true },
        { status: 403 }
      );
    }
    const workspaceId = data.teamOwnerId ?? data.user.id;

    const body = (await request.json().catch(() => null)) as { country?: unknown } | null;
    const country =
      typeof body?.country === "string" ? body.country.trim().toUpperCase() : "";
    if (!isProxyCountry(country)) {
      return NextResponse.json({ error: "Pick a country from the list" }, { status: 400 });
    }

    const plan = effectivePlan({ plan: data.user.plan, isAdmin: data.user.isAdmin });
    const quota = agentQuotaFor(plan);
    if (quota === 0) {
      return NextResponse.json(
        { error: "Connecting an account needs a paid plan", feature: "agents" },
        { status: 403 }
      );
    }
    const current = await db
      .select({
        id: linkedinAccounts.id,
        loginMethod: linkedinAccounts.loginMethod,
        status: linkedinAccounts.status,
        profileId: linkedinAccounts.profileId,
      })
      .from(linkedinAccounts)
      .where(eq(linkedinAccounts.workspaceId, workspaceId));
    if (current.length >= quota) {
      return NextResponse.json(
        {
          error: `Your plan covers ${quota} account${quota === 1 ? "" : "s"}`,
          quota: { used: current.length, limit: quota },
        },
        { status: 403 }
      );
    }

    // A window account has no email, so the duplicate guard of the password
    // form cannot see it, and nothing says who it is until LinkedIn shows the
    // profile. While one is still unknown, a second one could be the same
    // LinkedIn account signed in twice, so it waits. The worker refuses the
    // duplicate itself once both are known (window-pass.ts, signedIn).
    const unknown = current.find(
      (a) => a.loginMethod === "window" && a.status === "pending" && !a.profileId
    );
    if (unknown) {
      return NextResponse.json(
        {
          error:
            "Finish signing in to the account you already added, or remove it, before adding another.",
        },
        { status: 409 }
      );
    }

    const now = new Date();
    const id = crypto.randomUUID();
    await db.insert(linkedinAccounts).values({
      id,
      workspaceId,
      createdBy: session.user.id,
      // No credentials, by design. The name, picture and profile address are
      // captured from LinkedIn once the owner has signed in, and the panel
      // labels the row by its country until then.
      email: "",
      passwordEncrypted: "",
      country,
      loginMethod: "window",
      status: "pending",
      statusReason: "Waiting for you to sign in to LinkedIn in the window.",
      createdAt: now,
      updatedAt: now,
    });

    // The address first: the window opens on it, never on the server's own.
    await requestAllocation(workspaceId, id, country);
    const { loginId } = await openWindowFor(id, workspaceId, now);

    return NextResponse.json({ id, loginId, status: "pending" }, { status: 201 });
  } catch (error) {
    if (error instanceof ProxyProviderError) {
      return NextResponse.json({ error: error.message }, { status: 502 });
    }
    return NextResponse.json({ error: "Failed to connect the account" }, { status: 500 });
  }
}
