// SPDX-License-Identifier: MPL-2.0

/**
 * #1836 — SMTP settings are refused when saved if they cannot send, with the
 * field and the fix named, never on the first mail.
 */

import { describe, expect, it } from "bun:test";
import { checkSmtpConfig, isLoopbackHost } from "./smtp-config.js";

const complete = {
  host: "smtp.artfiles.de",
  port: 465,
  secure: true,
  auth: { user: "web@example.de", pass: "pw" },
};

function problem(config: unknown, mode: "stored" | "proposal" = "stored", provider?: string) {
  const r =
    mode === "stored"
      ? checkSmtpConfig(config, "stored", provider)
      : checkSmtpConfig(config, "proposal", provider);
  return r.ok ? null : r.problem;
}

describe("checkSmtpConfig", () => {
  it("accepts complete settings: TLS on 465, STARTTLS on 587, a relay without a login", () => {
    expect(problem(complete)).toBeNull();
    expect(problem({ ...complete, port: 587, secure: false })).toBeNull();
    expect(
      problem({ host: "relay.internal", port: 25, secure: false }, "stored", "self-hosted"),
    ).toBeNull();
  });

  it("names every missing or malformed field", () => {
    expect(problem({ port: 465, secure: true })).toContain("host:");
    expect(problem({ ...complete, host: "smtps://smtp.example.com" })).toContain("no scheme");
    expect(problem({ ...complete, host: "smtp.example.com:465" })).toContain("no port");
    expect(problem({ ...complete, port: "465" })).toContain("port: a port number");
    expect(problem({ ...complete, port: 0 })).toContain("port: a port number");
    expect(problem({ host: "smtp.example.com", port: 465 })).toContain("secure:");
    expect(problem({ ...complete, tls: { rejectUnauthorized: false } })).toContain('"tls"');
  });

  it("refuses a login without its password, the way the in-chat approval used to store it", () => {
    const p = problem({ ...complete, auth: { user: "web@example.de" } });
    expect(p).toContain("auth.pass: the password is missing");
    expect(problem({ ...complete, auth: { user: "", pass: "pw" } })).toContain("auth.user");
  });

  it("points a login at the top level into auth", () => {
    expect(
      problem({ host: "smtp.example.com", port: 465, secure: true, user: "a", pass: "b" }),
    ).toContain("auth: { user, pass }");
  });

  it("refuses a port and secure setting that contradict each other", () => {
    expect(problem({ ...complete, port: 465, secure: false })).toContain("secure to true");
    expect(problem({ ...complete, port: 587, secure: true })).toContain("secure to false");
  });

  it("refuses port 25 on Google Cloud, where it is blocked, and nowhere else", () => {
    const port25 = { ...complete, port: 25, secure: false };
    expect(problem(port25, "stored", "gcp")).toContain("Google Cloud blocks");
    expect(problem(port25, "stored", "gcp-firebase")).toContain("Google Cloud blocks");
    expect(problem(port25, "stored", "self-hosted")).toBeNull();
  });

  it("takes a proposal without the password and refuses one with it", () => {
    const proposal = {
      host: "smtp.artfiles.de",
      port: 465,
      secure: true,
      auth: { user: "web@x.de" },
    };
    expect(problem(proposal, "proposal")).toBeNull();
    expect(problem(complete, "proposal")).toContain("auth");
  });
});

describe("isLoopbackHost", () => {
  it("is true only for IPv4 loopback literals", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.1.2.3")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(false);
    expect(isLoopbackHost("127.0.0.1.example.com")).toBe(false);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
    // Numeric-looking names that are no address: a resolver could send them anywhere.
    expect(isLoopbackHost("127.999.999.999")).toBe(false);
    expect(isLoopbackHost("127.0.0.256")).toBe(false);
    expect(isLoopbackHost("127.00.0.1")).toBe(false);
    expect(isLoopbackHost("127.0.0.255")).toBe(true);
  });
});
