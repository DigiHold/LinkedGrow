/**
 * Domains reserved for documentation and testing (RFC 2606, RFC 6761). They
 * never receive mail, so on a public instance only a scanner signs up with
 * one: on 2026-12-20 a scanner created an account per probe on linkedgrow.ai
 * with addresses like aff.probe@example.com.
 */
const RESERVED_TEST_DOMAINS = ["example.com", "example.net", "example.org"];
const RESERVED_TEST_TLDS = [".example", ".test", ".invalid", ".localhost"];

export function isReservedTestEmail(email: string): boolean {
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase().trim();
  return (
    RESERVED_TEST_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`)) ||
    RESERVED_TEST_TLDS.some((tld) => domain.endsWith(tld))
  );
}
