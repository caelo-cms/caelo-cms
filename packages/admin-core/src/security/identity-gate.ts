// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #914 — "can this email pass the install's identity gate?", asked
 * before a user is created (CLAUDE.md §2: no silent failures).
 *
 * Every cloud adapter puts the admin behind the provider's identity proxy
 * first (CLAUDE.md §11.B Tier 2); Caelo's own login is the second gate. A
 * user Caelo creates but the proxy will never let through is a silent
 * failure: they get a password and then "You don't have access". So user
 * creation asks the gate first, per provider:
 *
 *   - `gcp` / `gcp-firebase` (Google IAP): IAP's default, Google-managed
 *     OAuth client admits only accounts of the project's own Google
 *     organisation. An address outside it can pass only once the Owner has
 *     set up the install's Google sign-in client (Settings → Google
 *     sign-in), which IAP then signs people in with. The organisation's
 *     domain is the provisioner's record (`CAELO_GOOGLE_ORG_DOMAIN`, see
 *     packages/provisioning remote-mcp.ts) when the account that ran it
 *     could read the organisation. Reading it takes an organisation-level
 *     role, which Caelo never grants itself, so an install job or an
 *     update from Settings → Updates cannot. Without that record the gate
 *     goes by the domain a verified IAP sign-in proved
 *     (`google_organisation_record`, organisation-proof.ts): the Owner's
 *     IAP-asserted account at /setup, or an Owner confirming it under
 *     Settings → Google sign-in, while IAP signed in with its
 *     Google-managed client. Never a typed address, never a consumer
 *     domain. The proof is about the organisation, not about any user row,
 *     so later client changes and address changes do not touch it.
 *   - every other provider: passes. Their gates (Caddy forward_auth,
 *     ALB + Cognito, Easy Auth + Entra ID) are allowlisted by group in the
 *     provider's IdP, which Caelo does not manage yet; they answer for
 *     themselves once it does.
 */

import { organisationProofEnabled } from "./managed-iap-clients.js";

/** Env var naming the project's Google organisation domain(s), or {@link NO_GOOGLE_ORGANISATION}. */
export const GOOGLE_ORG_DOMAIN_ENV = "CAELO_GOOGLE_ORG_DOMAIN";

/** {@link GOOGLE_ORG_DOMAIN_ENV} value for a project that is in no Google organisation. */
export const NO_GOOGLE_ORGANISATION = "none";

/** Where the Owner sets up the Google sign-in client. */
export const GOOGLE_SIGN_IN_SETTINGS_PATH = "/settings/google-sign-in";

/** Why an email cannot pass, as a structured, operator-facing answer. */
export type IdentityGateVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** `outside-organisation` | `no-organisation` | `organisation-unknown`. */
      readonly code: "outside-organisation" | "no-organisation" | "organisation-unknown";
      readonly reason: string;
      readonly nextStep: string;
    };

/** One provider's identity gate. */
export interface IdentityGate {
  /** `google-iap` on Google Cloud installs; `none` where Caelo does not manage the gate. */
  readonly kind: "google-iap" | "none";
  /** The organisation's domains the gate admits without a sign-in client (google-iap only). */
  readonly organisationDomains: readonly string[] | "none" | "unknown";
  /**
   * Whether `email` can pass, given whether the install's Google sign-in
   * client is set up and the organisation domain a verified sign-in proved
   * (used only when the provisioner recorded none).
   */
  check(email: string, ctx: IdentityGateContext): IdentityGateVerdict;
}

/** What {@link IdentityGate.check} weighs besides the email. */
export interface IdentityGateContext {
  readonly signInClientConfigured: boolean;
  /**
   * The domain in `google_organisation_record` (organisation-proof.ts), or
   * null when no verified sign-in proved one.
   */
  readonly provenDomain: string | null;
}

const PASS: IdentityGateVerdict = { ok: true };

const SET_UP_SIGN_IN = `Set up Google sign-in first: Settings → Google sign-in (${GOOGLE_SIGN_IN_SETTINGS_PATH}). With it, any Google account (Gmail or another company's Workspace) that is a user here can sign in. Then create the user again.`;

/**
 * The next step for `organisation-unknown` once the organisation proof is
 * on (managed-iap-clients.ts): confirm it, or set up Google sign-in. While
 * it is off the step is {@link SET_UP_SIGN_IN}, as on main: a step that
 * cannot work is never offered (to the Owner or, through tool errors, the AI).
 */
const SET_UP_SIGN_IN_OR_CONFIRM = `An Owner opens Settings → Google sign-in (${GOOGLE_SIGN_IN_SETTINGS_PATH}) and confirms the organisation from their own Google sign-in, which admits the organisation's accounts; or sets up Google sign-in there, which admits any Google account that is a user here. Then create the user again.`;

/** Lower-cased domain part of an email address ('' when there is none). */
export function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at < 0
    ? ""
    : email
        .slice(at + 1)
        .trim()
        .toLowerCase();
}

/** Parse {@link GOOGLE_ORG_DOMAIN_ENV}: a comma-separated domain list, `none`, or unset. */
export function parseOrganisationDomains(
  raw: string | undefined,
): readonly string[] | "none" | "unknown" {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return "unknown";
  if (value === NO_GOOGLE_ORGANISATION) return "none";
  return value
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
}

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

