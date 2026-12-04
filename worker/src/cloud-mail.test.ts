import { test } from "node:test";
import assert from "node:assert/strict";
import { RESEND_URL, resendBody, sendCloudMail } from "./cloud-mail.ts";

/**
 * The cloud worker's own mail (operations alerts, comment drafts) goes out
 * through Resend like the app's. Brevo refused every email for want of
 * credits from November 2026, so nothing is sent through it any more.
 */
test("the mail goes to Resend, from the linkedgrow.ai domain", () => {
  assert.equal(RESEND_URL, "https://api.resend.com/emails");
  const body = JSON.parse(
    resendBody({ fromName: "LinkedGrow worker", to: "someone@example.com", subject: "Hello", html: "<p>Hi</p>" })
  );
  assert.deepEqual(body, {
    from: "LinkedGrow worker <contact@linkedgrow.ai>",
    to: ["someone@example.com"],
    subject: "Hello",
    html: "<p>Hi</p>",
  });
});

test("without a Resend key nothing is sent and the caller is told why", async () => {
  const saved = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  try {
    await assert.rejects(
      sendCloudMail({ fromName: "LinkedGrow", to: "someone@example.com", subject: "Hello", html: "<p>Hi</p>" }),
      /RESEND_API_KEY/
    );
  } finally {
    if (saved !== undefined) process.env.RESEND_API_KEY = saved;
  }
});
