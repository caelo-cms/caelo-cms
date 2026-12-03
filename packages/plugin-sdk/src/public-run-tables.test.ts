// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { type PublicRun, publicRun } from "./public-run.js";
import { checkPublicRunTables, runTablesOf } from "./public-run-tables.js";
import type { PluginTables } from "./tables.js";

const TABLES = {
  inbox: {
    description: "Visitor messages.",
    columns: { text: "text", secret: "string" },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["text"] },
    retention: { live: "30d" },
    dailyCap: 10,
  },
  subscribers: {
    description: "Subscribers.",
    columns: {
      email: "email",
      email_hash: "hash",
      confirm_token_hash: "hash",
      confirm_expires_at: "timestamp_nullable",
      confirmed_at: "timestamp_nullable",
    },
    direction: {
      both: {
        within: "1h",
        checks: {
          email_hash: "row",
          confirm_token_hash: "row",
          confirm_expires_at: "row",
          confirmed_at: "row",
        },
      },
    },
    visitors: {
      insert: ["email", "email_hash", "confirm_token_hash", "confirm_expires_at"],
      update: ["confirm_token_hash", "confirm_expires_at", "confirmed_at"],
    },
    retention: { live: "forever" },
    dailyCap: 10,
    indexes: [
      { columns: ["email_hash"], unique: true, outside: true },
      { columns: ["confirm_token_hash"], outside: true },
    ],
  },
  notices: {
    description: "Notices.",
    columns: { title: "string", body: "text" },
    direction: { publish: { when: "now", columns: ["title"] } },
  },
  forms: {
    description: "Forms.",
    columns: { title: "string", open: "bool" },
    direction: { publish: { when: "release", columns: ["title", "open"] } },
  },
} as const satisfies PluginTables;

const MAILS = {
  confirm: { on: { send: true }, to: { recipient: true } },
  team: { on: { insert: "inbox" }, to: { team: "contact.to" } },
};

function lint(run: PublicRun, reads: string[] = [], writes: string[] = []): string[] {
  const out: string[] = [];
  const kind = run.action === "list" ? "read" : "write";
  checkPublicRunTables(
    { name: "op", kind, run, reads, writes },
    { tables: TABLES, mails: MAILS },
    (_p, m) => out.push(m),
  );
  return out;
}

const insert = (table: string, values: Record<string, unknown>): PublicRun =>
  ({ action: "insert", table, values, answer: {} }) as PublicRun;

describe("format-2 public runs (#1893)", () => {
  it("accepts an insert of visitor columns into a collect table", () => {
    expect(lint(insert("inbox", { text: { from: "input", field: "t" } }), [], ["inbox"])).toEqual(
      [],
    );
  });

  it("refuses an insert into a publish table and a column visitors do not insert", () => {
    expect(
      lint(insert("notices", { title: { from: "const", value: "x" } }), [], ["notices"]).join(),
    ).toContain("visitors insert only into collect and both tables");
    expect(
      lint(insert("inbox", { secret: { from: "const", value: "x" } }), [], ["inbox"]).join(),
    ).toContain("visitors.insert does not name");
  });

  it("reads publish columns and checks only, never a collect table or a collected column", () => {
    const list = (table: string, columns: string[]): PublicRun => ({
      action: "list",
      table,
      limit: 10,
      columns,
      as: "rows",
    });
    expect(lint(list("notices", ["title"]), ["notices"])).toEqual([]);
    expect(lint(list("forms", ["title"]))).toEqual([]);
    expect(lint(list("notices", ["body"]), ["notices"]).join()).toContain('"notices.body"');
    expect(lint(list("subscribers", ["email"]), ["subscribers"]).join()).toContain(
      '"subscribers.email"',
    );
    expect(lint(list("inbox", ["text"])).join()).toContain("a collect table");
    expect(lint({ ...list("forms", ["title"]), of: "adminSchema" } as PublicRun).join()).toContain(
      "run.list.of was removed",
    );
  });

  it("refuses a form-fields check and a source naming `of`", () => {
    const run = {
      ...insert("inbox", { text: { from: "input", field: "t" } }),
      checks: [
        {
          check: "form-fields",
          field: "a",
          source: { table: "forms" },
          keyColumn: "id",
          keyField: "f",
          definitionColumn: "title",
          missing: "x",
        },
        {
          check: "equals-row",
          field: "a",
          source: { table: "forms", of: "adminSchema" },
          column: "open",
          refusal: "x",
        },
      ],
    } as PublicRun;
    const issues = lint(run, [], ["inbox"]).join("\n");
    expect(issues).toContain("declare the answers column as { fields");
    expect(issues).toContain("source.of was removed");
  });

  it("checks a block's tables, mails and the reads it needs", () => {
    const subscribe = {
      action: "block",
      block: "double-opt-in.subscribe",
      options: { table: "subscribers", mail: "confirm", hours: 48 },
    } as PublicRun;
    expect(runTablesOf(subscribe, TABLES)).toEqual({
      reads: new Set(["subscribers"]),
      writes: new Set(["subscribers"]),
    });
    expect(lint(subscribe, ["subscribers"], ["subscribers"])).toEqual([]);
    expect(lint(subscribe, [], ["subscribers"]).join()).toContain("list it in reads");
    const teamMail = { ...subscribe, options: { table: "subscribers", mail: "team", hours: 48 } };
    expect(lint(teamMail as PublicRun, ["subscribers"], ["subscribers"]).join()).toContain(
      "on: { send: true } and to: { recipient: true }",
    );
    const onInbox = { ...subscribe, options: { table: "inbox", mail: "confirm", hours: 48 } };
    expect(lint(onInbox as PublicRun, ["inbox"], ["inbox"]).join()).toContain(
      '"inbox" must be a both table',
    );
  });

  it("names what a block's table lacks: a type, a check, a grant, an index", () => {
    const tables = {
      ...TABLES,
      subscribers: {
        ...TABLES.subscribers,
        columns: { ...TABLES.subscribers.columns, confirmed_at: "string" },
        visitors: { insert: ["email", "email_hash"] },
        indexes: [],
      },
    } as unknown as PluginTables;
    const out: string[] = [];
    checkPublicRunTables(
      {
        name: "op",
        kind: "write",
        run: { action: "block", block: "double-opt-in.confirm", options: { table: "subscribers" } },
        reads: ["subscribers"],
        writes: ["subscribers"],
      },
      { tables },
      (_p, m) => out.push(m),
    );
    const text = out.join("\n");
    expect(text).toContain('"subscribers.confirmed_at" must be timestamp_nullable, not string');
    expect(text).toContain('visitors.insert must name "confirm_token_hash"');
    expect(text).toContain('visitors.update must name "confirmed_at"');
    expect(text).toContain('declare indexes: [{ columns: ["email_hash"], outside: true }]');
    expect(text).toContain("unique: true, outside: true");
  });

  it("refuses the removed comment-thread block with its next step (#1895)", () => {
    const r = publicRun.safeParse({ action: "block", block: "comment-thread.read" });
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.message).join()).toContain(
      "comment-thread.read was removed (#1895): approved comments are page data",
    );
  });
});
