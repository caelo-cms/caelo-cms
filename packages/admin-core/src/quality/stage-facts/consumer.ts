// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the `quality:facts` consumer: the
 * facts the quality audit's core checks need of a page, taken in the shard
 * right behind the render (`docs/quality-checks.md`, "Facts taken while
 * the page is rendered").
 *
 * The audit of a generator Stage reads every changed page's HTML back from
 * staging to take these facts (#1885). On the pipeline the page's bytes
 * are in the shard's hands once, so the facts are taken there, by the same
 * steps (`core-facts.ts`, `takeFacts`): a function of the page's bytes,
 * its address and the templates of the modules rendered on it. The shard
 * attaches one object per chunk (chunk-facts.ts); the audit judges from
 * those objects and reads no page.
 *
 * What the steps read beside the page comes from the run's bundle, never
 * from a database:
 *
 * - **A module's template** as the batch rendered with it
 *   (`ConsumerContext.module`), parsed when a page first renders the
 *   module, never every module of the site: a Stage that renders one page
 *   parses that page's modules. The audit reads module code through
 *   `modules.list`, which shows stored references (`caelo:page/<id>`) as
 *   paths; the same mapping runs here against the run's targets, so the
 *   template a page's facts were matched against is the same text.
 * - **The entry keys of a list field's list type**, from the bundle's
 *   list types.
 * - **The page's address**: its path, and the URL its file is served at
 *   (`stagedUrlOfPage`, the function the audit reads pages by).
 *
 * This module is loaded in a shard: it imports nothing that opens a
 * database.
 */

import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CAELO_VERSION, humaniseLinkRefs, type LinkHumaniseLookup } from "@caelo-cms/shared";
import type {
  BatchConsumer,
  ConsumerContext,
  ModuleDefinition,
  SiteSegment,
} from "@caelo-cms/static-generator/shard";
import { FACTS_ORIGIN, type StagedPage } from "../checks/check.js";
import { CORE_FACT_CHECK_IDS, CORE_FACTS_SHARED, coreFactSteps } from "../checks/core-facts.js";
import { cachedSourceDigestOf } from "../checks/page-facts-code.js";
import { splitFacts } from "../checks/page-facts-parts.js";
import { AUDIT_FACTS_EPOCH, type StepFailure, takeFacts } from "../checks/page-facts-pipeline.js";
import { STRUCTURE_CHECK_ID, type StructurePageFacts } from "../checks/structure.js";
import {
  entryKeysOfListType,
  type FactsStructure,
  moduleFieldNames,
  type PreparedFactsModule,
  prepareFactsModule,
} from "../checks/structure-analysis.js";
import { stagedUrlOfPage } from "../staged-url.js";
import {
  CHUNK_FACTS_FORMAT,
  type ChunkFactsBody,
  encodeChunkFacts,
  type FactsStamp,
  STAGE_FACTS_CONSUMER,
} from "./chunk-facts.js";

/**
 * What takes the facts in this process: the stamp every chunk's object
 * carries, and an audit compares with its own before it judges from one.
 */
export function stageFactsStamp(): FactsStamp {
  return { epoch: AUDIT_FACTS_EPOCH, release: CAELO_VERSION, checks: [...CORE_FACT_CHECK_IDS] };
}

/** `CAELO_VERSION` off a release tag: the version then says nothing about the code. */
// Typed `string`, not the literal: a release commit stamps CAELO_VERSION with
// its own literal, and a comparison of two unrelated literals fails tsc there.
const UNRELEASED: string = "0.0.0";

/** Where this module's source lies inside its package. */
const SOURCE_IN_PACKAGE = "quality/stage-facts/consumer.ts";

/**
 * This module's source file, as a process finds it that loaded this code
 * from `from`: the source itself, or a bundle of it (the admin's built
 * server). A shard runs the source, so the digest both compare is the
 * source's. The package resolves to its sources (`src/index.ts`) in every
 * image and checkout; its real path, so the walk reads the files where a
 * shard reads them.
 */
export function stageFactsSourceUrl(from: string = import.meta.url): string {
  if (from.endsWith(`/${SOURCE_IN_PACKAGE}`)) return from;
  const entry = realpathSync(
    Bun.resolveSync("@caelo-cms/admin-core", dirname(fileURLToPath(from))),
  );
  return new URL(SOURCE_IN_PACKAGE, pathToFileURL(entry)).href;
}

/**
 * Where the walk of the facts code is kept for the next process of the
 * same checkout (`cachedSourceDigestOf`): the `node_modules` of the
 * checkout the source lies in, which every process running that source
 * shares (the coordinator and its shards, a container that mounts the
 * checkout). Null when there is none.
 */
export function factsCodeCacheDir(sourceUrl: string): string | null {
  for (let dir = dirname(fileURLToPath(sourceUrl)); dir !== dirname(dir); dir = dirname(dir)) {
    const modules = join(dir, "node_modules");
    if (existsSync(modules)) return join(modules, ".cache", "caelo");
  }
  return null;
}

/**
 * The consumer's version as a process computes it that loaded this code
 * from `from` (see {@link stageFactsVersion}). Exported for the image
 * smoke, which holds the bundle's to the source's.
 */
export function stageFactsVersionFrom(from: string): string {
  const stamp = `${AUDIT_FACTS_EPOCH}/${CAELO_VERSION}`;
  if (CAELO_VERSION !== UNRELEASED) return stamp;
  const source = stageFactsSourceUrl(from);
  return `${stamp}/${cachedSourceDigestOf([source], factsCodeCacheDir(source)).slice(0, 24)}`;
}

let version: string | null = null;

/**
 * The consumer's version: part of the site key, and compared between the
 * coordinator and every shard through the run manifest, so both must
 * compute the same string.
 *
 * On a release it is the facts epoch and the release: one release is one
 * code. Off a release tag (development, a branch's image, CI) the release
 * is `0.0.0` whatever the code, so the version also carries the digest of
 * the facts code as its source lies on disk (page-facts-code.ts): a
 * changed facts step then renders every page again, as it takes every
 * page's facts again for an audit that reads pages (#1885). Both sides
 * take that digest from the same source files; the walk is kept per
 * checkout, so only the first process of a checkout pays it.
 */
export function stageFactsVersion(): string {
  version ??= stageFactsVersionFrom(import.meta.url);
  return version;
}

/** What the steps of one run read of the bundle, prepared once per run. */
interface RunState {
  /** List type slug → the keys its entries carry. */
  readonly entryKeysOf: ReadonlyMap<string, readonly string[]>;
  /** `<module id>@<version>` → the module as a page's facts read it. */
  readonly modules: Map<string, PreparedFactsModule>;
}

/**
 * Modules one run keeps prepared. A site of shared modules has a few
 * hundred; a site of inline modules has one per page, and a shard must not
 * grow with the site: the oldest leave first and are parsed again if a
 * later page renders them.
 */
const MODULES_KEPT = 4000;

const runs = new WeakMap<SiteSegment, RunState>();

function runStateOf(site: SiteSegment): RunState {
  let state = runs.get(site);
  if (state === undefined) {
    state = {
      entryKeysOf: new Map(site.listTypes.map((t) => [t.def.slug, entryKeysOfListType(t.def)])),
      modules: new Map(),
    };
    runs.set(site, state);
  }
  return state;
}

/** A module's declared fields as `modules.list` hands them out: the stored array, or none. */
function fieldsOf(def: ModuleDefinition): { name: string; kind: string; listType?: string }[] {
  if (!def.fieldsJson) return [];
  const fields: unknown = JSON.parse(def.fieldsJson);
  return Array.isArray(fields)
    ? (fields as { name: string; kind: string; listType?: string }[])
    : [];
}

/** The templates the facts of one batch ask for, each prepared on first use. */
function templatesOf(
  ctx: ConsumerContext,
  state: RunState,
): { structure: FactsStructure; digestOf: (moduleId: string) => string } {
  // `modules.list` shows a stored reference as its target's path (a target
  // that is gone stays raw): the audit matched pages against that text.
  const lookup: LinkHumaniseLookup = {
    pagePath: (id) => ctx.targets.page(id)?.path ?? null,
    mediaSlug: (id) => ctx.targets.media(id)?.slug ?? null,
  };
  const moduleOf = (id: string): PreparedFactsModule | undefined => {
    const def = ctx.module(id);
    if (def === undefined) return undefined;
    const key = `${id}@${def.version}`;
    const known = state.modules.get(key);
    if (known !== undefined) return known;
    const prepared = prepareFactsModule({
      id,
      html: humaniseLinkRefs(def.html, lookup),
      ...moduleFieldNames(fieldsOf(def), state.entryKeysOf),
    });
    if (state.modules.size >= MODULES_KEPT) {
      const oldest = state.modules.keys().next().value;
      if (oldest !== undefined) state.modules.delete(oldest);
    }
    state.modules.set(key, prepared);
    return prepared;
  };
  return {
    structure: {
      parsed: { get: (id) => moduleOf(id)?.parsed },
      listing: { get: (id) => moduleOf(id)?.listing },
    },
    // A module no longer there reads as none: its template is unknown.
    digestOf: (id) => moduleOf(id)?.digest ?? "",
  };
}

/** The path and query a URL is served at (what a page's facts saw of its address). */
function urlPathOf(url: string): string {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
}

/**
 * The facts of one rendered batch, as the object the shard attaches.
 * Exported for tests; the consumer below calls it.
 */
export function chunkFactsOf(
  batch: Parameters<BatchConsumer["consume"]>[0],
  ctx: ConsumerContext,
): Uint8Array {
  const state = runStateOf(ctx.site);
  const { structure, digestOf } = templatesOf(ctx, state);
  const steps = coreFactSteps(structure, digestOf);
  const style = ctx.site.target.pageUrlStyle;
  const body: { parts: ChunkFactsBody["parts"]; pages: ChunkFactsBody["pages"] } = {
    parts: {},
    pages: {},
  };
  const scripts = new Map<string, string>();
  for (const page of batch) {
    const file = page.files[0];
    if (file === undefined) {
      throw new Error(`page ${page.path} was rendered to no file (a Caelo bug)`);
    }
    const notFound = page.pageId === ctx.site.notFoundPageId;
    const staged: StagedPage = {
      pageId: page.pageId,
      path: page.path,
      url: stagedUrlOfPage(
        FACTS_ORIGIN,
        { currentPath: page.path, isNotFoundPage: notFound },
        style,
      ),
      html: file.html,
      ...(notFound ? { notFoundPage: true as const } : {}),
    };
    // A step that throws leaves its check out of this page's facts and is
    // named with the page: the audit reports it and does not run that check.
    const failures = new Map<string, StepFailure>();
    const taken = takeFacts(staged, steps, failures);
    const split = splitFacts(taken.facts, CORE_FACTS_SHARED);
    for (const part of split.parts) body.parts[part.digest] ??= [...part.items];
    // The module script the page names is a file of this batch: its text
    // goes with the facts, so the audit reads no script from staging.
    const script = scriptFileOf(taken.facts);
    if (script !== null && !scripts.has(script)) {
      const text = ctx.sharedFile(script.replace(/^\/+/, ""));
      if (text !== undefined) scripts.set(script, text);
    }
    body.pages[page.pageId] = {
      path: page.path,
      urlPath: urlPathOf(staged.url),
      notFound,
      hash: file.hash,
      deps: taken.deps,
      facts: split.record,
      ...(failures.size > 0
        ? {
            failed: Object.fromEntries(
              [...failures].map(([checkId, f]) => [checkId, f.message.slice(0, 4000)]),
            ),
          }
        : {}),
    };
  }
  return encodeChunkFacts(
    { v: CHUNK_FACTS_FORMAT, taken: stageFactsStamp(), pages: batch.map((p) => p.pageId) },
    scripts.size > 0 ? { ...body, scripts: Object.fromEntries(scripts) } : body,
  );
}

/** The module script file a page's structure facts name (`js.bundle.file`), or null. */
function scriptFileOf(facts: Readonly<Record<string, unknown>>): string | null {
  const structure = facts[STRUCTURE_CHECK_ID] as Partial<StructurePageFacts> | undefined;
  const bundle = structure?.js?.bundle;
  return bundle && "file" in bundle ? bundle.file : null;
}

/**
 * The consumer. It answers no finding: the checks judge once every page's
 * facts are in, in the audit that follows the Stage.
 */
export const factsConsumer: BatchConsumer = {
  name: STAGE_FACTS_CONSUMER,
  get version() {
    return stageFactsVersion();
  },
  attaches: true,
  consume(batch, ctx) {
    return { findings: [], attachment: chunkFactsOf(batch, ctx) };
  },
};
