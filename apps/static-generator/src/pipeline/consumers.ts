// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the Stage's internal check: consumers
 * of the rendered batches (`docs/dev/stage-pipeline.md`, section 10).
 *
 * A consumer gets a rendered batch and what the render extracted while it
 * rendered, and answers findings per page. It runs in the shard right
 * behind the batch and reads nothing else: never the database, never
 * another page's content. What the build checked inside itself (link
 * targets, content that could not render, lists cut at the cap) are the
 * built-in consumers here; a plugin's check joins through the same
 * interface later.
 *
 * Link issues are a by-product of rendering: the composer resolves every
 * reference to write the link, so the references consumer reads the
 * outcomes it recorded and never walks the stored values a second time.
 */

import type { ObservedLinkResolution, PhaseTiming } from "@caelo-cms/shared";
import type { PageEntries } from "../build-record/entries.js";
import type { ModuleDefinition } from "../module-definitions.js";
import type { RenderFailure } from "../nested-modules-pass.js";
import type { Finding } from "./formats.js";
import { fileHash, type RenderedChunkPage } from "./render-chunk.js";
import type { LinkTargets } from "./site-context.js";
import type { SiteSegment } from "./site-inputs.js";

/** One rendered page as a consumer sees it. */
export interface RenderedPage {
  readonly pageId: string;
  readonly path: string;
  readonly title: string;
  /** Its files as they are written: page 1 first. */
  readonly files: readonly {
    readonly relPath: string;
    /** The file's text; its bytes on staging are this text in UTF-8. */
    readonly html: string;
    readonly followUp: boolean;
    /**
     * The hash the record keeps of the file's bytes (`fileHash`): the
     * first file's is the page's `output_hash`. Computed when first read.
     */
    readonly hash: string;
  }[];
  readonly entries: PageEntries;
  /** What the render extracted while it rendered. */
  readonly extracted: {
    /** Every reference it resolved, with the outcome. */
    readonly links: readonly ObservedLinkResolution[];
    /** The spots it could not render. */
    readonly failures: readonly RenderFailure[];
    /** The read keys of its render. */
    readonly keys: readonly string[];
  };
}

/**
 * What a consumer may read beside its batch: the run's bundle, never the
 * database and never another batch.
 */
export interface ConsumerContext {
  readonly targets: LinkTargets;
  readonly env: "staging";
  /** The bundle's site segment: settings, target, theme, templates, layouts, modules, lists. */
  readonly site: SiteSegment;
  /**
   * A module's definition as the batch rendered with it: the bundle's, or
   * the chunk's own where the module moved since the bundle was read;
   * undefined when the module is gone.
   */
  readonly module: (id: string) => ModuleDefinition | undefined;
  /**
   * The text of a file of this batch that no single page owns (a page
   * script the batch's pages reference), by its served path; undefined for
   * any other path. A page's own files are in {@link RenderedPage.files}.
   */
  readonly sharedFile: (relPath: string) => string | undefined;
}

/** What a consumer answers for one batch. */
export interface ConsumerOutput {
  readonly findings: readonly Finding[];
  /**
   * A small JSON value per page, carried in the pack index under
   * `consumers[name]` and handed to the consumer's host part with the
   * page. For a few hundred bytes a page; anything larger is an attachment.
   */
  readonly perPage?: ReadonlyMap<string, unknown>;
  /**
   * One object for the whole batch, in a format of the consumer's own. The
   * shard writes it beside the pack, the coordinator checks its digest and
   * hands the bytes to the consumer's host part without reading them. Only
   * a consumer that declares {@link BatchConsumer.attaches} may answer one.
   */
  readonly attachment?: Uint8Array;
}

/** One check of the rendered batches. */
export interface BatchConsumer {
  /** `<owner>:<check>`, lower case with dashes: `core:references`, `quality:facts`. */
  readonly name: string;
  /**
   * Moves when its answer for the same input would. Part of the site key:
   * a Stage after it moved renders every page, so every page has an answer
   * of this version.
   */
  readonly version: string;
  /** It may answer an attachment: every chunk gets a place for one. */
  readonly attaches?: boolean;
  consume(
    batch: readonly RenderedPage[],
    ctx: ConsumerContext,
  ): ConsumerOutput | Promise<ConsumerOutput>;
}

/** A rendered chunk page as the consumers take it. */
export function renderedPageOf(p: RenderedChunkPage): RenderedPage {
  return {
    pageId: p.pageId,
    path: p.path,
    title: p.title,
    files: p.files.map((f) => {
      let hash: string | null = null;
      return {
        relPath: f.relPath,
        html: f.content,
        followUp: f.followUp,
        get hash(): string {
          hash ??= fileHash(Buffer.from(f.content, "utf8"));
          return hash;
        },
      };
    }),
    entries: p.entries,
    extracted: { links: p.links, failures: p.failures, keys: p.reads.keys },
  };
}

