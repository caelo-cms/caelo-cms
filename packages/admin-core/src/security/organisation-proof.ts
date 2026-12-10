// SPDX-License-Identifier: MPL-2.0

/**
 * The install's Google organisation domain, proved from a verified IAP
 * sign-in (#914 follow-up; PR #1979 security review, F1 and F2).
 *
 * The identity gate (identity-gate.ts) needs the organisation's domain to
 * tell whether a new user could get past IAP while IAP signs in with its
 * Google-managed client, which admits only the project organisation's
 * accounts. The provisioner records it (`CAELO_GOOGLE_ORG_DOMAIN`) only when
 * the account running it may read the organisation, which the install's own
 * accounts never may. This module proves it instead from the person in
 * front of the admin, and only when that proof holds:
 *
 *   1. The admin is behind Google IAP (`gcp`, `gcp-firebase`).
 *   2. The request carries IAP's signed assertion and it verifies
 *      (iap-assertion.ts): the asserted email is who IAP let in, not
 *      anything typed. The typed address must be that email (a mismatch
 *      is refused, so the first Owner's record is the IAP identity).
 *   3. IAP signs in with its Google-managed client right now: the client a
 *      signed-out browser is sent to Google with belongs to another project
 *      than the install's. A client of the install's own project, whether
 *      Caelo's Google sign-in client or one set by hand in the IAP settings
 *      (the #1827 workaround), may admit accounts outside the organisation,
 *      so it proves nothing (F2).
 *   4. The asserted email's domain is no consumer domain (gmail.com and
 *      the like are never a Google organisation's domain).
 *
 * Anything short of that proves nothing and records nothing; it never
 * blocks setup, and the gate then refuses new users with its in-product
 * next step (Settings → Google sign-in). No fallback to a typed address.
 */

import { signInClientOf } from "./google-sign-in/setup.js";
import { IAP_ASSERTION_HEADER, type IapVerificationResult, iapVerifier } from "./iap-assertion.js";
import { emailDomain, GOOGLE_IAP_PROVIDERS, isConsumerEmailDomain } from "./identity-gate.js";

/**
 * The project number in IAP's audience (`/projects/<number>/…`, the value
 * of `CAELO_IAP_AUDIENCE`), or null when it names none.
 */
export function projectNumberOfAudience(audience: string | undefined): string | null {
  const match = /^\/projects\/(\d+)\//.exec((audience ?? "").trim());
  return match ? (match[1] as string) : null;
}

/** What a sign-in proves about the organisation. */
export type OrganisationProof =
  | {
      readonly kind: "proven";
      /** The organisation's domain: the asserted account's email domain. */
      readonly domain: string;
      /** The IAP-asserted account, lower case. */
      readonly assertedEmail: string;
    }
  /** Nothing proven; nothing is recorded, and nothing is refused for it. */
  | { readonly kind: "unproven"; readonly reason: string }
  /** The typed address is not the account IAP let in: refuse, naming it. */
  | { readonly kind: "mismatch"; readonly assertedEmail: string; readonly message: string };

/** What {@link proveOrganisation} reads. Tests pass fakes. */
export interface OrganisationProofDeps {
  /** `CAELO_PROVIDER`. */
  readonly provider: string | undefined;
  /** The request's `x-goog-iap-jwt-assertion`, or null. */
  readonly assertion: string | null;
  /** iap-assertion.ts `iapVerifier()`. */
  readonly verify: (assertion: string | null) => Promise<IapVerificationResult>;
  /** The install's project number (from `CAELO_IAP_AUDIENCE`), or null. */
  readonly projectNumber: string | null;
  /** google-sign-in/setup.ts `signInClientOf` against the admin's own URL. */
  readonly signInClient: () => Promise<
    | { readonly ok: true; readonly clientId: string }
    | { readonly ok: false; readonly error: string }
  >;
}

/**
 * Prove the organisation's domain from the sign-in of `typedEmail`'s owner
 * (see the module comment for the rules, in order).
 *
 * @param typedEmail the address the person gave (setup) or holds (an Owner's
 *   Caelo user): it must be the IAP-asserted account
 */
export async function proveOrganisation(
  typedEmail: string,
  deps: OrganisationProofDeps,
): Promise<OrganisationProof> {
  if (!GOOGLE_IAP_PROVIDERS.has((deps.provider ?? "").trim())) {
    return { kind: "unproven", reason: "the admin is not behind Google IAP" };
  }
  const verified = await deps.verify(deps.assertion);
  if (!verified.ok) {
    return {
      kind: "unproven",
      reason: `IAP's sign-in could not be verified (${verified.error.kind}: ${verified.error.message})`,
    };
  }
  const assertedEmail = verified.identity.email.trim().toLowerCase();
  if (typedEmail.trim().toLowerCase() !== assertedEmail) {
    return {
      kind: "mismatch",
      assertedEmail,
      message: `You are signed in to Google as ${assertedEmail}, but the address given is ${typedEmail.trim()}. The Owner's address must be the Google account you signed in with: use ${assertedEmail}, or sign in to Google with the other account and open this page again.`,
    };
  }
  const client = await deps.signInClient();
  if (!client.ok) {
    return {
      kind: "unproven",
      reason: `could not tell which sign-in IAP uses (${client.error})`,
    };
  }
  if (!deps.projectNumber) {
    return { kind: "unproven", reason: "the install's project number is unknown" };
  }
  if (client.clientId.startsWith(`${deps.projectNumber}-`)) {
    return {
      kind: "unproven",
      reason: `IAP signs in with an OAuth client of this project (${client.clientId}), not its Google-managed one, so this sign-in may come from outside the organisation`,
    };
  }
  const domain = emailDomain(assertedEmail);
  if (!domain || isConsumerEmailDomain(domain)) {
    return {
      kind: "unproven",
      reason: `${domain || assertedEmail} is a public mail service, never an organisation's domain`,
    };
  }
  return { kind: "proven", domain, assertedEmail };
}

/**
 * {@link proveOrganisation} for an admin request, wired to this process:
 * `CAELO_PROVIDER`, IAP's assertion header verified against
 * `CAELO_IAP_AUDIENCE`, and the client IAP sends a signed-out browser to
 * Google with at `CAELO_ADMIN_URL`.
 */
export function proveOrganisationFromRequest(
  request: Request,
  typedEmail: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<OrganisationProof> {
  const adminUrl = (env.CAELO_ADMIN_URL ?? "").trim();
  return proveOrganisation(typedEmail, {
    provider: env.CAELO_PROVIDER,
    assertion: request.headers.get(IAP_ASSERTION_HEADER),
    verify: (assertion) => iapVerifier()(assertion),
    projectNumber: projectNumberOfAudience(env.CAELO_IAP_AUDIENCE),
    signInClient: async () =>
      adminUrl
        ? signInClientOf({ fetch }, adminUrl)
        : { ok: false, error: "CAELO_ADMIN_URL is not set" },
  });
}
