import "dotenv/config";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { closeSession, openSession } from "../browser/driver.ts";
import { fingerprintFor } from "../browser/fingerprint.ts";
import { clickHuman, typeHuman } from "../browser/human.ts";

/**
 * Proving a Chrome can carry the accounts, before any account opens on it.
 *
 * The server updates Chrome on its own (deploy/bootstrap.sh), and a new version
 * can break the driver without a word: no session opens any more, or one opens
 * and has lost its sign-in. This drives that Chrome through the worker's own
 * launcher on a page served from this machine, never LinkedIn: type, click,
 * close, open the same profile again.
 *
 *   PROFILE_ROOT=<empty folder> node --experimental-strip-types src/tools/chrome-check.ts
 *
 * CHROME_PATH picks the Chrome, as it does for the worker. The exit code is the
 * answer: 0 means this version can be installed.
 */

const ACCOUNT = { linkedinAccountId: "chrome-check", country: "FR", timezone: "Europe/Paris" };
const WORD = "hello";

const PAGE = `<!doctype html><title>check</title>
<input id="word"><button id="go">go</button><p id="said"></p><p id="platform"></p>
<script>
  document.querySelector("#platform").textContent = navigator.platform;
  document.querySelector("#go").onclick = () => {
    document.querySelector("#said").textContent = document.querySelector("#word").value;
  };
</script>`;

function expect(ok: boolean, problem: string): void {
  if (!ok) throw new Error(problem);
}

async function main(): Promise<void> {
  const token = randomUUID();
  let request: IncomingHttpHeaders = {};
  const server = createServer((req, res) => {
    if (req.url !== "/") {
      res.writeHead(404).end();
      return;
    }
    request = req.headers;
    res.setHeader("content-type", "text/html");
    res.setHeader("set-cookie", `signed_in=${token}; Max-Age=3600; HttpOnly`);
    res.end(PAGE);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  const first = await openSession(ACCOUNT, null);
  try {
    const { page } = first;
    await page.goto(url);

    const said = request["user-agent"]?.match(/Chrome\/(\d+)\./)?.[1];
    const hinted = String(request["sec-ch-ua"] ?? "").match(/"Chromium";v="(\d+)"/)?.[1];
    expect(!!said && said === hinted, `the user agent says Chrome ${said} and the client hints ${hinted}`);

    const { platform } = fingerprintFor(ACCOUNT.linkedinAccountId, ACCOUNT.country, ACCOUNT.timezone);
    const shown = await page.locator("#platform").textContent();
    expect(shown === platform, `the page reads the platform ${shown} instead of ${platform}`);

    await typeHuman(page, "#word", WORD);
    await clickHuman(page, "#go");
    const typed = await page.locator("#said").textContent();
    expect(typed === WORD, `the page received "${typed}" instead of "${WORD}"`);
  } finally {
    await closeSession(first);
  }

  // What an account would lose first: the cookie has to survive the restart.
  const second = await openSession(ACCOUNT, null);
  try {
    await second.page.goto(url);
    expect(!!request.cookie?.includes(token), "the cookie did not survive a restart of the browser");
  } finally {
    await closeSession(second);
  }
}

main().then(
  () => {
    console.log("PASS: this Chrome opens, types, clicks and keeps its session.");
    process.exit(0);
  },
  (error: unknown) => {
    console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
);