/**
 * The pages and media a page's render resolved a reference to, each once,
 * sorted: its reference list (the pack keeps it).
 */
export function referencesOf(links: readonly ObservedLinkResolution[]): {
  pages: string[];
  media: string[];
} {
  const pages = new Set<string>();
  const media = new Set<string>();
  for (const { ref } of links) {
    if (ref.kind === "media") media.add(ref.mediaId);
    else pages.add(ref.pageId);
  }
  return { pages: [...pages].sort(), media: [...media].sort() };
}

/**
 * Links to a page or medium that is gone, to a page that is not published
 * and to a page with no version in the linking page's language.
 *
 * Policy (maintainer decisions on #724, `linkIssueSeverity`): a missing
 * target blocks; a draft target or a missing language version is reported
 * at Stage and blocks Publish live, which is what `block` means here: the
 * Stage itself never stops on the site's content (#1604).
 */
export const referencesConsumer: BatchConsumer = {
  name: "core:references",
  version: "1",
  consume(batch, ctx) {
    const findings: Finding[] = [];
    for (const page of batch) {
      const seen = new Set<string>();
      const once = (key: string): boolean => {
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      };
      for (const { ref, resolution } of page.extracted.links) {
        if (ref.kind === "media") {
          if (resolution.status !== "missing" || !once(`media:${ref.mediaId}`)) continue;
          findings.push({
            pageId: page.pageId,
            consumer: this.name,
            code: "missing-target",
            severity: "block",
            target: { kind: "media", id: ref.mediaId },
            message: `page ${page.path} references a media file that no longer exists (${ref.mediaId})`,
          });
          continue;
        }
        if (resolution.status === "missing") {
          if (!once(`missing:${ref.pageId}`)) continue;
          findings.push({
            pageId: page.pageId,
            consumer: this.name,
            code: "missing-target",
            severity: "block",
            target: { kind: "page", id: ref.pageId },
            message: `page ${page.path} links to a page that no longer exists (${ref.pageId})`,
          });
        } else if (resolution.status === "unpublished") {
          if (!once(`unpublished:${resolution.pageId}`)) continue;
          const target = ctx.targets.page(resolution.pageId);
          findings.push({
            pageId: page.pageId,
            consumer: this.name,
            code: "unpublished-target",
            severity: "block",
            target: { kind: "page", id: resolution.pageId },
            message: `page ${page.path} links to ${target?.path ?? resolution.url}, which is not published`,
            detail: { url: resolution.url },
          });
        } else if (resolution.status === "no-variant") {
          if (!once(`variant:${ref.pageId}`)) continue;
          findings.push({
            pageId: page.pageId,
            consumer: this.name,
            code: "variant-missing",
            severity: "block",
            target: { kind: "page", id: ref.pageId },
            message: `page ${page.path} links to a page that has no version in its language (${resolution.variant})`,
            detail: { variant: resolution.variant, staged: resolution.staged?.url ?? null },
          });
        }
      }
    }
    return {
      findings,
      perPage: new Map(batch.map((p) => [p.pageId, referencesOf(p.extracted.links)])),
    };
  },
};

/** Content a page could not render: every such spot blocks Publish live (#1604). */
export const renderConsumer: BatchConsumer = {
  name: "core:render",
  version: "1",
  consume(batch) {
    return {
      findings: batch.flatMap((page) =>
        page.extracted.failures.map((f) => ({
          pageId: page.pageId,
          consumer: this.name,
          code: `render-failure:${f.reason}`.slice(0, 200),
          severity: "block" as const,
          message: f.line.slice(0, 4000),
          detail: { blockName: f.blockName, moduleSlug: f.moduleSlug, field: f.field },
        })),
      ),
    };
  },
};

/** A page list cut at the query cap: the overview shows fewer pages than match (#1257). */
export const listsConsumer: BatchConsumer = {
  name: "core:lists",
  version: "1",
  consume(batch) {
    return {
      findings: batch.flatMap((page) =>
        (page.entries.truncatedLists ?? []).map((cut) => ({
          pageId: page.pageId,
          consumer: this.name,
          code: "list-truncated",
          severity: "warning" as const,
          message: `page ${page.path} shows ${cut.shown} of ${cut.total} pages in "${cut.field}"; paginate the list to show all`,
          detail: { field: cut.field, shown: cut.shown, total: cut.total, limit: cut.limit },
        })),
      ),
    };
  },
};

