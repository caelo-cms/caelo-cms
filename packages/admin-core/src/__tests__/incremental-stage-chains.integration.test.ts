// SPDX-License-Identifier: MPL-2.0

/**
 * Third review of #1883 — the chain oracle: a build that runs over several
 * Stages, each stopped at a random chunk boundary, with random changes
 * between them, ends as one build of every page would.
 *
 * Per seed, a chain of 2–5 runs: before each run, up to two mutations from
 * the catalogue (a page's content, a shared module placed on another page or
 * taken off one, a module's markup, the shared menu, a page added, deleted
 * or moved, a change of a kind the Stage does not follow page by page, a
 * site setting every page shows, a kept page planted off its record for the
 * sample check, and an embed that a consent verdict withholds); each run
 * stops once a random number of transactions committed. The Stage that ends
 * the chain (no stop) equals the oracle: a build of every page from the
 * same state at the same run start, file for file and record for record,
 * with what the page-output observers were offered and what the content
 * feed's store keeps of each page.
 *
 * The site runs a page-output observer (site-search: placement counts are
 * facts the record keeps) and the consent manager (withheld-module
 * verdicts). `CAELO_CHAIN_SEEDS` (a count, default 3) and
 * `CAELO_CHAIN_SEED` (the first seed) widen it locally; the log says how
 * many chains ran and how many runs each took.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import { bootstrap, resetPluginHost } from "@caelo-cms/plugin-host";
import siteSearchPlugin from "@caelo-cms/plugin-site-search";
import { SQL } from "bun";
import { stagingPublicAdapter } from "../public-projection.js";
import { ORACLE_SYS, OracleSite, type OracleStage } from "./fixtures/incremental-oracle.js";

const PFX = `t1883c-${Date.now().toString(36)}`;
const SEEDS = Number(process.env.CAELO_CHAIN_SEEDS ?? "3");
const FIRST_SEED = Number(process.env.CAELO_CHAIN_SEED ?? "18831");
const PLUGINS = [siteSearchPlugin, consentPlugin] as const;

let site: OracleSite;
/** The shared module placed on several pages: its placement count is a fact. */
let shared = { moduleId: "", instanceId: "" };

async function dropPluginSchemas(): Promise<void> {
  for (const url of [process.env.ADMIN_DATABASE_URL, process.env.PUBLIC_ADMIN_DATABASE_URL]) {
    const db = new SQL(url as string);
    try {
      for (const p of PLUGINS)
        await db.unsafe(`DROP SCHEMA IF EXISTS "plugin_${p.slug.replaceAll("-", "_")}" CASCADE`);
    } finally {
      await db.end();
    }
  }
}

