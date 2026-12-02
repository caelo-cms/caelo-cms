// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the public operations of a plugin of manifest format 2
 * (docs/plugin-tables.md). Each table's direction decides what a run may
 * touch, not a table kind:
 *
 * - an `insert` writes a collect or both table, and only the columns
 *   visitors insert (`visitors.insert`);
 * - a `list`, and the source of a check or an `onlyIf`, reads a publish
 *   table (release: the released rows; now: the outside twin) or the
 *   checks of a both table;
 * - a `fields` column is checked by the host against its released
 *   definition, so a run declares no `form-fields` check;
 * - a block reaches the tables its contract below names, with the columns,
 *   checks, visitor grants and outside indexes it needs, and names the
 *   mails it sends.
 */

import { configLeaves, type PluginConfigSchema } from "./config.js";
import type { PublicBlock, PublicCheck, PublicRun } from "./public-run.js";
import {
  checkColumns,
  columnKind,
  normalizeTableIndexes,
  type PluginTableDecl,
  type PluginTables,
  tableDirectionKind,
} from "./tables.js";

/** What a block needs of one of its tables. */
export interface BlockTableRule {
  /** `both`: visitor state outside; `release`: the Owner's released settings. */
  readonly direction: "both" | "release";
  /** Column → the type it must be declared with. Every one but an `email` is a check (both). */
  readonly columns: Readonly<Record<string, string>>;
  /** Whether the block writes the table (it then needs the visitor grants below). */
  readonly writes: boolean;
  readonly insert?: readonly string[];
  readonly update?: readonly string[];
  readonly delete?: boolean;
  /** Columns the block looks rows up by: an outside index must lead with each. */
  readonly filters?: readonly string[];
  /** Columns that must hold one row each: a unique outside index on exactly that column. */
  readonly unique?: readonly string[];
}

/** A block's contract in format 2: its tables, its options and the mails it sends. */
export interface PublicBlockTablesContract {
  /** Tables by name; a name in angle brackets is taken from that option (`<table>`). */
  readonly tables: Readonly<Record<string, BlockTableRule>>;
  readonly options: Readonly<Record<string, "table" | "column" | "mail" | "hours">>;
  /** Mails it sends, by name or option (`<mail>`): each declared in `mails`, `on: { send: true }`, `to: { recipient: true }`. */
  readonly mails: readonly string[];
}

type AuthTable =
  | "auth_config"
  | "accounts"
  | "sessions"
  | "reset_tokens"
  | "verification_tokens"
  | "login_throttle";

const AUTH_TABLES: Readonly<Record<AuthTable, Omit<BlockTableRule, "writes">>> = {
  auth_config: {
    direction: "release",
    columns: { signup_open: "bool", password_min_length: "int" },
  },
  accounts: {
    direction: "both",
    columns: {
      email: "email",
      email_hash: "hash",
      password_hash: "hash",
      confirmed_at: "timestamp_nullable",
      blocked: "bool",
    },
    insert: ["email", "email_hash", "password_hash"],
    update: ["password_hash", "confirmed_at"],
    filters: ["email_hash"],
    unique: ["email_hash"],
  },
  sessions: {
    direction: "both",
    columns: { account_id: "uuid", token_hash: "hash", expires_at: "timestamp" },
    insert: ["account_id", "token_hash", "expires_at"],
    delete: true,
    filters: ["token_hash", "account_id"],
  },
  reset_tokens: {
    direction: "both",
    columns: {
      account_id: "uuid",
      token_hash: "hash",
      expires_at: "timestamp",
      used_at: "timestamp_nullable",
    },
    insert: ["account_id", "token_hash", "expires_at"],
    update: ["used_at"],
    filters: ["token_hash"],
  },
  verification_tokens: {
    direction: "both",
    columns: {
      account_id: "uuid",
      token_hash: "hash",
      password_hash: "hash",
      expires_at: "timestamp",
      used_at: "timestamp_nullable",
    },
    insert: ["account_id", "token_hash", "password_hash", "expires_at"],
    update: ["used_at"],
    delete: true,
    filters: ["token_hash", "account_id"],
  },
  login_throttle: {
    direction: "both",
    columns: {
      email_hash: "hash",
      failures: "int",
      window_started_at: "timestamp",
      expires_at: "timestamp",
    },
    insert: ["email_hash", "failures", "window_started_at", "expires_at"],
    update: ["failures", "window_started_at", "expires_at"],
    delete: true,
    filters: ["email_hash"],
    unique: ["email_hash"],
  },
};

