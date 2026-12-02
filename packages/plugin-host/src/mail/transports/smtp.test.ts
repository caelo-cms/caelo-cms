// SPDX-License-Identifier: MPL-2.0

/**
 * #1836 — the SMTP transport against an in-process SMTP server on loopback
 * (plain text, so no certificates are needed): the login, the envelope, the
 * headers the plugin host sets, and the failures an operator has to act on.
 * The TLS policy for every other host is pinned through the options builder
 * and through nodemailer's own refusal when STARTTLS is not offered.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { createTransport, type NodemailerError } from "nodemailer";
import {
  type FakeSmtpOptions,
  type FakeSmtpServer,
  startFakeSmtp,
} from "../__tests__/_fake-smtp-server.js";
import type { SmtpConfig } from "./smtp-config.js";
import { describeSmtpFailure, makeSmtpTransport, smtpTransportOptions } from "./smtp-transport.js";

const servers: FakeSmtpServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function fakeSmtp(opts: FakeSmtpOptions = {}): Promise<FakeSmtpServer> {
  const server = await startFakeSmtp(opts);
  servers.push(server);
  return server;
}

const LOGIN = { user: "mailer@site.test", pass: "s3cret pass!" };
const FROM = "Site Team <noreply@site.test>";

describe("the SMTP transport", () => {
  it("logs in and sends the mail with its envelope, Reply-To and the host's headers", async () => {
    const fake = await fakeSmtp({ login: LOGIN, advertiseStartTls: true });
    const transport = makeSmtpTransport(
      { host: "127.0.0.1", port: fake.port, secure: false, auth: LOGIN },
      FROM,
    );
    const { messageId } = await transport.send({
      to: "visitor@example.org",
      subject: "Confirm your subscription",
      html: "<p>Hello</p>",
      replyTo: "team@site.test",
      headers: {
        "List-Unsubscribe": "<https://site.test/api/_caelo/mail-link/news/unsub?token=t1>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    });
    const s = fake.sessions[0];
    expect(s?.ehlo).toBe("site.test");
    expect(s?.auth).toMatchObject({ user: LOGIN.user, pass: LOGIN.pass });
    expect(s?.mailFrom).toBe("noreply@site.test");
    expect(s?.rcptTo).toEqual(["visitor@example.org"]);
    // Unfold the long header lines (RFC 5322 §2.2.3) before reading them.
    const data = (s?.data ?? "").replace(/\r\n[ \t]+/g, " ");
    expect(data).toContain("From: Site Team <noreply@site.test>");
    expect(data).toContain("To: visitor@example.org");
    expect(data).toContain("Reply-To: team@site.test");
    expect(data).toContain("Subject: Confirm your subscription");
    expect(data).toContain(
      "List-Unsubscribe: <https://site.test/api/_caelo/mail-link/news/unsub?token=t1>",
    );
    expect(data).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
    expect(data).toContain("<p>Hello</p>");
    expect(messageId.length).toBeGreaterThan(0);
    expect(data).toContain(`Message-ID: ${messageId}`);
    // Loopback: an offered STARTTLS is not taken (its certificate is never
    // for 127.0.0.1). The client closes the connection once the server has
    // queued the mail: nothing stays open (this awaits the close).
    expect(s?.commands).not.toContain("STARTTLS");
    await s?.ended;
  });

  it("sends through a relay without a login", async () => {
    const fake = await fakeSmtp();
    const transport = makeSmtpTransport(
      { host: "127.0.0.1", port: fake.port, secure: false },
      FROM,
    );
    await transport.send({ to: "a@example.org", subject: "s", html: "<p>x</p>" });
    expect(fake.sessions[0]?.commands).not.toContain("AUTH");
    expect(fake.sessions[0]?.rcptTo).toEqual(["a@example.org"]);
  });

  it("names a refused login and never echoes the password", async () => {
    const fake = await fakeSmtp({ login: { user: LOGIN.user, pass: "other" } });
    const transport = makeSmtpTransport(
      { host: "127.0.0.1", port: fake.port, secure: false, auth: LOGIN },
      FROM,
    );
    const error = await transport.send({ to: "a@example.org", subject: "s", html: "h" }).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(/^smtp send failed \(535\): .* did not accept the login/);
    expect(error?.message).toContain("Settings → Email");
    expect(error?.message).not.toContain(LOGIN.pass);
    expect(error?.message).not.toContain(Buffer.from(LOGIN.pass).toString("base64"));
    expect(error?.message).not.toContain(
      Buffer.from(`\u0000${LOGIN.user}\u0000${LOGIN.pass}`).toString("base64"),
    );
  });

  it("names a refused from address", async () => {
    const fake = await fakeSmtp({ login: LOGIN, refuseSender: true });
    const transport = makeSmtpTransport(
      { host: "127.0.0.1", port: fake.port, secure: false, auth: LOGIN },
      FROM,
    );
    const error = await transport.send({ to: "a@example.org", subject: "s", html: "h" }).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(/^smtp send failed \(553\): .*refused the from address/);
  });

  it("names a host it cannot reach, with the error code the mail outbox logs", async () => {
    const closed = await fakeSmtp();
    const port = closed.port;
    await closed.close();
    const transport = makeSmtpTransport({ host: "127.0.0.1", port, secure: false }, FROM);
    const error = await transport.send({ to: "a@example.org", subject: "s", html: "h" }).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(
      /^smtp send failed \(E[A-Z]+\): could not reach 127\.0\.0\.1:\d+/,
    );
    expect(error?.message).toContain("ECONNREFUSED");
  });

  it("does not send the login when a non-loopback server does not offer STARTTLS", async () => {
    // The options of a remote host, pointed at the fake: nodemailer must
    // insist on STARTTLS, and the refusal must name the fix.
    const fake = await fakeSmtp({ login: LOGIN });
    const cfg: SmtpConfig = { host: "smtp.site.test", port: fake.port, secure: false, auth: LOGIN };
    const transporter = createTransport({
      ...smtpTransportOptions(cfg, FROM),
      host: "127.0.0.1",
    });
    const error = await transporter
      .sendMail({ from: FROM, to: "a@example.org", subject: "s", html: "h" })
      .then(
        () => null,
        (e: NodemailerError) => e,
      );
    transporter.close();
    expect(fake.sessions[0]?.commands).toContain("STARTTLS");
    expect(fake.sessions[0]?.commands).not.toContain("AUTH");
    expect(describeSmtpFailure(error, cfg)).toMatch(
      /^smtp send failed \(454\): smtp\.site\.test:\d+ does not offer STARTTLS/,
    );
  });
});

describe("smtpTransportOptions", () => {
  const remote: SmtpConfig = { host: "smtp.example.com", port: 587, secure: false, auth: LOGIN };

  it("requires STARTTLS for a plain connection that leaves the machine", () => {
    const o = smtpTransportOptions(remote, FROM);
    expect(o).toMatchObject({ host: "smtp.example.com", port: 587, secure: false });
    expect(o.requireTLS).toBe(true);
    expect(o.ignoreTLS).toBe(false);
  });

  it("speaks TLS from the first byte when secure", () => {
    const o = smtpTransportOptions({ ...remote, port: 465, secure: true }, FROM);
    expect(o.secure).toBe(true);
    expect(o.requireTLS).toBe(false);
    expect(o.ignoreTLS).toBe(false);
    expect(o.tls).toBeUndefined();
  });

  it("never reads files or URLs and never logs the protocol", () => {
    const o = smtpTransportOptions(remote, FROM);
    expect(o.disableFileAccess).toBe(true);
    expect(o.disableUrlAccess).toBe(true);
    expect(o.logger).toBe(false);
    expect(o.debug).toBe(false);
    expect(o.connectionTimeout).toBeLessThanOrEqual(15_000);
  });
});

describe("describeSmtpFailure", () => {
  const cfg: SmtpConfig = { host: "smtp.example.com", port: 465, secure: true, auth: LOGIN };
  const failure = (fields: Partial<NodemailerError> & { message: string }) =>
    Object.assign(new Error(fields.message), fields);

  it("adds the port 25 hint to a connection that does not get through", () => {
    const text = describeSmtpFailure(
      failure({ message: "Connection timeout", code: "ETIMEDOUT", timeoutType: "CONNECT_TIMEOUT" }),
      { ...cfg, port: 25, secure: false },
    );
    expect(text).toContain("could not reach smtp.example.com:25");
    expect(text).toContain("Port 25 is blocked");
  });

  it("names a certificate the client refused", () => {
    const text = describeSmtpFailure(
      failure({
        message: "certificate has expired",
        code: "ESOCKET",
        originalCode: "CERT_HAS_EXPIRED",
      }),
      cfg,
    );
    expect(text).toMatch(
      /^smtp send failed \(ESOCKET\): the TLS connection .* \(CERT_HAS_EXPIRED\)/,
    );
  });

  it("names TLS spoken to a plain-text port", () => {
    const text = describeSmtpFailure(
      failure({ message: "ssl3_get_record:wrong version number", code: "ESOCKET" }),
      { ...cfg, port: 2525 },
    );
    expect(text).toContain("did not answer with TLS");
  });

  it("names a host name that does not resolve", () => {
    const text = describeSmtpFailure(
      failure({ message: "getaddrinfo ENOTFOUND", code: "EDNS", originalCode: "ENOTFOUND" }),
      cfg,
    );
    expect(text).toContain("does not resolve");
  });

  it("removes a password a server echoes back", () => {
    const text = describeSmtpFailure(
      failure({ message: "x", code: "EPROTOCOL", response: `500 bad ${LOGIN.pass}` }),
      cfg,
    );
    expect(text).not.toContain(LOGIN.pass);
    expect(text).toContain("[redacted]");
  });

  it("removes a password however short", () => {
    const short = { ...cfg, auth: { user: LOGIN.user, pass: "q9" } };
    const text = describeSmtpFailure(
      failure({ message: "x", code: "EPROTOCOL", response: "500 rejected q9" }),
      short,
    );
    expect(text).not.toContain("q9");
    expect(text).toContain("[redacted]");
  });
});
