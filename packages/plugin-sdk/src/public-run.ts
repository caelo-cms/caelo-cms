// SPDX-License-Identifier: MPL-2.0

/**
 * #1340 (epic #763 E2-B) — what a public operation DOES, as data.
 *
 * No plugin code runs in the API gateway: every entry of `publicOperations`
 * carries a `run` declaration the host executes with core code. A run is
 * one of:
 *
 *   - `insert` — one row into a table the plugin owns (an inbox or its
 *     visitor state), its values taken from the validated input, the
 *     consented visitor id, constants or the clock; with checks against
 *     published data before it, a honeypot that answers like success and
 *     stores nothing (or a marked row), and drop patterns that answer like
 *     success and store nothing when a field looks like personal data;
 *   - `list` — rows of a table visitors may read (a published one, or the
 *     checks of a both table), filtered by input, ordered and bounded,
 *     only the named columns;
 *   - `block` — a core building block the plugin activates and configures:
 *     visitor accounts and sessions, double opt-in, a signed unsubscribe
 *     link. The code is core's (CLAUDE.md §2: the visitor login core stays
 *     locked from AI regeneration); the plugin chooses.
 *
 * The manifest checks every declaration against the plugin's `tables`
 * (`checkPublicRunTables`, `public-run-tables.ts`): a table the plugin does
 * not declare, a column a table does not have, a table whose direction
 * does not allow the action, or a block whose tables are missing is a
 * manifest error, and Postgres grants the visitor role exactly what each
 * direction allows on top.
 */

import { z } from "zod";

const identifier = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);
/** A field of the validated input: a top-level key, or `a.b` one level down. */
const inputField = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}(\.[A-Za-z_][A-Za-z0-9_]{0,63})?$/);
/** Words a visitor never sees (the gateway logs them under the request id). */
const refusal = z.string().min(1).max(200);
const jsonScalar = z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]);

/** Where one value of a run comes from. */
export const publicValueRef = z.discriminatedUnion("from", [
  z
    .object({
      from: z.literal("input"),
      field: inputField,
      /** Trim surrounding whitespace (strings only). */
      trim: z.boolean().optional(),
      /** An absent field leaves the column (or the filter) out instead of failing. */
      optional: z.boolean().optional(),
      /** The value an absent field stands for (a form submitted outside a page: ""). */
      orElse: jsonScalar.optional(),
      /** Each element of an array once, in first-seen order. */
      distinct: z.boolean().optional(),
    })
    .strict(),
  /** The consented visitor id, or null without consent (#677). */
  z.object({ from: z.literal("visitor"), key: z.literal("id") }).strict(),
  z
    .object({ from: z.literal("const"), value: z.union([jsonScalar, z.array(jsonScalar).max(32)]) })
    .strict(),
  /** The time of the request (ISO 8601). */
  z.object({ from: z.literal("now") }).strict(),
  /** The day of the request (UTC, `YYYY-MM-DD`). */
  z.object({ from: z.literal("today") }).strict(),
]);
export type PublicValueRef = z.infer<typeof publicValueRef>;

/**
 * Removed (#1895): where a run reads a table follows from the table's
 * direction. Declared only so a run that still names `of` is refused with
 * that next step.
 */
const removedOf = z
  .never({
    error:
      "of was removed (#1895): the table's direction in `tables` decides where a run reads it (docs/plugin-tables.md); remove it",
  })
  .optional();

/** A table a check reads; its direction decides where (`public-run-tables.ts`). */
const tableSource = z.object({ table: identifier, of: removedOf }).strict();

