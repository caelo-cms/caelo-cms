// SPDX-License-Identifier: MPL-2.0

/**
 * Signed links of declared mails (epic #1893 part C, docs/dev/mail.md).
 *
 * A declared mail with `link` points at one of the plugin's public write
 * operations (`/api/_caelo/mail-link/<slug>/<operation>?token=…`, the
 * gateway's confirmation page). The token is the operation's own (it
 * stored the token's hash, a check value); the host signs it for this
 * plugin, this operation and this environment:
 *
 *   link token = <token> "." base64url(HMAC-SHA256(key, scope))
 *
 * with the environment's `mail_link_key` (cms_admin `site_settings`,
 * published one way to each public database, migration 0632/0635). Dispatch
 * verifies the signature on every visitor call of a link target and hands
 * the operation the bare token ({@link verifyMailLinkToken}). So a link
 * minted on staging never opens on live, a token cannot be moved to
 * another operation or plugin, and an operation that is no mail's link
 * target cannot be reached through the confirmation page.
 *
 * What the signature adds is the binding, not the secret: the token itself
 * is already a capability. A compromised public side can read its copy of
 * the key and sign its own tokens, which opens what it could open anyway.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import {
  MAIL_TOKEN_RE,
  mailLinkOperation,
  mailLinkPath,
  type PluginMailDecl,
} from "@caelo-cms/plugin-sdk";
import type { PluginHostInfra } from "../dispatch.js";

/** A signed link token: the token, a dot, the 43-character signature. */
export const SIGNED_MAIL_LINK_TOKEN_RE = /^([A-Za-z0-9_-]{16,128})\.([A-Za-z0-9_-]{43})$/;

/** The public database a link belongs to. */
export type MailEnvironment = "live" | "staging";

/** What a signature binds a token to. */
export interface MailLinkScope {
  readonly slug: string;
  readonly operation: string;
  readonly environment: MailEnvironment;
}

function keyBytes(key: string | null): Buffer {
  if (!key || !/^[0-9a-f]{64}$/.test(key)) {
    throw new Error(
      "mail link key: no valid signing key here; run the database migrations (cms_admin 0635 creates it, the run publishes it)",
    );
  }
  return Buffer.from(key, "hex");
}

function signature(key: Buffer, scope: MailLinkScope, token: string): string {
  return createHmac("sha256", key)
    .update(`caelo-mail-link\0${scope.slug}\0${scope.operation}\0${scope.environment}\0${token}`)
    .digest("base64url");
}

/**
 * The signed form of `token` for `scope`.
 *
 * @throws when the token is not 16–128 of `A–Z a–z 0–9 _ -` or the key is missing.
 */
export function signMailLinkToken(key: string | null, scope: MailLinkScope, token: string): string {
  if (!MAIL_TOKEN_RE.test(token)) {
    throw new Error("mail link: the token must be 16–128 of A–Z a–z 0–9 _ -");
  }
  return `${token}.${signature(keyBytes(key), scope, token)}`;
}

/**
 * The bare token of a link token the host signed for `scope`, or null for
 * anything else. A value of the wrong shape is refused before the key is
 * read.
 */
export function verifyMailLinkToken(
  key: string | null,
  scope: MailLinkScope,
  signed: unknown,
): string | null {
  if (typeof signed !== "string") return null;
  const m = SIGNED_MAIL_LINK_TOKEN_RE.exec(signed);
  if (!m) return null;
  const token = m[1] ?? "";
  const given = Buffer.from(m[2] ?? "");
  const expected = Buffer.from(signature(keyBytes(key), scope, token));
  return given.length === expected.length && timingSafeEqual(given, expected) ? token : null;
}

/** The absolute link of a declared mail: `<origin>/api/_caelo/mail-link/<slug>/<op>?token=<signed>`. */
export function mailLinkUrl(
  origin: string,
  key: string | null,
  scope: MailLinkScope,
  token: string,
): string {
  const signed = signMailLinkToken(key, scope, token);
  return `${origin}${mailLinkPath(scope.slug, scope.operation)}?token=${encodeURIComponent(signed)}`;
}

/** Whether some declared mail of the plugin links to `operation`. */
export function isMailLinkTarget(
  mails: Readonly<Record<string, Pick<PluginMailDecl, "link">>> | undefined,
  operation: string,
): boolean {
  return Object.values(mails ?? {}).some((m) => mailLinkOperation(m) === operation);
}

/**
 * Checks a visitor's call of an operation that a declared mail links to:
 * its `token` must be one the host signed for this plugin, operation and
 * environment, and the operation gets the bare token. Calls of any other
 * operation pass unchanged. Never throws: dispatch answers with a Result,
 * and a key that cannot be read is an operation failure, not a bad link.
 */
export async function refuseUnsignedMailLink(
  plugin: {
    readonly slug: string;
    readonly definition: {
      readonly mails?: Readonly<Record<string, Pick<PluginMailDecl, "link">>>;
    };
  },
  infra: PluginHostInfra | null,
  operation: string,
  args: unknown,
): Promise<
  | { readonly ok: true; readonly args: unknown }
  | {
      readonly ok: false;
      readonly error: { kind: "Rejected" | "OperationFailed"; message: string };
    }
> {
  if (!isMailLinkTarget(plugin.definition.mails, operation)) return { ok: true, args };
  if (!infra?.mailLinks)
    return {
      ok: false,
      error: { kind: "OperationFailed", message: "mail links are not set up on this side" },
    };
  try {
    const links = await infra.mailLinks();
    const record =
      args !== null && typeof args === "object" ? (args as Record<string, unknown>) : {};
    const token = verifyMailLinkToken(
      links.key,
      { slug: plugin.slug, operation, environment: links.environment },
      record.token,
    );
    if (token === null)
      return {
        ok: false,
        error: { kind: "Rejected", message: "this link is invalid or has expired" },
      };
    return { ok: true, args: { ...record, token } };
  } catch (e) {
    return { ok: false, error: { kind: "OperationFailed", message: (e as Error).message } };
  }
}
