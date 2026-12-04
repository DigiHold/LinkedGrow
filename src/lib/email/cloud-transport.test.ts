import { test } from "node:test";
import assert from "node:assert/strict";
import { cloudTransportFrom } from "./cloud-transport";

/**
 * On 2026-12-04 the cloud had sent no email since at least November 10: Brevo
 * refused every one for "insufficient credits", support notifications and
 * alerts included. Resend's free plan covers this volume, so the cloud sends
 * through it as soon as its key is set, and through Brevo otherwise.
 */
test("the cloud sends through Resend when its key is set", () => {
  const t = cloudTransportFrom({ RESEND_API_KEY: "re_x", BREVO_API_KEY: "xkeysib", FROM_EMAIL: "hello@linkedgrow.ai" });
  assert.deepEqual(t, { kind: "resend", apiKey: "re_x", from: { name: "LinkedGrow", address: "hello@linkedgrow.ai" } });
});

test("without a Resend key it keeps sending through Brevo", () => {
  const t = cloudTransportFrom({ BREVO_API_KEY: "xkeysib" });
  assert.deepEqual(t, { kind: "brevo", apiKey: "xkeysib", from: { name: "LinkedGrow", address: "noreply@linkedgrow.ai" } });
});

test("with neither key it says so", () => {
  assert.throws(() => cloudTransportFrom({}), /No email provider key/);
});
