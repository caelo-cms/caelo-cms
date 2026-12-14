// SPDX-License-Identifier: MPL-2.0

/**
 * #1960 — the media kinds are followed page by page (`PRECISE_KINDS`):
 * a change of an image (its row, a rendition) builds only the pages whose
 * record names it (`media:<id>`, and `mediaSlug:<slug>` for a page that
 * named the slug before the image existed), and an upload no page shows
 * builds nothing. Every render path that reads an image records its key
 * (link refs, list and field values, the media pass's per-page refs, the
 * share image and the JSON-LD images; a plugin's image the host refused
 * records its own key where its id is known, and every media item
 * otherwise, since its stand-in names none: review of #1972, proven in
 * incremental-stage-plugins), so each proof here checks the
 * pages the change reaches, a Stage equal to a build of every page, and a
 * negative control: the same kind of change with its keys taken from the
 * Stage (as if the kind mapped to none) leaves the pages as they were, and
 * the Stage no longer equals a build of every page. So each proof reaches
 * its pages by the media keys and by nothing else.
 *
 * The site: the oracle site, an image shown by a figure on two pages, a
 * second image on a third, and a share image on a fourth.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { PRECISE_KINDS } from "@caelo-cms/shared";
import {
  ORACLE_HUMAN,
  OracleSite,
  type OracleStage,
  type OracleStagePlan,
} from "./fixtures/incremental-oracle.js";
import { TEST_MEDIA_DIGEST } from "./fixtures/media-digest.js";

const PFX = `t1960-${Date.now().toString(36)}`;
/** The oracle's own target (fixtures/incremental-oracle.ts): its leftovers after a failed comparison. */
const ORACLE_TARGET_ID = "00000000-0000-4000-8000-000000001881";

let site: OracleSite;
/**
 * The CDN copy setting the test found (site_defaults outlives the test
 * database reset): restored after, and switched off before the first Stage
 * so the threshold proof's switch-on is a change.
 */
let cdnBefore: { enabled: boolean; threshold: number } | null = null;
/** The images: `a` on two pages, `b` on one, `share` as one page's share image. */
const media: Record<"a" | "b" | "share", string> = { a: "", b: "", share: "" };

/** The gallery list type: an image with a caption per entry. */
const GALLERY = `${PFX}-gallery`;

/**
 * A figure module showing a shared gallery list of one entry: `asset`, with
 * its alt text and size from the library (a list's media value reads them,
 * which records the image's key).
 */
async function figure(name: string, asset: string): Promise<string> {
  const lists = await site.run<{ lists: { id: string }[] }>("lists.upsert_many", {
    lists: [
      {
        slug: `${PFX}-shots-${name}`,
        name: `Shots ${name}`,
        purpose: "The images a figure shows",
        type: GALLERY,
        items: [
          { node: "shot", values: { photo: `caelo:media/${asset}`, caption: `Figure ${name}` } },
        ],
      },
    ],
  });
  const { moduleId } = await site.run<{ moduleId: string }>("modules.create", {
    slug: `${PFX}-figure-${name}`,
    displayName: `${PFX} figure ${name}`,
    description: "Images with their captions.",
    kind: "content",
    // `sizes`: the build offers the image's WebP renditions as its srcset.
    html: '<figure>{{#gallery}}<img src="{{photo}}" alt="{{photo.alt}}" width="{{photo.width}}" height="{{photo.height}}" sizes="(min-width: 800px) 50vw, 100vw"><figcaption>{{caption}}</figcaption>{{/gallery}}</figure>',
    fields: [
      {
        name: "gallery",
        kind: "list",
        label: "Gallery",
        listType: GALLERY,
        bind: "shared",
        list: `caelo:list/${lists.lists[0]?.id}`,
      },
    ],
  });
  return moduleId;
}

beforeAll(async () => {
  resetPluginHost();
  site = await OracleSite.open(PFX);
  await site.seed();
  const [cdn] = (await site.sql(
    (tx) => tx`SELECT media_cdn_copy_enabled AS enabled, media_cdn_usage_threshold AS threshold
               FROM site_defaults WHERE id = 1`,
  )) as { enabled: boolean; threshold: number }[];
  cdnBefore = cdn ?? null;
  await site.run("site_defaults.set_media_cdn", { enabled: false, threshold: 5 }, ORACLE_HUMAN);
  await site.run("list_types.upsert_many", {
    listTypes: [
      {
        slug: GALLERY,
        name: "Gallery",
        purpose: "Images with captions",
        role: "content",
        root: { allow: ["shot"] },
        nodes: {
          shot: {
            label: "Shot",
            fields: [
              { name: "photo", label: "Photo", type: "media" },
              { name: "caption", label: "Caption", type: "text" },
            ],
          },
        },
      },
    ],
  });
  media.a = await image("a");
  media.b = await image("b");
  media.share = await image("share");
  const placed: [string, string[]][] = [
    [await figure("a", media.a), [site.ids.n1 as string, site.ids.team as string]],
    [await figure("b", media.b), [site.ids.n2 as string]],
  ];
  for (const [moduleId, pageIds] of placed) {
    await site.run("pages.place_module", {
      target: { kind: "pages", pageIds },
      blockName: "content",
      position: "bottom",
      module: { moduleId },
    });
  }
  await site.run("pages_seo.set_many", {
    items: [{ pageId: site.ids.about, ogImageAssetId: media.share }],
  });
  const first = await site.stage();
  expect(first.plan.kind).toBe("full");
  await site.expectOracleEquals(first);
  // The first build makes renditions of the images it publishes (media
  // variants, journaled): the next Stage builds the pages that show them,
  // and then nothing is left.
  const settled = await site.stage();
  expect(settled.plan.kind).toBe("incremental");
  await site.expectOracleEquals(settled);
  expect((await unsampled()).plan).toMatchObject({ kind: "incremental", rendered: 0 });
}, 300_000);

