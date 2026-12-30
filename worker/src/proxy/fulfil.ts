import { randomUUID } from "node:crypto";
import { db, renewClause } from "../db.ts";
import { EDITION } from "../edition.ts";
import { log, logError } from "../logger.ts";
import { decryptSecret } from "../crypto.ts";
import { requireEnv } from "../config.ts";
import { instance } from "../instance.ts";
import { giveBackAddressCredit, takeAddressCredit } from "./credits.ts";
import {
  PROXY_SELLER_BASE,
  countryIdFor,
  orderBody,
  readEnvelope,
  supplierDate,
  type ReferenceList,
} from "../../../shared/proxy-seller-api.ts";

/**
 * Buying the addresses the dashboard asked for.
 *
 * **The dashboard cannot do this itself.** Proxy-Seller locks their API to an
 * allowlist of at most three addresses, and Vercel functions leave from a pool
 * of hundreds that changes, so a purchase from a request handler would fail for
 * most customers and no amount of registering would fix it. The worker has one
 * fixed address, so it is the only thing in the system that talks to the
 * supplier.
 *
 * The dashboard writes a row with status `ordering` and no credentials. This
 * finds those rows, buys, verifies where the address actually exits, and flips
 * the row to `active`. Until that happens the account has no address and its
 * agents stay paused, which is the rule: no fallback, ever.
 *
 * A failure leaves the row as `ordering` rather than deleting it, so the
 * customer sees something being set up rather than nothing, and the next pass
 * retries. The one case that must never repeat silently is money leaving
 * without an address arriving, which is why the supplier's own dry run comes
 * first on every attempt.
 */

const TERM_DAYS = 30;
/** Below this the fleet is one order away from failing in front of a customer. */
const LOW_BALANCE_USD = 15;

/**
 * Every call leaves over IPv4. Node prefers IPv6 on dual-stack hosts, and this
 * box has both, so without pinning it calls out from an address the supplier's
 * allowlist has never seen. That exact failure cost an hour on 2026-07-30.
 */
let dispatcher: unknown;
async function ipv4(): Promise<unknown> {
  if (dispatcher !== undefined) return dispatcher;
  try {
    const { Agent } = await import("undici");
    dispatcher = new Agent({ connect: { family: 4 } });
  } catch {
    dispatcher = null;
  }
  return dispatcher;
}

export async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const key = (await instance()).proxySellerKey;
  if (!key) throw new Error("No proxy supplier key is configured");
  const agent = await ipv4();
  const response = await fetch(`${PROXY_SELLER_BASE}/${key}/${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
    ...(agent ? { dispatcher: agent } : {}),
  } as RequestInit);
  return readEnvelope<T>(await response.text(), response.status, path);
}

/** Their catalogue changes on the order of months, so it is read once per process. */
let reference: Promise<ReferenceList> | null = null;

async function countryId(alpha2: string): Promise<string | number> {
  reference ??= call<ReferenceList>("GET", "reference/list/isp").catch((error: unknown) => {
    reference = null;
    throw error;
  });
  const id = countryIdFor(await reference, alpha2);
  if (id === null) throw new Error(`No ISP stock listed for ${alpha2}`);
  return id;
}

export interface ProxyRow {
  id?: number | string;
  order_id?: number | string;
  ip?: string;
  port_http?: number | string;
  port_socks?: number | string;
  login?: string;
  password?: string;
  date_end?: string;
}

export async function encryptFor(value: string): Promise<string> {
  // The worker only ever decrypts elsewhere, but a bought credential has to be
  // written in the same shape the dashboard reads, so this is the one place it
  // encrypts. Same algorithm, same key, same iv:tag:data format.
  const { createCipheriv, randomBytes } = await import("node:crypto");
  const raw = Buffer.from(requireEnv("ENCRYPTION_KEY"), "hex");
  if (raw.length !== 32) throw new Error("ENCRYPTION_KEY must be 32 bytes of hex");
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", raw, iv);
  let out = cipher.update(value, "utf8", "hex");
  out += cipher.final("hex");
  return `${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${out}`;
}

export interface ExitCheck {
  ip: string;
  asn: string | null;
  asnOrg: string | null;
  /** Where a geolocation database places this address today. */
  country: string | null;
  /** The country this address is REGISTERED to at the regional registry. */
  registryCountry: string | null;
  looksHosted: boolean;
  error?: string;
}

const HOSTING = /hosting|datacent|data center|\bserver\b|cloud|\bvps\b|colocation|leaseweb|hostroyale|m247|choopa|quadranet|ovh|hetzner|contabo|digitalocean|linode|vultr|scaleway|amazon|azure/i;

/**
 * The country an address is REGISTERED to, which is not the same question as
 * where a geolocation database currently places it.
 *
 * On 2026-07-31 LinkedIn emailed Nicolas three times about the same address,
 * 203.0.113.7. Once it said Paris. Twice it said Vilnius. ipinfo, ip-api
 * and iplocation all called it Paris, so the purchase check passed happily,
 * but the RIPE record for 203.0.113.0/24 says netname BITE-HRS, country LT,
 * UAB Init in Kaunas. The reseller had published a geofeed claiming Paris and
 * some databases believed it while LinkedIn's did not.
 *
 * A geofeed is a claim. The registry entry is a registration. When they
 * disagree the account is seen from two countries on different days, which no
 * real person does, and it is worse than being seen from one wrong country
 * consistently: the fingerprint says Europe/Paris while the address says
 * Vilnius, and that pair is a textbook proxy tell.
 *
 * Queried directly rather than through the proxy: this is a question about the
 * address, not from it. RDAP is the standard interface every registry serves,
 * and rdap.org routes to whichever one owns the block.
 */
export async function registryCountry(ip: string): Promise<string | null> {
  for (const url of [`https://rdap.org/ip/${ip}`, `https://rdap.db.ripe.net/ip/${ip}`]) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15_000),
        redirect: "follow",
      });
      if (!res.ok) continue;
      const body = (await res.json()) as { country?: string };
      if (body.country) return body.country.toUpperCase();
    } catch {
      // Try the other one. A registry being unreachable must not block a
      // purchase for ever, and the caller decides what to do with null.
    }
  }
  return null;
}

