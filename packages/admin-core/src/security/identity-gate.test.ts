// SPDX-License-Identifier: MPL-2.0

/**
 * #914 — "can this email pass the install's identity gate?" per provider.
 */

import { afterEach, describe, expect, it } from "bun:test";
import {
  currentIdentityGate,
  emailDomain,
  emailsNeedingSignInClient,
  identityGateFromEnv,
  identityGateMessage,
  parseOrganisationDomains,
  provenOrganisationDomain,
  setIdentityGateEnvForTests,
} from "./identity-gate.js";

const NO_CLIENT = { signInClientConfigured: false, provenDomain: null };
const CLIENT = { signInClientConfigured: true, provenDomain: null };

afterEach(() => setIdentityGateEnvForTests(null));

describe("identityGateFromEnv", () => {
  it("lets every email through where Caelo does not manage the gate", () => {
    for (const provider of [undefined, "self-hosted", "aws", "azure"]) {
      const gate = identityGateFromEnv({ CAELO_PROVIDER: provider });
      expect(gate.kind).toBe("none");
      expect(gate.check("someone@gmail.com", NO_CLIENT)).toEqual({ ok: true });
    }
  });

  it("on Google IAP admits the organisation's accounts without a sign-in client", () => {
    const gate = identityGateFromEnv({
      CAELO_PROVIDER: "gcp",
      CAELO_GOOGLE_ORG_DOMAIN: "acme.com",
    });
    expect(gate.kind).toBe("google-iap");
    expect(gate.check("Anna@ACME.com", NO_CLIENT)).toEqual({ ok: true });
  });

  it("refuses an outside account without a sign-in client, naming the next step", () => {
    const gate = identityGateFromEnv({
      CAELO_PROVIDER: "gcp-firebase",
      CAELO_GOOGLE_ORG_DOMAIN: "acme.com",
    });
    const v = gate.check("katja@gmail.com", NO_CLIENT);
    expect(v).toMatchObject({ ok: false, code: "outside-organisation" });
    if (v.ok) throw new Error("expected a refusal");
    expect(v.reason).toContain("acme.com");
    expect(v.reason).toContain("You don't have access");
    expect(v.nextStep).toContain("/settings/google-sign-in");
    expect(identityGateMessage(v)).toContain("Next step: Set up Google sign-in first");
  });

  it("admits any account once the sign-in client is configured", () => {
    const gate = identityGateFromEnv({
      CAELO_PROVIDER: "gcp",
      CAELO_GOOGLE_ORG_DOMAIN: "acme.com",
    });
    expect(gate.check("katja@gmail.com", CLIENT)).toEqual({ ok: true });
  });

  it("refuses loudly when the organisation is unknown and there is no Owner, or absent", () => {
    const unknown = identityGateFromEnv({ CAELO_PROVIDER: "gcp" });
    const v = unknown.check("anna@acme.com", NO_CLIENT);
    expect(v).toMatchObject({ ok: false, code: "organisation-unknown" });
    // The next step is one the Owner takes in the product: never an
    // organisation-level role or a terminal command.
    if (v.ok) throw new Error("expected a refusal");
    expect(identityGateMessage(v)).not.toMatch(/Organization Viewer|cms-provision|upgrade/);
    expect(v.nextStep).toContain("/settings/google-sign-in");
    const none = identityGateFromEnv({ CAELO_PROVIDER: "gcp", CAELO_GOOGLE_ORG_DOMAIN: "none" });
    expect(none.check("anna@acme.com", NO_CLIENT)).toMatchObject({
      ok: false,
      code: "no-organisation",
    });
    expect(unknown.check("anna@acme.com", CLIENT)).toEqual({ ok: true });
  });
});