/**
 * The proven domain the gate goes by: only when the provisioner recorded
 * no organisation (`unknown`), and never a domain that cannot be an
 * organisation's (a record that names one counts as no proof).
 */
export function provenOrganisationDomain(
  organisationDomains: readonly string[] | "none" | "unknown",
  provenDomain: string | null,
): string | null {
  if (organisationDomains !== "unknown" || !provenDomain) return null;
  const domain = provenDomain.trim().toLowerCase();
  return domain && !isNonOrganisationEmailDomain(domain) ? domain : null;
}

/** The Google IAP gate for an organisation (or `none` / `unknown`). */
export function googleIapGate(
  organisationDomains: readonly string[] | "none" | "unknown",
): IdentityGate {
  return {
    kind: "google-iap",
    organisationDomains,
    check(email, { signInClientConfigured, provenDomain }) {
      if (signInClientConfigured) return PASS;
      if (organisationDomains === "unknown") {
        const domain = provenOrganisationDomain(organisationDomains, provenDomain);
        if (!domain) {
          return {
            ok: false,
            code: "organisation-unknown",
            reason: `Caelo cannot tell whether ${email} can pass Google IAP: it knows no domain of this project's Google organisation yet. IAP's built-in sign-in admits only that organisation's accounts.`,
            nextStep: organisationProofEnabled() ? SET_UP_SIGN_IN_OR_CONFIRM : SET_UP_SIGN_IN,
          };
        }
        if (emailDomain(email) === domain) return PASS;
        return {
          ok: false,
          code: "outside-organisation",
          reason: `${email} is outside ${domain}, this project's Google organisation domain as the Owner's Google sign-in proved it. Google IAP's built-in sign-in admits only that organisation's accounts, so this user would see "You don't have access".`,
          nextStep: SET_UP_SIGN_IN,
        };
      }
      if (organisationDomains === "none") {
        return {
          ok: false,
          code: "no-organisation",
          reason: `${email} cannot pass Google IAP yet: this Google Cloud project belongs to no organisation, and IAP's built-in sign-in admits no account there.`,
          nextStep: SET_UP_SIGN_IN,
        };
      }
      if (organisationDomains.includes(emailDomain(email))) return PASS;
      return {
        ok: false,
        code: "outside-organisation",
        reason: `${email} is outside this project's Google organisation (${organisationDomains.join(", ")}). Google IAP's built-in sign-in admits only that organisation's accounts, so this user would see "You don't have access".`,
        nextStep: SET_UP_SIGN_IN,
      };
    },
  };
}

/** Providers whose admin sits behind Google IAP. */
export const GOOGLE_IAP_PROVIDERS: ReadonlySet<string> = new Set(["gcp", "gcp-firebase"]);

/** A gate that Caelo does not manage: everyone passes this check. */
const UNMANAGED_GATE: IdentityGate = {
  kind: "none",
  organisationDomains: "unknown",
  check: () => PASS,
};

/** The env {@link identityGateFromEnv} reads. */
export interface IdentityGateEnv {
  readonly CAELO_PROVIDER?: string;
  readonly CAELO_GOOGLE_ORG_DOMAIN?: string;
}

/** The identity gate of the install described by `env`. */
export function identityGateFromEnv(env: IdentityGateEnv): IdentityGate {
  const provider = (env.CAELO_PROVIDER ?? "").trim();
  if (!GOOGLE_IAP_PROVIDERS.has(provider)) return UNMANAGED_GATE;
  return googleIapGate(parseOrganisationDomains(env.CAELO_GOOGLE_ORG_DOMAIN));
}

let envOverride: IdentityGateEnv | null = null;

/** Swap the env the gate is read from in tests (`null` restores process.env). */
export function setIdentityGateEnvForTests(env: IdentityGateEnv | null): void {
  envOverride = env;
}

/** This process's identity gate. */
export function currentIdentityGate(): IdentityGate {
  return identityGateFromEnv(
    envOverride ?? {
      CAELO_PROVIDER: process.env.CAELO_PROVIDER,
      CAELO_GOOGLE_ORG_DOMAIN: process.env[GOOGLE_ORG_DOMAIN_ENV],
    },
  );
}

/**
 * The emails among `emails` that pass `gate` only because the Google
 * sign-in client is set up — who cannot sign in without it (shown on the
 * setup page while it is missing, and in the warning before removing it).
 *
 * @param provenDomain the organisation domain a verified sign-in proved
 *   (`google_organisation_record`), or null
 */
export function emailsNeedingSignInClient(
  gate: IdentityGate,
  emails: readonly string[],
  provenDomain: string | null,
): string[] {
  return emails.filter(
    (email) => !gate.check(email, { signInClientConfigured: false, provenDomain }).ok,
  );
}

/** {@link IdentityGateVerdict} as one operator- and AI-facing sentence pair. */
export function identityGateMessage(verdict: Extract<IdentityGateVerdict, { ok: false }>): string {
  return `${verdict.reason} Next step: ${verdict.nextStep}`;
}