export async function checkExit(host: string, port: number, user: string, pass: string): Promise<ExitCheck> {
  const blank: ExitCheck = {
    ip: "",
    asn: null,
    asnOrg: null,
    country: null,
    registryCountry: null,
    looksHosted: false,
  };
  try {
    const { ProxyAgent } = await import("undici");
    const auth = user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@` : "";
    const agent = new ProxyAgent({ uri: `http://${auth}${host}:${port}` });
    const r = await fetch("https://ipinfo.io/json", {
      signal: AbortSignal.timeout(20_000),
      dispatcher: agent,
    } as RequestInit);
    if (!r.ok) return { ...blank, error: `lookup returned HTTP ${r.status}` };
    const d = (await r.json()) as { ip?: string; org?: string; country?: string };
    const m = d.org?.match(/^(AS\d+)\s+(.*)$/);
    const asnOrg = m?.[2] ?? d.org ?? null;
    const ip = d.ip ?? "";
    return {
      ip,
      asn: m?.[1] ?? null,
      asnOrg,
      country: d.country ?? null,
      registryCountry: ip ? await registryCountry(ip) : null,
      looksHosted: asnOrg ? HOSTING.test(asnOrg) : false,
    };
  } catch (error) {
    return { ...blank, error: error instanceof Error ? error.message : "exit check failed" };
  }
}


/**
 * Takes an address out of the buffer instead of buying one.
 *
 * The buffer is every active allocation in this country with nobody attached:
 * one returned by a cancelled account, or one bought and never assigned. The
 * UPDATE names the free row in its WHERE clause, so two passes racing for the
 * same spare means exactly one of them gets it.
 *
 * An address the supplier has already cut is not a spare. On 2026-12-26 one
 * that lapsed on November 17 was handed back to the account that had just
 * returned it, and the account was shown as ready. The three days are the
 * margin the app keeps too, enough for the daily renewal to pick it up.
 */
const SPARE_MARGIN_S = 3 * 86_400;

