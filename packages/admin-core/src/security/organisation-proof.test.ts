// SPDX-License-Identifier: MPL-2.0

/**
 * The organisation domain proved from a verified IAP sign-in
 * (organisation-proof.ts; PR #1979 security review F1, F2): only the
 * IAP-asserted account counts, never a typed address; only while IAP signs
 * in with its Google-managed client; never a consumer domain. Anything less
 * proves nothing and blocks nothing, except a typed address that is not the
 * asserted account.
 */

import { describe, expect, it } from "bun:test";
import type { IapVerificationResult } from "./iap-assertion.js";
import {
  type OrganisationProofDeps,
  projectNumberOfAudience,
  proveOrganisation,
} from "./organisation-proof.js";

const PROJECT = "339183006615";
/** IAP's Google-managed client: another project's (Google's). */
const MANAGED = "369001918367-t5qrahnqdaasaifvk6akpqkpjk9vli58.apps.googleusercontent.com";
/** A client of the install's own project: Caelo's, or one set by hand (#1827). */
const OWN_CLIENT = `${PROJECT}-abc123.apps.googleusercontent.com`;

const asserted = (email: string): IapVerificationResult => ({
  ok: true,
  identity: { email, subject: "accounts.google.com:1" },
});

function deps(over: Partial<OrganisationProofDeps> = {}): OrganisationProofDeps {
  return {
    provider: "gcp-firebase",
    assertion: "signed.jwt.value",
    verify: async () => asserted("alice@corp.com"),
    projectNumber: PROJECT,
    signInClient: async () => ({ ok: true, clientId: MANAGED }),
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

  it("F2: a client of the install's own project (Caelo's or one set by hand) proves nothing", async () => {
    const r = await proveOrganisation(
      "alice@corp.com",
      deps({ signInClient: async () => ({ ok: true, clientId: OWN_CLIENT }) }),
    );
    expect(r.kind).toBe("unproven");
    if (r.kind === "unproven") expect(r.reason).toContain("not its Google-managed one");
  });

  it("(b) a consumer domain proves no organisation", async () => {
    for (const email of ["bob@gmail.com", "bob@googlemail.com", "bob@outlook.com"]) {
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
      { projectNumber: null },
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

describe("projectNumberOfAudience", () => {
  it("reads the project number from both providers' audiences", () => {
    expect(projectNumberOfAudience(`/projects/${PROJECT}/locations/europe-west1/services/a`)).toBe(
      PROJECT,
    );
    expect(projectNumberOfAudience(`/projects/${PROJECT}/global/backendServices/123`)).toBe(
      PROJECT,
    );
    expect(projectNumberOfAudience(undefined)).toBeNull();
    expect(projectNumberOfAudience("projects/1/x")).toBeNull();
  });
});