/** One `visitor-auth` block: the auth tables it reads (`r`) and writes (`w`). */
function authBlock(
  use: Partial<Record<AuthTable, "r" | "w">>,
  mails: readonly string[] = [],
): PublicBlockTablesContract {
  const tables: Record<string, BlockTableRule> = {};
  for (const [t, mode] of Object.entries(use) as [AuthTable, "r" | "w"][])
    tables[t] = { ...AUTH_TABLES[t], writes: mode === "w" };
  return { tables, options: {}, mails };
}

const OPT_IN_TABLE: BlockTableRule = {
  direction: "both",
  columns: {
    email: "email",
    email_hash: "hash",
    confirm_token_hash: "hash",
    confirm_expires_at: "timestamp_nullable",
    confirmed_at: "timestamp_nullable",
  },
  writes: true,
  insert: ["email", "email_hash", "confirm_token_hash", "confirm_expires_at"],
  update: ["confirm_token_hash", "confirm_expires_at", "confirmed_at"],
  filters: ["email_hash", "confirm_token_hash"],
  unique: ["email_hash"],
};

/**
 * The contract of every block a format-2 plugin may activate.
 * `comment-thread.read` is gone: comments are page data now.
 */
export const PUBLIC_BLOCK_TABLE_CONTRACTS: Readonly<
  Partial<Record<PublicBlock, PublicBlockTablesContract>>
> = {
  "visitor-auth.signup": authBlock({ auth_config: "r", accounts: "w", verification_tokens: "w" }, [
    "verify_email",
    "signup_existing_account",
  ]),
  "visitor-auth.verify-email": authBlock({ verification_tokens: "w", accounts: "w" }),
  "visitor-auth.login": authBlock({ login_throttle: "w", accounts: "r", sessions: "w" }),
  "visitor-auth.logout": authBlock({ sessions: "w" }),
  "visitor-auth.me": authBlock({ sessions: "r", accounts: "r" }),
  "visitor-auth.request-password-reset": authBlock({ accounts: "r", reset_tokens: "w" }, [
    "password_reset",
  ]),
  "visitor-auth.reset-password": authBlock({
    auth_config: "r",
    accounts: "w",
    reset_tokens: "w",
    sessions: "w",
  }),
  "double-opt-in.subscribe": {
    tables: { "<table>": OPT_IN_TABLE },
    options: { table: "table", mail: "mail", hours: "hours" },
    mails: ["<mail>"],
  },
  "double-opt-in.confirm": {
    tables: { "<table>": OPT_IN_TABLE },
    options: { table: "table" },
    mails: [],
  },
  "mail.unsubscribe": {
    tables: {
      "<table>": {
        direction: "both",
        columns: { "<column>": "timestamp_nullable" },
        writes: true,
        update: ["<column>"],
      },
    },
    options: { table: "table", column: "column" },
    mails: [],
  },
};

