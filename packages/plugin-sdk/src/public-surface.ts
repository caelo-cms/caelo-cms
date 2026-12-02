// SPDX-License-Identifier: MPL-2.0

/**
 * The public-operation contract and the table kinds (issue #1332, epic
 * #763 decisions E4, E10, E12).
 *
 * Everything a visitor can reach is declared here, as data the Owner
 * reviews and the host enforces, never as code:
 *
 * - **Public operations are objects.** `{name, kind, input, captcha,
 *   rateLimit, reads, writes}`. The host validates the visitor's input
 *   against `input` BEFORE the handler runs, so a handler never sees a
 *   value of the wrong type. `captcha` is `"required"` unless the plugin
 *   says `"none"`: a write without a proof-of-work bound to this exact
 *   operation (`<slug>.<name>`) is refused by the host, not by the
 *   plugin. `"none"` is a reviewed declaration in the manifest, never a
 *   runtime switch.
 * - **Every public table has one kind**, and Postgres enforces it with
 *   GRANTs generated from it (plugin-sandbox `publicTableGrants`), because
 *   the public side is assumed compromised
 *   (docs/dev/public-admin-boundary.md):
 *
 *   | kind            | holds                                    | `public_role` may |
 *   |-----------------|------------------------------------------|-------------------|
 *   | `published`     | what the admin decided visitors see      | SELECT            |
 *   | `inbox`         | what visitors send in (submissions)      | INSERT            |
 *   | `visitor-state` | the visitor's own state (accounts, votes) | SELECT, INSERT, UPDATE, DELETE |
 *   | `private`       | internal plugin data                     | nothing           |
 *
 *   The admin keeps full access to all four (it moderates the inbox and
 *   writes the published rows).
 * - **A lint refuses the shapes the GRANTs would break at runtime:** a
 *   public operation reading an inbox or private table, writing a
 *   published or private one, or a `read` operation that writes.
 * - **`requires: ["email"]`** says the plugin cannot work without a mail
 *   transport; activating it without one fails with the setup step.
 *
 * @example
 * ```ts
 * definePlugin({
 *   slug: "reviews", version: "1.0.0", tier: 2,
 *   schema: {
 *     reviews: { page_id: "uuid", stars: "int", body: "text", created_at: "timestamp" },
 *     review_summary: { page_id: "uuid", average: "int" },
 *   },
 *   tableKinds: { reviews: "inbox", review_summary: "published" },
 *   publicOperations: [
 *     {
 *       name: "submit",
 *       kind: "write",
 *       input: z.object({ pageId: z.string().uuid(), stars: z.number().int().min(1).max(5), body: z.string().max(2000) }).strict(),
 *       rateLimit: { max: 5, windowSeconds: 60 },
 *       writes: ["reviews"],
 *     },
 *     { name: "summary", kind: "read", captcha: "none", input: z.object({ pageId: z.string().uuid() }).strict(), reads: ["review_summary"] },
 *   ],
 *   operations: { submit: async (ctx, args) => …, summary: async (ctx, args) => … },
 * });
 * ```
 */

import { z } from "zod";
import type { PluginConfigSchema } from "./config.js";
import { checkPublicRun, type PublicRun, publicRun } from "./public-run.js";
import { checkPublicRunTables, visitorReadableColumns } from "./public-run-tables.js";
import { type PluginTables, tableDirectionKind } from "./tables.js";

/** The four kinds a public (`schema`) table can have. */
export const PLUGIN_TABLE_KINDS = ["published", "inbox", "visitor-state", "private"] as const;

/** One table kind. See the table at the top of this file. */
export const pluginTableKind = z.enum(PLUGIN_TABLE_KINDS);

/** One table kind. */
export type PluginTableKind = z.infer<typeof pluginTableKind>;

const identifier = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);

/** Table → kind, one entry per table of the plugin's `schema`. */
export const pluginTableKinds = z.record(identifier, pluginTableKind);

