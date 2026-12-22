// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1772 — what a database connection holds, against what the
 * connection budget counts for it.
 *
 * The budget sizes every pool from the server's memory as well as from its
 * `max_connections` (`@caelo-cms/shared` pool-budget-memory.ts): a
 * db-f1-micro has 614 MB, and it swapped until sign-in timed out each time
 * more connections were open than that holds. What one connection holds is
 * a property of the schema: the relation and catalog caches of every table
 * it touched and a compiled body with its plans for every trigger it fired,
 * kept until the connection closes. So every migration that adds a table or
 * a trigger, and every table a shipped plugin declares, moves the numbers
 * the budget stands on.
 *
 * These tests measure one connection's own memory contexts
 * (`pg_backend_memory_contexts`) as the role the services connect as, once
 * its transaction is over, and fail when the schema's share outgrows the
 * budget's estimate. Then the estimate is wrong, and with it every pool
 * size and instance count derived from it. Raising the constant is not a
 * formality: it lowers what the default db-f1-micro holds for every install
 * on it at its next update (one gateway instance fewer per MB or two on
 * `adminPool`), so the failure names that consequence and sends the
 * decision to the maintainer. After it: raise the constant in
 * `BACKEND_MEMORY_MB`, run the pool-budget tests and update
 * docs/dev/connection-budget.md.
 *
 * Two shapes are measured, both independent of what earlier test files
 * left in the database:
 *
 * - the core schema (`public`) alone: an install with no plugin active;
 * - the core schema with every shipped plugin active, provisioned here by
 *   the plugin-host loader as an install that activated them all: the
 *   admin twins with their journal triggers and declared sources'
 *   indexes, the host's `caelo_*` configuration tables, and the outside
 *   twins in cms_public and cms_public_staging. That is the most a
 *   release can ask of a connection, in the shape production holds it.
 *
 * #1971 — three things decide the reading besides the schema, and each is
 * fixed here, so the test reads the same in every shard order:
 *
 * - **Planner statistics.** Planning a statement reads the statistics of
 *   the columns it filters on, and the connection keeps each in its catalog
 *   cache. So the measured schemas get the statistics of a site: a site
 *   shaped like a real one is seeded ({@link seedSite}) and every measured
 *   table is analyzed ({@link analyzeMeasuredSchemas}), after the
 *   statistics earlier files left are deleted. The per-file reset
 *   truncates tables but keeps `pg_statistic`, and a truncated table counts
 *   as never analyzed: to estimate its rows the planner then reads the
 *   statistics of EVERY column, which no production table with statistics
 *   makes it do. That state measured 44.2 MB in PR CI.
 * - **Rows.** An UPDATE of one row fires the row-level triggers and their
 *   foreign-key checks only where the table has a row; the seeded site
 *   gives the tables a real site fills their rows.
 * - **The catalog cache's newest block.** CacheMemoryContext grows in
 *   blocks that double up to 8 MB, and the cache of this test sits near
 *   8 MB. Once it passes the 8 MB of its first blocks the next block adds
 *   8 MB to the context's total, of which the cache uses what it grew by;
 *   the operating system backs a page only once it is written. So the
 *   budget's number, `held`, counts that context by what it uses, and
 *   every other context by its total ({@link heldAfter}); `allocated`, the
 *   plain sum, is printed beside it. 0.4 MB more statistics moved the sum
 *   by 8 MB, `held` by 0.4 MB, and the process (its anonymous memory, as
 *   the kernel counts it) by 2 MB.
 *
 * The prepared statements a pooled connection adds on top are not a
 * property of the schema; the doc has their measurement, and
 * pool-guard.integration.test.ts pins the driver's cap on them.
 *
 * What a backend keeps per table is the server's own bookkeeping, so the
 * numbers belong to the PostgreSQL majors they were measured on
 * (`MEASURED_POSTGRES_MAJORS`: 16, which production and the release gate
 * run, and 17, which PR CI runs). On any other major the first test fails
 * and says what to do; scripts/backend-memory-majors.test.ts keeps every
 * workflow and adapter on a measured one, so that happens in the pull
 * request that changes a major, not at a release cut.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import authPlugin from "@caelo-cms/plugin-auth";
