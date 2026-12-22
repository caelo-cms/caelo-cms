// SPDX-License-Identifier: MPL-2.0

/**
 * Domains of widely used public mail services. Defense in depth behind the
 * organisation proof, not its basis: the proof records a domain only from
 * an account IAP's Google-managed client let in, which admits only the
 * project organisation's accounts (organisation-proof.ts), so a public
 * provider's address cannot reach it in the first place. The list cannot
 * name every provider; it names Google's own consumer domains and the
 * large public ones, so a misconfiguration there never turns one into an
 * organisation.
 */
const CONSUMER_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "ymail.com",
  "rocketmail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "mail.com",
  "gmx.com",
  "gmx.de",
  "gmx.net",
  "web.de",
  "t-online.de",
  "yandex.com",
  "yandex.ru",
  "mail.ru",
  "zoho.com",
  "proton.me",
  "protonmail.com",
  "tutanota.com",
  "fastmail.com",
  "hey.com",
  "qq.com",
  "163.com",
  "126.com",
  "naver.com",
]);

/**
 * Whether `domain` can never be a Google organisation's: a public mail
 * service, or Google's service-account domain (`*.gserviceaccount.com`).
 */
export function isNonOrganisationEmailDomain(domain: string): boolean {
  const d = domain.trim().toLowerCase();
  return (
    CONSUMER_EMAIL_DOMAINS.has(d) ||
    d === "gserviceaccount.com" ||
    d.endsWith(".gserviceaccount.com")
  );
}
