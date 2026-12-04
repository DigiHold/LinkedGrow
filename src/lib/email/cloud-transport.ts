import type { From } from "./providers";

export interface CloudEnv {
  RESEND_API_KEY?: string;
  BREVO_API_KEY?: string;
  FROM_EMAIL?: string;
}

/**
 * Which service the cloud sends its transactional email through.
 *
 * Resend when its key is set, Brevo otherwise. On 2026-12-04 Brevo had been
 * refusing every email for "insufficient credits" since at least November 10,
 * so no support notification and no alert reached anybody, and Resend's free
 * plan covers this volume. Brevo keeps the contact lists either way.
 */
export function cloudTransportFrom(env: CloudEnv): { kind: "brevo" | "resend"; apiKey: string; from: From } {
  const from: From = { name: "LinkedGrow", address: env.FROM_EMAIL || "noreply@linkedgrow.ai" };
  if (env.RESEND_API_KEY) return { kind: "resend", apiKey: env.RESEND_API_KEY, from };
  if (env.BREVO_API_KEY) return { kind: "brevo", apiKey: env.BREVO_API_KEY, from };
  throw new Error("No email provider key is configured (RESEND_API_KEY or BREVO_API_KEY)");
}
