import { db } from "../db.ts";

/**
 * Address credits: months of dedicated address paid up front.
 *
 * A workspace with no subscription can still hold credits (in the cloud, a
 * lifetime licence holder buys them), and every bought or renewed month of
 * address takes one. The UPDATE carries the balance check in its WHERE, so two
 * passes racing for the last credit cannot both take it.
 */
export async function takeAddressCredit(userId: string): Promise<boolean> {
  const result = await db().execute({
    sql: `UPDATE users SET address_credits = address_credits - 1, updated_at = ?
           WHERE id = ? AND address_credits > 0`,
    args: [Math.floor(Date.now() / 1000), userId],
  });
  return Number(result.rowsAffected ?? 0) === 1;
}

/** For a credit taken before a purchase that then did not happen. */
export async function giveBackAddressCredit(userId: string): Promise<void> {
  await db().execute({
    sql: `UPDATE users SET address_credits = address_credits + 1, updated_at = ? WHERE id = ?`,
    args: [Math.floor(Date.now() / 1000), userId],
  });
}
