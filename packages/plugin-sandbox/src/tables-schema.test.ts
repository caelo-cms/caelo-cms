// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the DDL of a format-2 plugin's `tables`: a snapshot per
 * direction on each side, and the properties a reviewer must not miss in
 * a snapshot diff (who may write which column, the no-branch constraint,
 * the pending trigger, the source indexes and the index cleanup).
 */

import { describe, expect, it } from "bun:test";
import {
  declaredListSource,
  type PluginDeclaredSource,
  type PluginTables,
  pluginTables,
} from "@caelo-cms/plugin-sdk";
import { DEFAULT_INSTALL_NAMES } from "@caelo-cms/shared";
import { adminGrantTarget, publicGrantTargets } from "./schema.js";
import {
  adminTablesFromSpec,
  adminTwinRowPredicate,
  declaredSourceIndexColumns,
  declaredSourceRowPredicate,
  NEVER_BRANCHED_CONSTRAINT,
  outsideTablesFromSpec,
  SOURCE_INDEX_PREFIX,
  sourceIndexName,
} from "./tables-schema.js";

const PLUGIN_ID = "11111111-1111-4111-8111-111111111111";
const ROLES = DEFAULT_INSTALL_NAMES.roles;
const ADMIN = adminGrantTarget(ROLES);
const LIVE = publicGrantTargets(ROLES).live;
const STAGING = publicGrantTargets(ROLES).staging;

const TABLES = pluginTables.parse({
  forms: {
    description: "Form definitions.",
    columns: {
      title: "string",
      fields: "jsonb",
      notify: { list: "email", max: 5 },
      page: "ref:pages:cascade",
    },
    direction: { publish: { when: "release", columns: ["title", "fields"] } },
  },
  submissions: {
    description: "Form submissions.",
    columns: {
      page_id: "uuid",
      form_id: "uuid",
      answers: { fields: { table: "forms", key: "id", definition: "fields", rowKey: "form_id" } },
      contact: "email",
      status: "enum:new,approved,spam",
      author: "string",
      tags: { list: "string", max: 4, maxLength: 20 },
    },
    direction: { collect: { within: "24h" } },
    visitors: { insert: ["page_id", "form_id", "answers", "contact", "author", "tags"] },
    team: { update: ["status"], delete: true },
    retention: { live: "365d" },
    dailyCap: 5000,
    indexes: [["form_id", "created_at"]],
  },
  subscribers: {
    description: "Newsletter subscribers.",
    columns: {
      email: "email",
      email_hash: "hash",
      confirmed: "bool",
      confirm_expires_at: "timestamp",
      name: "string",
    },
    direction: {
      both: {
        within: "1h",
        checks: { email_hash: "row", confirmed: "row", confirm_expires_at: "row" },
      },
    },
    visitors: {
      insert: ["email", "email_hash", "name", "confirm_expires_at"],
      update: ["confirmed"],
      delete: true,
    },
    retention: { live: "forever" },
    dailyCap: 1000,
    indexes: [{ columns: ["email_hash"], unique: true, outside: true }, ["confirmed"]],
  },
  ratings: {
    description: "Average rating per page, published at once.",
    columns: { page_id: "uuid", average: "int", votes: "int", internal: "text" },
    direction: { publish: { when: "now", columns: ["page_id", "average", "votes"] } },
    indexes: [{ columns: ["page_id"], outside: true }],
  },
  notes: {
    description: "Moderation notes.",
    columns: { note: "text" },
    direction: { adminOnly: { draft: false } },
  },
}) as PluginTables;

const SOURCES = [
  declaredListSource.parse({
    name: "approved_entries",
    label: "Approved entries",
    description: "The approved entries of this page.",
    from: {
      table: "submissions",
      key: { page: "page_id" },
      where: { status: "approved" },
      order: [{ column: "created_at", dir: "desc" }],
      max: 100,
    },
    fields: { author: { column: "author", type: "text", label: "Author" } },
  }),
  declaredListSource.parse({
    name: "form_titles",
    label: "Forms",
    description: "Every form's title.",
    from: { table: "forms", key: "site", order: [{ column: "title", dir: "asc" }], max: 50 },
    fields: { title: { column: "title", type: "text", label: "Title" } },
  }),
] as PluginDeclaredSource[];

function admin(tables: PluginTables = TABLES): string {
  return adminTablesFromSpec({
    pluginId: PLUGIN_ID,
    slug: "forms",
    tables,
    sources: SOURCES,
    target: ADMIN,
  }).sql;
}

