// SPDX-License-Identifier: MPL-2.0

/**
 * #1332 (E10), epic #1893 — what visitors may do with a plugin's tables is
 * enforced by Postgres, not only by the host: each outside twin grants the
 * visitor role exactly what the table's direction allows
 * (plugin-sandbox `outsideTablesFromSpec`). The public side is assumed
 * compromised (docs/dev/public-admin-boundary.md), so the test connects AS
 * the visitor role and tries what a compromised gateway would.
 *
 * Every public database is checked: the live one and, since #1329, the
 * staging twin; neither visitor login reaches the other's tables.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type PublicGrantTarget, publicGrantTargets } from "@caelo-cms/plugin-sandbox";
import { outsideTablesFromSpec } from "@caelo-cms/plugin-sandbox/tables-schema";
import type { PluginTables } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter } from "@caelo-cms/query-api";
import { DEFAULT_INSTALL_NAMES } from "@caelo-cms/shared";
import { SQL } from "bun";

const { live: LIVE_TARGET, staging: STAGING_TARGET } = publicGrantTargets(
  DEFAULT_INSTALL_NAMES.roles,
);

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const VISITOR_URL = process.env.PUBLIC_DATABASE_URL;
const STAGING_ADMIN_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
const STAGING_VISITOR_URL = process.env.PUBLIC_STAGING_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !VISITOR_URL || !STAGING_ADMIN_URL || !STAGING_VISITOR_URL) {
  throw new Error("DB URLs required (both public databases, see .env.example)");
}

const PLUGIN_ID = "13321332-1332-4332-8332-133213321332";
const SLUG = "t1332-outside";
const SCHEMA = `plugin_${SLUG.replace(/-/g, "_")}`;

/** One table per direction that has an outside twin, and one without. */
const TABLES = {
  inbox: {
    description: "What visitors send.",
    columns: { note: "text" },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["note"] },
    retention: { live: "30d" },
    dailyCap: 100,
  },
  votes: {
    description: "What visitors change.",
    columns: { n: "int", tally: "int" },
    direction: { both: { within: "1h", checks: { n: "row" } } },
    visitors: { insert: ["n"], update: ["n"], delete: true },
    retention: { live: "30d" },
    dailyCap: 100,
  },
  published: {
    description: "What the team publishes at once.",
    columns: { note: "text", secret: "text" },
    direction: { publish: { when: "now", columns: ["note"] } },
  },
  team: {
    description: "The team's notes.",
    columns: { note: "text" },
    direction: { adminOnly: { draft: false } },
  },
} satisfies PluginTables;

/** Each public database, with its admin and visitor logins. */
const TARGETS: ReadonlyArray<{
  target: PublicGrantTarget;
  adminUrl: string;
  visitorUrl: string;
}> = [
  { target: LIVE_TARGET, adminUrl: PUBLIC_ADMIN_URL, visitorUrl: VISITOR_URL },
  { target: STAGING_TARGET, adminUrl: STAGING_ADMIN_URL, visitorUrl: STAGING_VISITOR_URL },
];

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;

async function dropSchema(): Promise<void> {
  for (const { adminUrl } of TARGETS) {
    const sql = new SQL(adminUrl);
    try {
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    } finally {
      await sql.end();
    }
  }
}

beforeAll(async () => {
  await dropSchema();
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  stagingAdapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: STAGING_ADMIN_URL,
    publicDatabase: "cms_public_staging",
    expectedRoles: { admin: null, public: ["admin_role"] },
  });
  for (const { target } of TARGETS) {
    const emitted = outsideTablesFromSpec({
      pluginId: PLUGIN_ID,
      slug: SLUG,
      tables: TABLES,
      target,
    });
    const onto = target.database === "cms_public" ? adapter : stagingAdapter;
    await onto.provisionPluginPublicSchema({ pluginId: PLUGIN_ID, sql: emitted.sql });
  }
});

afterAll(async () => {
  await dropSchema();
  await adapter.close();
  await stagingAdapter.close();
});

/** Run `stmt` as a visitor login, scoped to the test plugin like the gateway would be. */
async function asVisitor(url: string, stmt: string): Promise<"ok" | "denied"> {
  const sql = new SQL(url);
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${PLUGIN_ID}', true)`);
      await tx.unsafe(stmt);
    });
    return "ok";
  } catch (e) {
    if (/permission denied/.test((e as Error).message)) return "denied";
    throw e;
  } finally {
    await sql.end();
  }
}

const t = (table: string) => `"${SCHEMA}"."${table}"`;

describe("outside twins → GRANTs per direction (#1332, epic #1893)", () => {
  for (const { target, visitorUrl } of TARGETS) {
    it(`${target.database}: a compromised gateway does only what each direction allows`, async () => {
      // collect: insert the visitor columns; never read, change or delete.
      expect(await asVisitor(visitorUrl, `INSERT INTO ${t("inbox")} (note) VALUES ('x')`)).toBe(
        "ok",
      );
      expect(await asVisitor(visitorUrl, `SELECT note FROM ${t("inbox")}`)).toBe("denied");
      expect(await asVisitor(visitorUrl, `DELETE FROM ${t("inbox")}`)).toBe("denied");
      // both: read the checks, change what visitors update, delete when declared.
      expect(await asVisitor(visitorUrl, `SELECT id, n FROM ${t("votes")}`)).toBe("ok");
      expect(await asVisitor(visitorUrl, `UPDATE ${t("votes")} SET n = 1`)).toBe("ok");
      expect(await asVisitor(visitorUrl, `DELETE FROM ${t("votes")}`)).toBe("ok");
      // publish now: read the published columns; never write.
      expect(await asVisitor(visitorUrl, `SELECT id, note FROM ${t("published")}`)).toBe("ok");
      expect(
        await asVisitor(visitorUrl, `INSERT INTO ${t("published")} (note) VALUES ('forged')`),
      ).toBe("denied");
      expect(await asVisitor(visitorUrl, `UPDATE ${t("published")} SET note = 'forged'`)).toBe(
        "denied",
      );
    });

    it(`${target.database}: no outside twin of an admin-only table, no unpublished column`, async () => {
      await expect(asVisitor(visitorUrl, `SELECT * FROM ${t("team")}`)).rejects.toThrow(
        /does not exist/,
      );
      await expect(asVisitor(visitorUrl, `SELECT secret FROM ${t("published")}`)).rejects.toThrow(
        /does not exist/,
      );
    });
  }
});

describe("both public databases (#1329)", () => {
  it("each database's tables are granted to its own visitor login only", async () => {
    for (const { target, adminUrl } of TARGETS) {
      const other = target === LIVE_TARGET ? "public_staging_role" : "public_role";
      const sql = new SQL(adminUrl);
      try {
        const rows = (await sql.unsafe(
          `SELECT has_any_column_privilege('${target.visitorRole}', '${t("published")}', 'SELECT') AS own,
                  has_any_column_privilege('${other}', '${t("published")}', 'SELECT') AS other`,
        )) as { own: boolean; other: boolean }[];
        expect(rows[0]).toEqual({ own: true, other: false });
      } finally {
        await sql.end();
      }
    }
  });

  it("neither visitor login can open the other database", async () => {
    // The logins cannot even open the other database (#1329: CONNECT).
    const liveOnStaging = new URL(VISITOR_URL as string);
    liveOnStaging.pathname = "/cms_public_staging";
    expect(await asVisitor(liveOnStaging.toString(), "SELECT 1")).toBe("denied");
  });
});