export async function claimFromPool(row: { id: string; country: string }): Promise<boolean> {
  const { rows } = await db().execute({
    sql: `SELECT id FROM proxy_allocations
           WHERE status = 'active' AND linkedin_account_id IS NULL AND country = ?
             AND expires_at > ?
           ORDER BY created_at LIMIT 1`,
    args: [row.country, Math.floor(Date.now() / 1000) + SPARE_MARGIN_S],
  });
  const spare = rows[0];
  if (!spare) return false;

  const now = Math.floor(Date.now() / 1000);
  const { rows: owner } = await db().execute({
    sql: `SELECT linkedin_account_id, workspace_id FROM proxy_allocations WHERE id = ?`,
    args: [row.id],
  });
  const accountId = owner[0]?.linkedin_account_id ?? null;
  const workspaceId = owner[0]?.workspace_id ?? null;

  const taken = await db().execute({
    sql: `UPDATE proxy_allocations
             SET linkedin_account_id = ?, workspace_id = COALESCE(?, workspace_id), updated_at = ?
           WHERE id = ? AND status = 'active' AND linkedin_account_id IS NULL`,
    args: [accountId, workspaceId, now, String(spare.id)],
  });
  if (Number(taken.rowsAffected ?? 0) !== 1) return false;

  // The waiting row has served its purpose; the account now points at the spare.
  await db().batch([
    {
      sql: `UPDATE linkedin_accounts SET proxy_allocation_id = ?, updated_at = ? WHERE id = ?`,
      args: [String(spare.id), now, String(accountId ?? "")],
    },
    { sql: `DELETE FROM proxy_allocations WHERE id = ?`, args: [row.id] },
  ]);

  log("address taken from the buffer instead of bought", {
    allocation: String(spare.id),
    country: row.country,
  });
  return true;
}

/**
 * The login and password for an order, which do not live on the proxy row.
 *
 * `generateAuth: "Y"` on the order does create them, and the proxy listing then
 * reports an empty login and an empty password, which reads exactly like "this
 * address needs no credentials". It is not: the credentials are their own
 * objects, listed separately and tied back by an order number that starts with
 * the order id. Reading the proxy row alone produces an address that times out
 * on every request, which is what happened on 2026-07-30.
 */
export async function credentialsForOrder(
  orderId: string | number
): Promise<{ login: string; password: string } | null> {
  const list = await call<Array<{ login?: string; password?: string; orderNumber?: string; active?: boolean }>>(
    "GET",
    "auth/list"
  );
  const prefix = `${orderId}_`;
  const found = (list ?? []).find(
    (a) => a.active !== false && String(a.orderNumber ?? "").startsWith(prefix)
  );
  if (!found?.login) return null;
  return { login: String(found.login), password: String(found.password ?? "") };
}

/**
 * The address belonging to an order, waited for rather than read once.
 *
 * The supplier pays the order first and provisions the address a moment later,
 * so the listing is empty for a few seconds afterwards. Reading it once, two
 * seconds after buying, is what turned a provisioning delay into a second
 * purchase: the lookup found nothing, the row stayed waiting, and the next pass
 * bought another one. Two French addresses, five minutes apart, on 2026-07-30.
 */
export async function addressForOrder(orderId: string | number): Promise<ProxyRow | null> {
  const deadline = Date.now() + 90_000;
  for (let attempt = 0; ; attempt++) {
    const listed = await call<{ items?: ProxyRow[] }>("GET", "proxy/list/isp");
    const mine = (listed.items ?? []).find(
      (r) => String(r.order_id) === String(orderId)
    );
    if (mine?.ip) return mine;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, Math.min(3_000 + attempt * 2_000, 15_000)));
  }
}

/** Records that this row's money is spent, before anything else can fail. */
async function recordOrder(rowId: string, orderId: string | number): Promise<void> {
  await db().execute({
    sql: `UPDATE proxy_allocations SET provider_ref = ?, updated_at = ? WHERE id = ?`,
    args: [String(orderId), Math.floor(Date.now() / 1000), rowId],
  });
}

/**
 * Buys one address for one waiting row, or leaves it waiting.
 *
 * A row that already carries a provider_ref has already been paid for, and this
 * will not buy it a second time under any circumstances. It goes looking for
 * the address that order bought instead.
 */