/** A block's format-2 tables with its options' names filled in; null for a block format 2 lacks. */
export function blockTablesOf(
  block: PublicBlock,
  options: Readonly<Record<string, unknown>> | undefined,
): { readonly table: string; readonly rule: BlockTableRule }[] | null {
  const c = PUBLIC_BLOCK_TABLE_CONTRACTS[block];
  if (!c) return null;
  const name = (n: string) => (n.startsWith("<") ? String(options?.[n.slice(1, -1)] ?? "") : n);
  const names = (cols: readonly string[] | undefined) => cols?.map(name);
  return Object.entries(c.tables).map(([t, rule]) => ({
    table: name(t),
    rule: {
      ...rule,
      columns: Object.fromEntries(Object.entries(rule.columns).map(([k, v]) => [name(k), v])),
      ...(rule.insert ? { insert: names(rule.insert) } : {}),
      ...(rule.update ? { update: names(rule.update) } : {}),
      ...(rule.filters ? { filters: names(rule.filters) } : {}),
      ...(rule.unique ? { unique: names(rule.unique) } : {}),
    },
  }));
}

/** The columns of a format-2 table a visitor call reads: published (release, now) or checks (both). */
export function visitorReadableColumns(decl: PluginTableDecl): string[] | null {
  const d = decl.direction;
  if ("publish" in d) return ["id", ...d.publish.columns];
  if ("both" in d) return ["id", ...checkColumns(decl)];
  return null;
}

/**
 * The tables a format-2 run reads through the outside twin and writes
 * (its `reads` / `writes` must cover them). Released rows are read
 * through the published reader, never through `reads`.
 */
export function runTablesOf(
  run: PublicRun,
  tables: PluginTables,
): { reads: Set<string>; writes: Set<string> } {
  const reads = new Set<string>();
  const writes = new Set<string>();
  const outside = (t: string) => {
    const decl = tables[t];
    const kind = decl ? tableDirectionKind(decl) : null;
    return kind === "publish-now" || kind === "both";
  };
  if (run.action === "insert") {
    writes.add(run.table);
    for (const c of run.checks ?? [])
      if ("source" in c && outside(c.source.table)) reads.add(c.source.table);
    if (run.onlyIf && "source" in run.onlyIf && outside(run.onlyIf.source.table))
      reads.add(run.onlyIf.source.table);
  } else if (run.action === "list") {
    if (outside(run.table)) reads.add(run.table);
  } else {
    for (const { table, rule } of blockTablesOf(run.block, run.options) ?? []) {
      if (rule.direction !== "both") continue;
      reads.add(table);
      if (rule.writes) writes.add(table);
    }
  }
  return { reads, writes };
}

/** What `checkPublicRunTables` reads of the manifest. */
export interface TablesRunManifest {
  readonly tables: PluginTables;
  readonly mails?: Readonly<Record<string, { readonly on: object; readonly to: object }>>;
  readonly config?: PluginConfigSchema;
}

/**
 * Lints one public operation's run against a format-2 manifest's `tables`;
 * `issue` receives a path below the operation and a message.
 */