/** Table → kind, one entry per table of the plugin's `schema`. */
export type PluginTableKinds = z.infer<typeof pluginTableKinds>;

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
  /** Tables of `schema` the handler reads with `ctx.query`. */
  readonly reads?: ReadonlyArray<string>;
  /** Tables of `schema` the handler writes with `ctx.query`. */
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

/** What visitors may do with each kind, as the GRANTs grant it. */
const VISITOR_READABLE: ReadonlySet<PluginTableKind> = new Set(["published", "visitor-state"]);
const VISITOR_WRITABLE: ReadonlySet<PluginTableKind> = new Set(["inbox", "visitor-state"]);

/**
 * The manifest checks of the public surface, shared by the manifest
 * schema (both tiers) and the tests. Reports through `addIssue` like
 * `checkPluginIndexes`.
 */
export function checkPublicSurface(
  m: {
    readonly schema: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    readonly adminSchema?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    readonly tableKinds?: Readonly<Record<string, PluginTableKind>>;
    readonly visitorProjection?: Readonly<Record<string, readonly string[]>>;
    readonly requestedCapabilities?: readonly string[];
    readonly mailTemplates?: Readonly<Record<string, unknown>>;
    readonly operations: ReadonlyArray<string>;
    readonly publicOperations?: ReadonlyArray<PublicOperationManifest>;
    readonly config?: PluginConfigSchema;
    /** Epic #1893 — manifest format 2: the runs are checked against `tables`. */
    readonly tables?: PluginTables;
    readonly mails?: Readonly<Record<string, { readonly on: object; readonly to: object }>>;
  },
  addIssue: (path: (string | number)[], message: string) => void,
): void {
  if (m.tables) {
    checkPublicSurfaceTables({ ...m, tables: m.tables }, addIssue);
    return;
  }
  const kinds = m.tableKinds ?? {};
  for (const table of Object.keys(m.schema)) {
    if (!(table in kinds)) {
      addIssue(
        ["tableKinds", table],
        `table "${table}" has no kind: declare it in tableKinds as published, inbox, visitor-state or private — the database grants visitors exactly what the kind allows`,
      );
    }
  }
  for (const table of Object.keys(kinds)) {
    if (!(table in m.schema)) {
      addIssue(["tableKinds", table], `tableKinds names "${table}", which schema does not declare`);
    }
  }
  const seen = new Set<string>();
  for (const [i, op] of (m.publicOperations ?? []).entries()) {
    if (seen.has(op.name)) {
      addIssue(["publicOperations", i, "name"], `public operation "${op.name}" is declared twice`);
    }
    seen.add(op.name);
    // #1340 — no plugin code answers a visitor: the run is the operation.
    if (m.operations.includes(op.name)) {
      addIssue(
        ["publicOperations", i, "name"],
        `public operation "${op.name}" is also a code operation: a public operation runs only its declared \`run\` (no plugin code reaches the gateway), so remove "${op.name}" from operations or rename the admin-side one`,
      );
    }
    checkPublicRun(op, m, (path, message) => addIssue(["publicOperations", i, ...path], message));
    for (const [list, allowed, verb] of [
      ["reads", VISITOR_READABLE, "read"],
      ["writes", VISITOR_WRITABLE, "write"],
    ] as const) {
      for (const [j, table] of op[list].entries()) {
        const kind = kinds[table];
        if (!(table in m.schema)) {
          addIssue(
            ["publicOperations", i, list, j],
            `public operation "${op.name}" ${list} "${table}", which schema does not declare`,
          );
        } else if (kind !== undefined && !allowed.has(kind)) {
          addIssue(
            ["publicOperations", i, list, j],
            `public operation "${op.name}" cannot ${verb} the ${kind} table "${table}": visitors may read only published and visitor-state tables and write only inbox and visitor-state tables`,
          );
        }
      }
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
 * The public surface of a format-2 plugin: unique names, no code operation
 * of the same name, each run against `tables`, and `reads` / `writes`
 * naming only tables a visitor call reaches.
 */
function checkPublicSurfaceTables(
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