afterAll(async () => {
  if (cdnBefore) await site.run("site_defaults.set_media_cdn", cdnBefore, ORACLE_HUMAN);
  await site.close();
});

/** The pages a Stage built (its run's page changes, removals aside). */
async function builtPages(runId: string): Promise<string[]> {
  const rows = (await site.sql(
    (tx) => tx`SELECT page_id::text AS id FROM stage_run_pages
               WHERE run_id = ${runId}::uuid AND change <> 'removed' ORDER BY 1`,
  )) as { id: string }[];
  return rows.map((r) => r.id);
}

/** Whether the Stage differs from a build of every page (the oracle's leftovers removed). */
async function oracleDiffers(staged: OracleStage): Promise<boolean> {
  try {
    await site.expectOracleEquals(staged);
    return false;
  } catch {
    await site.sql(async (tx) => {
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
      await tx`DELETE FROM deploy_runs WHERE target_id = ${ORACLE_TARGET_ID}::uuid`;
    });
    await rm(join(site.root, "output/oracle"), { recursive: true, force: true });
    return true;
  }
}

/** A Stage that builds what it plans (no sample check). */
async function unsampled(): Promise<OracleStage> {
  process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
  try {
    return await site.stage();
  } finally {
    delete process.env.CAELO_STAGE_SAMPLE_PAGES;
  }
}

/**
 * The negative control: the change drained, its media keys taken from the
 * Stage (as if its kind mapped to no key), then the Stage. It must build
 * none of `reach` and differ from a build of every page. A build of every
 * page puts the record right afterwards.
 */
async function blindStage(reach: readonly string[]): Promise<void> {
  await site.run("stage_build.drain_changes", { targetId: site.stagingTargetId });
  const taken = (await site.sql(
    (tx) => tx`DELETE FROM stage_changed_keys
               WHERE target_id = ${site.stagingTargetId}::uuid
                 AND (key LIKE 'media:%' OR key LIKE 'mediaSlug:%')
               RETURNING key`,
  )) as { key: string }[];
  expect(taken.length).toBeGreaterThan(0);
  const blind = await unsampled();
  const built = await builtPages(blind.runId);
  expect({ reached: reach.filter((p) => built.includes(p)) }).toEqual({ reached: [] });
  expect(await oracleDiffers(blind)).toBe(true);
  await site.expectOracleEquals(
    await site.stage({ rebuildAll: { reason: "after a media negative control" } }),
  );
}

/**
 * A proof `PRECISE_KINDS` names (decision A of #1927): its mutation wrote
 * every kind it proves, its Stage built exactly `reach` and equals a build
 * of every page. `blind` repeats the kind of change for the negative
 * control (absent: the change shows on no page, as an upload no page shows).
 */
function precise(
  name: string,
  proof: {
    readonly mutate: () => Promise<unknown>;
    readonly reach: () => readonly string[];
    readonly expectPlan?: (plan: OracleStagePlan) => void;
    readonly blind?: () => Promise<unknown>;
  },
  timeout = 300_000,
): void {
  it(
    name,
    async () => {
      const mark = await site.journalMark();
      await proof.mutate();
      const proves = Object.entries(PRECISE_KINDS)
        .filter(([, tests]) => tests?.includes(name))
        .map(([kind]) => kind);
      expect(proves.length).toBeGreaterThan(0);
      expect(await site.kindsSince(mark)).toEqual(expect.arrayContaining(proves));
      const staged = await unsampled();
      console.log(`[t1960] ${name}: ${JSON.stringify(staged.plan)}`);
      expect(staged.plan.kind).toBe("incremental");
      proof.expectPlan?.(staged.plan);
      expect(await builtPages(staged.runId)).toEqual([...proof.reach()].sort());
      await site.expectOracleEquals(staged);
      if (proof.blind) {
        await proof.blind();
        await blindStage(proof.reach());
      }
    },
    timeout,
  );
}

