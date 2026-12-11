// SPDX-License-Identifier: MPL-2.0

/**
 * The organisation domain proved from a verified IAP sign-in
 * (organisation-proof.ts; security reviews F1, F2, S1): only the
 * IAP-asserted account counts, never a typed address; only while IAP signs
 * in with a client positively known to be its Google-managed one; never a
 * consumer or service-account domain. Anything less proves nothing and
 * blocks nothing, except a typed address that is not the asserted account.
 */

import { describe, expect, it } from "bun:test";
import type { IapVerificationResult } from "./iap-assertion.js";
import { identityGateFromEnv } from "./identity-gate.js";
import { GOOGLE_MANAGED_IAP_CLIENT_IDS } from "./managed-iap-clients.js";
import { type OrganisationProofDeps, proveOrganisation } from "./organisation-proof.js";

/**
 * A stand-in for a managed client ID: the real ones are pinned only from a
 * verified probe (GOOGLE_MANAGED_IAP_CLIENT_IDS), so the tests inject theirs.
 */
const MANAGED = "100000000001-managedstandin.apps.googleusercontent.com";
/**
 * The client seen on caelo-cms.com and in recorded-google-oauth.json: in an
 * organisation whose IAP settings could not be read, so possibly that
 * organisation's custom client (S1). Never treated as managed.
 */
const RECORDED_CUSTOM = "369001918367-t5qrahnqdaasaifvk6akpqkpjk9vli58.apps.googleusercontent.com";
/** A client of the install's own project: Caelo's, or one set by hand (#1827). */
const OWN_CLIENT = "339183006615-abc123.apps.googleusercontent.com";
/** A client set by hand from an agency's project (#1827 workaround). */
const AGENCY_CLIENT = "555555555555-agency.apps.googleusercontent.com";

const asserted = (email: string): IapVerificationResult => ({
  ok: true,
  identity: { email, subject: "accounts.google.com:1" },
});

function deps(over: Partial<OrganisationProofDeps> = {}): OrganisationProofDeps {
  return {
    provider: "gcp-firebase",
    assertion: "signed.jwt.value",
    verify: async () => asserted("alice@corp.com"),
    signInClient: async () => ({ ok: true, clientId: MANAGED }),
    managedClientIds: new Set([MANAGED]),
    ...over,
  };
}

describe("proveOrganisation", () => {
  it("proves the asserted account's domain while IAP signs in with its managed client", async () => {
    expect(await proveOrganisation("Alice@Corp.com", deps())).toEqual({
      kind: "proven",
      domain: "corp.com",
      assertedEmail: "alice@corp.com",
    });
  });

  it("F1: a typed address that is not the asserted account is refused, never recorded", async () => {
    // alice@corp.com passed IAP and typed alice@gmail.com: before, the gate
    // took gmail.com as the organisation.
    const r = await proveOrganisation("alice@gmail.com", deps());
    expect(r.kind).toBe("mismatch");
    if (r.kind !== "mismatch") return;
    expect(r.assertedEmail).toBe("alice@corp.com");
    expect(r.message).toContain("signed in to Google as alice@corp.com");
  });

  it("F2/S1: only a client known to be Google-managed proves it; every other client proves nothing", async () => {
    // This project's (Caelo's or by hand), an agency project's (#1827), or
    // one the organisation's IAP settings hand down: all look alike from the
    // browser, and any of them may admit accounts outside the organisation.
    for (const clientId of [OWN_CLIENT, AGENCY_CLIENT, RECORDED_CUSTOM]) {
      const r = await proveOrganisation(
        "alice@corp.com",
        deps({ signInClient: async () => ({ ok: true, clientId }) }),
      );
      expect(r.kind).toBe("unproven");
      if (r.kind === "unproven") expect(r.reason).toContain("not known to be its Google-managed");
    }
  });

  it("S1: nothing is pinned without a verified probe, and the recorded custom client never is", async () => {
    expect(GOOGLE_MANAGED_IAP_CLIENT_IDS.has(RECORDED_CUSTOM)).toBe(false);
    const r = await proveOrganisation(
      "alice@corp.com",
      deps({
        signInClient: async () => ({ ok: true, clientId: RECORDED_CUSTOM }),
        managedClientIds: undefined,
      }),
    );
    expect(r.kind).toBe("unproven");
  });

  it("(b) a consumer or service-account domain proves no organisation", async () => {
    for (const email of [
      "bob@gmail.com",
      "bob@googlemail.com",
      "bob@outlook.com",
      "bob@mail.com",
      "bob@yandex.com",
      "robot@acme-project.iam.gserviceaccount.com",
      "123@cloudservices.gserviceaccount.com",
    ]) {
      const r = await proveOrganisation(email, deps({ verify: async () => asserted(email) }));
      expect(r.kind).toBe("unproven");
    }
  });

  it("proves nothing (and blocks nothing) without a verifiable sign-in or a known client", async () => {
    const cases: Partial<OrganisationProofDeps>[] = [
      { provider: "self-hosted" },
      { provider: undefined },
      {
        verify: async () => ({
          ok: false,
          error: { kind: "not_configured", message: "CAELO_IAP_AUDIENCE is unset" },
        }),
      },
      { verify: async () => ({ ok: false, error: { kind: "missing", message: "no header" } }) },
      {
        verify: async () => ({
          ok: false,
          error: { kind: "invalid", message: "bad", detail: "signature" },
        }),
      },
      { signInClient: async () => ({ ok: false, error: "HTTP 200 without a redirect" }) },
    ];
    for (const over of cases) {
      expect((await proveOrganisation("alice@corp.com", deps(over))).kind).toBe("unproven");
    }
  });

  it("never asks which client IAP uses before the sign-in verified and matched", async () => {
    let asked = 0;
    const signInClient = async () => {
      asked += 1;
      return { ok: true as const, clientId: MANAGED };
    };
    await proveOrganisation("alice@gmail.com", deps({ signInClient }));
    await proveOrganisation(
      "alice@corp.com",
      deps({
        signInClient,
        verify: async () => ({ ok: false, error: { kind: "missing", message: "none" } }),
      }),
    );
    expect(asked).toBe(0);
  });
});

describe("as merged: no managed client pinned yet", () => {
  // The maintainer's decision: #1982 ships with GOOGLE_MANAGED_IAP_CLIENT_IDS
  // empty. On an install whose provisioner recorded no organisation, a full
  // sign-in (verified assertion, matching address, the client caelo-cms.com
  // shows) records nothing, and the gate refuses new users with
  // `organisation-unknown`, the same verdict as main before this change.
  it("records nothing, and rule 4 refuses with organisation-unknown", async () => {
    expect(GOOGLE_MANAGED_IAP_CLIENT_IDS.size).toBe(0);
    const proof = await proveOrganisation(
      "alice@corp.com",
      deps({
        signInClient: async () => ({ ok: true, clientId: RECORDED_CUSTOM }),
        managedClientIds: undefined,
      }),
    );
    expect(proof.kind).toBe("unproven");
    const gate = identityGateFromEnv({ CAELO_PROVIDER: "gcp-firebase" });
    for (const email of ["alice@corp.com", "bob@gmail.com"]) {
      expect(
        gate.check(email, { signInClientConfigured: false, provenDomain: null }),
      ).toMatchObject({ ok: false, code: "organisation-unknown" });
    }
  });
});