import commentsPlugin from "@caelo-cms/plugin-comments";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import formsPlugin from "@caelo-cms/plugin-forms";
import { bootstrap, resetPluginHost } from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import newsletterPlugin from "@caelo-cms/plugin-newsletter";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
import seoPlugin from "@caelo-cms/plugin-seo";
import siteAssistantPlugin from "@caelo-cms/plugin-site-assistant";
import siteSearchPlugin from "@caelo-cms/plugin-site-search";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import {
  BACKEND_MEMORY_MB,
  installNamesFromEnv,
  MEASURED_POSTGRES_MAJORS,
} from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { seedRichPagesTo, seedRichSite } from "./fixtures/rich-site.js";
import { addNestedContent, seedHistoryShape } from "./rows-read/history-shape.js";

const env = process.env;
const missing = ["POSTGRES_USER", "POSTGRES_PORT", "ADMIN_DATABASE_URL"].filter((n) => !env[n]);
if (missing.length > 0) throw new Error(`${missing.join(", ")} required (see .env.example)`);
const ADMIN_URL = env.ADMIN_DATABASE_URL as string;
const PUBLIC_URL = (env.PUBLIC_ADMIN_DATABASE_URL ?? env.PUBLIC_DATABASE_URL) as string;
const STAGING_URL = env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!STAGING_URL) throw new Error("PUBLIC_STAGING_ADMIN_DATABASE_URL required (see .env.example)");
const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";

const names = installNamesFromEnv();

const superuserUrl = (db: string) => {
  const u = new URL(`postgres://localhost/${db}`);
  u.hostname = env.PGHOST ?? "localhost";
  u.port = env.POSTGRES_PORT as string;
  u.username = env.POSTGRES_USER as string;
  if (env.POSTGRES_PASSWORD) u.password = env.POSTGRES_PASSWORD;
  return u.toString();
};

/**
 * Every plugin a release ships (packages/plugins/*), a required plugin
 * before the plugins that require it (the loader refuses one whose
 * required plugin is not active yet).
 */
const SHIPPED = [
  authPlugin,
  commentsPlugin,
  consentPlugin,
  formsPlugin,
  intlPlugin,
  newsletterPlugin,
  ratingsPlugin,
  seoPlugin,
  siteSearchPlugin,
  siteAssistantPlugin,
];

/** A plugin's schema, in every database (the loader's naming). */
const PLUGIN_SCHEMAS = SHIPPED.map((p) => `plugin_${p.slug.replace(/-/g, "_")}`);

/**
 * Pages of the seeded site. ANALYZE samples up to 30,000 rows of a table
 * and keeps up to 100 common values and 100 histogram bounds per column:
 * at 200 pages, each placing about 45 content instances, the content
 * tables are past both, as a real site's are.
 */
const SEED_PAGES = 200;

/**
 * The seeded site's edit history, as a share of searchVIU's per page
 * (rows-read/history-shape.ts): about 1,400 snapshot headers with their
 * content, page, layout, module, list and plugin row states, closed and
 * pending, so the snapshot tables and their triggers have rows too.
 */
const SEED_HISTORY_FACTOR = 0.05;

type Tx = Parameters<Parameters<SQL["begin"]>[0]>[0];

const MB = 1024 * 1024;

/** Rolls back whatever `work` did: these tests only measure. */
class Rollback extends Error {}

/** One memory context name's share of a backend, for a failure's report. */
interface ContextShare {
  readonly name: string;
  readonly contexts: number;
  readonly mb: number;
}

/** What a backend holds, in MB (see the header, "The catalog cache's newest block"). */
interface Held<T> {
  /** The budget's number: every context's total, CacheMemoryContext by what it uses. */
  readonly mb: number;
  /** The plain sum of every context's total. */
  readonly allocatedMb: number;
  /** The largest context names, for a failure's report. */
  readonly largest: readonly ContextShare[];
  readonly result: T;
}

