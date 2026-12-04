import { db, renewClause } from "../db.ts";
import { EDITION } from "../edition.ts";
import { log } from "../logger.ts";
import { call } from "../proxy/fulfil.ts";
import { notifyOps } from "../notify.ts";
import { prolongBody, supplierDate } from "../../../shared/proxy-seller-api.ts";
import { giveBackAddressCredit, takeAddressCredit } from "../proxy/credits.ts";

/**
 * The daily renewal of the dedicated addresses, and the only thing in the
 * whole system that ever renews one.
 *
 * The supplier auto-renews nothing: every API order is born with
 * auto_renew: N (verified live on 2026-08-20, all 8 orders), and this pass
 * asserts that stays true. So the rule has exactly one bit: an address bound
 * to a LinkedIn account whose workspace still pays is renewed at ten days
 * before its term ends; everything else is renewed by nobody and lapses on
 * its own. Both failure directions land on the cheap side: renewing a churned
 * customer once too often costs $3, and a paying customer's address takes ten
 * consecutive daily failures to be at risk, with alerts from day three.
 *
 * "Still pays" mirrors the connect gate (mayConnect in the dashboard):
 * a live Stripe subscription, a lifetime deal, or an admin house account.
 * Churn is not an event this pass listens to, it is a state it re-reads every
 * morning, so cancellations, refunds and failed trials all collapse into the
 * same test with no webhook to forget. The self hosted edition bills nobody,
 * so there every bound address is renewed (renewClause in db.ts).
 *
 * Facts this code is built on, each verified against the live API:
 * - Renewing early adds the new term AFTER the current end (29.08 + 1m came
 *   back 28.09 on the real renewal of 2026-08-20). "1m" is 30 days.
 * - The proxy `id` CHANGES on renewal (37479404 became 38598894); only
 *   order_id and ip are stable. Everything here matches by order_id.
 * - An expired order cannot be renewed. There is no grace period worth
 *   planning for: expired means a support lottery, so expiry is the one
 *   outcome this pass exists to prevent.
 *
 * In the cloud this file is run daily by cron on the VPS
 * (/etc/cron.d/linkedgrow-proxy-renew), because the supplier API is
 * IP-allowlisted to that box alone. A self hosted install has no cron.d: the
 * worker's own schedule (cron/pass.ts) calls renewProxiesPass once a day.
 */

/** Override for a one-off manual run (e.g. RENEW_WINDOW_DAYS=30 to exercise
 *  the renewal branch on everything at once). Cron runs use the default. */
const RENEW_WITHIN_DAYS = Number(process.env.RENEW_WINDOW_DAYS ?? 10);
const ALERT_WITHIN_DAYS = 7;
const PERIOD = "1m"; // 30 days for ~$3, discounts for longer are not worth churn risk
const DAY_MS = 86_400_000;

interface SupplierRow {
  id: string;
  order_id: string;
  ip: string;
  country: string;
  date_end?: string;
  auto_renew?: string;
  status_type?: string;
}

export interface RenewSummary {
  renewed: number;
  released: number;
  alerts: string[];
}

/** Their dates are DD.MM.YYYY, read in one place for the worker and the app. */
const parseEnd = supplierDate;

