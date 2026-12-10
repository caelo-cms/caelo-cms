// SPDX-License-Identifier: MPL-2.0

/**
 * The install's Google organisation domain, proved from a verified IAP
 * sign-in (#914 follow-up; security reviews of PR #1979: F1, F2, S1).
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
 *   3. IAP signs in with its Google-managed client right now, identified
 *      positively: the `client_id` a signed-out browser is sent to Google
 *      with is one of {@link GOOGLE_MANAGED_IAP_CLIENT_IDS}. Every other
 *      client proves nothing: Caelo's Google sign-in client, one set by
 *      hand (#1827, in this project or an agency's), or one inherited from
 *      the organisation's or a folder's IAP settings, which the sync job
 *      never clears. Any of them may admit accounts outside the
 *      organisation (F2, S1).
 *   4. The asserted email's domain can be an organisation's: no public mail
 *      service (gmail.com and the like) and no service account
 *      (`*.gserviceaccount.com`).
 *
 * Anything short of that proves nothing and records nothing; it never
 * blocks setup, and the gate then refuses new users with its in-product
 * next step (Settings → Google sign-in). No fallback to a typed address.
 */

import { signInClientOf } from "./google-sign-in/setup.js";
import { IAP_ASSERTION_HEADER, type IapVerificationResult, iapVerifier } from "./iap-assertion.js";
import {
  emailDomain,
  GOOGLE_IAP_PROVIDERS,
  isNonOrganisationEmailDomain,
} from "./identity-gate.js";

/**
 * The client IDs of IAP's Google-managed OAuth client: the only clients
 * whose sign-in proves the organisation (rule 3 above).
 *
 * Pinned only from a live, read-only probe (`signInClientOf` against an
 * IAP-protected service) of an install verified to have no custom OAuth
 * client at any level: service, project, folder and organisation
 * (`gcloud iap settings get` at each). Google does not document the
 * managed client's ID, and an inherited organisation or folder client
 * looks the same from the browser, so an unverified ID never goes here.
 *
 * Empty until such a probe is recorded: then no sign-in proves the
 * organisation, nothing is recorded, and the gate keeps refusing with its
 * in-product next step. `369001918367-t5qrah…` (seen on caelo-cms.com and
 * quolity-caelo-website, and in recorded-google-oauth.json) is NOT pinned:
 * both projects sit in an organisation whose IAP settings could not be
 * read, so it may be that organisation's custom client.
 */
export const GOOGLE_MANAGED_IAP_CLIENT_IDS: ReadonlySet<string> = new Set<string>();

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
  /** google-sign-in/setup.ts `signInClientOf` against the admin's own URL. */
  readonly signInClient: () => Promise<
    | { readonly ok: true; readonly clientId: string }
    | { readonly ok: false; readonly error: string }
  >;
  /** {@link GOOGLE_MANAGED_IAP_CLIENT_IDS}; tests pass their own. */
  readonly managedClientIds?: ReadonlySet<string>;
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
  const managed = deps.managedClientIds ?? GOOGLE_MANAGED_IAP_CLIENT_IDS;
  if (!managed.has(client.clientId)) {
    return {
      kind: "unproven",
      reason: `IAP signs in with ${client.clientId}, which is not known to be its Google-managed client (a custom client, set here, by hand or by the organisation, may admit accounts outside the organisation)`,
    };
  }
  const domain = emailDomain(assertedEmail);
  if (!domain || isNonOrganisationEmailDomain(domain)) {
    return {
      kind: "unproven",
      reason: `${domain || assertedEmail} is a public mail service or a service account domain, never an organisation's`,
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
    signInClient: async () =>
      adminUrl
        ? signInClientOf({ fetch }, adminUrl)
        : { ok: false, error: "CAELO_ADMIN_URL is not set" },
  });
}
