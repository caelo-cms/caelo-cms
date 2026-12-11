// SPDX-License-Identifier: MPL-2.0

/**
 * While no Google-managed IAP client ID is pinned (#1983), nothing offers
 * or mentions the organisation proof: no Settings button, and the gate's
 * next step is main's "set up Google sign-in". Pinning one switches both on
 * (security review of #1982: the AI's next step has to work).
 */

import { describe, expect, it } from "bun:test";
import { identityGateFromEnv, identityGateMessage } from "./identity-gate.js";
import {
  GOOGLE_MANAGED_IAP_CLIENT_IDS,
  offerOrganisationConfirmation,
  organisationProofEnabled,
} from "./managed-iap-clients.js";

const PINNED = new Set(["100000000001-managedstandin.apps.googleusercontent.com"]);

describe("the organisation proof, switched by the pinned managed client IDs", () => {
  it("is off as merged: nothing is pinned", () => {
    expect(GOOGLE_MANAGED_IAP_CLIENT_IDS.size).toBe(0);
    expect(organisationProofEnabled()).toBe(false);
    expect(organisationProofEnabled(PINNED)).toBe(true);
  });

  it("hides the Settings button while off, whatever the organisation", () => {
    for (const input of [
      { signInClientConfigured: false, organisation: "unknown" as const, proven: false },
      { signInClientConfigured: false, organisation: ["acme.com"], proven: true },
    ]) {
      expect(offerOrganisationConfirmation(input)).toBe(false);
      expect(offerOrganisationConfirmation(input, PINNED)).toBe(true);
    }
  });

  it("never offers it with a sign-in client set up, or for the provisioner's own record", () => {
    expect(
      offerOrganisationConfirmation(
        { signInClientConfigured: true, organisation: "unknown", proven: false },
        PINNED,
      ),
    ).toBe(false);
    expect(
      offerOrganisationConfirmation(
        { signInClientConfigured: false, organisation: ["acme.com"], proven: false },
        PINNED,
      ),
    ).toBe(false);
    expect(
      offerOrganisationConfirmation(
        { signInClientConfigured: false, organisation: "none", proven: false },
        PINNED,
      ),
    ).toBe(false);
  });

  it("points the gate's organisation-unknown refusal at Google sign-in while off", () => {
    const v = identityGateFromEnv({ CAELO_PROVIDER: "gcp-firebase" }).check("anna@acme.com", {
      signInClientConfigured: false,
      provenDomain: null,
    });
    expect(v).toMatchObject({ ok: false, code: "organisation-unknown" });
    if (v.ok) throw new Error("expected a refusal");
    expect(v.nextStep).toStartWith("Set up Google sign-in first: Settings → Google sign-in");
    expect(identityGateMessage(v)).not.toContain("confirms the organisation");
  });
});
