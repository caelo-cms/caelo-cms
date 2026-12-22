// SPDX-License-Identifier: MPL-2.0

/**
 * The SMTP transport (#1836): one connection per mail through nodemailer,
 * closed when the mail is handed over.
 *
 * Why no pooled connection: the admin has CPU only while a request runs
 * (CLAUDE.md §11.B Tier 5), and `EmailTransport` has no close, so a pool
 * would keep sockets open between requests. The mail volume (a test, a
 * reset link, the outbox drain's batch) does not need one.
 *
 * Mail leaves the machine only encrypted: `secure: true` speaks TLS from the
 * first byte (465), `secure: false` must upgrade with STARTTLS (587) or the
 * send fails, because a relay that does not offer it would get the login and
 * the mail — reset and confirmation links are credentials too — in plain
 * text, and anyone on the path can strip the STARTTLS offer. The one
 * exception is a relay on a loopback address (a sidecar, a local Postfix):
 * nothing leaves the machine, so TLS adds nothing there. Certificates are
 * always verified.
 *
 * A failure becomes an error that names the next step (wrong login, host
 * unreachable, TLS) and starts with `smtp send failed (<code>)`: the SMTP
 * reply code, or nodemailer's error code when there was no reply. The mail
 * mail ledgers log only that code. The password never appears in it.
 */

import { createTransport, type NodemailerError, type SMTPTransportOptions } from "nodemailer";
import type { EmailTransport } from "../../dispatch.js";
import { isLoopbackHost, type SmtpConfig } from "./smtp-config.js";

/** The domain of a from-address (`Name <a@b.c>` and `a@b.c` both give `b.c`). */
export function senderDomainOf(fromAddress: string): string {
  // `[^<>]`, not `[^>]`: a class that also takes `<` reads on to the end of
  // the text from every `<` no `>` follows, which is quadratic in its length.
  const bare = fromAddress.match(/<([^<>]+)>/)?.[1] ?? fromAddress;
  return bare
    .slice(bare.lastIndexOf("@") + 1)
    .trim()
    .toLowerCase();
}

/** A DNS name usable as the EHLO name. */
const EHLO_NAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)+$/i;

/**
 * The nodemailer options for one send. Exported for the tests that pin the
 * TLS policy, which a plain-text fake server on loopback cannot show.
 */
export function smtpTransportOptions(cfg: SmtpConfig, fromAddress: string): SMTPTransportOptions {
  const loopback = isLoopbackHost(cfg.host);
  // The sender's domain, not the container's host name: Cloud Run's is not
  // a DNS name, and some servers refuse an EHLO without one.
  const ehlo = senderDomainOf(fromAddress);
  return {
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: !cfg.secure && !loopback,
    // A loopback relay's certificate is for its public name, never for
    // 127.0.0.1, so an offered STARTTLS would fail verification for nothing.
    ignoreTLS: !cfg.secure && loopback,
    ...(cfg.auth ? { auth: { user: cfg.auth.user, pass: cfg.auth.pass } } : {}),
    ...(EHLO_NAME_RE.test(ehlo) ? { name: ehlo } : {}),
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
    dnsTimeout: 10_000,
    // The host renders every mail as a string; nothing may point the
    // composer at a file or a URL to fetch.
    disableFileAccess: true,
    disableUrlAccess: true,
    // The protocol log carries the AUTH exchange and the recipients.
    logger: false,
    debug: false,
  };
}

/** Build the transport for complete, checked settings (`checkSmtpConfig`). */
export function makeSmtpTransport(cfg: SmtpConfig, fromAddress: string): EmailTransport {
  return {
    send: async ({ to, subject, html, text, replyTo, headers, signal }) => {
      const transporter = createTransport(smtpTransportOptions(cfg, fromAddress));
      // Closing the transporter ends its socket, so a send the caller gave
      // up on stops instead of finishing after the caller's answer.
      const abort = () => transporter.close();
      signal?.addEventListener("abort", abort, { once: true });
      try {
        if (signal?.aborted) throw new Error("smtp send failed (EABORT): the send was cut off");
        const info = await transporter.sendMail({
          from: fromAddress,
          to,
          subject,
          html,
          ...(text !== undefined ? { text } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...(headers ? { headers: { ...headers } } : {}),
        });
        return { messageId: info.messageId };
      } catch (e) {
        if (signal?.aborted) throw new Error("smtp send failed (EABORT): the send was cut off");
        // A new error on purpose: the original carries the whole server
        // exchange, which a caller might log.
        throw new Error(describeSmtpFailure(e, cfg));
      } finally {
        signal?.removeEventListener("abort", abort);
        transporter.close();
      }
    },
  };
}

const TLS_CODE_RE = /^(?:CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)/;
const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "ETIMEDOUT",
  "EADDRNOTAVAIL",
]);