async function heartbeat(summary: unknown): Promise<void> {
  await db().execute({
    sql: `INSERT INTO worker_flags (key, value, updated_at) VALUES ('proxy-renew-last-run', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    args: [JSON.stringify(summary), Math.floor(Date.now() / 1000)],
  });
}

/**
 * One renewal pass. Alerts are mailed to operations before it returns and
 * come back to the caller too; a failure of the pass itself is thrown.
 */
export async function renewProxiesPass(): Promise<RenewSummary> {
  const alerts: string[] = [];

  // The supplier's list is the truth about what exists and when it ends.
  const listed = await call<{ items?: SupplierRow[] }>("GET", "proxy/list/isp");
  const supplier = listed?.items ?? [];
  const byOrder = new Map(supplier.map((s) => [String(s.order_id), s]));

  // Nothing may auto-renew on their side, ever. A flipped switch there would
  // spend money outside this pass's rule, so it is worth a loud alert.
  for (const s of supplier) {
    if ((s.auto_renew ?? "N") !== "N") {
      alerts.push(`Order ${s.order_id} (${s.ip}) has supplier auto-renewal ON. Turn it off in the Proxy-Seller dashboard: this pass is the only renewer.`);
    }
  }

  // Every managed allocation, with whether its workspace still pays. The
  // clause is a WHERE fragment that starts with AND, so it is anchored on a
  // true literal to become the boolean the loop reads; with no user row the
  // cloud text evaluates to NULL, which the CASE reads as not paying.
  const { rows } = await db().execute({
    sql: `SELECT pa.id, pa.provider_ref, pa.last_exit_ip, pa.country, pa.status,
                 pa.linkedin_account_id, COALESCE(u.id, '') AS owner_id,
                 COALESCE(u.address_credits, 0) AS credits,
                 CASE WHEN 1 ${renewClause(EDITION)} THEN 1 ELSE 0 END AS paying
            FROM proxy_allocations pa
            LEFT JOIN linkedin_accounts la ON la.id = pa.linkedin_account_id
            LEFT JOIN users u ON u.id = COALESCE(la.workspace_id, pa.workspace_id)
           WHERE pa.source = 'managed'`,
    args: [],
  });

  const now = Date.now();
  let renewed = 0;
  let released = 0;
  let dueLater = 0;
  let lapsing = 0;

  for (const row of rows) {
    const ref = String(row.provider_ref ?? "");
    const item = ref ? byOrder.get(ref) : undefined;
    const bound = row.linkedin_account_id != null;
    const paying = Number(row.paying ?? 0) === 1;
    // A workspace that does not pay by plan can pay for its address with
    // credits, one per month, taken below just before the renewal is paid.
    const credits = Number(row.credits ?? 0);
    const deserves = bound && String(row.status) === "active" && (paying || credits > 0);

    if (!item) {
      if (deserves) {
        // A paying customer's address is not at the supplier any more. That is
        // the disaster case, and no automation fixes it: say it immediately.
        alerts.push(`Allocation ${row.id} (${row.country}, exit ${row.last_exit_ip}) is bound to a paying customer but order ${ref} is GONE at Proxy-Seller.`);
      } else if (String(row.status) === "active" || String(row.status) === "released") {
        // Lapsed as designed. Close the row so the pool can never hand it out.
        const closed = await db().execute({
          sql: `UPDATE proxy_allocations SET status = 'released', linkedin_account_id = NULL, updated_at = ? WHERE id = ? AND status != 'released'`,
          args: [Math.floor(now / 1000), String(row.id)],
        });
        released += closed.rowsAffected;
      }
      continue;
    }

    const end = parseEnd(item.date_end);
    if (!end) {
      alerts.push(`Order ${ref}: unreadable end date "${item.date_end}".`);
      continue;
    }
    const daysLeft = Math.floor((end.getTime() - now) / DAY_MS);

    // Keep our copy of the term honest, whatever else happens today.
    await db().execute({
      sql: `UPDATE proxy_allocations SET expires_at = ? , updated_at = ? WHERE id = ?`,
      args: [Math.floor(end.getTime() / 1000), Math.floor(now / 1000), String(row.id)],
    });

    if (!deserves) {
      // Bound to nobody, or to a workspace that stopped paying. Nobody renews
      // it, so it lapses at its own term. That is the design, not a failure.
      lapsing++;
      continue;
    }

    if (daysLeft > RENEW_WITHIN_DAYS) {
      dueLater++;
      continue;
    }

    // Renewal window. Dry run first, because the one unforgivable outcome is
    // money leaving with no term arriving.
    const check = await call<{ warning?: string; total?: number; balance?: number }>(
      "POST",
      "prolong/calc/isp",
      prolongBody([Number(item.id)], PERIOD)
    );
    if (check?.warning) {
      alerts.push(`Order ${ref} (${item.ip}): renewal refused, "${check.warning}", ${daysLeft} days left. Balance $${check?.balance ?? "?"}.`);
      continue;
    }

    // Paid by credit: the credit goes first, and comes back if the renewal
    // fails. With no credit left the address is not renewed and lapses at its
    // own term, which the reminders warned about.
    const byCredit = !paying;
    if (byCredit && !(await takeAddressCredit(String(row.owner_id)))) {
      lapsing++;
      log("not renewed, no address credit left", { order: ref, ip: item.ip, days_left: daysLeft });
      continue;
    }
    try {
      await call("POST", "prolong/make/isp", prolongBody([Number(item.id)], PERIOD));
    } catch (error) {
      if (byCredit) await giveBackAddressCredit(String(row.owner_id));
      throw error;
    }

    // Read back and verify the two things the customer actually depends on:
    // the same IP, and a later end.
    const after = await call<{ items?: SupplierRow[] }>("GET", "proxy/list/isp");
    const fresh = (after?.items ?? []).find((s) => String(s.order_id) === ref);
    const freshEnd = parseEnd(fresh?.date_end);
    if (!fresh || fresh.ip !== item.ip) {
      alerts.push(`Order ${ref}: renewed but the IP READ BACK DIFFERENT (${item.ip} -> ${fresh?.ip ?? "missing"}). The account must not run until this is understood.`);
      continue;
    }
    if (!freshEnd || freshEnd.getTime() <= end.getTime()) {
      alerts.push(`Order ${ref}: renewal paid but the end date did not move (${item.date_end} -> ${fresh?.date_end}).`);
      continue;
    }

    await db().execute({
      sql: `UPDATE proxy_allocations SET expires_at = ?, updated_at = ? WHERE id = ?`,
      args: [Math.floor(freshEnd.getTime() / 1000), Math.floor(now / 1000), String(row.id)],
    });
    renewed++;
    log("renewed", { order: ref, ip: item.ip, until: fresh.date_end, days_early: daysLeft });
  }

  // A bound, paying address inside the alert window that is somehow still not
  // renewed after the loop above is a daily page until somebody looks.
  const { rows: closeRows } = await db().execute({
    sql: `SELECT pa.provider_ref, pa.country, pa.last_exit_ip, pa.expires_at
            FROM proxy_allocations pa
            JOIN linkedin_accounts la ON la.id = pa.linkedin_account_id
            JOIN users u ON u.id = la.workspace_id
           WHERE pa.source = 'managed' AND pa.status = 'active'
             AND pa.linkedin_account_id IS NOT NULL
             ${renewClause(EDITION)}
             AND pa.expires_at IS NOT NULL AND pa.expires_at < ?`,
    args: [Math.floor(now / 1000) + ALERT_WITHIN_DAYS * 86_400],
  });
  for (const r of closeRows) {
    alerts.push(`STILL NOT RENEWED: ${r.country} address ${r.last_exit_ip} (order ${r.provider_ref}) ends ${new Date(Number(r.expires_at) * 1000).toISOString().slice(0, 10)} and belongs to a paying customer.`);
  }

  // Money forecast: what the next ten days of renewals need, against the balance.
  const balance = await call<{ summ?: number }>("GET", "balance/get");
  const usd = Number(balance?.summ ?? 0);
  const needed = closeRows.length * 3 + 3;
  if (usd < needed) {
    alerts.push(`Supplier balance $${usd} may not cover the coming renewals (~$${needed}). The daily top-up guard should have mailed a payment link; it needs the click.`);
  }

  const summary = { renewed, released, dueLater, lapsing, alerts: alerts.length, balance: usd, at: new Date().toISOString() };
  await heartbeat(summary);
  log("proxy renewal pass done", summary);

  if (alerts.length) {
    log("ALERTS", { alerts });
    await notifyOps(
      `Proxy renewal: ${alerts.length} thing${alerts.length === 1 ? "" : "s"} need${alerts.length === 1 ? "s" : ""} you`,
      alerts
    );
  }

  return { renewed, released, alerts };
}

// The cloud's cron.d entry runs this file directly; the worker imports it.
if (import.meta.filename === process.argv[1]) {
  renewProxiesPass().then(
    ({ alerts }) => process.exit(alerts.length ? 1 : 0),
    (error) => {
      log("proxy renewal pass failed", { error: String(error) });
      // The pass itself failing must not stay quiet either.
      notifyOps("Proxy renewal pass CRASHED", [String(error)]).finally(() => process.exit(1));
    }
  );
}
