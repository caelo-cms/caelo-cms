// SPDX-License-Identifier: MPL-2.0

/**
 * The client IDs of IAP's Google-managed OAuth client, and whether the
 * organisation proof is switched on (organisation-proof.ts, #1983).
 *
 * A separate module so the identity gate (identity-gate.ts) can ask whether
 * the proof is on without importing the proof, which imports the gate.
 */

/**
 * The client IDs of IAP's Google-managed OAuth client: the only clients
 * whose sign-in proves the organisation (organisation-proof.ts, rule 3).
 *
 * Pinned only from a live, read-only probe (`signInClientOf` against an
 * IAP-protected service) of an install verified to have no custom OAuth
 * client at any level: service, project, folder and organisation
 * (`gcloud iap settings get` at each). Google does not document the
 * managed client's ID, and an inherited organisation or folder client
 * looks the same from the browser, so an unverified ID never goes here.
 *
 * Empty until #1983 records such a probe. Then no sign-in proves the
 * organisation, and nothing offers or mentions the proof: the gate's next
 * step and Settings → Google sign-in stay main's ("set up Google sign-in").
 * Pinning the first ID switches all of it on ({@link organisationProofEnabled}).
 * `369001918367-t5qrah…` (seen on caelo-cms.com and quolity-caelo-website,
 * and in recorded-google-oauth.json) is NOT pinned: both projects sit in an
 * organisation whose IAP settings could not be read, so it may be that
 * organisation's custom client.
 */
export const GOOGLE_MANAGED_IAP_CLIENT_IDS: ReadonlySet<string> = new Set<string>();

/**
 * Whether an Owner's sign-in can prove the organisation at all: only once a
 * managed client ID is pinned. Every place that offers or mentions the proof
 * asks this, so the one-line pin in #1983 switches them on together.
 *
 * @param managed the pinned IDs (tests pass their own)
 */
export function organisationProofEnabled(
  managed: ReadonlySet<string> = GOOGLE_MANAGED_IAP_CLIENT_IDS,
): boolean {
  return managed.size > 0;
}

/**
 * Whether Settings → Google sign-in offers "Use my Google sign-in's
 * organisation": only while the proof is on, no sign-in client is set up
 * (then everyone is admitted anyway), and the organisation is either
 * unknown or one a proof recorded (which a fresh proof may correct). Never
 * a button that cannot work.
 *
 * @param managed the pinned IDs (tests pass their own)
 */
export function offerOrganisationConfirmation(
  input: {
    readonly signInClientConfigured: boolean;
    readonly organisation: readonly string[] | "none" | "unknown";
    readonly proven: boolean;
  },
  managed: ReadonlySet<string> = GOOGLE_MANAGED_IAP_CLIENT_IDS,
): boolean {
  return (
    organisationProofEnabled(managed) &&
    !input.signInClientConfigured &&
    (input.organisation === "unknown" || input.proven)
  );
}