/** The page's file as staging serves it. */
async function served(pageId: string): Promise<string> {
  const [row] = (await site.sql(
    (tx) => tx`SELECT current_path FROM pages WHERE id = ${pageId}::uuid`,
  )) as { current_path: string }[];
  return readFileSync(
    join(site.root, "output/staging/current", row?.current_path ?? "/", "index.html"),
    "utf8",
  );
}

/**
 * An image in the library: a PNG original and its WebP rendition, both
 * stored where the build reads them (the oracle's own `media` keeps no
 * original, so a page's `<img sizes>` would get no srcset).
 */
async function image(name: string): Promise<string> {
  const sha256 = createHash("sha256").update(`${PFX}${name}`).digest("hex");
  const storageKey = `${PFX}/${sha256}`;
  const file = join(site.root, "media", storageKey);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `bytes of ${name}`);
  const { assetId } = await site.run<{ assetId: string }>("media.upload", {
    sha256,
    originalName: `${PFX}-${name}.png`,
    mime: "image/png",
    sizeBytes: 10,
    width: 1280,
    height: 720,
    alt: name,
    storageKey,
    variants: [
      {
        variant: "orig",
        format: "png",
        width: 1280,
        height: 720,
        sizeBytes: 10,
        storageKey,
        digest: TEST_MEDIA_DIGEST,
      },
      {
        variant: "webp-1200",
        format: "webp",
        width: 1200,
        height: 675,
        sizeBytes: 10,
        storageKey,
        digest: { ...TEST_MEDIA_DIGEST, contentSha256: "1".repeat(64) },
      },
    ],
  });
  return assetId;
}

describe("#1960 — a Stage follows the media kinds page by page", () => {
  precise("an upload no page shows: no page is built", {
    mutate: () => image("nobody"),
    reach: () => [],
    expectPlan: (plan) => expect(plan).toMatchObject({ kind: "incremental", rendered: 0 }),
  });

  precise("an image's alt text, which two pages show: those two pages only", {
    mutate: () => site.run("media.update_alt", { assetId: media.a, alt: "A lighthouse at dusk" }),
    reach: () => [site.ids.n1 as string, site.ids.team as string],
    blind: () => site.run("media.update_alt", { assetId: media.a, alt: "A lighthouse at dawn" }),
  });

  it("the alt text staging shows is the image's (after the proof and its negative control)", async () => {
    // The negative control's change, shown since the build of every page that ended it.
    for (const page of [site.ids.n1, site.ids.team] as string[])
      expect(await served(page)).toContain('alt="A lighthouse at dawn"');
  }, 60_000);

  precise("a new rendition of an image: the page that shows it only", {
    mutate: () => rendition(media.b, 600),
    reach: () => [site.ids.n2 as string],
    blind: () => rendition(media.b, 800),
  });

  precise("a page's share image deleted: that page only", {
    mutate: () => site.run("media.delete", { assetId: media.share, force: true }, ORACLE_HUMAN),
    reach: () => [site.ids.about as string],
  });

  precise("an image crossing the CDN copy threshold: no page is built, the manifest copies it", {
    mutate: async () => {
      // CDN copy on (a media setting: the site key, so this Stage builds
      // every page), then image a used often enough to be copied. No page
      // shows its use counter (review of #1972, UNRENDERED_COLUMNS): the
      // manifest, which every Stage writes anew, is all it changes.
      await site.run("site_defaults.set_media_cdn", { enabled: true, threshold: 3 }, ORACLE_HUMAN);
      const full = await unsampled();
      expect(full.plan.kind).toBe("full");
      await site.expectOracleEquals(full);
      await site.sql(
        (tx) => tx`UPDATE media_assets SET usage_count = 9 WHERE id = ${media.a}::uuid`,
      );
    },
    reach: () => [],
    expectPlan: (plan) => expect(plan).toMatchObject({ kind: "incremental", rendered: 0 }),
  });

  it("the manifest the Stage wrote copies the image that crossed the threshold", async () => {
    const manifest = JSON.parse(
      readFileSync(join(site.root, "output/staging/current", "cdn_manifest.json"), "utf8"),
    ) as { entries: { assetId?: string; usageCount?: number }[] };
    expect(manifest.entries.some((e) => e.usageCount === 9)).toBe(true);
  }, 60_000);
});

/** A new rendition of `asset`, `width` pixels wide, stored like its first one (its own name). */
async function rendition(asset: string, width: number): Promise<void> {
  await site.sql(
    (tx) => tx`
      INSERT INTO media_variants
        (asset_id, variant, format, width, height, size_bytes, storage_key,
         content_sha256, gzip_sha256, gzip_size, digest_profile)
      SELECT asset_id, ${`webp-${width}`}, format, ${width}, ${Math.round((width * 9) / 16)},
             size_bytes, storage_key, ${String(Math.floor(width / 100) % 10).repeat(64)}, ${"7".repeat(64)}, 24,
             digest_profile
        FROM media_variants WHERE asset_id = ${asset}::uuid AND variant = 'webp-1200'`,
  );
}