export function checkPublicRunTables(
  op: {
    readonly name: string;
    readonly kind: "read" | "write";
    readonly run: PublicRun;
    readonly reads: readonly string[];
    readonly writes: readonly string[];
  },
  m: TablesRunManifest,
  issue: (path: (string | number)[], message: string) => void,
): void {
  const run = op.run;
  const declOf = (path: (string | number)[], table: string): PluginTableDecl | null => {
    const decl = m.tables[table];
    if (!decl) issue(path, `"${op.name}" names "${table}", which tables does not declare`);
    return decl ?? null;
  };
  /** A table a visitor call reads, and the columns it reads of it. */
  const readable = (path: (string | number)[], table: string, cols: readonly string[]) => {
    const decl = declOf(path, table);
    if (!decl) return;
    const allowed = visitorReadableColumns(decl);
    if (!allowed) {
      issue(
        path,
        `"${op.name}" reads "${table}", a ${tableDirectionKind(decl)} table: a visitor call reads only publish tables (their published columns) and the checks of both tables`,
      );
      return;
    }
    for (const c of cols)
      if (!allowed.includes(c))
        issue(
          path,
          `"${op.name}" reads "${table}.${c}", which a visitor call cannot read: name a published column or a check`,
        );
  };
  if (run.action === "insert") {
    if (op.kind !== "write") issue(["kind"], `"${op.name}" inserts, so it is kind "write"`);
    const decl = declOf(["run", "table"], run.table);
    if (decl) {
      const kind = tableDirectionKind(decl);
      if (kind !== "collect" && kind !== "both")
        issue(
          ["run", "table"],
          `"${op.name}" inserts into "${run.table}", a ${kind} table: visitors insert only into collect and both tables`,
        );
      const insertable = new Set(decl.visitors?.insert ?? []);
      for (const [path, values] of [
        [["run", "values"], run.values],
        [["run", "honeypot", "values"], run.honeypot?.values ?? {}],
      ] as const)
        for (const c of Object.keys(values))
          if (!insertable.has(c))
            issue(
              [...path],
              `"${op.name}" writes "${run.table}.${c}", which visitors.insert does not name`,
            );
    }
    for (const [i, c] of (run.checks ?? []).entries()) checkSource(c, ["run", "checks", i]);
    if (run.onlyIf && "source" in run.onlyIf) {
      if (run.onlyIf.source.of !== undefined)
        issue(["run", "onlyIf", "source", "of"], sourceOfRemoved);
      readable(["run", "onlyIf", "source"], run.onlyIf.source.table, [run.onlyIf.column]);
    }
    if (run.onlyIf && "config" in run.onlyIf) {
      const path = run.onlyIf.config;
      const leaf = configLeaves(m.config ?? {}).find((l) => l.path === path);
      if (!leaf) issue(["run", "onlyIf", "config"], `"${path}" is not a leaf of \`config\``);
      else if (leaf.field.visitorVisible !== true)
        issue(
          ["run", "onlyIf", "config"],
          `"${path}" is not visitor-visible: mark it \`visitorVisible: true\` so its released value reaches the public side`,
        );
    }
  } else if (run.action === "list") {
    if (op.kind !== "read") issue(["kind"], `"${op.name}" only lists, so it is kind "read"`);
    if (run.of !== undefined)
      issue(
        ["run", "of"],
        `run.list.of was removed in manifest format 2: the table's direction decides where it is read`,
      );
    readable(["run", "table"], run.table, [
      ...run.columns,
      ...Object.keys(run.where ?? {}),
      ...(run.orderBy ? [run.orderBy] : []),
    ]);
  } else {
    checkBlock(run, m, op.name, issue);
  }
  const used = runTablesOf(run, m.tables);
  for (const t of used.writes)
    if (!op.writes.includes(t)) issue(["writes"], `"${op.name}" writes "${t}": list it in writes`);
  // A visitor call lists only tables in `reads`, also the ones it writes.
  for (const t of used.reads)
    if (!op.reads.includes(t)) issue(["reads"], `"${op.name}" reads "${t}": list it in reads`);

  function checkSource(c: PublicCheck, path: (string | number)[]): void {
    if (c.check === "not-blank") return;
    if (c.check === "form-fields") {
      issue(
        path,
        `"${op.name}" declares a form-fields check: in manifest format 2 declare the answers column as { fields: { table, key, definition, rowKey } } and the host checks it`,
      );
      return;
    }
    if (c.source.of !== undefined) issue([...path, "source", "of"], sourceOfRemoved);
    readable([...path, "source"], c.source.table, [c.column]);
  }
}

const sourceOfRemoved =
  "source.of was removed in manifest format 2: the table's direction decides where it is read";

