// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D2 — the build's stored check verdicts (`check-verdicts.ts`,
 * `check_verdicts`, migration 1140), against a real Postgres:
 *
 * - a build from an empty table stores the clean verdicts of the site's
 *   rich text, and a second build, answered from them, writes byte-identical
 *   pages and stores nothing new;
 * - maintained == rebuilt: after `check_verdicts.rebuild` empties the table,
 *   the next build stores exactly the keys the maintained table held;
 * - a build of every page prunes the keys the site no longer uses once they
 *   are at least half the table, and keeps the used ones.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { registerAdminOps } from "@caelo-cms/admin-core";
import { localBuildPluginServices } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, VERDICT_CHECKS_FINGERPRINT } from "@caelo-cms/shared";
import { SQL } from "bun";
import { storeVerdicts, type VerdictWrites } from "./check-verdicts.js";
import { generateSite } from "./generate.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "check-verdicts-build-test",
};

const PFX = `cvb-${Date.now().toString(36)}`;
const TPL_SLUG = `${PFX}-tpl`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let templateId = "";
let settingsBefore: { site_base_url: string | null; site_language: string | null } | null = null;

async function asSystem<T>(query: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return query(tx);
    });
  } finally {
    await sql.end();
  }
}

async function wipe(): Promise<void> {
  await asSystem(async (tx) => {
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE display_name LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${TPL_SLUG})`;
    await tx`DELETE FROM templates WHERE slug = ${TPL_SLUG}`;
    await tx`DELETE FROM check_verdicts`;
  });
}

/** The stored keys, hex, sorted. */
async function storedKeys(): Promise<string[]> {
  const rows = (await asSystem(
    (tx) => tx`SELECT encode(input_hash, 'hex') AS k FROM check_verdicts ORDER BY 1`,
  )) as { k: string }[];
  return rows.map((r) => r.k);
}

const root = mkdtempSync(join(tmpdir(), "caelo-check-verdicts-"));

/** A build as the generator runs it: the build's transaction, then the verdicts' own. */
async function build(runId: string): Promise<Map<string, string>> {
  const result = await adapter.withAdminTransaction(SYSTEM, (tx) =>
    generateSite({
      publishAt: "2026-12-01T00:00:00.000Z",
      tx,
      plugins: localBuildPluginServices,
      target: {
        id: "00000000-0000-0000-0000-0000000000a7",
        name: "dev",
        env: "dev",
        outDir: "out",
        baseUrl: "https://verdicts.example",
        robotsDefault: "noindex",
      },
      runId,
      repoRoot: root,
      retainBuilds: 10,
    }),
  );
  // The build's own transaction wrote no verdict: they go in their own.
  await adapter.withAdminTransaction(SYSTEM, (tx) => storeVerdicts(tx, result.verdicts));
  const dir = join(root, "out", "builds", runId);
  const files = new Map<string, string>();
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (p.endsWith(".html")) files.set(relative(dir, p), readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return files;
}

async function richPage(n: number): Promise<{ pageId: string; contentInstanceId: string }> {
  const r = await execute(registry, adapter, SYSTEM, "pages.build_page", {
    page: { slug: `${PFX}-p${n}`, title: `${PFX} page ${n}`, templateId },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} Copy ${n}`,
        description: "A block of copy with a heading and a list.",
        kind: "content",
        html: '<section class="copy"><div class="copy__body">{{body}}</div></section>',
        fields: [{ name: "body", kind: "richtext", label: "Body" }],
        content: {
          source: "inline",
          values: {
            body: `<h2>Heading ${n}</h2><p>First <strong>paragraph</strong> ${n}.</p><ul><li>One</li><li>Two ${n}</li></ul>`,
          },
        },
      },
    ],
  });
  if (!r.ok) throw new Error(`build_page failed: ${JSON.stringify(r.error)}`);
  const v = r.value as { pageId: string; placements?: { contentInstanceId: string }[] };
  const rows = (await asSystem(
    (tx) =>
      tx`SELECT content_instance_id::text AS id FROM page_modules WHERE page_id = ${v.pageId}::uuid`,
  )) as { id: string }[];
  return { pageId: v.pageId, contentInstanceId: rows[0]?.id as string };
}