/**
 * What a backend holds once it has done `work` and its transaction is
 * over. That is what a pooled connection keeps between requests; what a
 * transaction needs while it runs is gone by then.
 *
 * A connection of its own per measurement, because what a backend holds
 * only grows: a shared one would add up the tests before it. `work` runs as
 * the service role it sets and is rolled back, which also puts the
 * connection back to the superuser the view needs.
 */
async function heldAfter<T>(database: string, work: (tx: Tx) => Promise<T>): Promise<Held<T>> {
  const sql = new SQL(superuserUrl(database), { max: 1 });
  try {
    let result: T | undefined;
    await sql
      .begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        result = await work(tx);
        throw new Rollback();
      })
      .catch((e: unknown) => {
        if (!(e instanceof Rollback)) throw e;
      });
    const [sums] = (await sql.unsafe(`
      SELECT sum(total_bytes)::bigint AS allocated,
             sum(CASE WHEN name = 'CacheMemoryContext' THEN used_bytes ELSE total_bytes END)::bigint AS held
        FROM pg_backend_memory_contexts`)) as { allocated: string; held: string }[];
    const largest = (await sql.unsafe(`
      SELECT name, count(*)::int AS contexts, sum(total_bytes)::bigint AS bytes
        FROM pg_backend_memory_contexts GROUP BY name ORDER BY 3 DESC LIMIT 8`)) as {
      name: string;
      contexts: number;
      bytes: string;
    }[];
    return {
      mb: Number(sums?.held ?? 0) / MB,
      allocatedMb: Number(sums?.allocated ?? 0) / MB,
      largest: largest.map((c) => ({
        name: c.name,
        contexts: c.contexts,
        mb: Number(c.bytes) / MB,
      })),
      result: result as T,
    };
  } finally {
    await sql.end();
  }
}

const schemaList = (schemas: readonly string[]) => schemas.map((s) => `'${s}'`).join(", ");

/** The ordinary tables of `schemas` in the connection's database. */
const TABLES_OF = (schemas: readonly string[]) => `
  SELECT c.oid, c.oid::regclass::text AS rel
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind = 'r' AND n.nspname IN (${schemaList(schemas)})`;

/**
 * As `role`, plan and run a read of every table of `schemas` the role may
 * read: each one's relation, indexes and policies are loaded.
 *
 * @returns how many tables were read.
 */
async function readEveryTable(tx: Tx, role: string, schemas: readonly string[]): Promise<number> {
  await tx.unsafe(`SET ROLE ${role}`);
  const tables = (await tx.unsafe(`
    SELECT c.oid::regclass::text AS rel
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND n.nspname IN (${schemaList(schemas)})
       AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')
  `)) as { rel: string }[];
  for (const t of tables) {
    // Savepoints: a read a table refuses must not end the measurement.
    await tx.savepoint((sp) => sp.unsafe(`SELECT 1 FROM ${t.rel} LIMIT 1`)).catch(() => undefined);
  }
  return tables.length;
}

/**
 * As `role`, fire every trigger on the tables of `schemas` once, by
 * statements that match nothing (and an UPDATE of one row where a table
 * has one), as migrations' trigger-memory.integration.test.ts does.
 *
 * @returns how many triggers those tables carry.
 */
