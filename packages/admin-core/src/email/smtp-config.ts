// SPDX-License-Identifier: MPL-2.0

/**
 * The SMTP transport's settings (#1836): one shape, checked wherever it is
 * written and again where it is read.
 *
 * Stored in `email_config.config_json` as
 * `{ host, port, secure, auth?: { user, pass } }` — the shape nodemailer
 * takes, and the one `email_config.propose_set` and `execute_proposal`
 * already used for the login (the Owner's password lands in `auth.pass`).
 * `auth` is left out only for a relay that admits the sender by address.
 *
 * Every rule here refuses a configuration that cannot deliver, so a broken
 * one fails when it is saved (`email_config.set`, the propose op, the panel)
 * and not when the first mail does. Read-time callers (`emailDeliveryProblem`,
 * `buildEmailTransport`) apply the same check: a row saved before these rules
 * existed reads as a named problem, never as a half-working transport
 * (CLAUDE.md §2, no fallbacks).
 */

import { z } from "zod";

/** A DNS name or IPv4 literal: no scheme, no port, no path. */
const SMTP_HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const host = z
  .string({ error: "a hostname such as smtp.example.com" })
  .regex(SMTP_HOST_RE, { error: "a hostname such as smtp.example.com (no scheme, no port)" });
const PORT_HINT = "a port number: 587 (STARTTLS) or 465 (TLS)";
const port = z
  .number({ error: PORT_HINT })
  .int({ error: PORT_HINT })
  .min(1, { error: PORT_HINT })
  .max(65535, { error: PORT_HINT });
const secure = z.boolean({
  error: "true for TLS from the first byte (port 465), false for STARTTLS (port 587)",
});
const user = z
  .string({ error: "the login name, usually the mailbox address" })
  .min(1, { error: "the login name, usually the mailbox address" })
  .max(512);

/** The complete settings the transport sends with. */
export const smtpConfigSchema = z
  .object({
    host,
    port,
    secure,
    auth: z
      .object({
        user,
        pass: z
          .string({ error: "the password is missing" })
          .min(1, { error: "the password is missing" })
          .max(2048),
      })
      .strict()
      .optional(),
  })
  .strict();

/** What the AI may propose: the same, without the password the Owner adds at approval. */
export const smtpProposalConfigSchema = z
  .object({ host, port, secure, auth: z.object({ user }).strict().optional() })
  .strict();

/** The SMTP settings as the transport uses them. */
export type SmtpConfig = z.infer<typeof smtpConfigSchema>;

/** Hosting providers whose outgoing connections to port 25 never get through. */
const PORT_25_BLOCKED = new Set(["gcp", "gcp-firebase"]);

/** Keys people put at the top level that belong in `auth`. */
const MISPLACED_LOGIN_KEYS = ["user", "username", "pass", "password"];

/** The result of {@link checkSmtpConfig}. */
export type SmtpConfigCheck<T> =
  | { readonly ok: true; readonly config: T }
  | { readonly ok: false; readonly problem: string };

/**
 * Check SMTP settings and say what is wrong in words an operator can act on.
 *
 * @param config the transport's `config` object as given or stored
 * @param mode `stored` for settings the transport sends with (a login needs
 *   its password), `proposal` for the AI's proposal (no password allowed)
 * @param provider the install's `CAELO_PROVIDER`: on Google Cloud port 25
 *   is refused, because Google blocks every outgoing connection to it
 */
export function checkSmtpConfig(
  config: unknown,
  mode: "stored",
  provider?: string,
): SmtpConfigCheck<SmtpConfig>;
export function checkSmtpConfig(
  config: unknown,
  mode: "proposal",
  provider?: string,
): SmtpConfigCheck<z.infer<typeof smtpProposalConfigSchema>>;
export function checkSmtpConfig(
  config: unknown,
  mode: "stored" | "proposal",
  provider: string | undefined = process.env.CAELO_PROVIDER,
): SmtpConfigCheck<SmtpConfig | z.infer<typeof smtpProposalConfigSchema>> {
  const misplaced =
    config && typeof config === "object"
      ? MISPLACED_LOGIN_KEYS.filter((k) => k in (config as Record<string, unknown>))
      : [];
  if (misplaced.length > 0) {
    return {
      ok: false,
      problem: `the login goes in auth: { user, pass }, not at the top level (found ${misplaced.join(", ")})`,
    };
  }
  const parsed = (mode === "stored" ? smtpConfigSchema : smtpProposalConfigSchema).safeParse(
    config,
  );
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message))
      .join("; ");
    const shape =
      mode === "stored"
        ? "{ host, port, secure, auth?: { user, pass } }"
        : "{ host, port, secure, auth?: { user } }";
    return { ok: false, problem: `${detail} (expected ${shape})` };
  }
  const c = parsed.data;
  if (c.port === 465 && !c.secure) {
    return {
      ok: false,
      problem:
        "port 465 speaks TLS from the first byte: set secure to true (or use port 587 with secure false for STARTTLS)",
    };
  }
  if (c.port === 587 && c.secure) {
    return {
      ok: false,
      problem:
        "port 587 starts in plain text and upgrades with STARTTLS: set secure to false (TLS is still required) or use port 465 with secure true",
    };
  }
  if (c.port === 25 && provider !== undefined && PORT_25_BLOCKED.has(provider)) {
    return {
      ok: false,
      problem:
        "Google Cloud blocks outgoing connections to port 25: use the provider's submission port, 587 (secure false, STARTTLS) or 465 (secure true)",
    };
  }
  return { ok: true, config: c };
}

/**
 * True for an IPv4 loopback literal. A relay there (a Cloud Run sidecar, a
 * local Postfix) is reached without the mail or the login leaving the
 * machine, so it is the one place STARTTLS is not required.
 */
export function isLoopbackHost(hostname: string): boolean {
  // Every octet a real one: `127.999.999.999` is no address but a name a
  // resolver could send anywhere, and the mail would leave in plain text.
  const octets = hostname.split(".");
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((o) => /^(?:0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255)
  );
}
