import { NextRequest, NextResponse } from "next/server";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db, users } from "@/lib/db";
import { rateLimit, AUTH_RATE_LIMITS, getClientIP } from "@/lib/rate-limit";
import { checkEmailCode, EMAIL_CODE_MAX_ATTEMPTS } from "@/lib/email-code";
import { requireAuthSecret } from "@/lib/two-factor-challenge";

// One answer for every failure, so the route never tells a stranger whether an
// address holds an account or how far its code has gone.
const WRONG = "That code is wrong or has expired. Check the latest email, or send a new code.";

// POST /api/auth/verify-email - confirm a new account's address with the mailed code
export async function POST(request: NextRequest) {
  try {
    const limited = rateLimit(`email-code:${getClientIP(request)}`, AUTH_RATE_LIMITS.challengeCode);
    if (!limited.success) {
      return NextResponse.json(
        { error: "Too many attempts. Please wait a minute and try again." },
        { status: 429, headers: { "Retry-After": String(Math.ceil((limited.resetAt - Date.now()) / 1000)) } }
      );
    }

    const body = (await request.json().catch(() => null)) as { email?: unknown; code?: unknown } | null;
    const email = typeof body?.email === "string" ? body.email.toLowerCase().trim() : "";
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    if (!email || email.length > 254 || !/^\d{6}$/.test(code)) {
      return NextResponse.json({ error: WRONG }, { status: 400 });
    }

    // Each try spends one attempt before the code is compared, in a single
    // statement, so parallel requests cannot share one attempt between them.
    const [row] = await db
      .update(users)
      .set({ emailCodeAttempts: sql`${users.emailCodeAttempts} + 1` })
      .where(and(eq(users.email, email), isNull(users.emailVerified), isNotNull(users.emailCodeHash)))
      .returning({
        id: users.id,
        hash: users.emailCodeHash,
        expiresAt: users.emailCodeExpiresAt,
        attempts: users.emailCodeAttempts,
      });
    if (!row) return NextResponse.json({ error: WRONG }, { status: 400 });

    const result = checkEmailCode(
      { hash: row.hash, expiresAt: row.expiresAt, attempts: row.attempts - 1 },
      row.id,
      code,
      requireAuthSecret()
    );

    if (result === "ok") {
      await db
        .update(users)
        .set({
          emailVerified: new Date(),
          emailCodeHash: null,
          emailCodeExpiresAt: null,
          emailCodeAttempts: 0,
          updatedAt: new Date(),
        })
        .where(eq(users.id, row.id));
      return NextResponse.json({ success: true });
    }

    if (row.attempts >= EMAIL_CODE_MAX_ATTEMPTS) {
      await db.update(users).set({ emailCodeHash: null }).where(eq(users.id, row.id));
    }
    return NextResponse.json({ error: WRONG }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: "Failed to check the code" }, { status: 500 });
  }
}