async function fulfil(row: {
  id: string;
  country: string;
  providerRef: string;
  ownerId: string;
  funding: "plan" | "credit";
}): Promise<void> {
  let orderId = row.providerRef;

  if (!orderId) {
    // A workspace that pays by credit gives one month of credit for this
    // address before anything is bought, and gets it back if nothing comes of
    // it. No credit, no purchase: Nicolas pays for no address (2026-12-04).
    const paidByCredit = row.funding === "credit";
    if (paidByCredit && !(await takeAddressCredit(row.ownerId))) {
      throw new Error("No address credit left for this workspace, nothing bought");
    }
    let committed = false;
    try {
      // An address already paid for and not attached to anybody is worth more
      // than a new one: same country, same term already running. Until now every
      // account bought its own even when the buffer had one sitting free, which
      // is the plan's own model (5c) not being implemented rather than a choice.
      const reused = await claimFromPool(row);
      if (reused) {
        committed = true;
        return;
      }

      const id = await countryId(row.country);

      // Dry run first, every time. It is the only way to see an insufficient
      // balance before the money is gone rather than after.
      const calc = await call<{ warning?: string; total?: number }>(
        "POST",
        "order/calc",
        orderBody(id, "1m", 1)
      );
      if (calc.warning) throw new Error(calc.warning);

      const order = await call<{ orderId?: number }>("POST", "order/make", orderBody(id, "1m", 1));
      if (!order.orderId) throw new Error("Order returned no id");

      // Written down immediately, before the address lookup, the exit check or
      // anything else that can throw. From this line on, no failure can cause
      // this row to be bought again.
      orderId = String(order.orderId);
      committed = true;
      await recordOrder(row.id, orderId);
    } finally {
      if (paidByCredit && !committed) await giveBackAddressCredit(row.ownerId);
    }
  }

  const mine = await addressForOrder(orderId);
  if (!mine?.ip) {
    throw new Error(
      `Order ${orderId} is paid and its address has not appeared yet. The next pass will look again without buying anything.`
    );
  }

  const host = String(mine.ip);
  // The HTTP port, because everything downstream speaks HTTP CONNECT: undici's
  // ProxyAgent here and Chrome's --proxy-server in the driver. Preferring the
  // socks port meant every single request through a bought address timed out.
  const port = Number(mine.port_http ?? mine.port_socks ?? 0);
  const auth = await credentialsForOrder(orderId);
  const user = auth?.login ?? String(mine.login ?? "");
  const pass = auth?.password ?? String(mine.password ?? "");

  const exit = await checkExit(host, port, user, pass);
  if (exit.error || !exit.ip) {
    throw new Error(`Bought ${host} but it did not answer: ${exit.error ?? "no exit"}`);
  }
  if (exit.country && exit.country.toUpperCase() !== row.country.toUpperCase()) {
    throw new Error(
      `Bought ${host} but it exits in ${exit.country} rather than ${row.country}`
    );
  }
  // The registry, second, and it is the one that catches a reseller's geofeed.
  // See registryCountry: a geolocation database can be talked into saying Paris
  // about a Lithuanian block, and LinkedIn's did not agree.
  //
  // Recorded and shouted about rather than refused, and the difference matters.
  // The IP is only knowable after the money is spent, so throwing here strands
  // a paid address AND the customer waiting on it. If a supplier's whole French
  // range sits on a Lithuanian registration, refusing would quietly stop every
  // French signup in the product rather than fix anything. Whether that range
  // is acceptable is a decision about a supplier, so it belongs to a person who
  // can call one, and this makes sure that person finds out.
  const registryMismatch =
    !!exit.registryCountry && exit.registryCountry !== row.country.toUpperCase();
  if (registryMismatch) {
    log("ADDRESS REGISTERED IN THE WRONG COUNTRY, expect inconsistent locations", {
      allocation: row.id,
      exit: exit.ip,
      soldAs: row.country.toUpperCase(),
      geolocatesTo: exit.country,
      registeredIn: exit.registryCountry,
    });
  }
  if (exit.looksHosted) {
    log("address exits on what reads as a hosting network", {
      allocation: row.id,
      exit: exit.ip,
      org: exit.asnOrg,
    });
  }

  const end = supplierDate(mine.date_end);
  await db().execute({
    sql: `UPDATE proxy_allocations
             SET host = ?, port = ?, username_encrypted = ?, password_encrypted = ?,
                 provider_ref = ?, status = 'active', expires_at = ?,
                 last_checked_at = ?, last_exit_ip = ?, last_asn = ?, last_asn_org = ?,
                 exit_looks_hosted = ?, registry_country = ?, updated_at = ?
           WHERE id = ? AND status = 'ordering'`,
    args: [
      host,
      port,
      await encryptFor(user),
      await encryptFor(pass),
      // The ORDER id, not the proxy row id. It is what says this row has been
      // paid for, and overwriting it here would let a later failure buy again.
      String(orderId),
      end && !Number.isNaN(end.getTime())
        ? Math.floor(end.getTime() / 1000)
        : Math.floor(Date.now() / 1000) + TERM_DAYS * 86_400,
      Math.floor(Date.now() / 1000),
      exit.ip,
      exit.asn,
      exit.asnOrg,
      exit.looksHosted ? 1 : 0,
      exit.registryCountry,
      Math.floor(Date.now() / 1000),
      row.id,
    ],
  });

  log("address allocated", {
    allocation: row.id,
    country: row.country,
    exit: exit.ip,
    org: exit.asnOrg,
  });
}

