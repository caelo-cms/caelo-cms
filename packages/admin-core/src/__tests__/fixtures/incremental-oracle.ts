// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1878, #1881) — the oracle of an incremental Stage: a site with
 * layout chrome (a shared menu and breadcrumbs), a children overview, a cut
 * "latest" query, links between pages and per-page content; real Stages
 * through `deploy.trigger` (generator subprocess, self-hosted publisher);
 * and, after each, a build of every page from the same state and the same
 * run start, compared byte for byte and record for record.
 */

import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { PluginRenderReads, resetCollectionStores } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import type { DeployTarget } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { resolveGeneratorCli, runGenerator } from "../../deploy/generator-subprocess.js";
import { LocalVolumeAdapter, setMediaStorage } from "../../media/storage.js";
import { setDeployBridge } from "../../ops/deploy.js";
import { registerAdminOps } from "../../register.js";
import { type RecordRow, readRecordRows } from "../../stage/pipeline/record-segments.js";
import { DirectoryStore } from "../../stage/pipeline/store.js";
import { TEST_MEDIA_DIGEST } from "./media-digest.js";
import { pinSiteBaseUrl } from "./site-base-url.js";
import { pinSiteLanguage } from "./site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL as string;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL as string;

/** The oracle's page batch (`CAELO_PAGE_BATCH`): every Stage builds the small site in several. */
export const ORACLE_PAGE_BATCH = 2;

export const ORACLE_SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1881-incremental",
};
export const ORACLE_HUMAN: ExecutionContext = { ...ORACLE_SYS, actorKind: "human" };
const HUMAN = ORACLE_HUMAN;
const BASE = "https://www.example.com";
export const ORACLE_TARGET_ID = "00000000-0000-4000-8000-000000001881";

/** How a Stage was planned, as deploy.trigger answers it. */
export type OracleStagePlan =
  | { readonly kind: "full"; readonly cause: string }
  | {
      readonly kind: "incremental";
      readonly rendered: number;
      readonly sampled: number;
      readonly kept: number;
      readonly removed: number;
      /** Why the built pages are built, per reason. */
      readonly reasons: Readonly<Record<string, number>>;
    };

/** One Stage through deploy.trigger. */
export interface OracleStage {
  readonly runId: string;
  readonly plan: OracleStagePlan;
  readonly buildDir: string;
  readonly publishAt: string;
}

/** The oracle site and its harness. */
export class OracleSite {
  readonly ids: Record<string, string> = {};
  menuListId = "";
  headerModuleId = "";
  templateId = "";
  layoutId = "";
  root = "";
  stagingTargetId = "";
  /** The staging target's address, which the oracle's own target takes. */
  oracleBaseUrl = "";
  readonly #restore: (() => Promise<void>)[] = [];

  private constructor(
    readonly prefix: string,
    readonly adapter: DatabaseAdapter,
    readonly registry: OperationRegistry,
  ) {}