function outside(target = LIVE, tables: PluginTables = TABLES): string {
  return outsideTablesFromSpec({ pluginId: PLUGIN_ID, slug: "forms", tables, target }).sql;
}

/** The statements of one table (they are emitted as one block per table). */
function block(sql: string, table: string): string {
  const found = sql
    .split("\n\n")
    .find((b) => b.startsWith(`CREATE TABLE IF NOT EXISTS "plugin_forms"."${table}"`));
  if (!found) throw new Error(`no block for ${table}`);
  return found;
}

function only(tables: readonly string[]): PluginTables {
  return Object.fromEntries(Object.entries(TABLES).filter(([t]) => tables.includes(t)));
}

describe("admin twin", () => {
  for (const table of ["forms", "submissions", "subscribers", "ratings", "notes"]) {
    it(`emits the ${table} table (${table === "forms" ? "publish release" : table === "submissions" ? "collect" : table === "subscribers" ? "both" : table === "ratings" ? "publish now" : "admin only"})`, () => {
      expect(block(admin(), table)).toMatchSnapshot();
    });
  }

  it("grants only the admin role and adds the projection trigger to released tables", () => {
    const sql = admin();
    for (const m of sql.matchAll(/\bTO\s+([a-z_]+)\s*;/g)) expect(m[1]).toBe(ADMIN.adminRole);
    expect(sql).toContain(
      `CREATE TRIGGER caelo_projection AFTER INSERT OR UPDATE OR DELETE ON "plugin_forms"."forms"`,
    );
    expect(sql).toContain(
      `DROP TRIGGER IF EXISTS caelo_projection ON "plugin_forms"."submissions";`,
    );
  });

  it("keeps branch rows out of tables without a draft, and allows them with one", () => {
    expect(block(admin(), "submissions")).toContain(
      `ADD CONSTRAINT "${NEVER_BRANCHED_CONSTRAINT}" CHECK (caelo_chat_branch_id IS NULL)`,
    );
    expect(block(admin(), "notes")).toContain(`ADD CONSTRAINT "${NEVER_BRANCHED_CONSTRAINT}"`);
    expect(block(admin(), "forms")).toContain(
      `DROP CONSTRAINT IF EXISTS "${NEVER_BRANCHED_CONSTRAINT}"`,
    );
  });

  it("gives tables with an environment the environment and its index; collect and both the collected time", () => {
    const sub = block(admin(), "submissions");
    expect(sub).toContain("environment text NOT NULL CHECK (environment IN ('live', 'staging'))");
    expect(sub).toContain("caelo_collected_at timestamptz NULL");
    expect(block(admin(), "ratings")).toContain("environment text NOT NULL");
    expect(block(admin(), "ratings")).not.toContain("caelo_collected_at");
    expect(block(admin(), "forms")).not.toContain("environment");
  });

  it("indexes declared sources with the rows they show, and drops stale host indexes of both prefixes", () => {
    const sub = block(admin(), "submissions");
    const name = sourceIndexName(
      "approved_entries",
      "submissions",
      ["page_id", "status", "created_at"],
      `"environment" = 'live' AND "caelo_deleted_at" IS NULL`,
    );
    expect(sub).toContain(
      `CREATE INDEX IF NOT EXISTS "${name}" ON "plugin_forms"."submissions" ("page_id", "status", "created_at") WHERE "environment" = 'live' AND "caelo_deleted_at" IS NULL;`,
    );
    expect(block(admin(), "forms")).toContain(
      `("title") WHERE "caelo_chat_branch_id" IS NULL AND "caelo_deleted_at" IS NULL;`,
    );
    expect(sub).toContain(`starts_with(indexname, '${SOURCE_INDEX_PREFIX}')`);
    expect(sub).toContain(`starts_with(indexname, 'caelo_ix_')`);
  });

  it("refuses a ref onto a core table outside the allowlist", () => {
    const tables = pluginTables.parse({
      t: {
        description: "x",
        columns: { u: "ref:users" },
        direction: { adminOnly: { draft: true } },
      },
    }) as PluginTables;
    expect(() => admin(tables)).toThrow("core-table allowlist");
  });
});

