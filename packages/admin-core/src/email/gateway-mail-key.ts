// SPDX-License-Identifier: MPL-2.0

/**
 * The gateways' mail keys (epic #1893 part C, docs/dev/mail.md): store,
 * rotate and remove, write only.
 *
 * Each environment's gateway sends the mails a visitor triggers with a
 * send-only key of its own, never the admin's: the gateway counts as
 * compromised (#635), so its key must be one that can do nothing but
 * send, from a sending subdomain of its own. A human pastes it under
 * Settings → Email; it passes through this process once, on its way to the
 * environment's secret, and is written nowhere else: not to a database,
 * not to a log, not into a chat. `gateway_mail.record_key` records only
 * which kind of key is stored and when.
 *
 *   - Google Cloud: Secret Manager, named by `CAELO_GATEWAY_MAIL_KEY_STORE`
 *     (live) and `CAELO_GATEWAY_MAIL_STAGING_KEY_STORE` (staging); the
 *     admin's account may add versions and never read one. Each gateway
 *     reads its file at `latest` per send.
 *   - Self-hosted and dev: a file per environment
 *     (`CAELO_GATEWAY_MAIL_KEY_FILE`, `CAELO_GATEWAY_MAIL_STAGING_KEY_FILE`),
 *     replaced atomically; Compose mounts each read-only into its gateway.
 *   - AWS and Azure: no store yet (#749, #750), refused with the reason.
 *
 * The key is not tried before it is stored: a send-only key can do
 * nothing but send, and a send would mail someone. A wrong key shows as
 * failed sends in the gateway's ledger, which Settings → Email reads.
 */

import { randomBytes } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type DatabaseAdapter, execute, type OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { z } from "zod";
import type { GatewayMailEnvironment } from "../ops/mail/gateway.js";
import { addSecretVersion } from "../security/google-sign-in/setup.js";
import { defaultGoogleDeps, type GoogleDeps } from "../security/operator-access/google-iam.js";

/** Env vars naming each environment's Secret Manager secret (Google Cloud). */
export const GATEWAY_MAIL_KEY_STORE_ENV: Readonly<Record<GatewayMailEnvironment, string>> = {
  live: "CAELO_GATEWAY_MAIL_KEY_STORE",
  staging: "CAELO_GATEWAY_MAIL_STAGING_KEY_STORE",
};

/** Env vars naming each environment's key file (self-hosted, dev). */
export const GATEWAY_MAIL_KEY_FILE_ENV: Readonly<Record<GatewayMailEnvironment, string>> = {
  live: "CAELO_GATEWAY_MAIL_KEY_FILE",
  staging: "CAELO_GATEWAY_MAIL_STAGING_KEY_FILE",
};

const noSpace = /^\S+$/;

/** What a human sends to store one environment's key. */
export const storeGatewayMailKeyInput = z.discriminatedUnion("transport", [
  z
    .object({
      environment: z.enum(["live", "staging"]),
      transport: z.literal("resend"),
      apiKey: z.string().min(8).max(500).regex(noSpace, "a key has no spaces or line breaks"),
    })
    .strict(),
  z
    .object({
      environment: z.enum(["live", "staging"]),
      transport: z.literal("smtp"),
      user: z.string().min(1).max(512).regex(noSpace, "a login has no spaces or line breaks"),
      pass: z.string().min(1).max(2048),
    })
    .strict(),
]);

/** The file's content (apps/api-gateway mail/key.ts parses it; `{}` = no key). */
export type GatewayMailKeyPayload =
  | { readonly transport: "resend"; readonly apiKey: string }
  | { readonly transport: "smtp"; readonly user: string; readonly pass: string }
  | null;

/** Serialises a payload the way the gateway parses it. */
export function gatewayMailKeyFile(payload: GatewayMailKeyPayload): string {
  return JSON.stringify(payload ?? {});
}

/** A write-only store of one environment's key. */
export interface GatewayMailKeyStore {
  /** Where it writes, for messages (never a value). */
  readonly describe: string;
  write(payload: GatewayMailKeyPayload): Promise<void>;
}

/** Why no store is available, with what to do. */
export class GatewayMailKeyStoreUnavailable extends Error {
  override readonly name = "GatewayMailKeyStoreUnavailable";
}

