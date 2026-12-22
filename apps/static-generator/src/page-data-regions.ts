// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — the page-data regions of a build
 * (docs/plugin-page-data.md "Regions").
 *
 * A section over a declared source whose rows change between releases
 * (approved comments, a rating) is rendered on its own through the
 * section pass's recorder (`template-sections.ts`), wrapped in
 * `caelo-src` markers, and its frozen template is stored with the run
 * (`deploy_source_templates`, `deploy_source_regions`). The plugin-data
 * build later renders the stored template again from the live rows and
 * replaces only the bytes between the markers.
 *
 * Unforgeable markers: the page is composed with an unguessable stand-in
 * where each region goes; then every marker-shaped comment in the page is
 * neutralised and only then are the stand-ins replaced by the real,
 * wrapped regions. So the first end marker after a start marker is always
 * the real one, whatever module HTML or field values contain.
 *
 * Media: the build's media pass turns every `/_caelo/media/…` URL of a
 * page into its published file, the regions' bytes included. A template
 * gets the same rewrite before it is stored ({@link PageDataRegions.rewriteTemplateMedia}),
 * so the plugin-data build, which publishes no file, renders the files
 * this build published: the image tag a re-render writes is the one the
 * build shipped, and an image no row showed yet is published all the same.
 *
 * Kept pages (#1878): an incremental Stage takes the files of the pages it
 * does not build from its base build, unread. Their regions are the base
 * build's, so the run stores them too, copied from the base run's template
 * run ({@link PageDataRegions.store} `keep`): Publish live hands the run's
 * regions to the plugin-data build, which re-renders only regions it finds.
 *
 * #1883 — a build that stops keeps what it recorded: each chunk stores the
 * regions of the pages whose record it commits ({@link PageDataRegions.storePages}),
 * and the Stage that continues it carries a page kept from a stopped run
 * from that run's own regions.
 */

import { randomUUID } from "node:crypto";
import {
  type DeclaredSourceUse,
  regionCapable,
  regionEntryKeys,
  sourceTemplateHash,
} from "@caelo-cms/plugin-host";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import {
  type MediaRef,
  neutraliseSourceMarkers,
  type PluginSourceEntry,
  renderSourceRegion,
  type SourceRegionRecorder,
  wrapSourceRegion,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import type { MediaPass, UnresolvedMediaRef } from "./media-pass.js";

/** One stored region template. */
interface StoredTemplate {
  readonly pluginId: string;
  readonly source: string;
  readonly digest: string;
  readonly template: string;
}

/** One region of the build. */
interface StoredRegion {
  readonly pluginId: string;
  readonly source: string;
  readonly pageId: string;
  readonly tplHash: string;
  readonly keyValue: string | null;
}

/** Rows per insert statement when the regions are stored. */
const STORE_CHUNK = 500;

/** The regions of one page render: the recorder and the stand-ins it handed out. */
export interface PageRegions {
  /** `ListPageOptions.sourceRegions` of the page's render. */
  readonly recorders: (name: string) => SourceRegionRecorder | null;
  /** Neutralise marker-shaped comments, then put the real regions in. */
  apply(html: string): string;
  /** Whether the page's render made a region so far. */
  rendered(): boolean;
}

/** Every region of one build, collected while its pages render. */
export class PageDataRegions {
  readonly #uses: ReadonlyMap<string, DeclaredSourceUse>;
  readonly #keys = new Map<string, ReadonlySet<string>>();
  readonly #templates = new Map<string, StoredTemplate>();
  /** Templates the media pass has not rewritten yet, with the page that recorded each first. */
  readonly #unrewritten = new Map<string, string>();
  readonly #regions = new Map<string, StoredRegion>();
  /** #1883 — per page, the keys of its regions not stored yet ({@link storePages}). */
  readonly #pageRegions = new Map<string, Set<string>>();
  /** #1883 — templates already stored with the run. */
  readonly #storedTemplates = new Set<string>();
  /** Per page, the templates of its regions. */
  readonly #pageTemplates = new Map<string, Set<string>>();
  /** Per template, the media refs it named before its rewrite (#1879). */
  readonly #templateMedia = new Map<string, readonly MediaRef[]>();
  readonly #secret = randomUUID();
  #next = 0;

  constructor(
    uses: readonly DeclaredSourceUse[],
    private readonly siteLanguage: string,
  ) {
    this.#uses = new Map(uses.filter(regionCapable).map((u) => [u.source.name, u]));
    for (const u of this.#uses.values()) this.#keys.set(u.source.name, regionEntryKeys(u));
  }

  /** Whether any running source can make regions. */
  get active(): boolean {
    return this.#uses.size > 0;
  }

  /** The regions of one render of `pageId`, over the entries its batch read. */
  forPage(
    pageId: string,
    entries: Readonly<Record<string, readonly PluginSourceEntry[]>>,
    keys: Readonly<Record<string, string | null>>,
  ): PageRegions {
    const standIns = new Map<string, string>();
    const recorders = (name: string): SourceRegionRecorder | null => {
      const use = this.#uses.get(name);
      const rows = entries[name];
      const entryKeys = this.#keys.get(name);
      if (!use || rows === undefined || entryKeys === undefined) return null;
      return {
        entryKeys,
        render: (template) => {
          const out = renderSourceRegion({
            template,
            source: name,
            entries: rows,
            pageId,
            siteLanguage: this.siteLanguage,
          });
          const tplHash = sourceTemplateHash({
            source: name,
            digest: use.digest,
            siteLanguage: this.siteLanguage,
            template,
          });
          if (!this.#templates.has(tplHash)) {
            this.#templates.set(tplHash, {
              pluginId: use.pluginId,
              source: name,
              digest: use.digest,
              template,
            });
            this.#unrewritten.set(tplHash, pageId);
          }
          const ofPage = this.#pageTemplates.get(pageId) ?? new Set<string>();
          ofPage.add(tplHash);
          this.#pageTemplates.set(pageId, ofPage);
          const regionKey = `${use.pluginId}/${name}/${pageId}/${tplHash}`;
          this.#regions.set(regionKey, {
            pluginId: use.pluginId,
            source: name,
            pageId,
            tplHash,
            keyValue: keys[name] ?? null,
          });
          const pending = this.#pageRegions.get(pageId) ?? new Set<string>();
          pending.add(regionKey);
          this.#pageRegions.set(pageId, pending);
          const key = `<!--caelo-region:${this.#secret}:${this.#next++}-->`;
          standIns.set(
            key,
            wrapSourceRegion({ slug: use.pluginSlug, source: name, pageId, tplHash }, out.html),
          );
          return { key, missing: out.missing };
        },
      };
    };
    return {
      recorders,
      apply: (html) => {
        let out = neutraliseSourceMarkers(html);
        for (const [key, region] of standIns) out = out.split(key).join(region);
        return out;
      },
      rendered: () => standIns.size > 0,
    };
  }

  /**
   * Give the templates recorded since the last call the media rewrite their
   * pages got, after the pages of the same chunk (`pages`, which hold every
   * page that recorded one). A reference no asset answers is reported on
   * the page that recorded the template, as the page's own would be.
   */
  async rewriteTemplateMedia<P extends { readonly pageId: string; readonly pageSlug: string }>(
    media: Pick<MediaPass, "rewriteTemplates">,
    pages: readonly P[],
  ): Promise<UnresolvedMediaRef<P & { html: string }>[]> {
    if (this.#unrewritten.size === 0) return [];
    const pageById = new Map(pages.map((p) => [p.pageId, p]));
    const templates = [...this.#unrewritten].map(([tplHash, pageId]) => {
      const page = pageById.get(pageId);
      const stored = this.#templates.get(tplHash);
      if (page === undefined || stored === undefined)
        throw new Error(
          `static-generator: the region template ${tplHash} of page ${pageId} was recorded outside the chunk that rewrites it`,
        );
      // The template's own refs, not the page's (the media pass notes them).
      const fragment: P & { html: string; mediaRefs?: MediaRef[] } = {
        ...page,
        html: stored.template,
        mediaRefs: [],
      };
      return { tplHash, stored, fragment };
    });
    this.#unrewritten.clear();
    const unresolved = await media.rewriteTemplates(templates.map((t) => t.fragment));
    for (const t of templates) {
      this.#templates.set(t.tplHash, { ...t.stored, template: t.fragment.html });
      this.#templateMedia.set(t.tplHash, t.fragment.mediaRefs ?? []);
    }
    return unresolved;
  }

  /**
   * #1879 — the media the templates of `pageId`'s regions name, as its
   * HTML names its own: the page's record keeps them, so a Stage that keeps
   * the page publishes the files a later re-render of a region may show
   * (an image no row showed yet).
   */
  mediaOf(pageId: string): MediaRef[] {
    return [...(this.#pageTemplates.get(pageId) ?? [])].flatMap(
      (tplHash) => this.#templateMedia.get(tplHash) ?? [],
    );
  }

  /**
   * #1883 — store the regions of `pageIds` with run `runId`, and the
   * templates they name that the run has not stored yet: the chunk that
   * commits those pages' record stores them too, so a build that stops
   * keeps the regions of every page it recorded, and the Stage that
   * continues it carries them from this run ({@link carryKeptRegions}).
   */
  async storePages(
    tx: TransactionRunner,
    runId: string,
    pageIds: readonly string[],
  ): Promise<void> {
    const regions: StoredRegion[] = [];
    for (const pageId of pageIds) {
      for (const key of this.#pageRegions.get(pageId) ?? []) {
        const region = this.#regions.get(key);
        if (region !== undefined) regions.push(region);
        this.#regions.delete(key);
      }
      this.#pageRegions.delete(pageId);
    }
    if (regions.length === 0) return;
    const templates = [...new Set(regions.map((r) => r.tplHash))]
      .filter((hash) => !this.#storedTemplates.has(hash))
      .map((hash) => {
        const t = this.#templates.get(hash);
        if (t === undefined)
          throw new Error(`static-generator: the region template ${hash} was never recorded`);
        return [hash, t] as const;
      });
    for (let at = 0; at < templates.length; at += STORE_CHUNK) {
      const chunk = templates.slice(at, at + STORE_CHUNK);
      await tx.execute(sql`
        INSERT INTO deploy_source_templates
          (run_id, tpl_hash, plugin_id, source, source_digest, site_language, template)
        SELECT ${runId}::uuid, t.tpl_hash, t.plugin_id::uuid, t.source, t.source_digest,
               ${this.siteLanguage}, t.template
        FROM jsonb_to_recordset(${JSON.stringify(
          chunk.map(([hash, t]) => ({
            tpl_hash: hash,
            plugin_id: t.pluginId,
            source: t.source,
            source_digest: t.digest,
            template: t.template,
          })),
        )}::text::jsonb) AS t(tpl_hash text, plugin_id text, source text, source_digest text, template text)
        ON CONFLICT DO NOTHING
      `);
      for (const [hash] of chunk) this.#storedTemplates.add(hash);
    }
    for (let at = 0; at < regions.length; at += STORE_CHUNK) {
      const chunk = regions.slice(at, at + STORE_CHUNK);
      await tx.execute(sql`
        INSERT INTO deploy_source_regions (run_id, plugin_id, source, page_id, tpl_hash, key_value)
        SELECT ${runId}::uuid, r.plugin_id::uuid, r.source, r.page_id::uuid, r.tpl_hash, r.key_value
        FROM jsonb_to_recordset(${JSON.stringify(
          chunk.map((r) => ({
            plugin_id: r.pluginId,
            source: r.source,
            page_id: r.pageId,
            tpl_hash: r.tplHash,
            key_value: r.keyValue,
          })),
        )}::text::jsonb) AS r(plugin_id text, source text, page_id text, tpl_hash text, key_value text)
        ON CONFLICT DO NOTHING
      `);
    }
  }

  /**
   * Store what is left of the build's regions with run `runId`, and name
   * the run as its own template run, so the run holds every region its
   * files carry: the ones it rendered, and with `keep` (an incremental
   * Stage) the regions of the pages whose files it took from another
   * build. #1883 — `keep.from`: per build, the pages kept from it: the
   * base build (its template run), or a stopped run this Stage continues
   * (whose chunks stored their pages' regions with it).
   */
  async store(
    tx: TransactionRunner,
    args: {
      readonly runId: string;
      readonly keep?: {
        readonly baseRunId: string;
        readonly from: ReadonlyMap<string, readonly string[]>;
      };
    },
  ): Promise<void> {
    await this.storePages(tx, args.runId, [...this.#pageRegions.keys()]);
    await tx.execute(sql`
      UPDATE deploy_runs SET source_template_run_id = id WHERE id = ${args.runId}::uuid
    `);
    for (const [from, pageIds] of args.keep?.from ?? []) {
      if (pageIds.length === 0) continue;
      const templateRun =
        from === args.keep?.baseRunId
          ? ((
              (await tx.execute(sql`
                SELECT source_template_run_id::text AS run FROM deploy_runs
                WHERE id = ${from}::uuid
              `)) as unknown as { run: string | null }[]
            )[0]?.run ?? null)
          : from;
      if (templateRun !== null) await carryKeptRegions(tx, args.runId, templateRun, pageIds);
    }
  }
}

/**
 * The regions of kept pages, copied from the template run `from` (the
 * base build's, or a stopped run's own) into run `runId`: their templates
 * first (the regions name them), then the regions.
 */
async function carryKeptRegions(
  tx: TransactionRunner,
  runId: string,
  from: string,
  pageIds: readonly string[],
): Promise<void> {
  for (let at = 0; at < pageIds.length; at += STORE_CHUNK * 10) {
    const kept = uuidArray(pageIds.slice(at, at + STORE_CHUNK * 10));
    await tx.execute(sql`
      INSERT INTO deploy_source_templates
        (run_id, tpl_hash, plugin_id, source, source_digest, site_language, template)
      SELECT ${runId}::uuid, t.tpl_hash, t.plugin_id, t.source, t.source_digest, t.site_language,
             t.template
      FROM deploy_source_templates t
      WHERE t.run_id = ${from}::uuid
        AND EXISTS (SELECT 1 FROM deploy_source_regions r
                    WHERE r.run_id = t.run_id AND r.tpl_hash = t.tpl_hash
                      AND r.page_id = ANY(${kept}))
      ON CONFLICT DO NOTHING
    `);
    await tx.execute(sql`
      INSERT INTO deploy_source_regions (run_id, plugin_id, source, page_id, tpl_hash, key_value)
      SELECT ${runId}::uuid, r.plugin_id, r.source, r.page_id, r.tpl_hash, r.key_value
      FROM deploy_source_regions r
      WHERE r.run_id = ${from}::uuid AND r.page_id = ANY(${kept})
      ON CONFLICT DO NOTHING
    `);
  }
}
