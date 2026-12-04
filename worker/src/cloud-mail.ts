import { optionalEnv } from "./config.ts";

/**
 * The mail the cloud worker sends itself: the operations alerts to us and the
 * comment drafts to the owner of an account. It goes out through Resend like
 * the app's. Brevo refused every email for want of credits from November 2026,
 * and nothing is sent through it any more.
 */

export const RESEND_URL = "https://api.resend.com/emails";

export interface CloudMail {
  fromName: string;
  to: string;
  subject: string;
  html: string;
}

export function resendBody(mail: CloudMail): string {
  return JSON.stringify({
    from: `${mail.fromName} <contact@linkedgrow.ai>`,
    to: [mail.to],
    subject: mail.subject,
    html: mail.html,
  });
}

/** Throws when the key is missing or Resend refuses the mail; callers log it and carry on. */
export async function sendCloudMail(mail: CloudMail): Promise<void> {
  const apiKey = optionalEnv("RESEND_API_KEY");
  if (!apiKey) throw new Error("RESEND_API_KEY is not set in the worker environment");
  const res = await fetch(RESEND_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: resendBody(mail),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Resend answered ${res.status}`);
}
