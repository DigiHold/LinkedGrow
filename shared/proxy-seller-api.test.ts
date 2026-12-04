import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PROXY_SELLER_BASE,
  cardPaymentId,
  countryIdFor,
  orderBody,
  prolongBody,
  readEnvelope,
  supplierDate,
} from "./proxy-seller-api.ts";

/**
 * Every fact below was read off the live API v2 on 2026-12-04, from the
 * worker box, with dry runs only: v1 now answers HTTP 403 "Use api v2", the
 * ISP reference list keys its countries by an alpha3 string id ("FRA"), and
 * order/calc accepted the body built here and quoted France at $2.60.
 */

test("the client talks to API v2", () => {
  assert.equal(PROXY_SELLER_BASE, "https://proxy-seller.com/personal/api/v2");
});

test("a country resolves from the v2 alpha3 id, and from the old alpha3 field", () => {
  const v2 = { items: { country: [{ id: "FRA", name: "France" }, { id: "USA", name: "USA" }] } };
  assert.equal(countryIdFor(v2, "fr"), "FRA");
  assert.equal(countryIdFor(v2, "US"), "USA");
  assert.equal(countryIdFor(v2, "DE"), null);

  const v1 = { items: { country: [{ id: 12, alpha3: "DEU", name: "Germany" }] } };
  assert.equal(countryIdFor(v1, "DE"), 12);
});

test("an order body pays from the balance, for an ISP address, with its own login", () => {
  assert.deepEqual(orderBody("FRA", "1m", 1), {
    countryId: "FRA",
    periodId: "1m",
    quantity: 1,
    coupon: "",
    paymentId: "balance",
    authorization: "",
    customTargetName: "LinkedIn",
    generateAuth: "Y",
    sectionCode: "isp",
    uptime: false,
  });
});

/**
 * API v2 lists each address with an `id` that is a hex string. The renewal used
 * to send Number(id), which is NaN, and the supplier answered "IP not found":
 * checked live on 2026-12-04 against the address bought that day, where the id
 * sent unchanged priced the renewal at $2.60. So the id goes out as it came in.
 */
test("a renewal body sends the supplier's id unchanged and pays from the balance", () => {
  assert.deepEqual(prolongBody(["6b12f533ffa0c91799f8ff07"], "1m"), {
    ids: ["6b12f533ffa0c91799f8ff07"],
    periodId: "1m",
    coupon: "",
    paymentId: "balance",
  });
});

test("an answer that is not JSON fails with what the supplier actually said", () => {
  assert.throws(
    () => readEnvelope("Use api v2 - https://docs.proxy-seller.com/api-v2/overview-2", 403, "balance/get"),
    /balance\/get.*HTTP 403.*Use api v2/
  );
});

test("a business error on HTTP 200 is thrown with its message", () => {
  const body = JSON.stringify({ status: "error", data: null, errors: [{ message: "Country not exists" }] });
  assert.throws(() => readEnvelope(body, 200, "order/calc"), /Country not exists/);
});

test("a success returns its data", () => {
  const body = JSON.stringify({ status: "success", data: { summ: 20 }, errors: [] });
  assert.deepEqual(readEnvelope<{ summ: number }>(body, 200, "balance/get"), { summ: 20 });
});

test("the supplier's dates read as day, month, year", () => {
  const end = supplierDate("11.06.2026");
  assert.ok(end);
  assert.equal(end.getFullYear(), 2026);
  assert.equal(end.getMonth(), 5);
  assert.equal(end.getDate(), 11);

  const withTime = supplierDate("28.09.2026 14:05");
  assert.ok(withTime);
  assert.equal(withTime.getMonth(), 8);
  assert.equal(withTime.getDate(), 28);

  assert.equal(supplierDate(undefined), null);
  assert.equal(supplierDate("soon"), null);
});

/**
 * v2 identifies a payment method by an opaque string. The balance top up sent
 * the v1 number 30 for "Visa / MasterCard", which v2 does not know, so the card
 * method is found by its name in balance/payments/list (read live 2026-12-04).
 */
test("the card payment method is found by its name, not a fixed number", () => {
  const methods = [
    { id: "6a24888a25982c6c1c8c1dce", name: "PayPal" },
    { id: "6a24888a25982c6c1c8c1dcf", name: "Visa / MasterCard" },
    { id: "6ae0c1554fc5bb96d25c1c3f", name: "All cryptocurrencies" },
  ];
  assert.equal(cardPaymentId(methods), "6a24888a25982c6c1c8c1dcf");
  assert.equal(cardPaymentId({ items: methods }), "6a24888a25982c6c1c8c1dcf");
  assert.equal(cardPaymentId([{ id: "x", name: "PayPal" }]), null);
});