/** A condition the input must meet before an insert; a failed one refuses the visitor (422). */
export const publicCheck = z.discriminatedUnion(
  "check",
  [
    /** The (string) field holds more than whitespace. */
    z.object({ check: z.literal("not-blank"), field: inputField, refusal }).strict(),
    /** The field equals `column` of the source's (first) row. */
    z
      .object({
        check: z.literal("equals-row"),
        field: inputField,
        source: tableSource,
        column: identifier,
        refusal,
      })
      .strict(),
    /** Every element of the (array) field is a value of `column` in the source. */
    z
      .object({
        check: z.literal("all-in"),
        field: inputField,
        source: tableSource,
        column: identifier,
        refusal,
      })
      .strict(),
  ],
  {
    // #1895 — the check a release removed, refused with its next step.
    error: (issue) =>
      (issue.input as { check?: unknown } | undefined)?.check === "form-fields"
        ? "form-fields was removed (#1895): declare the answers column as { fields: { table, key, definition, rowKey } } in `tables`, and the host checks each answer against the released definition (docs/plugin-tables.md)"
        : undefined,
  },
);
export type PublicCheck = z.infer<typeof publicCheck>;

/** The answer of a run: constants, and the inserted row's id. */
const answerValue = z.union([jsonScalar, z.object({ from: z.literal("inserted-id") }).strict()]);
export const publicAnswer = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
  answerValue,
);
export type PublicAnswer = z.infer<typeof publicAnswer>;

/**
 * Patterns of personal data a field must not carry into an inbox; a match
 * answers like success and stores nothing (site-search queries).
 */
export const PUBLIC_DROP_PATTERNS = ["email", "phone", "long-number"] as const;
export type PublicDropPattern = (typeof PUBLIC_DROP_PATTERNS)[number];

/** The core building blocks a plugin may activate (see packages/plugin-host/src/public-blocks/). */
export const PUBLIC_BLOCKS = [
  "visitor-auth.signup",
  "visitor-auth.verify-email",
  "visitor-auth.login",
  "visitor-auth.logout",
  "visitor-auth.me",
  "visitor-auth.request-password-reset",
  "visitor-auth.reset-password",
  "double-opt-in.subscribe",
  "double-opt-in.confirm",
  "mail.unsubscribe",
] as const;
export type PublicBlock = (typeof PUBLIC_BLOCKS)[number];

/** What one public operation does. */
export const publicRun = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("insert"),
      table: identifier,
      values: z.record(identifier, publicValueRef),
      checks: z.array(publicCheck).max(8).optional(),
      /**
       * The honeypot field bots fill: when it holds anything, the visitor
       * gets `answer` and `store: "nothing"` stores nothing, `"marked"`
       * stores the row with `values` overriding the run's.
       */
      honeypot: z
        .object({
          field: inputField,
          store: z.enum(["nothing", "marked"]),
          values: z.record(identifier, publicValueRef).optional(),
          answer: publicAnswer,
        })
        .strict()
        .optional(),
      /**
       * Store only while `column` of the source's (first) row equals
       * `equals` — a switch the Owner sets in published data (search
       * counting on or off) — or, with `config` (#1655), while the
       * plugin's released value of that config leaf equals it (a leaf
       * marked `visitorVisible`, published with the release, so the switch
       * goes live exactly with the Publish live that ships it). Otherwise
       * the visitor gets `answer` and nothing is stored; no refusal tells a
       * visitor the switch is off.
       */
      onlyIf: z
        .union([
          z
            .object({
              source: tableSource,
              column: identifier,
              equals: jsonScalar,
              answer: publicAnswer,
            })
            .strict(),
          z
            .object({
              config: z
                .string()
                .regex(/^[a-z][a-z0-9_]{0,47}(\.[a-z][a-z0-9_]{0,47}){0,2}$/, "a config leaf path"),
              equals: jsonScalar,
              answer: publicAnswer,
            })
            .strict(),
        ])
        .optional(),
      /** Any of these fields looking like personal data answers `answer` and stores nothing. */
      drop: z
        .object({
          fields: z.array(inputField).min(1).max(8),
          patterns: z.array(z.enum(PUBLIC_DROP_PATTERNS)).min(1).max(PUBLIC_DROP_PATTERNS.length),
          answer: publicAnswer,
        })
        .strict()
        .optional(),
      answer: publicAnswer,
    })
    .strict(),
  z
    .object({
      action: z.literal("list"),
      table: identifier,
      of: removedOf,
      where: z.record(identifier, publicValueRef).optional(),
      orderBy: identifier.optional(),
      orderDir: z.enum(["asc", "desc"]).optional(),
      limit: z.number().int().min(1).max(1000),
      columns: z.array(identifier).min(1).max(32),
      /** The answer's key the rows go under (`{ [as]: rows }`). */
      as: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
    })
    .strict(),
  z
    .object({
      action: z.literal("block"),
      block: z.enum(PUBLIC_BLOCKS, {
        // #1895 — the one block a release removed, refused with its next step.
        error: (issue) =>
          issue.input === "comment-thread.read"
            ? "comment-thread.read was removed (#1895): approved comments are page data — declare a list source over the comments table and show it with a module template (docs/plugin-page-data.md)"
            : undefined,
      }),
      /** The block's settings (see its contract); validated by the block. */
      options: z.record(z.string(), z.union([jsonScalar, z.array(jsonScalar).max(32)])).optional(),
    })
    .strict(),
]);
export type PublicRun = z.infer<typeof publicRun>;

