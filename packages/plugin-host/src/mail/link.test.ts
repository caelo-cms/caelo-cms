// SPDX-License-Identifier: MPL-2.0

/** Epic #1893 part C — signed links of declared mails. */

import { describe, expect, it } from "bun:test";
import {
  isMailLinkTarget,
  mailLinkUrl,
  refuseUnsignedMailLink,
  signMailLinkToken,
  verifyMailLinkToken,
} from "./link.js";

const key = "ab".repeat(32);
const scope = { slug: "newsletter", operation: "confirm", environment: "live" } as const;
const token = "t0k3n_abcdefghijklmnop";

describe("mail link tokens", () => {
  it("verifies its own signature and hands back the bare token", () => {
    const signed = signMailLinkToken(key, scope, token);
    expect(verifyMailLinkToken(key, scope, signed)).toBe(token);
  });

  it("binds the token to the plugin, the operation and the environment", () => {
    const signed = signMailLinkToken(key, scope, token);
    expect(verifyMailLinkToken(key, { ...scope, environment: "staging" }, signed)).toBeNull();
    expect(verifyMailLinkToken(key, { ...scope, operation: "unsubscribe" }, signed)).toBeNull();
    expect(verifyMailLinkToken(key, { ...scope, slug: "forms" }, signed)).toBeNull();
    expect(verifyMailLinkToken("cd".repeat(32), scope, signed)).toBeNull();
    expect(verifyMailLinkToken(key, scope, token)).toBeNull();
    expect(verifyMailLinkToken(key, scope, 42)).toBeNull();
  });

  it("refuses a missing key and a malformed token loudly", () => {
    expect(() => signMailLinkToken(null, scope, token)).toThrow(/signing key/);
    expect(() => signMailLinkToken(key, scope, "short")).toThrow(/16–128/);
  });

  it("builds the confirmation page link", () => {
    const url = mailLinkUrl("https://acme.example", key, scope, token);
    expect(url).toStartWith(
      "https://acme.example/api/_caelo/mail-link/newsletter/confirm?token=t0k3n_",
    );
  });
});

describe("refuseUnsignedMailLink", () => {
  const plugin = {
    slug: "newsletter",
    definition: { mails: { welcome: { link: "confirm" }, other: {} } },
  };
  const infra = (environment: "live" | "staging") =>
    ({ mailLinks: async () => ({ origin: null, key, environment }) }) as never;

  it("passes operations no mail links to", async () => {
    expect(isMailLinkTarget(plugin.definition.mails, "subscribe")).toBe(false);
    const r = await refuseUnsignedMailLink(plugin, infra("live"), "subscribe", { token: "x" });
    expect(r).toEqual({ ok: true, args: { token: "x" } });
  });

  it("swaps a signed token for the bare one, and refuses anything else", async () => {
    const signed = signMailLinkToken(key, scope, token);
    expect(
      await refuseUnsignedMailLink(plugin, infra("live"), "confirm", { token: signed }),
    ).toEqual({
      ok: true,
      args: { token },
    });
    const staging = await refuseUnsignedMailLink(plugin, infra("staging"), "confirm", {
      token: signed,
    });
    expect(staging.ok).toBe(false);
    const bare = await refuseUnsignedMailLink(plugin, infra("live"), "confirm", { token });
    expect(bare).toMatchObject({ ok: false, error: { kind: "Rejected" } });
    const noInfra = await refuseUnsignedMailLink(plugin, null, "confirm", { token: signed });
    expect(noInfra).toMatchObject({ ok: false, error: { kind: "OperationFailed" } });
  });
});