async function fireEveryTrigger(tx: Tx, role: string, schemas: readonly string[]): Promise<number> {
  await tx.unsafe(`SET ROLE ${role}`);
  const tables = (await tx.unsafe(`
    SELECT c.oid::regclass::text AS rel, count(*)::int AS triggers,
           (SELECT quote_ident(a.attname) FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
               AND a.attgenerated = '' AND a.attidentity = ''
             ORDER BY a.attnum LIMIT 1) AS col
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND c.relkind = 'r' AND n.nspname IN (${schemaList(schemas)})
     GROUP BY c.oid
  `)) as { rel: string; triggers: number; col: string }[];
  for (const t of tables) {
    for (const statement of [
      `UPDATE ${t.rel} SET ${t.col} = ${t.col} WHERE ctid = (SELECT ctid FROM ${t.rel} LIMIT 1)`,
      `UPDATE ${t.rel} SET ${t.col} = ${t.col} WHERE false`,
      `DELETE FROM ${t.rel} WHERE false`,
      `INSERT INTO ${t.rel} SELECT * FROM ${t.rel} WHERE false`,
    ]) {
      await tx.savepoint((sp) => sp.unsafe(statement)).catch(() => undefined);
    }
  }
  return tables.reduce((n, t) => n + t.triggers, 0);
}

/**
 * What raising a constant does, for whoever reads this test's failure. A
 * constant is not a number to bump until the test passes: each one decides
 * what every install on the default database tier may run after its next
 * update.
 */
const IF_RAISED: Record<keyof typeof BACKEND_MEMORY_MB, string> = {
  adminPool:
    "Raising adminPool lowers what a db-f1-micro holds, for every install on the default tier at its next update: at 38 to 40 MB five gateway instances instead of six, at 41 to 42 four, at 43 to 45 three, at 46 to 48 two, at 49 to 50 one, and at 51 MB the tier no longer holds the smallest install and its updates are refused.",
  schemaWork:
    "schemaWork is part of the reserves (migrations and builds): each MB more takes 4 MB from what a db-f1-micro has for the admin's pool and its gateway instances.",
  small:
    "small is what every cms_public connection is counted at, the gateways' included: each MB more costs a db-f1-micro about 30 MB, which is three of its gateway instances.",
  idle: "idle is counted for every LISTEN connection and provider agent: each MB more costs a db-f1-micro about 15 MB.",
};

/**
 * The assertion. A measurement over its constant fails with what the
 * schema grew to, which constant that is, what raising it costs, and the
 * backend's largest memory contexts (so the failure says which cache grew,
 * #1971): the decision behind it is about the default database tier, and
 * belongs to the maintainer (docs/dev/connection-budget.md, "What schema
 * growth costs the default tier").
 */
function expectWithin(
  held: Held<unknown>,
  constant: keyof typeof BACKEND_MEMORY_MB,
  what: string,
): void {
  const measured = Number(held.mb.toFixed(2));
  const budgetMb = BACKEND_MEMORY_MB[constant];
  const contexts = held.largest
    .map((c) => `${c.name} ${c.mb.toFixed(2)} MB (${c.contexts})`)
    .join(", ");
  console.info(
    `[backend-memory] ${what}: ${measured} MB held (${held.allocatedMb.toFixed(2)} MB allocated), BACKEND_MEMORY_MB.${constant} = ${budgetMb}`,
  );
  if (measured > budgetMb) {
    throw new Error(
      `${what}: a connection now holds ${measured} MB, more than the ${budgetMb} MB the connection budget counts for it (BACKEND_MEMORY_MB.${constant} in packages/shared/src/pool-budget-memory.ts). ` +
        `Largest memory contexts: ${contexts}; ${held.allocatedMb.toFixed(2)} MB allocated in all. ` +
        "A migration or a shipped plugin added tables or triggers; each table with its triggers costs a pooled cms_admin connection about 0.16 MB. " +
        `${IF_RAISED[constant]} ` +
        'So this is a decision about the default database tier for the maintainer, not a constant to raise in passing: docs/dev/connection-budget.md, "What schema growth costs the default tier". ' +
        "After the decision: raise the constant, run the pool-budget tests (they show what each tier then holds) and update that doc.",
    );
  }
  expect(measured).toBeLessThanOrEqual(budgetMb);
}