beforeAll(async () => {
  resetPluginHost();
  await dropPluginSchemas();
  site = await OracleSite.open(PFX);
  const report = await bootstrap({
    infra: {
      adapter: site.adapter,
      registry: site.registry,
      stagingAdapter: stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string),
    },
    pluginsRoot: "/dev/null/unused",
    systemActorId: ORACLE_SYS.actorId,
    testPlugins: PLUGINS.map((definition) => ({ definition })),
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  await site.seed();
  await site.body(site.ids.n2 as string, "Shared below", null);
  const [placed] = (await site.sql(
    (tx) => tx`SELECT module_id::text AS module_id, content_instance_id::text AS instance
               FROM page_modules WHERE page_id = ${site.ids.n2}::uuid AND block_name = 'content'`,
  )) as { module_id: string; instance: string }[];
  shared = { moduleId: placed?.module_id as string, instanceId: placed?.instance as string };
  await site.run("pages.place_module", {
    target: { kind: "pages", pageIds: [site.ids.n3] },
    blockName: "content",
    position: "bottom",
    module: { moduleId: shared.moduleId },
  });
}, 300_000);

afterAll(async () => {
  resetPluginHost();
  await site.close();
  await dropPluginSchemas();
});

/** mulberry32: small, seedable, the same sequence on every machine. */
function random(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

/** The site's live pages, by slug. */
async function livePages(): Promise<string[]> {
  return (
    (await site.sql(
      (tx) => tx`SELECT id::text AS id FROM pages
                 WHERE slug LIKE ${`${PFX}-%`} AND deleted_at IS NULL AND chat_branch_id IS NULL
                 ORDER BY slug`,
    )) as { id: string }[]
  ).map((r) => r.id);
}

/** A Stage with `vars` set: the Stage, or null when it stopped between two chunks. */
async function stageWith(vars: Record<string, string>): Promise<OracleStage | null> {
  Object.assign(process.env, vars);
  try {
    return await site.stage();
  } catch (e) {
    expect(String(e)).toMatch(/pages it planned were built/);
    return null;
  } finally {
    for (const k of Object.keys(vars)) delete process.env[k];
  }
}

/** Whether a record row planted off its page is still there. */
async function plantedLeft(): Promise<boolean> {
  const rows = await site.sql(
    (tx) => tx`SELECT 1 FROM stage_page_records
               WHERE target_id = ${site.stagingTargetId}::uuid AND files::text LIKE '%"planted"%'
               LIMIT 1`,
  );
  return rows.length > 0;
}

/** What the content feed's store keeps of each page: the page's hash and its placement counts. */
async function feedStore(): Promise<Map<string, unknown>> {
  const rows = (await site.sql(
    (tx) => tx`SELECT page_id::text AS page_id, source_hash, placements
               FROM stage_page_facts ORDER BY page_id`,
  )) as { page_id: string; source_hash: string; placements: unknown }[];
  return new Map(rows.map((r) => [r.page_id, [r.source_hash, r.placements]]));
}

describe("third review of #1883 — chains of stopped Stages end as one build of every page", () => {
  it(`random chains (${SEEDS} seeds from ${FIRST_SEED})`, async () => {
    const report: string[] = [];
    for (let s = 0; s < SEEDS; s += 1) {
      const seed = FIRST_SEED + s;
      const rand = random(seed);
      const pick = <T>(xs: readonly T[]): T => xs[rand(xs.length)] as T;
      let made = 0;
      let sampleAll = false;
      const notHome = (id: string, f: () => Promise<unknown>) =>
        id === site.ids.home ? Promise.resolve() : f();
      const mutations: ((pageId: string) => Promise<unknown>)[] = [
        // A page's content.
        (id) => site.body(id, `Seed ${seed} edit ${made}`, null),
        // The shared module placed on one more page (its count, a fact).
        (id) =>
          site.run("pages.place_module", {
            target: { kind: "pages", pageIds: [id] },
            blockName: "content",
            position: "bottom",
            module: { moduleId: shared.moduleId },
          }),
        // A module's markup.
        () =>
          site.run("modules.update", {
            moduleId: shared.moduleId,
            html: `<h1>{{heading}}</h1><p>v${seed}-${made}</p>{{#more}}<a href="{{more.href}}">more</a>{{/more}}`,
          }),
        // The shared menu.
        (id) =>
          site.run("lists.upsert_many", {
            lists: [
              site.menu([
                ["Home", site.ids.home as string],
                [`Pick ${seed}-${made}`, id],
              ]),
            ],
          }),
        // A page added, deleted, moved.
        async () => {
          site.ids[`c${seed}x${made}`] = await site.page(`c${seed}x${made}`, {
            parentPageId: site.ids.news,
          });
        },
        (id) =>
          notHome(id, () =>
            id === site.ids.news ? Promise.resolve() : site.run("pages.delete", { pageId: id }),
          ),
        (id) =>
          notHome(id, () =>
            site.run("pages.update", { pageId: id, slug: `${PFX}-m${seed}x${made}` }),
          ),
        // A change of a kind the Stage does not follow page by page.
        () => site.media(`m${seed}x${made}`),
        // A site setting every page shows (the site key).
        () =>
          site.sql(
            (tx) =>
              tx`UPDATE site_defaults SET site_name = ${`${PFX} ${seed}-${made}`} WHERE id = 1`,
          ),
        // A kept page planted off its record: the next run's sample check
        // finds it and builds every page under the same run.
        async (id) => {
          await site.sql(
            (tx) => tx`UPDATE stage_page_records
                       SET files = jsonb_set(files, '{0,hash}', '"planted"')
                       WHERE target_id = ${site.stagingTargetId}::uuid AND page_id = ${id}::uuid
                         AND built AND jsonb_array_length(files) > 0`,
          );
          sampleAll = true;
        },
        // An embed a consent verdict withholds until consent.
        (id) =>
          site.run("pages.build_page", {
            page: { pageId: id },
            modules: [
              {
                blockName: "content",
                displayName: `${PFX} embed ${seed}-${made}`,
                description: "A video from another site.",
                kind: "content",
                html: '<iframe src="https://www.youtube.com/embed/{{video}}" title="Video"></iframe>',
                fields: [{ name: "video", kind: "text", label: "Video" }],
                content: { source: "inline", values: { video: `v${seed}x${made}` } },
              },
            ],
          }),
      ];
      // Each chain starts from a build that ended.
      await site.stage();
      const hops = 2 + rand(4);
      const runs: string[] = [];
      for (let hop = 0; hop < hops; hop += 1) {
        for (let m = rand(3); m > 0; m -= 1) {
          made += 1;
          const mutate = pick(mutations);
          // A change the site refuses (a page with children deleted, a slug
          // taken) is no change: the chain goes on without it.
          await mutate(pick(await livePages())).catch((e: unknown) => {
            if (!/"kind":"(HandlerError|ValidationFailed|Conflict)"/.test(String(e))) throw e;
          });
        }
        const stop = String(1 + rand(6));
        const staged = await stageWith({
          CAELO_TEST_BUILD_STOP_AFTER: stop,
          CAELO_STAGE_SAMPLE_PAGES: sampleAll ? "1000" : "0",
        });
        // A planted row stays wrong until a sample check reads it (a run
        // can stop before it does): every run samples every kept page
        // until then.
        sampleAll = await plantedLeft();
        runs.push(staged === null ? `stopped@${stop}` : `ended@${stop}`);
      }
      // The Stage that ends the chain.
      const done = await stageWith({ CAELO_STAGE_SAMPLE_PAGES: sampleAll ? "1000" : "0" });
      if (done === null) throw new Error("the Stage that ends the chain stopped");
      runs.push(`ended (${done.plan.kind})`);
      report.push(`seed ${seed}: ${runs.join(", ")}`);
      const store = await feedStore();
      await site.expectOracleEquals(done, {
        feedStore: (oracle) => expect(store).toEqual(oracle),
      });
    }
    console.log(`[t1883c] ${SEEDS} chains:\n${report.join("\n")}`);
  }, 3_600_000);
});
