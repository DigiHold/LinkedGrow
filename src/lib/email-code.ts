import { createHmac, randomInt, timingSafeEqual } from "crypto";
import { isCloud } from "@/lib/edition";

/**
 * The code a new account confirms its email address with.
 *
 * On 2026-12-20 a scanner created accounts in a loop with addresses nobody
 * reads. An account now signs in only once its owner has typed the 6 digits
 * mailed to the address, so every account costs a real inbox.
 */

export const EMAIL_CODE_TTL_MS = 15 * 60 * 1000;
/** Wrong tries one code survives. Past this, only a new code works. */
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
/** How long a resend waits after the last code went out. */
export const EMAIL_CODE_RESEND_MS = 60 * 1000;

/**
 * Only the hosted service asks. A self hosted instance closes sign ups after
 * its first account, and may have no email configured when that account is made.
 */
export function emailVerificationRequired(): boolean {
  return isCloud();
}

export function newEmailCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** Bound to the account, so a stored hash says nothing about any other one. */
export function hashEmailCode(userId: string, code: string, secret: string): string {
  return createHmac("sha256", secret).update(`email-code:${userId}:${code}`).digest("hex");
}

export interface EmailCodeState {
  hash: string | null;
  expiresAt: Date | null;
  /** Wrong tries made before this one. */
  attempts: number;
}

export type EmailCodeResult = "ok" | "wrong" | "expired" | "locked";

export function checkEmailCode(
  state: EmailCodeState,
  userId: string,
  code: string,
  secret: string,
  now: number = Date.now(),
): EmailCodeResult {
  if (!state.hash || !state.expiresAt) return "expired";
  if (state.attempts >= EMAIL_CODE_MAX_ATTEMPTS) return "locked";
  if (state.expiresAt.getTime() < now) return "expired";
  const given = Buffer.from(hashEmailCode(userId, code, secret), "hex");
  const stored = Buffer.from(state.hash, "hex");
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) return "wrong";
  return "ok";
}