/**
 * The waiting rows this pass may spend money on, oldest first.
 *
 * Only for a workspace that still pays, by the same rule the renewal pass
 * uses: an account that cancelled while its address was waiting must not have
 * one bought for it, and on 2026-12-04 five of the eleven waiting rows were
 * exactly that, queued ahead of two paying customers. A row whose order is
 * already paid is always finished, because its money has left either way. A
 * workspace that does not pay by plan but holds address credits is served too,
 * and pays with one of them (see fulfil). A
 * row whose LinkedIn account was deleted while it waited is never bought: no
 * account could use the address. A self hosted instance bills nobody, so
 * there every waiting row that still has its account is served.
 */
export async function pendingToFulfil(
  edition = EDITION
): Promise<Array<{ id: string; country: string; providerRef: string; ownerId: string; funding: "plan" | "credit" }>> {
  const paying = `(1 ${renewClause(edition)})`;
  const { rows } = await db().execute(
    `SELECT pa.id, pa.country, COALESCE(pa.provider_ref, '') AS provider_ref,
            COALESCE(u.id, '') AS owner_id,
            CASE WHEN ${paying} THEN 1 ELSE 0 END AS paying
       FROM proxy_allocations pa
       LEFT JOIN linkedin_accounts la ON la.id = pa.linkedin_account_id
       LEFT JOIN users u ON u.id = COALESCE(la.workspace_id, pa.workspace_id)
      WHERE pa.status = 'ordering'
        AND (COALESCE(pa.provider_ref, '') != ''
             OR (pa.linkedin_account_id IS NOT NULL
                 AND (${paying} OR COALESCE(u.address_credits, 0) > 0)))
      ORDER BY pa.created_at
      LIMIT 25`
  );
  return rows.map((r) => ({
    id: String(r.id),
    country: String(r.country),
    providerRef: String(r.provider_ref ?? ""),
    ownerId: String(r.owner_id ?? ""),
    // A workspace that does not pay by plan pays by address credit, one per
    // month of address, taken at the moment of purchase (takeAddressCredit).
    funding: Number(r.paying ?? 0) === 1 ? ("plan" as const) : ("credit" as const),
  }));
}

/** How long the dashboard has to ask for the address itself, in seconds. */
const OWN_REQUEST_S = 600;

/**
 * Accounts that wait for an address nobody asked for.
 *
 * The dashboard creates the account, then asks for its address in a second
 * request. When that request never arrives, or the address is released later,
 * the account waited for ever: three of them did, the oldest for ten weeks.
 *
 * A workspace that pays gets its address asked for here, by the same rule as
 * pendingToFulfil, and one credit asks for one address. For any other, the wait
 * ends with the reason on the account. One account a pass, so the next pass
 * counts the credits again.
 */
