import { eq } from "drizzle-orm";
import { db, users } from "@/lib/db";
import { sendEmailCodeEmail } from "@/lib/email";
import { requireAuthSecret } from "@/lib/two-factor-challenge";
import { EMAIL_CODE_TTL_MS, hashEmailCode, newEmailCode } from "@/lib/email-code";

/** Stores a fresh code for the account and mails it. Any earlier code stops working. */
export async function issueEmailCode(user: { id: string; email: string }): Promise<void> {
  const code = newEmailCode();
  const now = new Date();
  await db
    .update(users)
    .set({
      emailCodeHash: hashEmailCode(user.id, code, requireAuthSecret()),
      emailCodeExpiresAt: new Date(now.getTime() + EMAIL_CODE_TTL_MS),
      emailCodeAttempts: 0,
      emailCodeSentAt: now,
    })
    .where(eq(users.id, user.id));
  await sendEmailCodeEmail({ to: user.email, code });
}
