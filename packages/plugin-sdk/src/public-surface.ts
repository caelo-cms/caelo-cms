// SPDX-License-Identifier: MPL-2.0

/**
 * The public-operation contract (issue #1332, epic #763 decisions E4, E10,
 * E12).
 *
 * Everything a visitor can reach is declared here, as data the Owner
 * reviews and the host enforces, never as code:
 *
 * - **Public operations are objects.** `{name, kind, input, captcha,
 *   rateLimit, reads, writes, run}`. The host validates the visitor's
 *   input against `input` BEFORE the run, so a run never sees a value of
 *   the wrong type. `captcha` is `"required"` unless the plugin says
 *   `"none"`: a write without a proof-of-work bound to this exact
 *   operation (`<slug>.<name>`) is refused by the host, not by the plugin.
 *   `"none"` is a reviewed declaration in the manifest, never a runtime
 *   switch.
 * - **Each table's direction decides what visitors may do with it**
 *   (`tables`, docs/plugin-tables.md), and Postgres enforces it with the
 *   GRANTs the outside twins are created with (plugin-sandbox
 *   `outsideTablesFromSpec`), because the public side is assumed
 *   compromised (docs/dev/public-admin-boundary.md): visitors insert into
 *   collect and both tables, read published columns and the checks of both
 *   tables, and reach nothing else.
 * - **A lint refuses the shapes the GRANTs would break at runtime**
 *   (`checkPublicRunTables`): a run reading a table visitors cannot read,
 *   writing one they cannot write, or a `read` operation that writes.
 * - **`requires: ["email"]`** says the plugin cannot work without a mail
 *   transport; activating it without one fails with the setup step.
 *
 * @example
 * ```ts
 * definePlugin({
 *   slug: "reviews", version: "1.0.0", tier: 2, manifestFormat: 2,
 *   tables: {
 *     reviews: {
 *       description: "What visitors wrote about a page.",
 *       columns: { page_id: "uuid", stars: "int", body: "text" },
 *       direction: { collect: { within: "1h" } },
 *       visitors: { insert: ["page_id", "stars", "body"] },
 *       retention: { live: "forever" },
 *       dailyCap: 5000,
 *     },
 *   },
 *   publicOperations: [
 *     {
 *       name: "submit",
 *       kind: "write",
 *       input: z.object({ pageId: z.string().uuid(), stars: z.number().int().min(1).max(5), body: z.string().max(2000) }).strict(),
 *       rateLimit: { max: 5, windowSeconds: 60 },
 *       reads: [],
 *       writes: ["reviews"],
 *       run: {
 *         action: "insert", table: "reviews",
 *         values: { page_id: { from: "input", field: "pageId" }, stars: { from: "input", field: "stars" }, body: { from: "input", field: "body" } },
 *         answer: { ok: true },
 *       },
 *     },
 *   ],
 *   operations: {},
 * });
 * ```
 */

import { z } from "zod";
import type { PluginConfigSchema } from "./config.js";
import { type PublicRun, publicRun } from "./public-run.js";
import { checkPublicRunTables, visitorReadableColumns } from "./public-run-tables.js";
import { type PluginTables, tableDirectionKind } from "./tables.js";

const identifier = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);

/** Whether a visitor operation needs a proof-of-work. */
export const publicOperationCaptcha = z.enum(["required", "none"]);

/** `"read"` operations change nothing; `"write"` operations store visitor input. */
export const publicOperationKind = z.enum(["read", "write"]);

/**
 * The per-client-address budget of one operation. The Owner can still
 * override it (`tune_rate_limit`); without either the gateway's default
 * applies (30 per 60 s).
 */
export const publicOperationRateLimit = z
  .object({
    max: z.number().int().min(1).max(10_000),
    windowSeconds: z.number().int().min(1).max(86_400),
  })
  .strict();

/** The per-client-address budget of one operation. */
export type PublicOperationRateLimit = z.infer<typeof publicOperationRateLimit>;

/**
 * The host services a plugin can declare it needs (E12): mail, and (#1654)
 * the visitor AI — its own key and budgets, set up by the Owner.
 */
export const pluginRequirement = z.enum(["email", "visitor-ai"]);

/** A host service a plugin needs before it can be activated. */
export type PluginRequirement = z.infer<typeof pluginRequirement>;

/**
 * One public operation as the plugin defines it (`PluginDefinition.
 * publicOperations`). `input` is a Zod schema; the manifest carries its
 * JSON Schema, which is what the Owner reviews and what a sandboxed
 * plugin's host validates against.
 */
export interface PublicOperationDef {
  /**
   * The operation's name, `<slug>.<name>` on the gateway. #1340 — not one
   * of `operations`: a public operation runs no plugin code, only `run`.
   */
  readonly name: string;
  readonly kind: z.infer<typeof publicOperationKind>;
  /**
   * The visitor's request body, validated before the handler runs. Make
   * it `.strict()` and bound every string and array: the body cap is the
   * only other limit. The gateway's proof field (`_caelo_captcha`) is
   * removed before validation; an operation whose component sends the
   * honeypot field (`hp_address`) declares it.
   */
  readonly input: z.ZodType;
  /** Default `"required"`. `"none"` only for reads and writes a rate limit
   *  alone may guard (a consent click); reviewers check every `"none"`. */
  readonly captcha?: z.infer<typeof publicOperationCaptcha>;
  readonly rateLimit?: PublicOperationRateLimit;
  /** The publish-now and both tables whose outside twins the run reads. */
  readonly reads?: ReadonlyArray<string>;
  /** The collect and both tables the run writes. */
  readonly writes?: ReadonlyArray<string>;
  /**
   * #1340 — what the operation does, as data the host executes with core
   * code (`./public-run.ts`): an insert, a list, or a core building block.
   */
  readonly run: PublicRun;
}

