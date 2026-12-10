// SPDX-License-Identifier: MPL-2.0

/**
 * Third and fourth review of #1883 — the chain oracle: a build that runs
 * over several Stages, each stopped somewhere, with changes between them
 * and during them, ends as one build of every page would.
 *
 * Every seed starts from a fresh database and site, so a seed that fails
 * runs alone exactly as it ran among the others (`CAELO_CHAIN_SEED=<seed>
 * CAELO_CHAIN_SEEDS=1`). Per seed, a chain of 2–5 runs: before each run,
 * up to two mutations from the catalogue; each run stops one of four ways,
 * chosen at random:
 *
 * - at a chunk boundary (`CAELO_TEST_BUILD_STOP_AFTER`);
 * - killed inside a chunk (its open transaction is lost);
 * - by a lease loss: the run's lease lapses while a chunk is open and the
 *   next run's start marks it failed, so the chunk's commit is refused;
 * - by mutations while it is paused between two chunks (and then, maybe,
 *   at a later boundary).
 *
 * The catalogue: a page's content, a shared module placed on one more page
 * or taken off one, a module's markup, the shared menu, a page added
 * (never published: its date is the run's start, a face no journal row
 * records), deleted (alone, with its children, or moving them up) or
 * renamed, a page's `updated_at` moved alone (no journal row either), a
 * change of a kind the Stage does not follow page by page, a site setting
 * every page shows, a kept page planted off its record, an embed the
 * consent manager withholds, and a consent verdict changed. Each run
 * samples kept pages at the normal rate (every kept page while a planted
 * row is left).
 *
 * After the last mutation (the never-published pages go live; a planted
 * row no sample found is put back), every run stops at the same boundary
 * and samples nothing: each plans fewer pages than the one before, the
 * chain ends within a bounded number of runs (convergence), and the Stage
 * that ends it equals the oracle: a
 * build of every page from the same state at the same run start, file for
 * file and record for record, with what the page-output observers were
 * offered and what the content feed's store keeps of each page.
 *
 * In PR CI: three fixed seeds and two that rotate by the day (logged). The
 * nightly workflow runs 100 (`CAELO_CHAIN_SEEDS`, `CAELO_CHAIN_SEED`).
 * Beside them, the chains the reviews named, built deterministically.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import { bootstrap, resetPluginHost, runPluginOperation } from "@caelo-cms/plugin-host";
import siteSearchPlugin from "@caelo-cms/plugin-site-search";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { resetTestDatabases } from "../../../../scripts/test-preload.ts";
import { failRunIfOrphanedInTx } from "../ops/deploy-run-lifecycle.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { ORACLE_SYS, OracleSite, type OracleStage } from "./fixtures/incremental-oracle.js";

const PFX = `t1883c-${Date.now().toString(36)}`;
const PLUGINS = [siteSearchPlugin, consentPlugin] as const;
/** The seeds every PR runs. */
const FIXED_SEEDS = [18831, 18832, 18833];
/** Two seeds a day: a new pair every day, the same pair all day (so a failure reruns). */
const ROTATING_SEEDS = (() => {
  const day = Math.floor(Date.now() / 86_400_000);
  return [1_000_000 + day * 2, 1_000_001 + day * 2];
})();
const SEEDS: readonly number[] =
  process.env.CAELO_CHAIN_SEED !== undefined
    ? Array.from(
        { length: Number(process.env.CAELO_CHAIN_SEEDS ?? "1") },
        (_, i) => Number(process.env.CAELO_CHAIN_SEED) + i,
      )
    : [...FIXED_SEEDS, ...ROTATING_SEEDS];
/**
 * The boundary every run after the last mutation stops at: its setup, then
 * page batches whose rows commit one batch behind (three recorded).
 */
const CONVERGE_STOP = 6;
/** No sample: the deterministic chains build exactly what they plan. */
const NO_SAMPLE = { CAELO_STAGE_SAMPLE_PAGES: "0" };