/**
 * Each page's output paths. Uniqueness across the site is the
 * coordinator's: it sees every page's paths, rendered now or kept.
 */
export const outputConsumer: BatchConsumer = {
  name: "core:output",
  version: "1",
  consume(batch) {
    return {
      findings: [],
      perPage: new Map(batch.map((p) => [p.pageId, p.files.map((f) => f.relPath)])),
    };
  },
};

/** The consumers every Stage runs, in order. */
export const CORE_CONSUMERS: readonly BatchConsumer[] = [
  referencesConsumer,
  renderConsumer,
  listsConsumer,
  outputConsumer,
];

const CONSUMER_NAME = /^[a-z0-9-]+:[a-z0-9-]+$/;

/** The consumers a process registered beside the built-in ones, in order. */
const registered: BatchConsumer[] = [];

/**
 * Add a consumer to the ones every Stage runs.
 *
 * Both sides of a Stage must know the same consumers: the coordinator puts
 * their names and versions into the site key and into the run manifest,
 * and a shard refuses a manifest that names other consumers than it has.
 * So a consumer is registered where both the admin and the shard's entry
 * point load it (`admin-core` `stage/pipeline/stage-consumers.ts`).
 *
 * @returns a function that removes it again (tests).
 * @throws when the name is not `<owner>:<check>` or is taken.
 */
export function registerConsumer(consumer: BatchConsumer): () => void {
  if (!CONSUMER_NAME.test(consumer.name)) {
    throw new Error(`a consumer is named <owner>:<check> in lower case, not "${consumer.name}"`);
  }
  if (stageConsumers().some((c) => c.name === consumer.name)) {
    throw new Error(`a consumer named ${consumer.name} is registered already`);
  }
  registered.push(consumer);
  return () => {
    const at = registered.indexOf(consumer);
    if (at !== -1) registered.splice(at, 1);
  };
}

/** The consumers this process runs behind every batch: the built-in ones, then the registered. */
export function stageConsumers(): readonly BatchConsumer[] {
  return [...CORE_CONSUMERS, ...registered];
}

/** `name@version` of each consumer, in order: what a run manifest names. */
export function consumerVersions(consumers: readonly BatchConsumer[] = stageConsumers()): string[] {
  return consumers.map((c) => `${c.name}@${c.version}`);
}

/** The consumers' names and versions, for the site key: a changed check reads every page again. */
export function consumersFingerprint(
  consumers: readonly BatchConsumer[] = stageConsumers(),
): string {
  return consumerVersions(consumers).join(",");
}

/** Run `consumers` over one rendered batch: every finding, what each keeps per page, and its attachment. */
export async function runConsumers(
  batch: readonly RenderedPage[],
  ctx: ConsumerContext,
  consumers: readonly BatchConsumer[] = stageConsumers(),
): Promise<{
  readonly findings: ReadonlyMap<string, Finding[]>;
  readonly perPage: ReadonlyMap<string, Record<string, unknown>>;
  /** Per consumer that answered one: its attachment. */
  readonly attachments: ReadonlyMap<string, Uint8Array>;
  /** What each consumer took: `consumer.<name>`, wall and the process's CPU meanwhile. */
  readonly phases: readonly PhaseTiming[];
}> {
  const known = new Set(batch.map((p) => p.pageId));
  const findings = new Map<string, Finding[]>();
  const perPage = new Map<string, Record<string, unknown>>();
  const attachments = new Map<string, Uint8Array>();
  const phases: PhaseTiming[] = [];
  for (const consumer of consumers) {
    const startedAt = performance.now();
    const cpuBefore = process.cpuUsage();
    const out = await consumer.consume(batch, ctx);
    const cpu = process.cpuUsage(cpuBefore);
    phases.push({
      phase: `consumer.${consumer.name}`,
      ms: Math.round(performance.now() - startedAt),
      cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    });
    if (out.attachment !== undefined) {
      if (consumer.attaches !== true) {
        throw new Error(
          `consumer ${consumer.name} answered an attachment and does not declare that it attaches`,
        );
      }
      attachments.set(consumer.name, out.attachment);
    }
    for (const f of out.findings) {
      if (!known.has(f.pageId)) {
        throw new Error(
          `consumer ${consumer.name} answered a finding for page ${f.pageId}, which is not in its batch`,
        );
      }
      const list = findings.get(f.pageId) ?? [];
      list.push({ ...f, consumer: consumer.name });
      findings.set(f.pageId, list);
    }
    for (const [pageId, kept] of out.perPage ?? []) {
      if (!known.has(pageId)) continue;
      perPage.set(pageId, { ...(perPage.get(pageId) ?? {}), [consumer.name]: kept });
    }
  }
  return { findings, perPage, attachments, phases };
}
