import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, users } from "@/lib/db";
import { rateLimit, AUTH_RATE_LIMITS, getClientIP } from "@/lib/rate-limit";
import { EMAIL_CODE_RESEND_MS, emailVerificationRequired } from "@/lib/email-code";
import { issueEmailCode } from "@/lib/email-verification";

// POST /api/auth/verify-email/resend - mail a new code to an account that has not confirmed yet
export async function POST(request: NextRequest) {
  try {
    const limited = rateLimit(`email-code-send:${getClientIP(request)}`, AUTH_RATE_LIMITS.emailCodeSend);
    if (!limited.success) {
      return NextResponse.json(
        { error: "Too many codes asked for. Please wait a few minutes." },
        { status: 429, headers: { "Retry-After": String(Math.ceil((limited.resetAt - Date.now()) / 1000)) } }
      );
    }

    const body = (await request.json().catch(() => null)) as { email?: unknown } | null;
    const email = typeof body?.email === "string" ? body.email.toLowerCase().trim() : "";
    if (!email || email.length > 254 || !email.includes("@")) {
      return NextResponse.json({ error: "Please enter a valid email address" }, { status: 400 });
    }

    // The same answer whether or not the address holds an account waiting for
    // a code, so this route cannot be used to list who signed up.
    if (!emailVerificationRequired()) return NextResponse.json({ success: true });

    const user = await db.query.users.findFirst({
      where: eq(users.email, email),
      columns: { id: true, email: true, password: true, emailVerified: true, emailCodeSentAt: true },
    });
    const waited = !user?.emailCodeSentAt || Date.now() - user.emailCodeSentAt.getTime() >= EMAIL_CODE_RESEND_MS;
    if (user && user.password && !user.emailVerified && waited) {
      await issueEmailCode({ id: user.id, email: user.email });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: "Failed to send a new code" }, { status: 500 });
  }
}