beforeAll(async () => {
  await wipe();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  const row = (await asSystem(
    (tx) => tx`SELECT site_base_url, site_language FROM site_defaults WHERE id = 1`,
  )) as { site_base_url: string | null; site_language: string | null }[];
  settingsBefore = row[0] ?? null;
  await asSystem(
    (tx) =>
      tx`UPDATE site_defaults SET site_base_url = 'https://verdicts.example', site_language = 'en' WHERE id = 1`,
  );
  const tpl = await execute(registry, adapter, SYSTEM, "templates.create", {
    pageType: "home",
    slug: TPL_SLUG,
    displayName: `${PFX} TPL`,
    html: `<body><caelo-slot name="content">_</caelo-slot></body>`,
  });
  if (!tpl.ok) throw new Error(`template seed failed: ${JSON.stringify(tpl.error)}`);
  templateId = (tpl.value as { templateId: string }).templateId;
  const blocks = await execute(registry, adapter, SYSTEM, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  if (!blocks.ok) throw new Error(`template blocks seed failed: ${JSON.stringify(blocks.error)}`);
  for (let n = 1; n <= 4; n += 1) await richPage(n);
}, 60_000);

afterAll(async () => {
  await wipe();
  if (settingsBefore) {
    await asSystem(
      (tx) =>
        tx`UPDATE site_defaults SET site_base_url = ${settingsBefore?.site_base_url ?? null}, site_language = ${settingsBefore?.site_language ?? null} WHERE id = 1`,
    );
  }
  await adapter.close();
});

describe("#1875 D2: the build's stored check verdicts", () => {
  it("stores the clean verdicts, answers the next build from them, and rebuilds to the same keys", async () => {
    const first = await build("cvb1");
    const maintained = await storedKeys();
    // Each page's rich text in its place: four distinct clean inputs at least.
    expect(maintained.length).toBeGreaterThanOrEqual(4);

    const second = await build("cvb2");
    expect([...second.entries()]).toEqual([...first.entries()]);
    expect(await storedKeys()).toEqual(maintained);

    const rebuilt = await execute(registry, adapter, SYSTEM, "check_verdicts.rebuild", {});
    expect(rebuilt.ok && (rebuilt.value as { removed: number }).removed).toBe(maintained.length);
    expect(await storedKeys()).toEqual([]);
    const third = await build("cvb3");
    expect([...third.entries()]).toEqual([...first.entries()]);
    expect(await storedKeys()).toEqual(maintained);
  }, 120_000);

  it("prunes the keys a build of every page no longer uses once they are half the table", async () => {
    const used = await storedKeys();
    expect(used.length).toBeGreaterThan(0);
    // Keys of values the site no longer has: more than it uses.
    const stale = Array.from({ length: used.length + 3 }, (_, i) =>
      new Bun.CryptoHasher("sha256").update(`stale ${i}`).digest("hex"),
    );
    await asSystem(async (tx) => {
      for (const k of stale) {
        await tx`INSERT INTO check_verdicts (checks, input_hash) VALUES (${VERDICT_CHECKS_FINGERPRINT}, decode(${k}, 'hex'))`;
      }
    });
    await build("cvb4");
    expect(await storedKeys()).toEqual(used);
    // Fewer stale keys than used ones stay until they are half the table.
    await asSystem(async (tx) => {
      await tx`INSERT INTO check_verdicts (checks, input_hash) VALUES (${VERDICT_CHECKS_FINGERPRINT}, decode(${stale[0] as string}, 'hex'))`;
    });
    await build("cvb5");
    expect((await storedKeys()).length).toBe(used.length + 1);
  }, 120_000);

  it("keeps no lock a concurrent build waits on: the build writes none, two writers in crossing order finish", async () => {
    // The build's transaction leaves the table as it found it.
    await asSystem((tx) => tx`DELETE FROM check_verdicts`);
    const result = await adapter.withAdminTransaction(SYSTEM, (tx) =>
      generateSite({
        publishAt: "2026-12-01T00:00:00.000Z",
        tx,
        plugins: localBuildPluginServices,
        target: {
          id: "00000000-0000-0000-0000-0000000000a7",
          name: "dev",
          env: "dev",
          outDir: "out",
          baseUrl: "https://verdicts.example",
          robotsDefault: "noindex",
        },
        runId: "cvb6",
        repoRoot: root,
        retainBuilds: 10,
      }),
    );
    expect(await storedKeys()).toEqual([]);
    expect(result.verdicts.added.length).toBeGreaterThanOrEqual(4);
    // Two builds that met the same new keys, in crossing order, store them
    // at once, each in its own transaction held open while the other
    // writes: key order makes the second wait for the first, never both.
    const keys = Array.from({ length: 400 }, (_, i) =>
      new Bun.CryptoHasher("sha256").update(`crossing ${i}`).digest("base64"),
    );
    const one: VerdictWrites = {
      added: keys,
      unused: [],
      everyPage: false,
      stats: { loaded: 0, hits: 0 },
    };
    const two: VerdictWrites = { ...one, added: [...keys].reverse() };
    await Promise.all([
      adapter.withAdminTransaction(SYSTEM, async (tx) => {
        await storeVerdicts(tx, one);
        await Bun.sleep(200);
      }),
      adapter.withAdminTransaction(SYSTEM, async (tx) => {
        await storeVerdicts(tx, two);
        await Bun.sleep(200);
      }),
    ]);
    expect((await storedKeys()).length).toBe(keys.length);
  }, 120_000);

  it("drops the keys of another fingerprint after a build of every page", async () => {
    const other = "f".repeat(64);
    await asSystem(
      (tx) =>
        tx`INSERT INTO check_verdicts (checks, input_hash) VALUES (${other}, decode(${"ab".repeat(32)}, 'hex'))`,
    );
    await build("cvb7");
    const left = (await asSystem(
      (tx) => tx`SELECT count(*)::int AS n FROM check_verdicts WHERE checks = ${other}`,
    )) as { n: number }[];
    expect(left[0]?.n).toBe(0);
  }, 120_000);
});
