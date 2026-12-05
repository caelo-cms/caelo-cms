// SPDX-License-Identifier: MPL-2.0

/**
 * This gateway's mail key (epic #1893 part C, docs/dev/mail.md).
 *
 * Each environment's gateway sends the mails a visitor triggers with its
 * own send-only key: a file only it mounts (`CAELO_GATEWAY_MAIL_KEY_FILE`;
 * Secret Manager `gateway-mail-key` / `gateway-mail-staging-key`,
 * self-hosted `gateway-mail/<environment>/key.json`). The admin adds new
 * versions when a human stores or removes a key under Settings → Email and
 * never reads one. The file is read per send, so a new key takes effect at
 * once, without a new revision.
 *
 * The file is `{}` (no key), `{ "transport": "resend", "apiKey": … }` or
 * `{ "transport": "smtp", "user": …, "pass": … }` (the SMTP server is a
 * published setting, not a secret).
 */

import { readFile } from "node:fs/promises";
import { z } from "zod";

/** The env var naming the key file (provisioning stack-contract.ts GATEWAY_MAIL_KEY_FILE_ENV). */
export const GATEWAY_MAIL_KEY_FILE_ENV = "CAELO_GATEWAY_MAIL_KEY_FILE";

/** The key file's shapes (the admin writes them: admin-core email/gateway-mail-key.ts). */
export const gatewayMailKeyFile = z.union([
  z.object({ transport: z.literal("resend"), apiKey: z.string().min(8).max(500) }).strict(),
  z
    .object({
      transport: z.literal("smtp"),
      user: z.string().min(1).max(512),
      pass: z.string().min(1).max(2048),
    })
    .strict(),
  z.object({}).strict(),
]);

/** A stored key. */
export type GatewayMailKey =
  | { readonly transport: "resend"; readonly apiKey: string }
  | { readonly transport: "smtp"; readonly user: string; readonly pass: string };

/** This environment's key, or why there is none. */
export async function readGatewayMailKey(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<
  | { readonly ok: true; readonly key: GatewayMailKey }
  | { readonly ok: false; readonly problem: string }
> {
  const path = env[GATEWAY_MAIL_KEY_FILE_ENV]?.trim();
  if (!path)
    return {
      ok: false,
      problem: `${GATEWAY_MAIL_KEY_FILE_ENV} is not set: this gateway has no mail key`,
    };
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    return {
      ok: false,
      problem: `the mail key file cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})`,
    };
  }
  let parsed: z.infer<typeof gatewayMailKeyFile>;
  try {
    const p = gatewayMailKeyFile.safeParse(JSON.parse(text));
    if (!p.success) return { ok: false, problem: "the mail key file has an unknown shape" };
    parsed = p.data;
  } catch {
    return { ok: false, problem: "the mail key file is not JSON" };
  }
  if (!("transport" in parsed))
    return { ok: false, problem: "no mail key is stored for this environment (Settings → Email)" };
  return { ok: true, key: parsed as GatewayMailKey };
}