describe("an install whose provisioner recorded no organisation (v0.12.29, #1979 review)", () => {
  // The in-cloud jobs cannot read the organisation (that takes an
  // organisation-level role, which Caelo never grants itself). The gate
  // then goes by the domain a verified IAP sign-in proved
  // (google_organisation_record, organisation-proof.ts), never by a typed
  // address or a user row.
  const unknown = identityGateFromEnv({ CAELO_PROVIDER: "gcp-firebase" });
  const PROVEN = { signInClientConfigured: false, provenDomain: "acme.com" };

  it("admits the proven domain without a sign-in client", () => {
    expect(unknown.check("anna@acme.com", PROVEN)).toEqual({ ok: true });
    expect(unknown.check("Bo@ACME.COM", PROVEN)).toEqual({ ok: true });
  });

  it("refuses another domain, naming the proven domain and the in-product step", () => {
    const v = unknown.check("katja@gmail.com", PROVEN);
    expect(v).toMatchObject({ ok: false, code: "outside-organisation" });
    if (v.ok) throw new Error("expected a refusal");
    expect(v.reason).toContain("acme.com, this project's Google organisation domain");
    expect(identityGateMessage(v)).toContain("Next step: Set up Google sign-in first");
    expect(identityGateMessage(v)).not.toMatch(/Organization Viewer|cms-provision/);
  });

  it("(b) never goes by a consumer or service-account domain, even if one were recorded", () => {
    for (const provenDomain of ["gmail.com", "googlemail.com", "proj.iam.gserviceaccount.com"]) {
      const v = unknown.check("bob@gmail.com", { signInClientConfigured: false, provenDomain });
      expect(v).toMatchObject({ ok: false, code: "organisation-unknown" });
    }
    expect(provenOrganisationDomain("unknown", "gmail.com")).toBeNull();
  });

  it("goes by the provisioner's record when there is one, not the proof", () => {
    const recorded = identityGateFromEnv({
      CAELO_PROVIDER: "gcp",
      CAELO_GOOGLE_ORG_DOMAIN: "acme.de",
    });
    expect(recorded.check("anna@acme.com", PROVEN)).toMatchObject({ ok: false });
    expect(recorded.check("anna@acme.de", PROVEN)).toEqual({ ok: true });
    expect(provenOrganisationDomain(["acme.de"], "acme.com")).toBeNull();
    expect(provenOrganisationDomain("none", "acme.com")).toBeNull();
    expect(provenOrganisationDomain("unknown", "Acme.com")).toBe("acme.com");
    expect(provenOrganisationDomain("unknown", null)).toBeNull();
  });

  it("without a proof, refuses with main's step while the proof is off (managed-iap-clients.ts)", () => {
    const v = unknown.check("anna@acme.com", NO_CLIENT);
    expect(v).toMatchObject({ ok: false, code: "organisation-unknown" });
    if (v.ok) throw new Error("expected a refusal");
    expect(v.nextStep).toContain("Set up Google sign-in first");
    expect(v.nextStep).toContain("/settings/google-sign-in");
    expect(v.nextStep).not.toContain("confirms the organisation");
  });

  it("lists who needs the client from the proven domain, with or without a client", () => {
    const emails = ["anna@acme.com", "katja@gmail.com"];
    expect(emailsNeedingSignInClient(unknown, emails, "acme.com")).toEqual(["katja@gmail.com"]);
    expect(emailsNeedingSignInClient(unknown, emails, null)).toEqual(emails);
  });
});

describe("helpers", () => {
  it("parses the organisation env", () => {
    expect(parseOrganisationDomains(undefined)).toBe("unknown");
    expect(parseOrganisationDomains(" ")).toBe("unknown");
    expect(parseOrganisationDomains("NONE")).toBe("none");
    expect(parseOrganisationDomains("Acme.com, acme.de")).toEqual(["acme.com", "acme.de"]);
    expect(emailDomain("a@B.com")).toBe("b.com");
    expect(emailDomain("nope")).toBe("");
  });

  it("lists who needs the sign-in client", () => {
    const gate = identityGateFromEnv({
      CAELO_PROVIDER: "gcp",
      CAELO_GOOGLE_ORG_DOMAIN: "acme.com",
    });
    expect(
      emailsNeedingSignInClient(gate, ["anna@acme.com", "katja@gmail.com", "bo@other.org"], null),
    ).toEqual(["katja@gmail.com", "bo@other.org"]);
  });

  it("reads the test override, then process env again", () => {
    setIdentityGateEnvForTests({ CAELO_PROVIDER: "gcp", CAELO_GOOGLE_ORG_DOMAIN: "acme.com" });
    expect(currentIdentityGate().kind).toBe("google-iap");
    setIdentityGateEnvForTests({ CAELO_PROVIDER: "aws" });
    expect(currentIdentityGate().kind).toBe("none");
  });
});