const operationName = z.string().regex(/^[a-z_][a-z0-9_]{0,119}$/);

/** One public operation as the signed manifest records it. */
export const publicOperationManifest = z
  .object({
    name: operationName,
    kind: publicOperationKind,
    captcha: publicOperationCaptcha,
    rateLimit: publicOperationRateLimit.optional(),
    /** JSON Schema of the operation's input (from `input`). */
    inputJsonSchema: z.record(z.string(), z.unknown()),
    reads: z.array(identifier).max(32),
    writes: z.array(identifier).max(32),
    /** #1340 — what the host does for the visitor (no plugin code). */
    run: publicRun,
  })
  .strict();

/** One public operation as the signed manifest records it. */
export type PublicOperationManifest = z.infer<typeof publicOperationManifest>;

/** The manifest entry of a defined public operation. */
export function publicOperationManifestOf(op: PublicOperationDef): PublicOperationManifest {
  return {
    name: op.name,
    kind: op.kind,
    captcha: op.captcha ?? "required",
    ...(op.rateLimit ? { rateLimit: { ...op.rateLimit } } : {}),
    // `io: "input"`: what the visitor sends, before any transform.
    inputJsonSchema: z.toJSONSchema(op.input, { io: "input", unrepresentable: "any" }) as Record<
      string,
      unknown
    >,
    reads: [...(op.reads ?? [])],
    writes: [...(op.writes ?? [])],
    run: structuredClone(op.run),
  };
}

/** The declared public operation `name`, or undefined (default deny). */
export function publicOperationOf<T extends { readonly name: string }>(
  publicOperations: ReadonlyArray<T> | undefined,
  name: string,
): T | undefined {
  return (publicOperations ?? []).find((op) => op.name === name);
}

/**
 * The manifest checks of the public surface: unique names, no code
 * operation of the same name, each run against `tables`, and `reads` /
 * `writes` naming only tables a visitor call reaches. Reports through
 * `addIssue` with a path from the manifest's root.
 */
export function checkPublicSurface(
  m: {
    readonly operations: ReadonlyArray<string>;
    readonly publicOperations?: ReadonlyArray<PublicOperationManifest>;
    readonly config?: PluginConfigSchema;
    readonly tables: PluginTables;
    readonly mails?: Readonly<Record<string, { readonly on: object; readonly to: object }>>;
  },
  addIssue: (path: (string | number)[], message: string) => void,
): void {
  const seen = new Set<string>();
  for (const [i, op] of (m.publicOperations ?? []).entries()) {
    if (seen.has(op.name)) {
      addIssue(["publicOperations", i, "name"], `public operation "${op.name}" is declared twice`);
    }
    seen.add(op.name);
    if (m.operations.includes(op.name)) {
      addIssue(
        ["publicOperations", i, "name"],
        `public operation "${op.name}" is also a code operation: a public operation runs only its declared \`run\` (no plugin code reaches the gateway), so remove "${op.name}" from operations or rename the admin-side one`,
      );
    }
    checkPublicRunTables(op, m, (path, message) =>
      addIssue(["publicOperations", i, ...path], message),
    );
    for (const [j, table] of op.reads.entries()) {
      const decl = m.tables[table];
      const kind = decl ? tableDirectionKind(decl) : null;
      if (!decl || (kind !== "publish-now" && kind !== "both") || !visitorReadableColumns(decl))
        addIssue(
          ["publicOperations", i, "reads", j],
          `public operation "${op.name}" reads "${table}": reads names only publish-now and both tables of tables (released rows are read without it)`,
        );
    }
    for (const [j, table] of op.writes.entries()) {
      const decl = m.tables[table];
      const kind = decl ? tableDirectionKind(decl) : null;
      if (kind !== "collect" && kind !== "both")
        addIssue(
          ["publicOperations", i, "writes", j],
          `public operation "${op.name}" writes "${table}": writes names only collect and both tables of tables`,
        );
    }
    if (op.kind === "read" && op.writes.length > 0) {
      addIssue(
        ["publicOperations", i, "writes"],
        `public operation "${op.name}" is a read but writes ${op.writes.join(", ")}: declare it kind "write"`,
      );
    }
  }
}

/**
 * Throw this from a public operation when it refuses the visitor's
 * request ("this form is closed", "invalid credentials"), as opposed to
 * failing. The host answers it as `Rejected` (422) instead of a failure
 * (500), and does not record it as a plugin error. The API gateway's
 * responses carry only the error kind and a request id (#1326); the
 * message is written to the gateway log under that id, never sent. Keep
 * it short and free of anything the visitor did not send.
 */
export class PublicOperationError extends Error {
  override readonly name = "PublicOperationError";
}

/** Whether `e` is a {@link PublicOperationError} (also across bundles). */
export function isPublicOperationError(e: unknown): e is PublicOperationError {
  return e instanceof Error && e.name === "PublicOperationError";
}

/**
 * #1334 — throw this from a public operation when the host instance is at
 * a resource limit the operation guards itself (the auth plugin's bound on
 * concurrent password hashes). The host answers it as `Busy` (503 with a
 * `Retry-After`), so a burst of expensive requests is refused cheaply
 * instead of exhausting the instance's memory. Not recorded as a plugin
 * error: it is the guard working.
 */
export class PublicOperationBusyError extends Error {
  override readonly name = "PublicOperationBusyError";
}

/** Whether `e` is a {@link PublicOperationBusyError} (also across bundles). */
export function isPublicOperationBusyError(e: unknown): e is PublicOperationBusyError {
  return e instanceof Error && e.name === "PublicOperationBusyError";
}
