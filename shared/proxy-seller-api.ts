/**
 * The Proxy-Seller API, in the one place both the worker and the app read it.
 *
 * On 2026-12-02 their API v1 stopped answering: every call came back HTTP 403
 * with the plain text "Use api v2", which the JSON parse turned into an
 * unreadable error, so for two days nothing could be bought, renewed or even
 * have its balance read. v2 keeps the v1 envelope and field names; what moved
 * is the base path, the country id (an alpha3 string such as "FRA" rather
 * than a number) and the payment id ("balance" rather than 1). Everything here
 * was checked against the live API on 2026-12-04 with dry runs only.
 *
 * Docs: https://docs.proxy-seller.com/api-v2/overview-2
 */

export const PROXY_SELLER_BASE = "https://proxy-seller.com/personal/api/v2";

/** Their alpha3 to the ISO 3166-1 alpha-2 the product speaks: the 24 countries they carry. */
export const ALPHA3_TO_ALPHA2: Record<string, string> = {
  USA: "US", AUT: "AT", BRA: "BR", CAN: "CA", CZE: "CZ", GBR: "GB",
  FRA: "FR", DEU: "DE", HKG: "HK", IND: "IN", ISR: "IL", ITA: "IT",
  JPN: "JP", LVA: "LV", NLD: "NL", POL: "PL", ROU: "RO", SGP: "SG",
  KOR: "KR", ESP: "ES", TWN: "TW", THA: "TH", TUR: "TR", UKR: "UA",
};

export interface ReferenceCountry {
  id?: string | number;
  alpha3?: string;
  name?: string;
}

export interface ReferenceList {
  items?: {
    country?: ReferenceCountry[];
    period?: Array<{ id?: string; name?: string }>;
  };
}

/** The alpha3 of a reference row: v2 puts it in the id, v1 had a field of its own. */
export function alpha3Of(row: ReferenceCountry): string {
  return String(row.alpha3 ?? (typeof row.id === "string" ? row.id : "")).toUpperCase();
}

/** The id an order needs for a two letter country, or null when they carry none. */
export function countryIdFor(reference: ReferenceList, alpha2: string): string | number | null {
  const wanted = alpha2.toUpperCase();
  const row = (reference.items?.country ?? []).find(
    (c) => ALPHA3_TO_ALPHA2[alpha3Of(c)] === wanted
  );
  return row?.id ?? null;
}

/** One ISP address bought from the balance, with a login of its own. */
export function orderBody(countryId: string | number, periodId: string, quantity: number) {
  return {
    countryId,
    periodId,
    quantity,
    coupon: "",
    paymentId: "balance",
    authorization: "",
    // Their API rejects an empty one, and it labels the order in their dashboard.
    customTargetName: "LinkedIn",
    generateAuth: "Y",
    sectionCode: "isp",
    uptime: false,
  };
}

/** A renewal of addresses already owned, paid from the balance. */
export function prolongBody(ids: Array<string | number>, periodId: string) {
  return { ids, periodId, coupon: "", paymentId: "balance" };
}

interface Envelope<T> {
  status?: string;
  data?: T;
  errors?: Array<{ message?: string }>;
}

/**
 * The data of an answer, or an error that says what the supplier said.
 *
 * Business errors arrive on HTTP 200 with `errors` filled in, so the HTTP code
 * alone proves nothing. And an answer that is not JSON at all is how v1 was
 * switched off: the text is kept in the error so the next change of that kind
 * names itself in the log instead of reading "Unexpected token 'U'".
 */
export function readEnvelope<T>(text: string, httpStatus: number, path: string): T {
  let parsed: Envelope<T>;
  try {
    parsed = JSON.parse(text) as Envelope<T>;
  } catch {
    throw new Error(
      `Proxy-Seller answered ${path} with text instead of JSON (HTTP ${httpStatus}): ${text.slice(0, 80)}`
    );
  }
  if (parsed.errors?.length || parsed.status === "error") {
    throw new Error(parsed.errors?.[0]?.message ?? `Proxy-Seller rejected ${path}`);
  }
  if (httpStatus >= 400) {
    throw new Error(`Proxy-Seller answered ${path} with HTTP ${httpStatus}`);
  }
  return parsed.data as T;
}

/** Their dates are day.month.year, sometimes followed by a time: the end of that day, local. */
export function supplierDate(value: string | undefined): Date | null {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})/.exec(value ?? "");
  if (!m) return null;
  return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), 23, 59, 59);
}

export interface PaymentMethod {
  id?: string | number;
  name?: string;
}

/**
 * The id of the card method in balance/payments/list, or null.
 *
 * v2 ids are opaque strings, so the number 30 the top up sent under v1 means
 * nothing any more. The list carries no type field, only a name, and a card
 * method nobody can find makes the top up fail loudly rather than pick another.
 */
export function cardPaymentId(
  methods: PaymentMethod[] | { items?: PaymentMethod[] }
): string | number | null {
  const list = Array.isArray(methods) ? methods : methods.items ?? [];
  const card = list.find((m) => /visa|mastercard/i.test(m.name ?? ""));
  return card?.id ?? null;
}