/** The store of `environment` this admin runs with. */
export function gatewayMailKeyStore(
  environment: GatewayMailEnvironment,
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: { google?: GoogleDeps } = {},
): GatewayMailKeyStore {
  const provider = env.CAELO_PROVIDER?.trim();
  if (provider === "aws" || provider === "azure") {
    throw new GatewayMailKeyStoreUnavailable(
      `the gateways cannot send mail on ${provider} yet: there is no secret store for their mail key (${provider === "aws" ? "#749" : "#750"}). Google Cloud and self-hosted installs have one.`,
    );
  }
  const resource = env[GATEWAY_MAIL_KEY_STORE_ENV[environment]]?.trim();
  if (resource) {
    if (!/^projects\/[^/]+\/secrets\/[^/]+$/.test(resource)) {
      throw new GatewayMailKeyStoreUnavailable(
        `${GATEWAY_MAIL_KEY_STORE_ENV[environment]} is not a Secret Manager secret name (projects/<p>/secrets/<s>); install the latest Caelo update, which sets it`,
      );
    }
    return {
      describe: `Secret Manager ${resource}`,
      async write(payload) {
        await addSecretVersion(
          deps.google ?? defaultGoogleDeps(),
          resource,
          gatewayMailKeyFile(payload),
        );
      },
    };
  }
  const file = env[GATEWAY_MAIL_KEY_FILE_ENV[environment]]?.trim();
  if (file) {
    return {
      describe: `the secret file ${file}`,
      async write(payload) {
        // Replaced atomically: the gateway never reads half a key.
        const tmp = join(dirname(file), `.gateway-mail-${randomBytes(6).toString("hex")}.tmp`);
        await writeFile(tmp, gatewayMailKeyFile(payload), { mode: 0o640 });
        await rename(tmp, file);
      },
    };
  }
  throw new GatewayMailKeyStoreUnavailable(
    `this admin has no store for the ${environment} gateway's mail key: ${GATEWAY_MAIL_KEY_STORE_ENV[environment]} (Google Cloud) and ${GATEWAY_MAIL_KEY_FILE_ENV[environment]} (self-hosted) are unset. Install the latest Caelo update, which sets it up.`,
  );
}

/** The outcome as Settings → Email shows it. */
export type GatewayMailKeyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string; readonly nextStep: string };

/** Injectable for tests: the store. */
export interface GatewayMailKeyDeps {
  readonly store?: (environment: GatewayMailEnvironment) => GatewayMailKeyStore;
}

async function record(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  ctx: ExecutionContext,
  environment: GatewayMailEnvironment,
  transport: "resend" | "smtp" | null,
): Promise<string | null> {
  const r = await execute(registry, adapter, ctx, "gateway_mail.record_key", {
    environment,
    transport,
  });
  return r.ok ? null : "message" in r.error ? r.error.message : r.error.kind;
}

/**
 * Store (or rotate) one environment's key. Human-only: the caller (an
 * admin endpoint) checks the person holds `settings.write`.
 */
export async function storeGatewayMailKey(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  ctx: ExecutionContext,
  raw: unknown,
  deps: GatewayMailKeyDeps = {},
): Promise<GatewayMailKeyResult> {
  const parsed = storeGatewayMailKeyInput.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "invalid key",
      nextStep: "Paste the key exactly as the provider shows it.",
    };
  }
  const input = parsed.data;
  if (input.transport === "smtp") {
    // An SMTP login needs its server, which is a published setting.
    const r = await execute(registry, adapter, ctx, "gateway_mail.get", {});
    const smtp = r.ok
      ? (r.value as Record<string, { smtp: unknown }>)[input.environment]?.smtp
      : null;
    if (!smtp) {
      return {
        ok: false,
        error: `the ${input.environment} gateway has no SMTP server set`,
        nextStep: "Save the SMTP server (host, port, TLS) first, then store the login.",
      };
    }
  }
  try {
    await (deps.store ?? gatewayMailKeyStore)(input.environment).write(
      input.transport === "resend"
        ? { transport: "resend", apiKey: input.apiKey }
        : { transport: "smtp", user: input.user, pass: input.pass },
    );
  } catch (e) {
    return {
      ok: false,
      error:
        e instanceof GatewayMailKeyStoreUnavailable
          ? e.message
          : `the secret store refused the key: ${e instanceof Error ? e.message : String(e)}`,
      nextStep:
        "Nothing was stored. Install the latest Caelo update if the store is missing, then try again.",
    };
  }
  const failed = await record(registry, adapter, ctx, input.environment, input.transport);
  if (failed) {
    return {
      ok: false,
      error: `the key is stored, but not recorded: ${failed}`,
      nextStep: "Store it again (storing the same key twice is harmless).",
    };
  }
  return { ok: true };
}

/** Remove one environment's key: the file keeps `{}` and that gateway sends no mail. */
export async function removeGatewayMailKey(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  ctx: ExecutionContext,
  environment: GatewayMailEnvironment,
  deps: GatewayMailKeyDeps = {},
): Promise<GatewayMailKeyResult> {
  try {
    await (deps.store ?? gatewayMailKeyStore)(environment).write(null);
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      nextStep: "The key is still stored. Try again, and revoke it at the provider meanwhile.",
    };
  }
  const failed = await record(registry, adapter, ctx, environment, null);
  if (failed) {
    return {
      ok: false,
      error: `the key is removed, but not recorded: ${failed}`,
      nextStep: "Remove it again.",
    };
  }
  return { ok: true };
}
