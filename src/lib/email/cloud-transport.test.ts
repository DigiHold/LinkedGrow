import { test } from "node:test";
import assert from "node:assert/strict";
import { cloudTransportFrom } from "./cloud-transport";

/**
 * On 2026-12-04 the cloud had sent no email since at least November 10: Brevo
 * refused every one for "insufficient credits", support notifications and
 * alerts included. The cloud now sends through Resend only, and nothing goes
 * through Brevo any more.
 */
test("the cloud sends through Resend", () => {
  const t = cloudTransportFrom({ RESEND_API_KEY: "re_x", FROM_EMAIL: "hello@linkedgrow.ai" });
  assert.deepEqual(t, { kind: "resend", apiKey: "re_x", from: { name: "LinkedGrow", address: "hello@linkedgrow.ai" } });
});

test("a Brevo key left in the environment is never used", () => {
  const env = { BREVO_API_KEY: "xkeysib", FROM_EMAIL: "hello@linkedgrow.ai" };
  assert.throws(() => cloudTransportFrom(env), /RESEND_API_KEY/);
});