/**
 * Whether the part after an `@` (up to the next `@`) is a domain: a dot with
 * at least one character on each side. The first dot past the first
 * character decides: if it is the last character, no dot qualifies.
 */
function hasDomainDot(domain: string): boolean {
  const dot = domain.indexOf(".", 1);
  return dot !== -1 && dot < domain.length - 1;
}

/**
 * Whether `value` is an e-mail address as a form field takes it: one `@`,
 * something before it, a domain with a dot after it, no whitespace. Written
 * with indexOf, linear in the length: the regex `^[^\s@]+@[^\s@]+\.[^\s@]+$`
 * backtracks polynomially on visitor input like `a@a.a.a.a…` (CodeQL).
 */
export function isEmailAddress(value: string): boolean {
  if (/\s/.test(value)) return false;
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@")) return false;
  return hasDomainDot(value.slice(at + 1));
}

/**
 * Whether `text` contains something shaped like an e-mail address anywhere
 * (`[^\s@]+@[^\s@]+\.[^\s@]+`), in linear time: within each run without
 * whitespace, an `@` with a character before it and a domain after it.
 */
function containsEmailAddress(text: string): boolean {
  for (const token of text.split(/\s+/)) {
    const parts = token.split("@");
    for (let i = 0; i + 1 < parts.length; i++) {
      if ((parts[i] as string).length > 0 && hasDomainDot(parts[i + 1] as string)) return true;
    }
  }
  return false;
}
/**
 * A phone number starts like one (`+49`, a national `0…`, an area code in
 * brackets) and carries at least seven digits; two years side by side
 * ("2024 2025") do not.
 */
const PHONE = /(?:\+\d|\b0\d|\(\d{2,5}\))[\d\s()./-]{5,}\d/;
/** Six digits in a row (an order, customer or card number), separators `.-/` inside ignored. */
const LONG_NUMBER = /\d{6,}/;
/** Card and IBAN groups: four groups of four digits apart by spaces. */
const DIGIT_GROUPS = /\b\d{4}(?: \d{4}){3}\b/;

/** Whether `text` looks like one of the patterns (an address, a phone number, a long digit run). */
export function matchesDropPattern(text: string, patterns: readonly PublicDropPattern[]): boolean {
  for (const p of patterns) {
    if (p === "email" && containsEmailAddress(text)) return true;
    if (p === "phone") {
      const m = PHONE.exec(text);
      if (m && m[0].replace(/\D/g, "").length >= 7) return true;
    }
    if (p === "long-number") {
      if (LONG_NUMBER.test(text.replace(/(?<=\d)[./-](?=\d)/g, ""))) return true;
      if (DIGIT_GROUPS.test(text)) return true;
    }
  }
  return false;
}