  /** A fresh harness (adapter, registry, deploy bridge, pinned base URL and language). */
  static async open(prefix: string): Promise<OracleSite> {
    const adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
    const registry = new OperationRegistry();
    registerAdminOps(registry);
    setDeployBridge({ registry, adapter });
    const site = new OracleSite(prefix, adapter, registry);
    site.root = await mkdtemp(join(tmpdir(), `${prefix}-`));
    // The library's files, where the build reads them (MEDIA_ROOT_DIR below).
    setMediaStorage(new LocalVolumeAdapter(join(site.root, "media")));
    site.#restore.push(await pinSiteBaseUrl(ADMIN_URL, BASE));
    site.#restore.push(await pinSiteLanguage(ADMIN_URL, "en"));
    for (const [name, value] of [
      ["CAELO_SKIP_STAGING_SERVE_CHECK", "1"],
      // #1883, #1876 S3 — the small site builds in batches of two pages,
      // each in a transaction of its own and read while the batch before it
      // composes (read-ahead.ts), as a large site does: every Stage's record
      // and output prove both.
      ["CAELO_PAGE_BATCH", String(ORACLE_PAGE_BATCH)],
      ["MEDIA_ROOT_DIR", join(site.root, "media")],
      // A page-output observer records what it received only when its
      // collection store works, as on an install; otherwise every Stage
      // would build its pages again for it.
      ["CAELO_COLLECTIONS_STAGING_STORE", `file://${join(site.root, "collections-staging")}`],
      ["CAELO_COLLECTIONS_LIVE_STORE", `file://${join(site.root, "collections-live")}`],
    ] as const) {
      const prev = process.env[name];
      process.env[name] = value;
      site.#restore.push(async () => {
        if (prev === undefined) delete process.env[name];
        else process.env[name] = prev;
      });
    }
    resetCollectionStores();
    site.#restore.push(async () => resetCollectionStores());
    const [staging] = (await site.sql(
      (tx) =>
        tx`SELECT id::text AS id, base_url FROM deploy_targets WHERE name = 'staging'`,
    )) as { id: string; base_url: string }[];
    site.stagingTargetId = staging?.id as string;
    // The oracle builds for the staging target's address: the content feed
    // hashes every page with the hosts the build serves (#1845).
    site.oracleBaseUrl = staging?.base_url as string;
    await site.sql(
      (tx) => tx`
        INSERT INTO deploy_targets (id, name, env, out_dir, base_url, robots_default)
        VALUES (${ORACLE_TARGET_ID}::uuid, ${`${prefix}-oracle`}, 'staging', 'output/oracle',
                ${site.oracleBaseUrl}, 'noindex')
        ON CONFLICT (id) DO UPDATE SET base_url = EXCLUDED.base_url`,
    );
    return site;
  }

  async close(): Promise<void> {
    for (const undo of this.#restore.reverse()) await undo();
    // The oracle's target is no staging target of the site: other files
    // must not find it.
    await this.sql(async (tx) => {
      await tx`DELETE FROM deploy_runs WHERE target_id = ${ORACLE_TARGET_ID}::uuid`;
      await tx`DELETE FROM deploy_targets WHERE id = ${ORACLE_TARGET_ID}::uuid`;
    });
    await rm(this.root, { recursive: true, force: true });
    await this.adapter.close();
  }

  /** An image in the media library, its file where the build reads it. */
  async media(name: string): Promise<string> {
    const sha256 = createHash("sha256").update(`${this.prefix}${name}`).digest("hex");
    const storageKey = `${this.prefix}/${sha256}.webp`;
    const file = join(this.root, "media", storageKey);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `bytes of ${name}`);
    const { assetId } = await this.run<{ assetId: string }>("media.upload", {
      sha256,
      originalName: `${this.prefix}-${name}.png`,
      mime: "image/png",
      sizeBytes: 10,
      width: 1280,
      height: 720,
      alt: name,
      storageKey,
      variants: [
        {
          variant: "webp-1200",
          format: "webp",
          width: 1200,
          height: 675,
          sizeBytes: 10,
          storageKey,
          digest: TEST_MEDIA_DIGEST,
        },
      ],
    });
    return assetId;
  }

  /** Now, as the change journal dates its rows. */
  async journalMark(): Promise<string> {
    const [row] = (await this.sql((tx) => tx`SELECT clock_timestamp()::text AS at`)) as {
      at: string;
    }[];
    return row?.at as string;
  }

  /** The kinds of the main line's live rows the journal recorded after `mark`. */
  async kindsSince(mark: string): Promise<string[]> {
    const rows = (await this.sql(
      (tx) => tx`
        SELECT DISTINCT kind FROM entity_changes
        WHERE created_at > ${mark}::timestamptz AND chat_branch_id IS NULL
          AND table_name NOT LIKE '%snapshots' ORDER BY kind`,
    )) as { kind: string }[];
    return rows.map((r) => r.kind);
  }

  async run<T>(op: string, input: unknown, ctx: ExecutionContext = ORACLE_SYS): Promise<T> {
    const r = await execute(this.registry, this.adapter, ctx, op, input);
    if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
    return r.value as T;
  }

  async sql<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
    const db = new SQL(ADMIN_URL);
    try {
      return await db.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        return fn(tx as unknown as SQL);
      });
    } finally {
      await db.end();
    }
  }

  /** The shared header menu with `entries` (label, page). */
  menu(entries: [string, string][]) {
    return {
      slug: `${this.prefix}-menu`,
      name: "Main menu",
      purpose: "The header's navigation",
      type: "links",
      items: entries.map(([label, pageId]) => ({
        node: "link",
        values: { label, link: { href: `caelo:page/${pageId}` } },
      })),
    };
  }

  /** A published page under the oracle template. */
  async page(name: string, extra: Record<string, unknown> = {}): Promise<string> {
    const { pageId } = await this.run<{ pageId: string }>("pages.create", {
      slug: `${this.prefix}-${name}`,
      title: `Page ${name}`,
      shortTitle: name,
      templateId: this.templateId,
      status: "published",
      ...extra,
    });
    await this.run("pages_seo.autofill_many", {
      items: [{ pageId, metaDescription: `About ${name}.` }],
    });
    return pageId;
  }

  /** The page's body: a heading and, optionally, a link to another page. */
  async body(pageId: string, heading: string, linkTo: string | null): Promise<void> {
    await this.run("pages.build_page", {
      page: { pageId },
      modules: [
        {
          blockName: "content",
          displayName: `${this.prefix} body ${heading}`,
          description: "The page's text.",
          kind: "content",
          html: '<h1>{{heading}}</h1>{{#more}}<a href="{{more.href}}">more</a>{{/more}}',
          fields: [
            { name: "heading", kind: "text", label: "Heading" },
            { name: "more", kind: "link", label: "More" },
          ],
          content: {
            source: "inline",
            values: { heading, ...(linkTo ? { more: { href: `caelo:page/${linkTo}` } } : {}) },
          },
        },
      ],
    });
  }

  /**
   * The site: a layout whose header shows the shared menu and the trail; a
   * home, an about page with a child, a news overview listing its children,
   * four news pages, and a home that also shows the two latest news.
   */
  async seed(): Promise<void> {
    const P = this.prefix;
    // Layouts outlive the per-file reset: a fixed prefix finds its own.
    await this.sql(async (tx) => {
      await tx`DELETE FROM templates WHERE layout_id IN (SELECT id FROM layouts WHERE slug = ${`${P}-layout`})`;
      await tx`DELETE FROM layouts WHERE slug = ${`${P}-layout`}`;
    });
    const { layoutId } = await this.run<{ layoutId: string }>("layouts.create", {
      slug: `${P}-layout`,
      displayName: `${P} layout`,
      html: '<body><caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot></body>',
      css: "",
      blocks: [
        { name: "header", displayName: "Header", position: 0 },
        { name: "content", displayName: "Content", position: 1 },
      ],
    });
    this.layoutId = layoutId;
    const lists = await this.run<{ lists: { id: string }[] }>("lists.upsert_many", {
      lists: [this.menu([])],
    });
    this.menuListId = lists.lists[0]?.id as string;
    const header = await this.run<{ moduleId: string }>("modules.create", {
      slug: `${P}-header`,
      displayName: `${P} header`,
      description: "The site header: menu and breadcrumbs.",
      kind: "chrome",
      html: '<nav class="menu">{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</nav><ol class="crumbs">{{#crumbs}}<li>{{short_title}}</li>{{/crumbs}}</ol>',
      fields: [
        {
          name: "menu",
          kind: "list",
          label: "Menu",
          listType: "links",
          bind: "shared",
          list: `caelo:list/${this.menuListId}`,
        },
        {
          name: "crumbs",
          kind: "list",
          label: "Breadcrumbs",
          listType: "links",
          bind: "source",
          source: { kind: "system", name: "breadcrumbs" },
        },
      ],
    });
    this.headerModuleId = header.moduleId;
    await this.run("layout_modules.set", {
      layoutId,
      blockName: "header",
      moduleIds: [this.headerModuleId],
    });
    ({ templateId: this.templateId } = await this.run<{ templateId: string }>("templates.create", {
      pageType: "home",
      slug: `${P}-tpl`,
      displayName: `${P} template`,
      html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
      css: "",
      layoutId,
    }));
    await this.run("template_blocks.set", {
      templateId: this.templateId,
      blocks: [{ name: "content", displayName: "Content", position: 0 }],
    });
    const ids = this.ids;
    ids.home = await this.page("home");
    await this.run("pages.set_home_page", { pageId: ids.home });
    ids.about = await this.page("about");
    ids.news = await this.page("news");
    for (const n of [1, 2, 3, 4]) ids[`n${n}`] = await this.page(`n${n}`, { parentPageId: ids.news });
    ids.team = await this.page("team", { parentPageId: ids.about });
    await this.body(ids.about, "About us", ids.team);
    await this.body(ids.team, "The team", null);
    for (const n of [1, 2, 3, 4]) await this.body(ids[`n${n}`] as string, `News ${n}`, ids.n1 ?? null);
    await this.listing(ids.news, "kids", { kind: "system", name: "children" });
    // The home page: the two latest pages below the news overview.
    await this.listing(ids.home, "latest", {
      kind: "query",
      editable: [],
      defaults: { parent: `caelo:page/${ids.news}`, order: "published_desc", limit: 2 },
    });
    await this.run("lists.upsert_many", {
      lists: [
        this.menu([
          ["Home", ids.home],
          ["News", ids.news as string],
        ]),
      ],
    });
    // Live before the record began, one minute apart: no page shows the
    // run's start time, and the latest news have an order.
    await this.sql(
      (tx) => tx`
        UPDATE pages SET first_published_at = now() - interval '1 day'
          - (substring(slug from '[0-9]+$')::int * interval '1 minute')
        WHERE slug ~ ${`^${P}-n[0-9]+$`}`,
    );
    await this.sql(
      (tx) => tx`
        UPDATE pages SET first_published_at = now() - interval '2 days'
        WHERE slug LIKE ${`${P}-%`} AND first_published_at IS NULL`,
    );
  }

  /** A page whose body lists pages from `source`. */
  async listing(pageId: string, field: string, source: Record<string, unknown>): Promise<void> {
    await this.run("pages.build_page", {
      page: { pageId },
      modules: [
        {
          blockName: "content",
          displayName: `${this.prefix} ${field}`,
          description: "A list of pages.",
          kind: "content",
          html: `<ul>{{#${field}}}<li><a href="{{link}}">{{title}}</a></li>{{/${field}}}</ul>`,
          fields: [{ name: field, kind: "list", label: "Pages", listType: "links", bind: "source", source }],
          content: { source: "inline", values: {} },
        },
      ],
    });
  }

  /** A Stage through deploy.trigger. */
  async stage(input: Record<string, unknown> = {}): Promise<OracleStage> {
    const r = await this.run<{ runId: string; buildPlan: OracleStagePlan }>(
      "deploy.trigger",
      { targetName: "staging", repoRoot: this.root, ...input },
      HUMAN,
    );
    const started = await this.sql(
      (tx) => tx`SELECT started_at::text AS at FROM deploy_runs WHERE id = ${r.runId}::uuid`,
    );
    return {
      runId: r.runId,
      plan: r.buildPlan,
      buildDir: join(this.root, "output/staging/builds", r.runId),
      publishAt: new Date((started[0] as { at: string }).at).toISOString(),
    };
  }

  /**
   * The oracle: a build of every page from the state now, at the Stage's
   * `publishAt`, into its own directory and record rows (pending under a run
   * of a target of its own). Its files and record must equal the Stage's.
   */
  async expectOracleEquals(
    staged: OracleStage,
    opts: {
      /**
       * Third review of #1883 — hands what the oracle's build offered the
       * content feed (per page: the staged page's hash and its placement
       * counts) to compare with what the Stage's commit left in the store.
       */
      readonly feedStore?: (oracle: Map<string, unknown>) => void;
    } = {},
  ): Promise<void> {
    await this.#compareWithOracle(staged, opts, (actual, expected) =>
      expect(actual).toEqual(expected),
    );
  }

  /**
   * Build every page as the oracle and hand each comparison of the Stage
   * with it to `same`. A failure to build the oracle throws; what the
   * oracle left behind is cleared either way.
   */
  async #compareWithOracle(
    staged: OracleStage,
    opts: { readonly feedStore?: (oracle: Map<string, unknown>) => void },
    same: (actual: unknown, expected: unknown) => void,
  ): Promise<void> {
    const runId = crypto.randomUUID();
    try {
      await this.#buildAndCompare(staged, opts, same, runId);
    } finally {
      await this.#forgetOracleRecord();
      await this.sql(async (tx) => {
        await tx`DELETE FROM stage_page_records_pending WHERE target_id = ${ORACLE_TARGET_ID}::uuid`;
        await tx`DELETE FROM stage_page_sets WHERE run_id = ${runId}::uuid`;
        await tx`DELETE FROM stage_chrome_part_sets WHERE run_id = ${runId}::uuid`;
        await tx`DELETE FROM stage_run_pages WHERE run_id = ${runId}::uuid`;
        await tx`DELETE FROM deploy_runs WHERE target_id = ${ORACLE_TARGET_ID}::uuid`;
      });
      await rm(join(this.root, "output/oracle"), { recursive: true, force: true });
    }
  }

  async #buildAndCompare(
    staged: OracleStage,
    opts: { readonly feedStore?: (oracle: Map<string, unknown>) => void },
    same: (actual: unknown, expected: unknown) => void,
    runId: string,
  ): Promise<void> {
    await this.#forgetOracleRecord();
    await this.sql(
      (tx) => tx`
        INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
        VALUES (${runId}::uuid, ${ORACLE_TARGET_ID}::uuid, ${ORACLE_SYS.actorId}::uuid, 'running', now())`,
    );
    const target: DeployTarget = {
      id: ORACLE_TARGET_ID,
      name: "oracle",
      env: "staging",
      outDir: "output/oracle",
      baseUrl: this.oracleBaseUrl,
      robotsDefault: "noindex",
    };
    // As a Stage runs it: the generator in its own process, its plugin calls
    // answered by this process's plugin host.
    const pluginReads = new PluginRenderReads();
    const built = await runGenerator(this.registry, this.adapter, ORACLE_SYS, {
      cliPath: resolveGeneratorCli(),
      runId,
      target,
      repoRoot: this.root,
      publishAt: staged.publishAt,
      syncCurrent: false,
      retainBuilds: 0,
      mediaDelivery: "link",
      record: {
        targetId: ORACLE_TARGET_ID,
        force: "the oracle builds every page",
        keysThrough: null,
        pluginReads,
      },
    });
    if (!built.ok) throw new Error(`the oracle build failed: ${built.message} ${built.stderr}`);
    // #1883 — no transaction of the build spans more than one page batch:
    // one to prepare, one per batch, one (or more) to finish.
    expect(built.result.batches).toBeGreaterThan(1);
    expect(built.result.transactions).toBeGreaterThanOrEqual(built.result.batches + 2);
    const oracleDir = join(this.root, "output/oracle/builds", runId);
    const stageFiles = await filesOf(staged.buildDir);
    const oracleFiles = await filesOf(oracleDir);
    same(stageFiles, oracleFiles);
    for (const f of stageFiles.filter((f) => oracleFiles.includes(f))) {
      same(
        { file: f, bytes: await comparable(staged.buildDir, f) },
        { file: f, bytes: await comparable(oracleDir, f) },
      );
    }
    const record = await this.#record(
      `stage_page_records x LEFT JOIN stage_page_deps d
         ON d.target_id = x.target_id AND d.page_id = x.page_id`,
      "coalesce(d.deps, '{}')",
      "x.target_id",
      this.stagingTargetId,
    );
    // #1883 — the oracle's build wrote its record directly, under its own target.
    const oracle = await this.#record(
      `stage_page_records x LEFT JOIN stage_page_deps d
         ON d.target_id = x.target_id AND d.page_id = x.page_id`,
      "coalesce(d.deps, '{}')",
      "x.target_id",
      ORACLE_TARGET_ID,
    );
    same(record, oracle);
    // #1964, #2001 — the key rows the readers come from hold exactly the
    // arrays they derive from, for the build record and the reference check
    // alike (maintained == rebuilt).
    expect(await this.keyRowsDrift()).toEqual({ deps: [0, 0], references: [0, 0] });
    // Review of #1927 — the record's facts too: the site key, the facts by
    // read key, the sitemap parts' hashes; what plugins read covers the
    // oracle's (a Stage keeps its base's reads besides its own).
    const [state] = (await this.sql(
      (tx) => tx`SELECT site_key_parts, build_facts, plugin_reads FROM stage_build_state
                 WHERE target_id = ${this.stagingTargetId}::uuid`,
    )) as {
      site_key_parts: Record<string, string>;
      build_facts: { keyFacts: unknown; siteFiles: unknown };
      plugin_reads: Record<string, { tables: string[]; coreOps: string[] }>;
    }[];
    const summary = built.result.record;
    // The target part names the target (the oracle builds for one of its own).
    const { target: _stage, ...stagedParts } = state?.site_key_parts ?? {};
    const { target: _oracle, ...oracleParts } = summary?.siteKey.parts ?? {};
    same(
      {
        siteKeyParts: stagedParts,
        keyFacts: state?.build_facts.keyFacts,
        siteFiles: state?.build_facts.siteFiles,
      },
      {
        siteKeyParts: oracleParts,
        keyFacts: summary?.keyFacts,
        siteFiles: summary?.siteFiles,
      },
    );
    // Epic #1893 — the page-data regions the run hands to Publish live and
    // the plugin-data build: the ones it rendered and, for the pages it
    // kept, its base build's, exactly as a build of every page stores them.
    same(await this.#regions(staged.runId), await this.#regions(runId));
    for (const [plugin, reads] of Object.entries(pluginReads.toJSON())) {
      const stored = state?.plugin_reads[plugin];
      for (const t of reads.tables)
        same({ plugin, t, kept: stored?.tables.includes(t) }, { plugin, t, kept: true });
      for (const o of reads.coreOps)
        same({ plugin, o, kept: stored?.coreOps.includes(o) }, { plugin, o, kept: true });
    }
    if (opts.feedStore) {
      const offers = (await this.sql(
        (tx) => tx`SELECT page_id::text AS page_id, observed FROM stage_page_records
                   WHERE target_id = ${ORACLE_TARGET_ID}::uuid AND observed IS NOT NULL
                   ORDER BY page_id`,
      )) as { page_id: string; observed: { hash: string; modules: unknown } }[];
      opts.feedStore(
        new Map(offers.map((r) => [r.page_id, [r.observed.hash, r.observed.modules]])),
      );
    }
  }

  /**
   * #1880 — whether the Stage differs from a build of every page (a
   * negative control expects it to): the oracle's comparisons, each
   * mismatch counted. A failure to build the oracle is no difference: it
   * throws.
   */
  async oracleDiffers(staged: OracleStage): Promise<boolean> {
    let differs = false;
    await this.#compareWithOracle(staged, {}, (actual, expected) => {
      if (!Bun.deepEquals(actual, expected)) differs = true;
    });
    return differs;
  }

  /** #1880 — the pages a Stage built (its run's page changes, removals aside). */
  async builtPages(runId: string): Promise<string[]> {
    const rows = (await this.sql(
      (tx) => tx`SELECT page_id::text AS id FROM stage_run_pages
                 WHERE run_id = ${runId}::uuid AND change <> 'removed' ORDER BY 1`,
    )) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /**
   * Epic #1872 — the pipeline record's page rows as its committed Stage
   * left them in the staging target's store (record-segments.ts).
   */
  async pipelineRecordRows(): Promise<Map<string, RecordRow>> {
    const [state] = (await this.sql(
      (tx) =>
        tx`SELECT facts FROM stage_pipeline_state WHERE target_id = ${this.stagingTargetId}::uuid`,
    )) as { facts: { segments?: { record?: Record<string, string> } } }[];
    return readRecordRows(
      new DirectoryStore(join(this.root, "output/staging/pipeline")),
      state?.facts.segments?.record ?? {},
    );
  }

  /**
   * The pipeline record's built pages, by page id: the run and chunk each
   * was last rendered in and the hash of its file, as the audit finds them.
   */
  async committedPipelinePages(): Promise<
    { pageId: string; runId: string; chunk: number; outputHash: string | null }[]
  > {
    return [...(await this.pipelineRecordRows())]
      .filter(([, r]) => r.built && r.chunk !== null)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([pageId, r]) => ({
        pageId,
        runId: r.runId,
        chunk: r.chunk as number,
        outputHash: r.outputHash,
      }));
  }

  /** #1880 — the pages whose record holds `key`. */
  async recording(key: string): Promise<string[]> {
    const rows = (await this.sql(
      (tx) => tx`SELECT page_id::text AS id FROM stage_page_deps
                 WHERE target_id = ${this.stagingTargetId}::uuid AND deps @> ARRAY[${key}]::text[]
                 ORDER BY 1`,
    )) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /** The oracle target's record and progress (each oracle build writes them anew). */
  async #forgetOracleRecord(): Promise<void> {
    await this.sql(async (tx) => {
      for (const table of [
        "stage_page_deps",
        "stage_page_dep_own_keys",
        "stage_page_dep_group_keys",
        "stage_page_dep_key_groups",
        "stage_page_records",
        "stage_build_runs",
        "stage_build_progress",
      ])
        await tx.unsafe(`DELETE FROM ${table} WHERE target_id = $1::uuid`, [ORACLE_TARGET_ID]);
    });
  }

  /**
   * #1964, #2001 — how far the staging target's key rows are from the
   * arrays they derive from: per record, [keys an array holds that the rows
   * do not, rows that hold what no array does]. The rows of a page are its
   * own rows and the rows of the group it names; an own row its group also
   * holds, a group row of a group no page names and a group whose rows
   * differ from its set count as rows no array holds (maintained == rebuilt
   * by what the readers see, whichever groups were chosen).
   */
  async keyRowsDrift(): Promise<{ deps: [number, number]; references: [number, number] }> {
    const drift = async (
      arrays: string,
      column: string,
      prefix: string,
    ): Promise<[number, number]> => {
      const own = `${prefix}_own_keys`;
      const groupKeys = `${prefix}_group_keys`;
      const groups = `${prefix}_key_groups`;
      const [r] = (await this.sql((tx) =>
        tx.unsafe(
          `WITH expected AS (SELECT a.page_id, k.key FROM ${arrays} a
                               CROSS JOIN LATERAL unnest(a.${column}) AS k(key)
                              WHERE a.target_id = $1::uuid),
                own AS (SELECT page_id, key::text AS key FROM ${own} WHERE target_id = $1::uuid),
                grouped AS (SELECT a.page_id, g.key::text AS key FROM ${arrays} a
                              JOIN ${groupKeys} g ON g.target_id = a.target_id AND g.hash = a.key_group
                             WHERE a.target_id = $1::uuid),
                maintained AS (SELECT * FROM own UNION SELECT * FROM grouped),
                sets AS (SELECT g.hash, k.key FROM ${groups} g
                           CROSS JOIN LATERAL unnest(g.keys) AS k(key) WHERE g.target_id = $1::uuid),
                rows AS (SELECT hash::text AS hash, key::text AS key FROM ${groupKeys}
                          WHERE target_id = $1::uuid)
           SELECT (SELECT count(*)::int FROM (SELECT * FROM expected EXCEPT SELECT * FROM maintained) m) AS missing,
                  (SELECT count(*)::int FROM (SELECT * FROM maintained EXCEPT SELECT * FROM expected) m)
                  + (SELECT count(*)::int FROM (SELECT * FROM own INTERSECT SELECT * FROM grouped) m)
                  + (SELECT count(*)::int FROM ${groups} g WHERE g.target_id = $1::uuid
                       AND NOT EXISTS (SELECT 1 FROM ${arrays} a
                                        WHERE a.target_id = g.target_id AND a.key_group = g.hash))
                  + (SELECT count(*)::int FROM ${arrays} a WHERE a.target_id = $1::uuid
                       AND a.key_group IS NOT NULL
                       AND NOT EXISTS (SELECT 1 FROM ${groups} g
                                        WHERE g.target_id = a.target_id AND g.hash = a.key_group))
                  + (SELECT count(*)::int FROM ((SELECT * FROM sets EXCEPT SELECT * FROM rows)
                                                UNION ALL (SELECT * FROM rows EXCEPT SELECT * FROM sets)) m)
                  AS extra`,
          [this.stagingTargetId],
        ),
      )) as { missing: number; extra: number }[];
      return [r?.missing ?? -1, r?.extra ?? -1];
    };
    return {
      deps: await drift("stage_page_deps", "deps", "stage_page_dep"),
      references: await drift("stage_reference_pages", "keys", "stage_reference"),
    };
  }

  /** A run's page-data regions with their templates, in one order. */
  async #regions(runId: string): Promise<Record<string, unknown>[]> {
    return (await this.sql(
      (tx) => tx`
        SELECT r.plugin_id::text AS plugin_id, r.source, r.page_id::text AS page_id, r.tpl_hash,
               r.key_value, t.source_digest, t.site_language, t.template
        FROM deploy_runs d
        JOIN deploy_source_regions r ON r.run_id = d.source_template_run_id
        JOIN deploy_source_templates t ON t.run_id = r.run_id AND t.tpl_hash = r.tpl_hash
        WHERE d.id = ${runId}::uuid
        ORDER BY r.page_id, r.plugin_id, r.source, r.tpl_hash`,
    )) as Record<string, unknown>[];
  }

  async #record(
    from: string,
    deps: string,
    column: string,
    value: string,
  ): Promise<Record<string, unknown>[]> {
    return (await this.sql((tx) =>
      tx.unsafe(
        `SELECT x.page_id::text AS page_id, x.face_digest, x.link_digest, x.set_face, x.built,
                x.files, ${deps} AS deps, x.page_sets, x.clock, x.entries, x.observed
         FROM ${from} WHERE ${column} = $1::uuid ORDER BY x.page_id`,
        [value],
      ),
    )) as Record<string, unknown>[];
  }
}

/** Every file under `dir`, relative, sorted. */
export async function filesOf(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(relative(dir, p));
    }
  };
  await walk(dir);
  return out.sort();
}

/** A file's bytes as compared: the routing manifest without what names the run. */
export async function comparable(dir: string, rel: string): Promise<string> {
  const text = await readFile(join(dir, rel), "utf8");
  if (rel !== "routing-manifest.json") return text;
  const { runId: _r, builtAt: _b, target: _t, ...rest } = JSON.parse(text) as Record<
    string,
    unknown
  >;
  return JSON.stringify(rest, null, 2);
}