describe("outside twin", () => {
  it("emits nothing for tables without an outside twin", () => {
    const sql = outside(LIVE, only(["forms", "notes"]));
    expect(sql).not.toContain("CREATE TABLE");
  });

  for (const table of ["submissions", "subscribers", "ratings"]) {
    it(`emits the ${table} table`, () => {
      expect(block(outside(), table)).toMatchSnapshot();
    });
  }

  it("grants the visitor role exactly its direction's columns", () => {
    const visitor = LIVE.visitorRole;
    const sub = block(outside(), "submissions");
    expect(sub).toContain(
      `GRANT INSERT ("page_id", "form_id", "answers", "contact", "author", "tags") ON "plugin_forms"."submissions" TO ${visitor};`,
    );
    expect(sub).toContain(`GRANT SELECT ("id") ON "plugin_forms"."submissions" TO ${visitor};`);
    expect(sub).not.toContain(`UPDATE ON "plugin_forms"."submissions" TO ${visitor}`);
    expect(sub).not.toContain("status");

    const subs = block(outside(), "subscribers");
    expect(subs).toContain(
      `GRANT SELECT ("id", "email_hash", "confirmed", "confirm_expires_at") ON "plugin_forms"."subscribers" TO ${visitor};`,
    );
    expect(subs).toContain(
      `GRANT UPDATE ("confirmed") ON "plugin_forms"."subscribers" TO ${visitor};`,
    );
    expect(subs).toContain(`GRANT DELETE ON "plugin_forms"."subscribers" TO ${visitor};`);

    const ratings = block(outside(), "ratings");
    expect(ratings).toContain(
      `GRANT SELECT ("id", "page_id", "average", "votes") ON "plugin_forms"."ratings" TO ${visitor};`,
    );
    expect(ratings).not.toContain("internal");
    expect(ratings).not.toContain("gen_random_uuid");
  });

  it("marks a visitor's change pending on both tables only", () => {
    expect(block(outside(), "subscribers")).toContain(
      `CREATE OR REPLACE TRIGGER "caelo_row_pending" BEFORE UPDATE ON "plugin_forms"."subscribers" FOR EACH ROW EXECUTE FUNCTION public."caelo_plugin_row_pending"();`,
    );
    expect(block(outside(), "submissions")).toContain(`DROP TRIGGER IF EXISTS "caelo_row_pending"`);
  });

  it("grants the staging database to the staging gateway's role, never the live one", () => {
    const sql = outside(STAGING);
    expect(sql).toContain(`TO ${STAGING.visitorRole};`);
    expect(sql).not.toContain(`TO ${LIVE.visitorRole};`);
  });

  it("makes every outside column nullable", () => {
    const subs = block(outside(), "subscribers");
    expect(subs).toContain(`"confirm_expires_at" timestamptz DEFAULT now()`);
    expect(subs).not.toMatch(/"(email|email_hash|name|confirmed)"[^,\n]*NOT NULL/);
  });
});

describe("predicates and source indexes", () => {
  it("names the rows host reads and source reads carry", () => {
    expect(adminTwinRowPredicate(TABLES.forms!)).toBe(
      `"caelo_chat_branch_id" IS NULL AND "caelo_deleted_at" IS NULL`,
    );
    expect(adminTwinRowPredicate(TABLES.notes!)).toBe(`"caelo_deleted_at" IS NULL`);
    expect(declaredSourceRowPredicate(TABLES.submissions!)).toBe(
      `"environment" = 'live' AND "caelo_deleted_at" IS NULL`,
    );
    expect(declaredSourceRowPredicate(TABLES.notes!)).toBe(`"caelo_deleted_at" IS NULL`);
  });

  it("indexes a group key twice and a site key by its order", () => {
    const group = declaredListSource.parse({
      name: "versions",
      label: "Versions",
      description: "Language versions.",
      from: {
        table: "t",
        key: { group: "group_id", page: "page_id" },
        order: [{ column: "lang", dir: "asc" }],
        max: 50,
      },
      fields: { lang: { column: "lang", type: "text", label: "Language" } },
    }) as PluginDeclaredSource;
    expect(declaredSourceIndexColumns(group)).toEqual([["group_id", "lang"], ["page_id"]]);
    expect(declaredSourceIndexColumns(SOURCES[1]!)).toEqual([["title"]]);
  });

  it("keeps source index names within 63 bytes and distinct per definition", () => {
    const long = "s".repeat(64);
    const a = sourceIndexName(long, "t", ["a"], "");
    const b = sourceIndexName(long, "t", ["b"], "");
    expect(a.length).toBeLessThanOrEqual(63);
    expect(a).not.toBe(b);
  });
});
