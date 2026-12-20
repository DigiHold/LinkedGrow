/**
 * Domains reserved for documentation and testing (RFC 2606, RFC 6761). They
 * never receive mail, so on a public instance only a scanner signs up with
 * one: on 2026-12-20 a scanner created an account per probe on linkedgrow.ai
 * with addresses like aff.probe@example.com.
 */
const RESERVED_TEST_DOMAINS = ["example.com", "example.net", "example.org"];
const RESERVED_TEST_TLDS = [".example", ".test", ".invalid", ".localhost"];

/**
 * Inboxes anyone can read without an account. Nobody who hands over a card
 * signs up with one; the same scanner moved to mailinator.com once
 * example.com was refused.
 */
const DISPOSABLE_DOMAINS = [
  "mailinator.com", "guerrillamail.com", "guerrillamail.net", "sharklasers.com", "grr.la",
  "yopmail.com", "yopmail.fr", "10minutemail.com", "temp-mail.org", "tempmail.com",
  "trashmail.com", "getnada.com", "maildrop.cc", "dispostable.com", "throwawaymail.com",
  "mailnesia.com", "fakeinbox.com", "moakt.com", "emailondeck.com", "mail.tm",
  "mohmal.com", "inboxkitten.com", "burnermail.io", "tempr.email",
];

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase().trim();
}

function matches(domain: string, list: string[]): boolean {
  return list.some((d) => domain === d || domain.endsWith(`.${d}`));
}

function isReservedTestEmail(email: string): boolean {
  const domain = domainOf(email);
  return matches(domain, RESERVED_TEST_DOMAINS) || RESERVED_TEST_TLDS.some((tld) => domain.endsWith(tld));
}

/** A reserved test domain or a public throwaway inbox: refused on the public cloud. */
export function isThrowawayEmail(email: string): boolean {
  return isReservedTestEmail(email) || matches(domainOf(email), DISPOSABLE_DOMAINS);
}
