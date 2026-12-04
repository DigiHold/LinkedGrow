import type { From } from "./providers";

export interface CloudEnv {
  RESEND_API_KEY?: string;
  FROM_EMAIL?: string;
}

/**
 * The service the cloud sends its email through, which is Resend and only
 * Resend. On 2026-12-04 Brevo had been refusing every email for "insufficient
 * credits" since at least November 10, so no support notification and no
 * alert reached anybody. Resend's free plan covers this volume, and nothing
 * goes through Brevo any more.
 */
export function cloudTransportFrom(env: CloudEnv): { kind: "resend"; apiKey: string; from: From } {
  const from: From = { name: "LinkedGrow", address: env.FROM_EMAIL || "noreply@linkedgrow.ai" };
  if (env.RESEND_API_KEY) return { kind: "resend", apiKey: env.RESEND_API_KEY, from };
  throw new Error("RESEND_API_KEY is not configured, so the cloud cannot send email");
}