/** One transaction as `system` in `database`, as the superuser. */
async function asSystem<T>(database: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(superuserUrl(database), { max: 1 });
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

/**
 * Drop every shipped plugin's schema in all three databases: what an
 * earlier test file left there (another shape, another version) must not
 * be measured, and this file's must not outlive it.
 */
async function dropPluginSchemas(): Promise<void> {
  const { admin, public: live, publicStaging } = names.databases;
  for (const database of [admin, live, publicStaging]) {
    await asSystem(database, async (tx) => {
      for (const schema of PLUGIN_SCHEMAS) {
        await tx.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await tx.unsafe(`DELETE FROM plugin_schema_provisions WHERE schema_name = '${schema}'`);
      }
    });
  }
}

/**
 * Activate every shipped plugin through the plugin-host loader, as an
 * install does (`provisionPluginStorage` and the journal attach): the
 * admin twins with their declared sources' indexes and journal triggers,
 * the host's configuration tables, and the outside twins in cms_public
 * and cms_public_staging. The host is reset again; the schemas stay for
 * the measurements.
 */
async function provisionShippedPlugins(): Promise<void> {
  const adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_URL,
  });
  const staging = stagingPublicAdapter(STAGING_URL as string);
  try {
    const registry = new OperationRegistry();
    registerAdminOps(registry);
    const report = await bootstrap({
      infra: { adapter, stagingAdapter: staging, registry, lockPluginRow },
      pluginsRoot: "/dev/null/unused",
      systemActorId: SYSTEM_ACTOR_ID,
      testPlugins: SHIPPED.map((definition) => ({ definition })),
    });
    expect(report.failed).toEqual([]);
    expect(report.loaded.map((p) => p.slug)).toEqual(SHIPPED.map((p) => p.slug));
  } finally {
    resetPluginHost();
    await adapter.close();
    await staging.close();
  }
}

/**
 * A site shaped like a real one, in bulk SQL: the rich fixture's modules,
 * chrome, shared menu and {@link SEED_PAGES} pages of real-sized content
 * (fixtures/rich-site.ts), searchVIU's sections that nest eight cards each
 * and a share of its edit history (rows-read/history-shape.ts) on chats of
 * the shared draft and an experiment. The journal records every row it
 * writes, as it records a real site's. The next file's reset truncates all
 * of it; the template it builds on is seed data.
 */
async function seedSite(): Promise<void> {
  const adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_URL,
  });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  const sys = {
    actorId: SYSTEM_ACTOR_ID,
    actorKind: "system",
    requestId: "backend-memory",
  } as const;
  const chat = async (input: Record<string, unknown>): Promise<string> => {
    const r = await execute(registry, adapter, sys, "chat.create_session", input);
    if (!r.ok) throw new Error(`chat.create_session: ${JSON.stringify(r.error)}`);
    return (r.value as { chatSessionId: string }).chatSessionId;
  };
  try {
    const draftChats = [
      await chat({ title: "backend-memory 1" }),
      await chat({ title: "backend-memory 2" }),
    ];
    await chat({ title: "backend-memory experiment", isolation: "experiment" });
    await asSystem(names.databases.admin, async (tx) => {
      await tx.unsafe("SET LOCAL statement_timeout = 0");
      const [template] = (await tx`
        SELECT t.id::text AS id FROM templates t
          JOIN template_blocks b ON b.template_id = t.id AND b.name = 'content'
         WHERE t.deleted_at IS NULL AND t.chat_branch_id IS NULL
         ORDER BY t.slug LIMIT 1`) as { id: string }[];
      if (!template)
        throw new Error("no seeded template with a `content` block to build the site on");
      const site = await seedRichSite(tx, template.id);
      await seedRichPagesTo(tx, site, SEED_PAGES);
      const section = site.moduleIds.get("cards");
      const card = site.moduleIds.get("card");
      if (!section || !card) throw new Error("the rich fixture has no `cards` or `card` module");
      await addNestedContent(tx, { sectionModuleId: section, cardModuleId: card });
      const branches = (await tx`
        SELECT branch_kind, chat_branch_id::text AS branch FROM chat_sessions
         WHERE title LIKE 'backend-memory %' ORDER BY created_at`) as {
        branch_kind: string;
        branch: string;
      }[];
      // The plugin row states belong to a table of an active plugin.
      const [pluginTable] = (await tx`
        SELECT p.id::text AS "pluginId", n.nspname AS schema, c.relname AS table
          FROM plugins p
          JOIN pg_namespace n ON n.nspname = 'plugin_' || replace(p.slug, '-', '_')
          JOIN pg_class c ON c.relnamespace = n.oid AND c.relkind = 'r'
         WHERE p.slug = 'comments' ORDER BY c.relname LIMIT 1`) as {
        pluginId: string;
        schema: string;
        table: string;
      }[];
      if (!pluginTable) throw new Error("the comments plugin has no table to give history to");
      const draft = branches.find((b) => b.branch_kind === "draft")?.branch;
      const isolated = branches.find((b) => b.branch_kind === "experiment")?.branch;
      if (!draft || !isolated)
        throw new Error("the seeded chats have no draft or experiment branch");
      await seedHistoryShape({
        tx,
        pages: SEED_PAGES,
        factor: SEED_HISTORY_FACTOR,
        generation: "backend-memory",
        pending: true,
        actorId: SYSTEM_ACTOR_ID,
        chats: draftChats,
        draftBranchId: draft,
        isolatedBranchId: isolated,
        pluginTables: [{ ...pluginTable, rows: 2_000, share: 100 }],
      });
    });
  } finally {
    await adapter.close();
  }
}