let site: OracleSite | null = null;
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

/**
 * The site name before the first fresh site; undefined until then. The
 * chains rename the site, and `site_defaults` survives the database reset
 * (a seed-bearing table), so `afterAll` restores it: a later file in the
 * same shard renders it into every page's head.
 */
let siteNameBefore: string | null | undefined;

/** A fresh database and site: the oracle site, its plugins, a module shared by two pages. */
async function freshSite(name: string): Promise<OracleSite> {
  if (site !== null) await site.close();
  site = null;
  resetPluginHost();
  await resetTestDatabases();
  await dropPluginSchemas();
  const s = await OracleSite.open(`${PFX}-${name}`);
  site = s;
  if (siteNameBefore === undefined) {
    const [defaults] = (await s.sql(
      (tx) => tx`SELECT site_name FROM site_defaults WHERE id = 1`,
    )) as { site_name: string | null }[];
    siteNameBefore = defaults?.site_name ?? null;
  }
  const report = await bootstrap({
    infra: {
      adapter: s.adapter,
      registry: s.registry,
      stagingAdapter: stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string),
    },
    pluginsRoot: "/dev/null/unused",
    systemActorId: ORACLE_SYS.actorId,
    testPlugins: PLUGINS.map((definition) => ({ definition })),
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  await s.seed();
  await s.body(s.ids.n2 as string, "Shared below", null);
  const [placed] = (await s.sql(
    (tx) => tx`SELECT module_id::text AS module_id, content_instance_id::text AS instance
               FROM page_modules WHERE page_id = ${s.ids.n2}::uuid AND block_name = 'content'`,
  )) as { module_id: string; instance: string }[];
  shared = { moduleId: placed?.module_id as string, instanceId: placed?.instance as string };
  await s.run("pages.place_module", {
    target: { kind: "pages", pageIds: [s.ids.n3] },
    blockName: "content",
    position: "bottom",
    module: { moduleId: shared.moduleId },
  });
  return s;
}

afterAll(async () => {
  if (site !== null) {
    if (siteNameBefore !== undefined) {
      const name = siteNameBefore;
      await site.sql((tx) => tx`UPDATE site_defaults SET site_name = ${name} WHERE id = 1`);
    }
    await site.close();
  }
  resetPluginHost();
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
async function livePages(s: OracleSite): Promise<string[]> {
  return (
    (await s.sql(
      (tx) => tx`SELECT id::text AS id FROM pages
                 WHERE slug LIKE ${`${s.prefix}-%`} AND deleted_at IS NULL AND chat_branch_id IS NULL
                 ORDER BY slug`,
    )) as { id: string }[]
  ).map((r) => r.id);
}

/** How a run ended: the Stage, or how far a stopped one got of what it planned. */
type Hop =
  | { readonly stage: OracleStage }
  | { readonly stopped: { readonly built: number; readonly planned: number } };

/** Set `vars` for the length of `f`. */
async function withEnv<T>(vars: Record<string, string>, f: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await f();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A Stage with `vars` set: the Stage, or how far it got when it stopped between two chunks. */
async function stageWith(s: OracleSite, vars: Record<string, string>): Promise<Hop> {
  const hop = await withEnv(vars, async (): Promise<Hop> => {
    try {
      return { stage: await s.stage() };
    } catch (e) {
      const stop = /(\d+) of the (\d+) pages it planned were built/.exec(String(e));
      if (stop === null) throw e;
      return { stopped: { built: Number(stop[1]), planned: Number(stop[2]) } };
    }
  });
  // Review of the merge of #1952 — after every hop, stopped or ended, the
  // content feed's store adds up (its parts' counts equal a recount, no
  // part or own facts set lost): across two stopped runs taken over, and a
  // take-over discarded by a build of every page.
  const store = await s.run<{ ok: boolean }>("content_feed.check_store", {});
  expect(store).toMatchObject({ ok: true });
  return hop;
}

/** The Stage that ends a chain: it must not stop. */
async function endChain(s: OracleSite, vars: Record<string, string> = {}): Promise<OracleStage> {
  const done = await stageWith(s, vars);
  if (!("stage" in done)) throw new Error("the Stage that ends the chain stopped");
  return done.stage;
}

/**
 * A Stage that pauses before its transaction `at` commits: `whilePaused`
 * runs then (with the paused generator's pid), and the Stage's outcome is
 * returned. A Stage that ends before `at` never pauses.
 */
async function stagePausedAt(
  s: OracleSite,
  at: number,
  vars: Record<string, string>,
  whilePaused: (pid: number, resume: () => Promise<void>) => Promise<void>,
): Promise<{ readonly outcome: Hop | { readonly failed: string }; readonly paused: boolean }> {
  const dir = await mkdtemp(join(tmpdir(), "t1883c-pause-"));
  try {
    return await withEnv(
      { ...vars, CAELO_TEST_BUILD_PAUSE: dir, CAELO_TEST_BUILD_PAUSE_AT: String(at) },
      async () => {
        let settled: Hop | { failed: string } | null = null;
        const staging = stageWith(s, {}).then(
          (v) => {
            settled = v;
          },
          (e: unknown) => {
            settled = { failed: String(e) };
          },
        );
        while (settled === null && !existsSync(join(dir, "paused"))) await Bun.sleep(20);
        const paused = settled === null;
        if (paused) {
          const pid = Number(readFileSync(join(dir, "paused"), "utf8"));
          await whilePaused(pid, () => writeFile(join(dir, "resume"), ""));
        }
        await staging;
        return { outcome: settled as unknown as Hop | { failed: string }, paused };
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The running Stage of the staging target (one is paused). */
async function runningRun(s: OracleSite): Promise<string> {
  const [r] = (await s.sql(
    (tx) => tx`SELECT id::text AS id FROM deploy_runs
               WHERE target_id = ${s.stagingTargetId}::uuid AND status = 'running'
               ORDER BY started_at DESC LIMIT 1`,
  )) as { id: string }[];
  if (r === undefined) throw new Error("no running Stage of the staging target");
  return r.id;
}

/**
 * The run's lease lapses (its heartbeat stopped for longer than the lease)
 * and the next run's start marks it failed, in one transaction: a
 * heartbeat that renews in between waits for it and then finds no running
 * run (deploy.renew_run_lease).
 */
async function loseLease(s: OracleSite, runId: string): Promise<void> {
  await s.adapter.withAdminTransaction(ORACLE_SYS, async (tx) => {
    await tx.execute(sql`
      UPDATE deploy_runs SET lease_expires_at = clock_timestamp() - interval '1 second'
      WHERE id = ${runId}::uuid
    `);
    if ((await failRunIfOrphanedInTx(tx, runId)) === null)
      throw new Error(`run ${runId} was not marked failed`);
  });
}

/** Whether a record row planted off its page is still there. */
async function plantedLeft(s: OracleSite): Promise<boolean> {
  const rows = await s.sql(
    (tx) => tx`SELECT 1 FROM stage_page_records
               WHERE target_id = ${s.stagingTargetId}::uuid AND files::text LIKE '%"planted"%'
               LIMIT 1`,
  );
  return rows.length > 0;
}

/** What the content feed's store keeps of each page: the page's hash and its placement counts. */
async function feedStore(s: OracleSite): Promise<Map<string, unknown>> {
  const rows = (await s.sql(
    (tx) => tx`SELECT page_id::text AS page_id, source_hash, placements
               FROM stage_pages ORDER BY page_id`,
  )) as { page_id: string; source_hash: string; placements: unknown }[];
  return new Map(rows.map((r) => [r.page_id, [r.source_hash, r.placements]]));
}

/** The Stage that ends a chain equals the oracle, the content feed's store included. */
async function expectChainEnds(s: OracleSite, done: OracleStage): Promise<void> {
  const store = await feedStore(s);
  await s.expectOracleEquals(done, { feedStore: (oracle) => expect(store).toEqual(oracle) });
}

/**
 * Consent-manager's operation `name`, as the AI's tool calls it: whether
 * it applied (a verdict the plugin refuses is no change).
 */
async function consent(name: string, args: unknown): Promise<boolean> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: ORACLE_SYS.actorId },
    pluginSlug: "consent-manager",
    operationName: name,
    args,
  });
  if (!r.ok && r.error.kind !== "OperationFailed")
    throw new Error(`consent-manager ${name}: ${JSON.stringify(r.error)}`);
  return r.ok;
}

/** A change the site refuses (a slug taken, a page gone) is no change: the chain goes on. */
async function tolerated(f: () => Promise<unknown>): Promise<void> {
  await f().catch((e: unknown) => {
    if (!/"kind":"(HandlerError|ValidationFailed|Conflict|NotFound)"/.test(String(e))) throw e;
  });
}

/** The pages the unfinished build's runs recorded. */
async function recordedByChain(s: OracleSite): Promise<Set<string>> {
  const rows = (await s.sql(
    (tx) => tx`SELECT r.page_id::text AS id FROM stage_page_records r
               JOIN stage_build_progress p ON p.target_id = r.target_id
               WHERE r.target_id = ${s.stagingTargetId}::uuid AND r.run_id = ANY(p.run_ids)`,
  )) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/**
 * Runs that each record one page (one page per batch; the rows of a batch
 * commit with the next one, so the fourth transaction commits the first
 * batch's), until `pageId` is recorded by the unfinished build.
 */
async function hopUntilRecorded(s: OracleSite, pageId: string): Promise<void> {
  for (let run = 0; run < 12; run += 1) {
    const hop = await stageWith(s, {
      ...NO_SAMPLE,
      CAELO_PAGE_BATCH: "1",
      CAELO_TEST_BUILD_STOP_AFTER: "4",
    });
    if ("stage" in hop) throw new Error("the build ended before the page was recorded");
    if ((await recordedByChain(s)).has(pageId)) return;
  }
  throw new Error(`no run recorded ${pageId}`);
}

/** One seed's chain: its runs, its mutations, and the Stage that ends it. */
async function runChain(seed: number): Promise<string> {
  const s = await freshSite(`s${seed}`);
  const rand = random(seed);
  const pick = <T>(xs: readonly T[]): T => xs[rand(xs.length)] as T;
  let made = 0;
  let verdicts = 0;
  const embeds: string[] = [];
  const notTop = (id: string, f: () => Promise<unknown>) =>
    id === s.ids.home || id === s.ids.news ? Promise.resolve() : f();
  /** An embed the consent manager withholds until consent, placed on `id`. */
  const addEmbed = async (id: string): Promise<void> => {
    const name = `${s.prefix} embed ${seed}-${made}`;
    await s.run("pages.build_page", {
      page: { pageId: id },
      modules: [
        {
          blockName: "content",
          displayName: name,
          description: "A video from another site.",
          kind: "content",
          html: '<iframe src="https://www.youtube.com/embed/{{video}}" title="Video"></iframe>',
          fields: [{ name: "video", kind: "text", label: "Video" }],
          content: { source: "inline", values: { video: `v${seed}x${made}` } },
        },
      ],
    });
    const [m] = (await s.sql(
      (tx) => tx`SELECT id::text AS id FROM modules
               WHERE display_name = ${name} AND deleted_at IS NULL LIMIT 1`,
    )) as { id: string }[];
    if (m) embeds.push(m.id);
  };
  /** None writes the record: each may run while a build is paused mid-chunk. */
  const mutations: [string, (pageId: string) => Promise<unknown>][] = [
    // A page's content.
    ["content", (id) => s.body(id, `Seed ${seed} edit ${made}`, null)],
    // The shared module placed on one more page, or taken off one (its count, a fact).
    [
      "place",
      (id) =>
        s.run("pages.place_module", {
          target: { kind: "pages", pageIds: [id] },
          blockName: "content",
          position: "bottom",
          module: { moduleId: shared.moduleId },
        }),
    ],
    [
      "unplace",
      (id) =>
        s.sql(
          (tx) => tx`DELETE FROM page_modules
                     WHERE page_id = ${id}::uuid AND module_id = ${shared.moduleId}::uuid`,
        ),
    ],
    // A module's markup.
    [
      "markup",
      () =>
        s.run("modules.update", {
          moduleId: shared.moduleId,
          html: `<h1>{{heading}}</h1><p>v${seed}-${made}</p>{{#more}}<a href="{{more.href}}">more</a>{{/more}}`,
        }),
    ],
    // The shared menu.
    [
      "menu",
      (id) =>
        s.run("lists.upsert_many", {
          lists: [
            s.menu([
              ["Home", s.ids.home as string],
              [`Pick ${seed}-${made}`, id],
            ]),
          ],
        }),
    ],
    // A page added below the news (never published: its date is the run's start).
    [
      "add",
      async () => {
        s.ids[`c${seed}x${made}`] = await s.page(`c${seed}x${made}`, {
          parentPageId: s.ids.news,
        });
      },
    ],
    // A page deleted: alone, with its children, or moving them up.
    ["delete", (id) => notTop(id, () => s.run("pages.delete", { pageId: id }))],
    [
      "delete-tree",
      (id) =>
        notTop(id, () =>
          s.run("pages.delete", { pageId: id, children: pick(["delete", "move-up"] as const) }),
        ),
    ],
    // A page renamed (its address moves).
    [
      "rename",
      (id) => notTop(id, () => s.run("pages.update", { pageId: id, slug: `${s.prefix}-m${made}` })),
    ],
    // A page's updated_at moved alone: a face change no journal row records.
    [
      "updated-at",
      (id) =>
        s.sql(
          (tx) =>
            tx`UPDATE pages SET updated_at = updated_at + interval '1 minute' WHERE id = ${id}::uuid`,
        ),
    ],
    // A change of a kind the Stage does not follow page by page.
    ["media", () => s.media(`m${seed}x${made}`)],
    // A site setting every page shows (the site key).
    [
      "setting",
      () =>
        s.sql(
          (tx) =>
            tx`UPDATE site_defaults SET site_name = ${`${s.prefix} ${seed}-${made}`} WHERE id = 1`,
        ),
    ],
    // An embed the consent manager withholds until consent.
    ["embed", addEmbed],
    // A consent verdict changed: an embed pinned to a category, or moved to
    // another (one is placed first when the site has none yet).
    [
      "consent",
      async (id) => {
        if (embeds.length === 0) await addEmbed(id);
        if (embeds.length === 0) return;
        const applied = await consent("classify_embed", {
          moduleId: pick(embeds),
          category: pick(["functional", "analytics", "marketing"] as const),
        });
        if (applied) verdicts += 1;
      },
    ],
  ];
  /**
   * A kept page planted off its record: a sample check finds it and builds
   * every page. What it held is kept, to put back a plant no sample found
   * before the convergence runs (which sample nothing).
   */
  const planted = new Map<string, string>();
  const plant = async (id: string): Promise<void> => {
    const [row] = (await s.sql(
      (tx) => tx`SELECT files->0->>'hash' AS hash FROM stage_page_records
                 WHERE target_id = ${s.stagingTargetId}::uuid AND page_id = ${id}::uuid
                   AND built AND jsonb_array_length(files) > 0`,
    )) as { hash: string }[];
    if (row === undefined || row.hash === "planted") return;
    planted.set(id, row.hash);
    await s.sql(
      (tx) => tx`UPDATE stage_page_records
                 SET files = jsonb_set(files, '{0,hash}', '"planted"')
                 WHERE target_id = ${s.stagingTargetId}::uuid AND page_id = ${id}::uuid`,
    );
  };
  /** The mutations of the run being prepared or paused, by name (the report). */
  let named: string[] = [];
  const mutate = async (): Promise<void> => {
    made += 1;
    const pages = await livePages(s);
    const [name, f] = pick(mutations);
    named.push(name);
    await tolerated(() => f(pick(pages)));
  };
  /** The normal sample, or every kept page while a planted row is left. */
  const sample = async (): Promise<Record<string, string>> =>
    (await plantedLeft(s)) ? { CAELO_STAGE_SAMPLE_PAGES: "1000" } : {};

  const runs: string[] = [];
  await s.stage();
  const hops = 2 + rand(4);
  for (let hop = 0; hop < hops; hop += 1) {
    named = [];
    for (let m = rand(3); m > 0; m -= 1) {
      if (rand(8) === 0) {
        made += 1;
        named.push("plant");
        await plant(pick(await livePages(s)));
      } else await mutate();
    }
    if (named.length > 0) runs.push(`[${named.join(" ")}]`);
    named = [];
    const kind = rand(4);
    const at = 2 + rand(5);
    if (kind === 0) {
      const hopped = await stageWith(s, {
        ...(await sample()),
        CAELO_TEST_BUILD_STOP_AFTER: String(at),
      });
      runs.push("stage" in hopped ? `ended@${at}` : `stopped@${at}`);
    } else if (kind === 1) {
      const r = await stagePausedAt(s, at, await sample(), async (pid) => {
        process.kill(pid, "SIGKILL");
      });
      runs.push(r.paused ? `killed@${at}` : "ended");
    } else if (kind === 2) {
      const r = await stagePausedAt(s, at, await sample(), async (_pid, resume) => {
        await loseLease(s, await runningRun(s));
        await resume();
      });
      if (r.paused) expect(JSON.stringify(r.outcome)).toContain("lost its lease");
      runs.push(r.paused ? `lease-lost@${at}` : "ended");
    } else {
      const stopAfter = at + rand(3);
      const r = await stagePausedAt(
        s,
        at,
        { ...(await sample()), CAELO_TEST_BUILD_STOP_AFTER: String(stopAfter) },
        async (_pid, resume) => {
          for (let m = 1 + rand(2); m > 0; m -= 1) await mutate();
          await resume();
        },
      );
      if ("failed" in r.outcome) throw new Error(`seed ${seed}: ${r.outcome.failed}`);
      runs.push(
        `mutated@${at} [${named.join(" ")}]${"stage" in r.outcome ? ", ended" : `, stopped@${stopAfter}`}`,
      );
    }
  }
  // The last mutation: the pages never published go live (their date no
  // longer moves with each run). From here on nothing changes, and every
  // run stops at the same boundary: the chain ends within as many runs as
  // its pages take at that pace, and a few more.
  // FIXME(#1954): never-live pages are clock pages (dated with each run's
  // start), so a chain of them cannot converge until their date is stable.
  await s.sql(
    (tx) => tx`UPDATE pages SET first_published_at = now() - interval '3 days'
               WHERE slug LIKE ${`${s.prefix}-%`} AND first_published_at IS NULL`,
  );
  // A plant no sample found yet is put back: the runs below sample
  // nothing, so what they plan is the plan's alone.
  for (const [id, hash] of planted)
    await s.sql(
      (tx) => tx`UPDATE stage_page_records
                 SET files = jsonb_set(files, '{0,hash}', to_jsonb(${hash}::text))
                 WHERE target_id = ${s.stagingTargetId}::uuid AND page_id = ${id}::uuid
                   AND files->0->>'hash' = 'planted'`,
    );
  // Each run records the rows of CONVERGE_STOP - 3 batches of two pages.
  // A run that begins a new build (one of every page: a change it cannot
  // follow page by page, such as the variants a build made of a media
  // file added in the middle of a run) starts the count again; at most
  // three may.
  const perBuild = Math.ceil((await livePages(s)).length / ((CONVERGE_STOP - 3) * 2)) + 2;
  let done: OracleStage | null = null;
  const planned: number[] = [];
  let restarts = 0;
  let inBuild = 0;
  while (done === null) {
    const hopped = await stageWith(s, {
      ...NO_SAMPLE,
      CAELO_TEST_BUILD_STOP_AFTER: String(CONVERGE_STOP),
    });
    if ("stage" in hopped) {
      done = hopped.stage;
      break;
    }
    const [progress] = (await s.sql(
      (tx) => tx`SELECT cardinality(run_ids) AS runs FROM stage_build_progress
                 WHERE target_id = ${s.stagingTargetId}::uuid`,
    )) as { runs: number }[];
    if (progress?.runs === 1 && planned.length > 0) {
      restarts += 1;
      inBuild = 0;
      planned.push(-1);
      if (restarts > 3)
        throw new Error(
          `seed ${seed}: four new builds began after the last change (${runs.join(", ")})`,
        );
    }
    planned.push(hopped.stopped.planned);
    inBuild += 1;
    const [last, before] = [planned[planned.length - 1], planned[planned.length - 2]];
    if (before !== undefined && before >= 0 && (last as number) >= before)
      throw new Error(
        `seed ${seed}: a run after the last change planned ${last} pages, the one before ${before} (before: ${runs.join(", ")})`,
      );
    if (inBuild > perBuild)
      throw new Error(
        `seed ${seed}: the chain did not end within ${perBuild} runs of one build after its last change (planned per run: ${planned.join(", ")}; before: ${runs.join(", ")})`,
      );
  }
  runs.push(
    `ended ${planned.filter((n) => n >= 0).length + 1} runs after the last change (${done.plan.kind}${restarts > 0 ? `, ${restarts} new builds` : ""})`,
  );
  if (verdicts > 0) runs.push(`${verdicts} consent verdicts changed`);
  await expectChainEnds(s, done);
  return `seed ${seed}: ${runs.join(", ")}`;
}

describe("third and fourth review of #1883 — chains of stopped Stages end as one build of every page", () => {
  it(`random chains (seeds ${SEEDS.join(", ")})`, async () => {
    const report: string[] = [];
    for (const seed of SEEDS) {
      try {
        report.push(await runChain(seed));
      } catch (e) {
        console.error(
          `[t1883c] seed ${seed} failed; rerun it alone: CAELO_CHAIN_SEED=${seed} CAELO_CHAIN_SEEDS=1`,
        );
        throw e;
      }
    }
    console.log(`[t1883c] ${SEEDS.length} chains:\n${report.join("\n")}`);
  }, 7_200_000);
});

describe("fourth review of #1883 — the chains the reviews named", () => {
  it("a build of every page, its placements changed, then a run that stops at its setup, ends as the oracle", async () => {
    const s = await freshSite("full");
    await s.stage();
    // A site setting: every page is built, and the build stops mid-site.
    await s.sql(
      (tx) => tx`UPDATE site_defaults SET site_name = ${`${s.prefix} full`} WHERE id = 1`,
    );
    expect(await stageWith(s, { ...NO_SAMPLE, CAELO_TEST_BUILD_STOP_AFTER: "4" })).toMatchObject({
      stopped: {},
    });
    const [progress] = (await s.sql(
      (tx) => tx`SELECT full_build FROM stage_build_progress
                 WHERE target_id = ${s.stagingTargetId}::uuid`,
    )) as { full_build: boolean }[];
    expect(progress?.full_build).toBe(true);
    // A placement: the shared module's count moves on pages the run built.
    await s.run("pages.place_module", {
      target: { kind: "pages", pageIds: [s.ids.about] },
      blockName: "content",
      position: "bottom",
      module: { moduleId: shared.moduleId },
    });
    // A run that stops at its setup: it plans, records itself, builds nothing.
    expect(await stageWith(s, { ...NO_SAMPLE, CAELO_TEST_BUILD_STOP_AFTER: "1" })).toMatchObject({
      stopped: { built: 0 },
    });
    await expectChainEnds(s, await endChain(s, NO_SAMPLE));
  }, 600_000);

  it("a page whose face changed is recorded and the run stops before its reader: the next run builds the reader", async () => {
    const s = await freshSite("face");
    await s.stage();
    // n1 is among the latest news the home lists and a child the news
    // overview lists; pages are built in slug order, n1 before the overview.
    await s.run("pages.update", { pageId: s.ids.n1, title: "News one, retitled" });
    await hopUntilRecorded(s, s.ids.n1 as string);
    const recorded = await recordedByChain(s);
    expect(recorded.has(s.ids.n1 as string)).toBe(true);
    expect(recorded.has(s.ids.news as string)).toBe(false);
    await expectChainEnds(s, await endChain(s, NO_SAMPLE));
  }, 600_000);

  it("a reader built under a face that changes back before the next run is built again", async () => {
    const s = await freshSite("back");
    await s.stage();
    // The home (built before n1) is recorded under n1's new title; n1 is not.
    await s.run("pages.update", { pageId: s.ids.n1, title: "News one, for a while" });
    await hopUntilRecorded(s, s.ids.home as string);
    const recorded = await recordedByChain(s);
    expect(recorded.has(s.ids.home as string)).toBe(true);
    expect(recorded.has(s.ids.n1 as string)).toBe(false);
    // Back as the last Stage that ended saw it: n1's row is right, the
    // home's is not.
    await s.run("pages.update", { pageId: s.ids.n1, title: "Page n1" });
    await expectChainEnds(s, await endChain(s, NO_SAMPLE));
  }, 600_000);

  it("a face that changes and changes back while a run builds is read as the run began", async () => {
    const s = await freshSite("during");
    await s.stage();
    // Every page is planned (the header), one per batch.
    await s.run("modules.update", {
      moduleId: s.headerModuleId,
      html: '<nav class="menu menu-v2">{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</nav><ol class="crumbs">{{#crumbs}}<li>{{short_title}}</li>{{/crumbs}}</ol>',
    });
    const r = await stagePausedAt(
      s,
      3,
      { ...NO_SAMPLE, CAELO_PAGE_BATCH: "1", CAELO_TEST_BUILD_STOP_AFTER: "6" },
      async (_pid, resume) => {
        // Between two chunks: the overview's short title (every news page's
        // breadcrumb shows it) goes away and comes back, and a date no
        // journal row records moves.
        await s.run("pages.update", { pageId: s.ids.news, shortTitle: "for a moment" });
        await s.run("pages.update", { pageId: s.ids.news, shortTitle: "news" });
        await s.sql(
          (tx) =>
            tx`UPDATE pages SET updated_at = updated_at + interval '1 minute' WHERE id = ${s.ids.n2}::uuid`,
        );
        await resume();
      },
    );
    expect(r.paused).toBe(true);
    expect(r.outcome).toMatchObject({ stopped: {} });
    await expectChainEnds(s, await endChain(s, NO_SAMPLE));
  }, 600_000);

  it("a page a stopped run delivered, built again after its placement count moved, reaches the feed's store with the new count", async () => {
    const s = await freshSite("recount");
    await s.stage();
    // A run delivers n2 (the header's count: every page, eight), facts and
    // all, and stops.
    await s.run("pages.update", { pageId: s.ids.n2, title: "News two, retitled" });
    await hopUntilRecorded(s, s.ids.n2 as string);
    // A run that takes that delivery over and stops before it builds n2 again.
    await s.run("pages.update", { pageId: s.ids.n4, title: "News four, retitled" });
    await hopUntilRecorded(s, s.ids.n4 as string);
    // A page goes: the header is on seven pages. The run that ends the
    // build builds n2 again, its HTML the same, and must hand the store the
    // new count (it kept the taken-over one, facts and all, before).
    await s.run("pages.delete", { pageId: s.ids.team });
    await expectChainEnds(s, await endChain(s, NO_SAMPLE));
  }, 600_000);
});
