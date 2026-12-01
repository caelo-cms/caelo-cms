// SPDX-License-Identifier: MPL-2.0

/**
 * #769 — `/forgot` only promises a mail when the transport can actually send
 * one. #1836 — SMTP delivers when its settings are complete; SES is not
 * implemented, and a stored config that cannot send says why on every send.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { buildEmailTransport, emailDeliveryProblem } from "./transport.js";

const SMTP = {
  host: "smtp.artfiles.de",
  port: 465,
  secure: true,
  auth: { user: "web@example.de", pass: "pw" },
};

describe("emailDeliveryProblem", () => {
  it("names why no mail can go out", () => {
    expect(emailDeliveryProblem({ transport: "none", fromAddress: "", config: {} })).toContain(
      "no email transport",
    );
    expect(emailDeliveryProblem({ transport: "ses", fromAddress: "a@b.c", config: {} })).toContain(
      "not implemented",
    );
    expect(
      emailDeliveryProblem({ transport: "resend", fromAddress: "a@b.c", config: {} }),
    ).toContain("no API key");
  });

  it("accepts a Resend transport with an API key", () => {
    expect(
      emailDeliveryProblem({
        transport: "resend",
        fromAddress: "a@b.c",
        config: { apiKey: "re_x" },
      }),
    ).toBeNull();
  });

  it("accepts complete SMTP settings and names what incomplete ones lack", () => {
    expect(
      emailDeliveryProblem({ transport: "smtp", fromAddress: "a@b.c", config: SMTP }),
    ).toBeNull();
    expect(
      emailDeliveryProblem({
        transport: "smtp",
        fromAddress: "a@b.c",
        config: { ...SMTP, auth: { user: "web@example.de" } },
      }),
    ).toContain("auth.pass");
    expect(emailDeliveryProblem({ transport: "smtp", fromAddress: "a@b.c", config: {} })).toContain(
      "SMTP settings are incomplete",
    );
  });
});

describe("buildEmailTransport", () => {
  it("builds no transport for none", () => {
    expect(buildEmailTransport({ transport: "none", fromAddress: "", config: {} })).toBeUndefined();
  });

  it("refuses every send of incomplete SMTP settings or SES with the step to take", async () => {
    const smtp = buildEmailTransport({
      transport: "smtp",
      fromAddress: "a@b.c",
      config: { ...SMTP, auth: { user: "web@example.de" } },
    });
    await expect(smtp?.send({ to: "r@b.c", subject: "s", html: "h" })).rejects.toThrow(
      /auth\.pass: the password is missing.*Settings → Email/,
    );
    const ses = buildEmailTransport({ transport: "ses", fromAddress: "a@b.c", config: {} });
    await expect(ses?.send({ to: "r@b.c", subject: "s", html: "h" })).rejects.toThrow(
      /SES's SMTP interface/,
    );
  });
});

describe("the Resend transport", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("passes a mail's headers on (#1432: List-Unsubscribe)", async () => {
    let body: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return Response.json({ id: "m1" });
    }) as unknown as typeof fetch;
    const transport = buildEmailTransport({
      transport: "resend",
      fromAddress: "a@b.c",
      config: { apiKey: "k" },
    });
    await transport?.send({
      to: "r@b.c",
      subject: "s",
      html: "h",
      headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    });
    expect(body.headers).toEqual({ "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  });
});
