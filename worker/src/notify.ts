import { log, logError } from "./logger.ts";
import { instance } from "./instance.ts";
import { EDITION } from "./edition.ts";
import { sendCloudMail } from "./cloud-mail.ts";
import { appBaseUrl } from "./cron/pass.ts";

/**
 * An operations email from the worker.
 *
 * The cloud sends it itself through Resend, to us. A self hosted install has
 * no mail provider in the worker's environment: the app holds the provider in
 * its instance settings, so the worker asks the app to send it, over the same
 * cron secret the scheduled routes accept. Either way a failure is logged and
 * never thrown: an alert that cannot go out must not take the pass down with it.
 */
export async function notifyOps(subject: string, lines: string[]): Promise<void> {
  try {
    if (EDITION === "cloud") {
      await sendCloudMail({
        fromName: "LinkedGrow worker",
        to: "contact@linkedgrow.ai",
        subject,
        html: `<p>${lines.join("</p><p>")}</p>`,
      });
      return;
    }

    const i = await instance();
    if (!i.cronSecret) {
      log("the alert email did not go out: no cron secret in instance settings yet", { subject });
      return;
    }
    const res = await fetch(`${await appBaseUrl()}/api/internal/notify`, {
      method: "POST",
      headers: { "x-linkedgrow-cron": i.cronSecret, "content-type": "application/json" },
      body: JSON.stringify({ subject, lines }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`the app answered ${res.status}`);
  } catch (error) {
    logError("the alert email did not go out", error, { subject });
  }
}