/**
 * Replace whatever statistics the measured schemas have with those of their
 * rows now: delete them in every database, then analyze every measured
 * table. Each table is then analyzed, as a production table with
 * statistics is, and nothing an earlier file left is measured.
 */
async function analyzeMeasuredSchemas(): Promise<void> {
  const { admin, public: live, publicStaging } = names.databases;
  for (const database of [admin, live, publicStaging]) {
    await clearStatistics(database);
    const sql = new SQL(superuserUrl(database), { max: 1 });
    try {
      const tables = (await sql.unsafe(TABLES_OF(WITH_PLUGINS))) as { rel: string }[];
      for (const t of tables) await sql.unsafe(`ANALYZE ${t.rel}`);
    } finally {
      await sql.end();
    }
  }
}

/** Delete the measured schemas' statistics in `database`. */
async function clearStatistics(database: string): Promise<void> {
  await asSystem(database, async (tx) => {
    await tx.unsafe(
      `DELETE FROM pg_statistic WHERE starelid IN (SELECT oid FROM (${TABLES_OF(WITH_PLUGINS)}) t)`,
    );
  });
}

/** How many column statistics the measured schemas have in cms_admin. */
async function columnStatistics(): Promise<number> {
  const rows = await asSystem(
    names.databases.admin,
    (tx) =>
      tx.unsafe(
        `SELECT count(*)::int AS n FROM pg_statistic WHERE starelid IN (SELECT oid FROM (${TABLES_OF(WITH_PLUGINS)}) t)`,
      ) as Promise<{ n: number }[]>,
  );
  return rows[0]?.n ?? 0;
}

const CORE = ["public"] as const;
const WITH_PLUGINS = ["public", ...PLUGIN_SCHEMAS] as const;