/** A block of a format-2 run against its contract. */
function checkBlock(
  run: Extract<PublicRun, { action: "block" }>,
  m: TablesRunManifest,
  opName: string,
  issue: (path: (string | number)[], message: string) => void,
): void {
  const contract = PUBLIC_BLOCK_TABLE_CONTRACTS[run.block];
  if (!contract) {
    issue(
      ["run", "block"],
      `block "${run.block}" does not exist in manifest format 2: comment threads are page data now (docs/plugin-tables.md)`,
    );
    return;
  }
  for (const [key, kind] of Object.entries(contract.options)) {
    const v = run.options?.[key];
    if (
      kind === "hours"
        ? typeof v !== "number" || v < 1 || v > 24 * 30
        : typeof v !== "string" || v.length === 0
    )
      issue(["run", "options", key], `block "${run.block}" needs option "${key}" (${kind})`);
  }
  for (const key of Object.keys(run.options ?? {}))
    if (!(key in contract.options))
      issue(["run", "options", key], `block "${run.block}" takes no option "${key}"`);
  const at = ["run", "block"];
  for (const { table, rule } of blockTablesOf(run.block, run.options) ?? []) {
    if (!table) continue;
    const decl = m.tables[table];
    if (!decl) {
      issue(at, `block "${run.block}" uses table "${table}", which tables does not declare`);
      continue;
    }
    for (const problem of blockTableProblems(table, decl, rule))
      issue(at, `block "${run.block}": ${problem}`);
  }
  for (const name of contract.mails) {
    const mail = name.startsWith("<") ? String(run.options?.[name.slice(1, -1)] ?? "") : name;
    if (!mail) continue;
    const decl = m.mails?.[mail];
    if (!decl)
      issue(at, `block "${run.block}" of "${opName}" sends mail "${mail}": declare it in mails`);
    else if (!("send" in decl.on) || !("recipient" in decl.to))
      issue(
        at,
        `mail "${mail}" is sent by block "${run.block}", which names the address: declare it with on: { send: true } and to: { recipient: true }`,
      );
  }
}

/** What one table lacks for a block rule; empty when it fits. */
function blockTableProblems(table: string, decl: PluginTableDecl, rule: BlockTableRule): string[] {
  const problems: string[] = [];
  const d = decl.direction;
  if (rule.direction === "release") {
    if (!("publish" in d) || d.publish.when !== "release")
      return [
        `"${table}" must be a publish release table (direction { publish: { when: "release" } })`,
      ];
  } else if (!("both" in d)) {
    return [`"${table}" must be a both table (direction { both: … })`];
  }
  for (const [c, type] of Object.entries(rule.columns)) {
    const spec = decl.columns[c];
    if (spec === undefined) {
      problems.push(`"${table}" must declare column "${c}" (${type})`);
      continue;
    }
    const kind = typeof spec === "string" ? spec : columnKind(spec);
    if (kind !== type) problems.push(`"${table}.${c}" must be ${type}, not ${kind}`);
    if ("publish" in d && !d.publish.columns.includes(c))
      problems.push(`"${table}.${c}" must be published (publish.columns)`);
    if ("both" in d && type !== "email" && !(c in d.both.checks))
      problems.push(`"${table}.${c}" must be a check (direction.both.checks)`);
  }
  if (rule.writes) {
    const visitors = decl.visitors;
    for (const [list, cols] of [
      ["insert", rule.insert],
      ["update", rule.update],
    ] as const)
      for (const c of cols ?? [])
        if (!(visitors?.[list] ?? []).includes(c))
          problems.push(`"${table}": visitors.${list} must name "${c}"`);
    if (rule.delete && visitors?.delete !== true)
      problems.push(`"${table}": visitors.delete must be true`);
  }
  const outsideIndexes = normalizeTableIndexes(decl.indexes).filter((i) => i.outside);
  for (const f of rule.filters ?? [])
    if (!outsideIndexes.some((i) => i.columns[0] === f))
      problems.push(
        `"${table}" is read by "${f}": declare indexes: [{ columns: ["${f}"], outside: true }]`,
      );
  for (const u of rule.unique ?? [])
    if (!outsideIndexes.some((i) => i.unique && i.columns.length === 1 && i.columns[0] === u))
      problems.push(
        `"${table}" holds one row per "${u}": declare indexes: [{ columns: ["${u}"], unique: true, outside: true }]`,
      );
  return problems;
}