export async function settleMissingAddresses(edition = EDITION): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const { rows } = await db().execute({
    sql: `SELECT la.id,
                 CASE WHEN (1 ${renewClause(edition)})
                        OR COALESCE(u.address_credits, 0) >
                           (SELECT count(*) FROM proxy_allocations asked
                             WHERE asked.workspace_id = la.workspace_id AND asked.status = 'ordering'
                               AND COALESCE(asked.provider_ref, '') = '')
                      THEN 1 ELSE 0 END AS served
            FROM linkedin_accounts la
            LEFT JOIN users u ON u.id = la.workspace_id
           WHERE la.status = 'pending'
             AND COALESCE(la.login_method, 'password') = 'password'
             AND la.created_at < ?
             AND NOT EXISTS (SELECT 1 FROM proxy_allocations pa WHERE pa.linkedin_account_id = la.id)
           ORDER BY la.created_at
           LIMIT 1`,
    args: [now - OWN_REQUEST_S],
  });
  const row = rows[0];
  if (!row) return;
  const accountId = String(row.id);

  if (Number(row.served) !== 1) {
    await db().execute({
      sql: `UPDATE linkedin_accounts SET status = 'challenged', status_reason = ?, updated_at = ?
             WHERE id = ? AND status = 'pending'`,
      args: [
        "This account has no address to sign in from, because no active plan or address credit pays for one. Add one, then press Try again.",
        now,
        accountId,
      ],
    });
    log("nothing pays for this account's address, the wait is over", { accountId });
    return;
  }

  // The dashboard may ask in the same second, or the account may be gone by
  // now. Both are checked by the statement that writes, so nothing is bought twice.
  const id = randomUUID();
  await db().batch(
    [
      {
        sql: `INSERT INTO proxy_allocations
                (id, workspace_id, country, provider, host, port, username_encrypted, password_encrypted,
                 status, source, linkedin_account_id, auto_renew, created_at, updated_at)
              SELECT ?, la.workspace_id, UPPER(la.country), 'proxy-seller', '', 0, '', '',
                     'ordering', 'managed', la.id, 1, ?, ?
                FROM linkedin_accounts la
               WHERE la.id = ? AND la.status = 'pending'
                 AND NOT EXISTS (SELECT 1 FROM proxy_allocations pa WHERE pa.linkedin_account_id = la.id)`,
        args: [id, now, now, accountId],
      },
      {
        sql: `UPDATE linkedin_accounts SET proxy_allocation_id = ?, updated_at = ?
               WHERE id = ? AND EXISTS (SELECT 1 FROM proxy_allocations WHERE id = ?)`,
        args: [id, now, accountId, id],
      },
    ],
    "write"
  );
  log("asked for the address this account was missing", { accountId });
}

/** Half an hour at most between two tries of the same row. */
const MAX_BACKOFF_MS = 30 * 60_000;

/**
 * When a row that has failed this many times in a row may be tried again.
 *
 * The pass runs every few seconds, and after v1 was switched off it failed
 * 42,059 times in 24 hours, every attempt a call to the supplier. A minute
 * after the first failure, doubling each time, half an hour at most.
 */
export function nextAttemptAfter(failures: number, now: number): number {
  return now + Math.min(60_000 * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_MS);
}

/** In memory on purpose: a restart is a fair moment to try everything again. */
const backoff = new Map<string, { failures: number; next: number }>();

/**
 * One pass over everything the dashboard asked for.
 *
 * Called from the worker loop before agents run, so an account that connected a
 * minute ago has its address by the time its first session would open.
 */
export async function fulfilPendingAllocations(): Promise<void> {
  if (!(await instance()).proxySellerKey) return;

  await settleMissingAddresses();

  const now = Date.now();
  const rows = (await pendingToFulfil())
    .filter((r) => (backoff.get(r.id)?.next ?? 0) <= now)
    .slice(0, 5);
  if (rows.length === 0) return;

  const paid = rows.filter((r) => r.providerRef).length;
  log("addresses to set up", { waiting: rows.length, alreadyPaid: paid });

  for (const row of rows) {
    const { id, country, providerRef } = row;
    try {
      await fulfil(row);
      backoff.delete(id);
    } catch (error) {
      const failures = (backoff.get(id)?.failures ?? 0) + 1;
      backoff.set(id, { failures, next: nextAttemptAfter(failures, Date.now()) });
      // Left as `ordering` on purpose: the customer sees an address being set
      // up rather than nothing, and the next pass tries again. It cannot buy
      // twice, because the order id is written down the moment it exists.
      logError("could not finish setting up an address", error, {
        allocation: id,
        country,
        order: providerRef || "none yet",
      });
    }
  }

  try {
    const balance = await call<{ summ?: number | string }>("GET", "balance/get");
    const left = Number(balance?.summ ?? 0);
    if (left < LOW_BALANCE_USD) {
      log("SUPPLIER BALANCE LOW, top it up before the next signup", { usd: left });
    }
  } catch {
    // A balance read failing is not worth stopping a pass over.
  }
}