describe("#1772 — what a connection holds stays within the connection budget's estimate", () => {
  beforeAll(async () => {
    await dropPluginSchemas();
    await provisionShippedPlugins();
    await seedSite();
    await analyzeMeasuredSchemas();
  }, 300_000);

  afterAll(async () => {
    await dropPluginSchemas();
    // Like the plugin schemas, this file's statistics must not outlive it.
    const { admin, public: live, publicStaging } = names.databases;
    for (const database of [admin, live, publicStaging]) await clearStatistics(database);
  }, 120_000);

  it("runs on a PostgreSQL major the budget's constants were measured on", async () => {
    const admin = new SQL({ url: ADMIN_URL, max: 1 });
    try {
      const rows = (await admin`SELECT current_setting('server_version_num')::int AS num`) as {
        num: number;
      }[];
      const major = Math.floor((rows[0]?.num ?? 0) / 10_000);
      // Not a skip: constants nobody measured here must not read as checked.
      // On a new major, run this file, compare the numbers with
      // docs/dev/connection-budget.md, then add the major to the list.
      expect({ major, measured: MEASURED_POSTGRES_MAJORS.includes(major) }).toEqual({
        major,
        measured: true,
      });
    } finally {
      await admin.close();
    }
  });

  it("measures a site's statistics, not an empty schema's", async () => {
    // The lower bound is no measurement of production: the seeded site
    // must have left statistics on the tables a site fills.
    expect(await columnStatistics()).toBeGreaterThan(300);
  });

  it("a connection that ran nothing: idle", async () => {
    const held = await heldAfter(names.databases.admin, async (tx) => {
      await tx.unsafe(`SET ROLE ${names.roles.admin}`);
    });
    expectWithin(held, "idle", "a connection that ran nothing");
  });

  it("a cms_admin connection that read every core table once: schemaWork", async () => {
    const held = await heldAfter(names.databases.admin, (tx) =>
      readEveryTable(tx, names.roles.admin, CORE),
    );
    // 228 tables at migration 1125.
    expect(held.result).toBeGreaterThan(200);
    expectWithin(held, "schemaWork", `read every core table (${held.result})`);
  });

  it("… and every shipped plugin's tables: still schemaWork", async () => {
    const held = await heldAfter(names.databases.admin, (tx) =>
      readEveryTable(tx, names.roles.admin, WITH_PLUGINS),
    );
    expectWithin(held, "schemaWork", `read every core and plugin table (${held.result})`);
  });

  it("a cms_admin connection that read every table and fired every trigger leaves room in adminPool", async () => {
    // The estimate is the average of a pooled connection, which adds its
    // prepared statements to this. The schema's share alone must stay
    // below it, or no pooled connection can be at the estimate. With every
    // shipped plugin's tables this is the largest schema a release has.
    const held = await heldAfter(names.databases.admin, async (tx) => {
      const tables = await readEveryTable(tx, names.roles.admin, WITH_PLUGINS);
      const triggers = await fireEveryTrigger(tx, names.roles.admin, WITH_PLUGINS);
      return { tables, triggers };
    });
    // 335 triggers on the core schema at migration 1125.
    expect(held.result.triggers).toBeGreaterThan(333);
    expectWithin(
      held,
      "adminPool",
      `read ${held.result.tables} tables and fired ${held.result.triggers} triggers, core and every shipped plugin`,
    );
  });

  it("a gateway's connection on cms_public, every shipped plugin's tables included: small", async () => {
    const held = await heldAfter(names.databases.public, (tx) =>
      readEveryTable(tx, names.roles.public, WITH_PLUGINS),
    );
    expect(held.result).toBeGreaterThan(10);
    expectWithin(held, "small", `the gateway's login read every table it may (${held.result})`);
  });

  it("the admin's connection on cms_public, every shipped plugin's tables included: small", async () => {
    const held = await heldAfter(names.databases.public, (tx) =>
      readEveryTable(tx, names.roles.admin, WITH_PLUGINS),
    );
    expectWithin(held, "small", `the admin read every table of cms_public (${held.result})`);
  });

  it("the staging gateway's and the admin's connections on cms_public_staging: small", async () => {
    const gateway = await heldAfter(names.databases.publicStaging, (tx) =>
      readEveryTable(tx, names.roles.publicStaging, WITH_PLUGINS),
    );
    expect(gateway.result).toBeGreaterThan(10);
    expectWithin(
      gateway,
      "small",
      `the staging gateway's login read every table it may (${gateway.result})`,
    );
    const admin = await heldAfter(names.databases.publicStaging, (tx) =>
      readEveryTable(tx, names.roles.admin, WITH_PLUGINS),
    );
    expectWithin(
      admin,
      "small",
      `the admin read every table of cms_public_staging (${admin.result})`,
    );
  });
});