/**
 * The operator-facing reason a send failed, with the next step. Exported for
 * its unit tests; the transport throws it as the error message.
 */
export function describeSmtpFailure(e: unknown, cfg: SmtpConfig): string {
  const err = (e && typeof e === "object" ? e : { message: String(e) }) as NodemailerError;
  const where = `${cfg.host}:${cfg.port}`;
  const sys = err.originalCode ?? "";
  const message = oneLine(err.message ?? "");
  const port25 =
    cfg.port === 25
      ? " Port 25 is blocked for outgoing connections on Google Cloud Run and most cloud hosts: use the provider's submission port, 587 (secure false) or 465 (secure true)."
      : "";
  let text: string;
  if (err.code === "EAUTH" || err.code === "ENOAUTH" || err.responseCode === 535) {
    text = `${where} did not accept the login: check the user name and password at Settings → Email (if the mailbox uses two-factor sign-in, the provider's app password).`;
  } else if (err.responseCode === 530 && !cfg.auth) {
    text = `${where} requires a login: add the user name and password at Settings → Email.`;
  } else if (err.code === "ETLS" && err.command === "STARTTLS" && err.responseCode) {
    text = `${where} does not offer STARTTLS, and Caelo sends the login and the mail only encrypted: use the provider's TLS port (465, secure true) or its STARTTLS port (587, secure false).`;
  } else if (
    /wrong version number|packet length too long/i.test(message) ||
    sys === "ERR_SSL_WRONG_VERSION_NUMBER"
  ) {
    text = `${where} did not answer with TLS: secure true needs the provider's TLS port (465); for 587 set secure false.`;
  } else if (err.code === "ETLS" || TLS_CODE_RE.test(sys) || /certificate/i.test(message)) {
    text = `the TLS connection to ${where} failed (${sys || "TLS"}): the host must be the name on the server's certificate, as the provider documents it (not an alias or an IP address).`;
  } else if (err.code === "EDNS" || sys === "ENOTFOUND" || sys === "EAI_AGAIN") {
    text = `the host name ${cfg.host} does not resolve: check its spelling at Settings → Email.`;
  } else if (err.code === "ETIMEDOUT" && err.timeoutType === "GREETING_TIMEOUT") {
    text = `${where} accepted the connection but sent no SMTP greeting: check the port and secure setting (465 with secure true, 587 with secure false).${port25}`;
  } else if (
    err.code === "ETIMEDOUT" ||
    ((err.code === "ECONNECTION" || err.code === "ESOCKET") && UNREACHABLE_CODES.has(sys))
  ) {
    text = `could not reach ${where} (${sys || err.code}): check the host and port at Settings → Email.${port25}`;
  } else if (err.code === "EENVELOPE" && err.command === "MAIL FROM") {
    text = `${where} refused the from address: it must be an address this SMTP account may send as (Settings → Email).`;
  } else if (err.code === "EENVELOPE") {
    text = `${where} refused the recipient.`;
  } else if (err.code === "EMESSAGE") {
    text = `${where} refused the message.`;
  } else {
    text = message.slice(0, 300) || "unknown error";
  }
  const reply = err.response ? ` The server said: ${oneLine(err.response).slice(0, 200)}` : "";
  const status = err.responseCode ? String(err.responseCode) : (err.code ?? "error");
  return scrubSecret(`smtp send failed (${status}): ${text}${reply}`, cfg);
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Remove the password, plain or as AUTH PLAIN / LOGIN would encode it, should a server echo it. */
function scrubSecret(s: string, cfg: SmtpConfig): string {
  const auth = cfg.auth;
  if (!auth) return s;
  const forms = [
    auth.pass,
    Buffer.from(auth.pass).toString("base64"),
    Buffer.from(`\u0000${auth.user}\u0000${auth.pass}`).toString("base64"),
  ];
  // Every non-empty form, however short: a server that echoes a two-letter
  // password must not put it into an error (the save check requires one).
  let out = s;
  for (const f of forms) if (f.length > 0) out = out.split(f).join("[redacted]");
  return out;
}
