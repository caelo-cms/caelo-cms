// SPDX-License-Identifier: MPL-2.0

/**
 * #1926 — the Stage's reference check kept per page
 * (`links/reference-records.ts`).
 *
 * Each test changes the site, brings the records up to date as a Stage does
 * after its drain (`links.stage_references`) and asserts:
 *
 * - the check it recorded for the run equals one check of every page, the
 *   chunked whole-site scan (`buildReferenceGate`);
 * - the records it kept equal a rebuild of every page's record
 *   (maintained == rebuilt);
 * - a change of a kind the check follows page by page checked again only
 *   the pages it reaches; any other kind checked every page.
 *
 * A test named in `REFERENCE_PRECISE_KINDS` is the proof of its kinds: its
 * mutation must have written each of them (`reference-keys.test.ts` reads
 * these names).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  hasLinkResolveContributors,
  resetPluginHost,
  resolveLinkVariants,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, type TransactionRunner } from "@caelo-cms/query-api";
import { createSiteLinkIndex, type ExecutionContext } from "@caelo-cms/shared";
import { SYSTEM_ACTOR_ID } from "../audit.js";
import { loadLinkTargetLookup } from "../links/canonicalise.js";
import { loadActiveImportTargets } from "../links/import-targets.js";
import { buildLinkNotice } from "../links/link-notice.js";
import {
  findReferenceIssues,
  type ReferenceIssue,
  referenceIssuesUnder,
} from "../links/reference-integrity.js";
import { REFERENCE_PRECISE_KINDS } from "../links/reference-keys.js";
import { loadBranchReferenceScope, scanScopeChunked } from "../links/reference-page-scan.js";
import { loadReferenceSources } from "../links/reference-sources.js";
import { buildReferenceGate, checkReferences } from "../ops/content/link-integrity.js";
import { loadPublishPageUrlStyle } from "../ops/content/public-urls.js";
import { ORACLE_HUMAN, ORACLE_SYS, OracleSite } from "./fixtures/incremental-oracle.js";

const PFX = `t1926-${Date.now().toString(36)}`;
const ADMIN_URL = process.env.ADMIN_DATABASE_URL as string;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL as string;

let site: OracleSite;
let adapter: DatabaseAdapter;
/** Pages for the link mutations: a draft target, a page linking to it, … */
const ids: Record<string, string> = {};

beforeAll(async () => {
  resetPluginHost();
  site = await OracleSite.open(PFX);
  await site.seed();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  ids.draft = await site.page("draft-target", { status: "draft" });
  ids.linker = await site.page("linker");
  await site.body(ids.linker, "Links to a draft", ids.draft);
  ids.target = await site.page("target");
  ids.reader = await site.page("reader");
  await site.body(ids.reader, "Links to a page", ids.target);
  ids.literal = await site.page("literal");
  await literalBody(ids.literal, `/${PFX}-later`);
  ids.lonely = await site.page("lonely");
  // Review of #1926 — one content instance shown on two pages.
  ids.sharedA = await site.page("shared-a");
  ids.sharedB = await site.page("shared-b");
  await site.body(ids.sharedA, "Shared", ids.target);
  const [placed] = (await site.sql(
    (tx) => tx`SELECT module_id::text AS module_id, content_instance_id::text AS instance
               FROM page_modules WHERE page_id = ${ids.sharedA}::uuid AND block_name = 'content'`,
  )) as { module_id: string; instance: string }[];
  ids.sharedInstance = placed?.instance as string;
  await site.run("pages.build_page", {
    page: { pageId: ids.sharedB },
    modules: [
      {
        blockName: "content",
        moduleId: placed?.module_id,
        content: { source: "existing", contentInstanceId: ids.sharedInstance, syncMode: "synced" },
      },
    ],
  });
  // Review of #1926 — a literal path a permanent redirect sends elsewhere,
  // and an absolute URL on a host that is not the site's yet.
  ids.redirected = await site.page("redirected");
  await literalBody(ids.redirected, `/${PFX}-old`);
  ids.absolute = await site.page("absolute");
  await literalBody(ids.absolute, `https://${PFX}.example/${PFX}-nowhere`);
  // The build record's base, and the records of every page.
  await site.stage();
}, 300_000);

afterAll(async () => {
  await adapter.close();
  await site.close();
});

/**
 * The page's body: a link with a literal path to no page, as an import made
 * before links were references left it (a write refuses one today, so the
 * stored value is set directly).
 */
async function literalBody(pageId: string, path: string): Promise<void> {
  await site.body(pageId, "Links to a later page", ids.target as string);
  await site.sql(
    (tx) => tx`UPDATE content_instances ci
               SET "values" = jsonb_set(ci."values", '{more,href}', to_jsonb(${path}::text))
               FROM page_modules pm
               WHERE pm.page_id = ${pageId}::uuid AND pm.content_instance_id = ci.id
                 AND ci."values" ? 'more'`,
  );
}

/** #1960 — the page's body: a link to an image of the library. */
async function mediaLinkBody(pageId: string, assetId: string): Promise<void> {
  await site.body(pageId, "Links to a picture", ids.target as string);
  await site.sql(
    (tx) => tx`UPDATE content_instances ci
               SET "values" = jsonb_set(ci."values", '{more,href}', to_jsonb(${`caelo:media/${assetId}`}::text))
               FROM page_modules pm
               WHERE pm.page_id = ${pageId}::uuid AND pm.content_instance_id = ci.id
                 AND ci."values" ? 'more'`,
  );
}

/** A run of the staging target to record a check on. */
async function newRun(): Promise<string> {
  const runId = crypto.randomUUID();
  await site.sql(async (tx) => {
    await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
             VALUES (${runId}::uuid, ${site.stagingTargetId}::uuid, ${SYSTEM_ACTOR_ID}::uuid,
                     'succeeded', clock_timestamp())`;
  });
  return runId;
}

interface Checked {
  readonly record: unknown;
  readonly everyPage: string | null;
  readonly checked: number;
}

/**
 * Check as a Stage does after its drain, and clear the keys it planned from
 * as the Stage's end does.
 */
async function check(force: string | null = null): Promise<Checked> {
  const { mark } = await site.run<{ mark: string | null }>("stage_build.drain_changes", {
    targetId: site.stagingTargetId,
  });
  const runId = await newRun();
  const r = await site.run<{ everyPage: string | null; checked: number }>(
    "links.stage_references",
    { targetId: site.stagingTargetId, runId, keysThrough: mark, force },
  );
  const [row] = (await site.sql(
    (tx) => tx`SELECT reference_check FROM deploy_runs WHERE id = ${runId}::uuid`,
  )) as { reference_check: unknown }[];
  if (mark !== null)
    await site.sql(
      (tx) => tx`DELETE FROM stage_changed_keys
                 WHERE target_id = ${site.stagingTargetId}::uuid AND last_seq <= ${mark}::bigint`,
    );
  return { record: row?.reference_check ?? null, everyPage: r.everyPage, checked: r.checked };
}

/** The check of every page, as the chunked whole-site scan records it. */
async function wholeSite(): Promise<unknown> {
  return adapter.withAdminTransaction(ORACLE_SYS, async (tx: TransactionRunner) => {
    const gate = await buildReferenceGate(tx, "staging");
    if (!gate.ok) throw new Error(gate.message);
    return gate.audit;
  });
}

async function records(): Promise<unknown[]> {
  return site.sql(
    (tx) => tx`SELECT page_id::text AS page_id, keys, issues, pending_import, target_face
               FROM stage_reference_pages WHERE target_id = ${site.stagingTargetId}::uuid
               ORDER BY page_id`,
  );
}

/**
 * #1964, #2001 — what the reference key rows say each page reads (its own
 * rows and its group's), which the readers come from. The groups a write
 * chose may differ between two writers; what the rows say may not.
 */
async function keyRows(): Promise<unknown[]> {
  return site.sql(
    (tx) => tx`SELECT page_id::text AS page_id, key::text AS key FROM stage_reference_own_keys
               WHERE target_id = ${site.stagingTargetId}::uuid
               UNION
               SELECT p.page_id::text, g.key::text FROM stage_reference_pages p
               JOIN stage_reference_group_keys g ON g.target_id = p.target_id AND g.hash = p.key_group
               WHERE p.target_id = ${site.stagingTargetId}::uuid
               ORDER BY 1, 2`,
  );
}

/**
 * After `mutate`: the check equals the whole site's, its records equal a
 * rebuild of every page's, and `expectReach` holds of what it checked.
 */
async function mutateAndCheck(
  mutate: () => Promise<unknown>,
  expectReach: (c: Checked) => void,
): Promise<Checked> {
  await check();
  await mutate();
  const checked = await check();
  expect(checked.record).toEqual(await wholeSite());
  expectReach(checked);
  const kept = await records();
  const rebuilt = await check("a rebuild of every page's record");
  expect(rebuilt.everyPage).not.toBeNull();
  expect(await records()).toEqual(kept);
  expect(rebuilt.record).toEqual(checked.record);
  return checked;
}

const pagesOnly = (most: number) => (c: Checked) => {
  expect(c.everyPage).toBeNull();
  expect(c.checked).toBeGreaterThan(0);
  expect(c.checked).toBeLessThanOrEqual(most);
};

/** A proof of the kinds `REFERENCE_PRECISE_KINDS` names it for: its mutation wrote each. */
function proof(name: string, fn: () => Promise<void>): void {
  it(name, async () => {
    const mark = await site.journalMark();
    await fn();
    const proves = Object.entries(REFERENCE_PRECISE_KINDS)
      .filter(([, tests]) => tests?.includes(name))
      .map(([kind]) => kind);
    expect(proves.length).toBeGreaterThan(0);
    expect(await site.kindsSince(mark)).toEqual(expect.arrayContaining(proves));
  }, 300_000);
}

describe("#1926 — the reference check kept per page", () => {
  it("the first check of a target checks every page, as the whole-site scan does", async () => {
    await site.sql(
      (tx) => tx`DELETE FROM stage_reference_state WHERE target_id = ${site.stagingTargetId}::uuid`,
    );
    const first = await check();
    expect(first.everyPage).toContain("no record");
    expect(first.record).toEqual(await wholeSite());
    // The draft target is a finding the check keeps on its linking page.
    expect(JSON.stringify(first.record)).toContain(`${PFX}-draft-target`);
  }, 300_000);

  proof("a page's address: the pages that link to it are checked again", async () => {
    await mutateAndCheck(
      // The draft, the page linking it, and the pages whose literal paths
      // asked the lookup (the rename's redirect moved what it answers).
      () => site.run("pages.update", { pageId: ids.draft, slug: `${PFX}-draft-moved` }),
      pagesOnly(4),
    );
  });

  proof("a page unpublished: the pages that link to it are checked again", async () => {
    const c = await mutateAndCheck(
      // The target, the reader and the two pages of the shared instance.
      () => site.run("pages.update", { pageId: ids.target, status: "draft" }),
      pagesOnly(4),
    );
    expect(JSON.stringify(c.record)).toContain(`${PFX}-target`);
    await site.run("pages.update", { pageId: ids.target, status: "published" });
  });

  proof(
    "a new page at a path some content names: that content's pages are checked again",
    async () => {
      await mutateAndCheck(async () => {
        ids.later = await site.page("later");
      }, pagesOnly(3));
    },
  );

  proof(
    "a page's SEO fields, which no link reads: that page alone is checked again, not the pages that link to it",
    async () => {
      // The reader links the target: before the review of #1926 every edit
      // of a page reached the links to it.
      const c = await mutateAndCheck(
        () =>
          site.run("pages_seo.set_many", {
            items: [{ pageId: ids.target, metaDescription: "Linked, and described anew." }],
          }),
        pagesOnly(1),
      );
      expect(c.checked).toBe(1);
    },
  );

  proof(
    "a shared content instance's values: every page that shows it is checked again, no other",
    async () => {
      const c = await mutateAndCheck(
        () =>
          site.run("content_instances.set_values_many", {
            items: [
              {
                id: ids.sharedInstance,
                values: { heading: "Shared, edited", more: { href: `caelo:page/${ids.draft}` } },
              },
            ],
          }),
        pagesOnly(2),
      );
      expect(c.checked).toBe(2);
      expect(JSON.stringify(c.record)).toContain(`${PFX}-draft`);
    },
  );

  proof("a page's own content: that page is checked again, no other", async () => {
    await mutateAndCheck(
      () => site.body(ids.lonely as string, "Lonely, edited", ids.draft as string),
      pagesOnly(1),
    );
  });

  proof("a module's markup: every page that shows it is checked again", async () => {
    await mutateAndCheck(
      () =>
        site.run("modules.update", {
          moduleId: site.headerModuleId,
          html: `<nav class="menu v3">{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</nav><a href="caelo:page/${ids.draft}">draft</a><ol class="crumbs">{{#crumbs}}<li>{{short_title}}</li>{{/crumbs}}</ol>`,
        }),
      (c) => expect(c.everyPage).toBeNull(),
    );
  });

  proof("the shared menu: every page that shows it is checked again", async () => {
    await mutateAndCheck(
      () =>
        site.run("lists.upsert_many", {
          lists: [
            site.menu([
              ["Start", site.ids.home as string],
              ["Draft", ids.draft as string],
            ]),
          ],
        }),
      (c) => expect(c.everyPage).toBeNull(),
    );
  });

  it("a template's markup, a kind the check does not follow page by page: every page is checked again", async () => {
    await mutateAndCheck(
      () =>
        site.run("templates.update", {
          templateId: site.templateId,
          html: '<!doctype html><html><head><title>T</title></head><body><main><caelo-slot name="content">_</caelo-slot></main></body></html>',
        }),
      (c) => expect(c.everyPage).toContain("does not yet follow page by page"),
    );
  }, 300_000);

  // #1960 — images are followed page by page: the pages whose references
  // name an image (by id, or by the slug it has now) are checked again.
  proof("an upload no page names: no page is checked again", async () => {
    await mutateAndCheck(
      () => site.media("a-new-picture"),
      (c) => expect(c).toMatchObject({ everyPage: null, checked: 0 }),
    );
  });

  proof("an image a page links, deleted: that page is checked again", async () => {
    const picture = await site.media("linked-picture");
    ids.pictureLinker = await site.page("picture-linker");
    await mediaLinkBody(ids.pictureLinker, picture);
    const c = await mutateAndCheck(
      () => site.run("media.delete", { assetId: picture, force: true }, ORACLE_HUMAN),
      pagesOnly(1),
    );
    // The link it holds is broken now, and the check says so.
    expect(JSON.stringify(c.record)).toContain(picture);
  });

  proof("a new rendition of an image a page links: that page is checked again", async () => {
    const picture = await site.media("rendered-picture");
    ids.renditionLinker = await site.page("rendition-linker");
    await mediaLinkBody(ids.renditionLinker, picture);
    await mutateAndCheck(
      () =>
        site.sql(
          (tx) => tx`
            INSERT INTO media_variants
              (asset_id, variant, format, width, height, size_bytes, storage_key,
               content_sha256, gzip_sha256, gzip_size, digest_profile)
            SELECT asset_id, 'webp-600', format, 600, 338, size_bytes, storage_key,
                   content_sha256, gzip_sha256, gzip_size, digest_profile
              FROM media_variants WHERE asset_id = ${picture}::uuid AND variant = 'webp-1200'`,
        ),
      pagesOnly(1),
    );
  });

  it("review of #2002 — the key rows' rebuild is refused while a Stage holds the staging publication, and runs once it has ended", async () => {
    // A Stage writes the rows chunk by chunk under the lease; a rebuild in
    // between would write a page's group from an array it read before.
    const runId = crypto.randomUUID();
    await site.sql(async (tx) => {
      await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
               VALUES (${runId}::uuid, ${site.stagingTargetId}::uuid, ${SYSTEM_ACTOR_ID}::uuid,
                       'running', clock_timestamp())`;
      await tx`INSERT INTO deploy_leases (name) VALUES ('staging-publication') ON CONFLICT DO NOTHING`;
      await tx`UPDATE deploy_leases
               SET holder_run_id = ${runId}::uuid, acquired_at = clock_timestamp(),
                   expires_at = clock_timestamp() + interval '5 minutes'
               WHERE name = 'staging-publication'`;
    });
    try {
      await expect(
        site.run("stage_build.rebuild_read_keys", { targetId: site.stagingTargetId }),
      ).rejects.toThrow(`holds the staging publication (run ${runId})`);
    } finally {
      await site.sql(async (tx) => {
        await tx`UPDATE deploy_leases SET holder_run_id = NULL, expires_at = NULL
                 WHERE name = 'staging-publication'`;
        await tx`UPDATE deploy_runs SET status = 'failed', finished_at = clock_timestamp()
                 WHERE id = ${runId}::uuid`;
      });
    }
    await site.run("stage_build.rebuild_read_keys", { targetId: site.stagingTargetId });
    expect((await site.keyRowsDrift()).references).toEqual([0, 0]);
  }, 120_000);

  it("review of #1972 — negative control: without its image keys, a page whose linked image is deleted is not checked again, and its record misses the broken link", async () => {
    const picture = await site.media("control-picture");
    const linker = await site.page("control-linker");
    await mediaLinkBody(linker, picture);
    await check();
    // The page's image keys taken from its record: arrays and rows alike
    // (#2001: the rows written anew from the arrays, the key may sit in a
    // group), so the rows stay in step with the arrays.
    const [had] = (await site.sql(
      (tx) => tx`SELECT keys FROM stage_reference_pages
                 WHERE target_id = ${site.stagingTargetId}::uuid AND page_id = ${linker}::uuid`,
    )) as { keys: string[] }[];
    expect(had?.keys).toContain(`media:${picture}`);
    await site.sql(
      (tx) => tx`UPDATE stage_reference_pages
                 SET keys = ARRAY(SELECT k FROM unnest(keys) AS k WHERE k NOT LIKE 'media%')
                 WHERE target_id = ${site.stagingTargetId}::uuid AND page_id = ${linker}::uuid`,
    );
    await site.run("stage_build.rebuild_read_keys", { targetId: site.stagingTargetId });
    expect((await site.keyRowsDrift()).references).toEqual([0, 0]);
    await site.run("media.delete", { assetId: picture, force: true }, ORACLE_HUMAN);
    const blind = await check();
    // Nothing else reaches the page: it keeps a record without the finding.
    expect(blind).toMatchObject({ everyPage: null, checked: 0 });
    expect(JSON.stringify(blind.record)).not.toContain(picture);
    expect(JSON.stringify(await wholeSite())).toContain(picture);
    // A rebuild of every page's record restores it.
    const rebuilt = await check("after a negative control");
    expect(rebuilt.record).toEqual(await wholeSite());
  }, 300_000);

  it("a page created where a redirect sends a literal path: the content naming the old path is checked again (review of #1926)", async () => {
    await mutateAndCheck(
      () =>
        site.run("redirects.create", {
          fromPath: `/${PFX}-old`,
          toPath: `/${PFX}-new`,
          statusCode: 301,
        }),
      (c) => expect(c.everyPage).toBeNull(),
    );
    const c = await mutateAndCheck(async () => {
      ids.created = await site.page("new", { status: "draft" });
    }, pagesOnly(2));
    // The old path now lands on the draft: the finding moved with it.
    expect(JSON.stringify(c.record)).toContain(`${PFX}-new`);
  }, 300_000);

  it("a host that becomes the site's own: the content with an absolute URL on it is checked again (review of #1926)", async () => {
    const c = await mutateAndCheck(
      () =>
        site.sql(
          (tx) => tx`INSERT INTO domains (hostname, kind) VALUES (${`${PFX}.example`}, 'public')`,
        ),
      (r) => {
        expect(r.everyPage).toBeNull();
        expect(r.checked).toBeGreaterThan(0);
      },
    );
    // On the site's own host the path names no page.
    expect(JSON.stringify(c.record)).toContain(`${PFX}-nowhere`);
    await site.sql((tx) => tx`DELETE FROM domains WHERE hostname = ${`${PFX}.example`}`);
    await check();
  }, 300_000);

  it("a deleted page restored: the links to it are checked again (review of #1926)", async () => {
    // Its face is back, which reaches the links to it, its path and its
    // group (reference-records-plugins: a language group).
    await site.run("pages.delete", { pageId: ids.target });
    const gone = await check();
    expect(JSON.stringify(gone.record)).toContain(ids.target as string);
    await mutateAndCheck(
      () => site.sql((tx) => tx`UPDATE pages SET deleted_at = NULL WHERE id = ${ids.target}::uuid`),
      (r) => {
        expect(r.everyPage).toBeNull();
        expect(r.checked).toBeGreaterThan(1);
      },
    );
  }, 300_000);

  it("a page that names a page an import still builds is checked at every Stage (review of #1926)", async () => {
    const session = await site.run<{ chatSessionId: string }>("chat.create_session", {
      title: `${PFX} import`,
    });
    const run = (
      (await site.sql(
        (tx) => tx`INSERT INTO import_runs (source_url, proposed_by, status, chat_session_id)
                   VALUES (${`https://${PFX}-source.example`}, ${SYSTEM_ACTOR_ID}::uuid,
                           'ready_for_review', ${session.chatSessionId}::uuid)
                   RETURNING id::text AS id`,
      )) as { id: string }[]
    )[0]?.id as string;
    await site.sql(
      (tx) => tx`INSERT INTO import_pages (run_id, source_url, proposed_slug, proposed_title)
                 VALUES (${run}::uuid, ${`https://${PFX}-source.example/${PFX}-planned`},
                         ${`${PFX}-planned`}, 'Planned')`,
    );
    ids.planned = await site.page("planned-linker");
    await mutateAndCheck(
      () => literalBody(ids.planned as string, `/${PFX}-planned`),
      (r) => expect(r.everyPage).toBeNull(),
    );
    const [row] = (await site.sql(
      (tx) => tx`SELECT pending_import FROM stage_reference_pages
                 WHERE target_id = ${site.stagingTargetId}::uuid AND page_id = ${ids.planned}::uuid`,
    )) as { pending_import: boolean }[];
    expect(row?.pending_import).toBe(true);
    // Nothing changed, the page is checked again all the same.
    const idle = await check();
    expect(idle.checked).toBeGreaterThanOrEqual(1);
    expect(idle.record).toEqual(await wholeSite());
    // The import ends: its link is a broken literal again.
    const ended = await mutateAndCheck(
      () =>
        site.sql((tx) => tx`UPDATE import_runs SET status = 'completed' WHERE id = ${run}::uuid`),
      (r) => expect(r.everyPage).toBeNull(),
    );
    expect(JSON.stringify(ended.record)).toContain(`${PFX}-planned`);
  }, 300_000);

  it("the records the Stages maintained equal a rebuild from source (CLAUDE.md §2, review of #1926)", async () => {
    await check();
    const maintained = await records();
    const maintainedKeys = await keyRows();
    // #1964, #2001 — the key rows the checks maintained hold their arrays.
    expect(maintainedKeys.length).toBeGreaterThan(0);
    expect((await site.keyRowsDrift()).references).toEqual([0, 0]);
    const rebuilt = await site.run<{ checked: number }>("links.rebuild_reference_records", {
      targetId: site.stagingTargetId,
    });
    expect(rebuilt.checked).toBeGreaterThan(0);
    expect(await records()).toEqual(maintained);
    expect(await keyRows()).toEqual(maintainedKeys);
    // The rebuild keeps the records usable: the next check plans from them.
    const next = await check();
    expect(next.everyPage).toBeNull();
  }, 300_000);

  it("#1964, #2001 — records whose writer did not keep the key rows: the next check rebuilds the rows from the arrays", async () => {
    await check();
    // As a check of v0.12.33 leaves them after a rollback: it moves
    // updated_at, not the mark, and keeps no row of these tables (here:
    // every row lost, the pages' groups left named).
    await site.sql(async (tx) => {
      await tx`UPDATE stage_reference_state SET updated_at = clock_timestamp()
               WHERE target_id = ${site.stagingTargetId}::uuid`;
      await tx`DELETE FROM stage_reference_own_keys WHERE target_id = ${site.stagingTargetId}::uuid`;
      await tx`DELETE FROM stage_reference_group_keys WHERE target_id = ${site.stagingTargetId}::uuid`;
      await tx`DELETE FROM stage_reference_key_groups WHERE target_id = ${site.stagingTargetId}::uuid`;
    });
    expect((await site.keyRowsDrift()).references[0]).toBeGreaterThan(0);
    const next = await check();
    expect(next.record).toEqual(await wholeSite());
    expect((await site.keyRowsDrift()).references).toEqual([0, 0]);
    // A check that keeps them is vouched for again: the next one rebuilds nothing.
    const idle = await check();
    expect(idle).toMatchObject({ everyPage: null, checked: 0 });
  }, 300_000);

  it("records of another check, or of a release, check every page (review of #1926)", async () => {
    await check();
    await site.sql(
      (tx) => tx`UPDATE stage_reference_state SET check_fingerprint = 'another check'
                 WHERE target_id = ${site.stagingTargetId}::uuid`,
    );
    const c = await check();
    expect(c.everyPage).toContain("another Caelo release");
    expect(c.record).toEqual(await wholeSite());
    // A stored issue this release cannot read is no record either.
    await site.sql(
      (
        tx,
      ) => tx`UPDATE stage_reference_pages SET issues = '{"issues":[{"key":1}],"places":{}}'::jsonb
                 WHERE target_id = ${site.stagingTargetId}::uuid AND page_id = ${ids.linker}::uuid`,
    );
    const unread = await check();
    expect(unread.everyPage).toContain("not one this release reads");
    expect(unread.record).toEqual(await wholeSite());
  }, 300_000);

  it("a change of nothing checks nothing", async () => {
    await check();
    const idle = await check();
    expect(idle).toMatchObject({ everyPage: null, checked: 0 });
    expect(idle.record).toEqual(await wholeSite());
  }, 300_000);
});

/**
 * #1926 D3 — a chat branch's check (`check_links`, `links.publish_notice`):
 * the records with the pages the branch reaches checked again in its view,
 * or the whole branch in chunks. Each test compares with the whole branch
 * read into one model, as the check read it before.
 */
describe("#1926 — the reference check of a chat branch", () => {
  let ai: ExecutionContext;

  beforeAll(async () => {
    const session = await site.run<{ chatBranchId: string }>("chat.create_session", {
      title: `${PFX} branch`,
    });
    ai = {
      actorId: "00000000-0000-0000-0000-000000000a1a",
      actorKind: "ai",
      requestId: "reference-records-branch",
      chatBranchId: session.chatBranchId,
    };
    // The records of the main line, up to date.
    await check();
  }, 300_000);

  /** The branch read whole into one model: the check before #1926. */
  async function wholeBranch(tx: TransactionRunner): Promise<ReferenceIssue[]> {
    const branchId = ai.chatBranchId as string;
    const pageUrlStyle = await loadPublishPageUrlStyle(tx);
    if (pageUrlStyle === null) throw new Error("no default deploy target");
    const imports = await loadActiveImportTargets(tx, branchId);
    const lookup = await loadLinkTargetLookup(tx, branchId, [], imports);
    const model = await loadReferenceSources(tx, branchId, { pluginScopeBranchId: branchId });
    const pageVariants = hasLinkResolveContributors()
      ? await resolveLinkVariants(
          lookup.targets.pages.map((p) => p.id),
          { chatBranchId: branchId },
        )
      : undefined;
    const index = createSiteLinkIndex({
      pages: lookup.targets.pages,
      media: lookup.targets.media,
      env: "production",
      pageUrlStyle,
      ...(pageVariants ? { pageVariants } : {}),
    });
    return referenceIssuesUnder(
      findReferenceIssues({ model, lookup, targets: lookup.targets, index }),
      "production",
    );
  }

  /** The branch's check now, against the whole branch read at once. */
  async function expectBranchEqualsWhole(): Promise<ReferenceIssue[]> {
    return adapter.withAdminTransaction(ai, async (tx: TransactionRunner) => {
      const now = await checkReferences(tx, {
        branchId: ai.chatBranchId as string,
        env: "production",
      });
      expect(now).toEqual(await wholeBranch(tx));
      // The whole branch in chunks of two pages adds up the same.
      const pageUrlStyle = await loadPublishPageUrlStyle(tx);
      const scope = await loadBranchReferenceScope(tx, ai.chatBranchId as string, {
        env: "production",
        pageUrlStyle: pageUrlStyle as NonNullable<typeof pageUrlStyle>,
        importTargets: await loadActiveImportTargets(tx, ai.chatBranchId as string),
      });
      expect(referenceIssuesUnder(await scanScopeChunked(tx, scope, 2), "production")).toEqual(now);
      return now;
    });
  }

  it("a branch with nothing pending checks as the main line does", async () => {
    await expectBranchEqualsWhole();
  }, 300_000);

  it("main-line changes since the last Stage reach the branch's check, drained or not (review of #1926)", async () => {
    // Not yet drained: only in the change journal.
    await site.run("pages.update", { pageId: ids.draft, slug: `${PFX}-draft-again` });
    await expectBranchEqualsWhole();
    // Drained by the tick, not yet checked by a Stage.
    await site.run("stage_build.drain_changes", { targetId: site.stagingTargetId });
    await site.run("pages.update", { pageId: ids.target, status: "draft" });
    await expectBranchEqualsWhole();
    await site.run("pages.update", { pageId: ids.target, status: "published" });
    await check();
  }, 300_000);

  it("a page a branch unpublishes: the branch's pages that link to it", async () => {
    await site.run("pages.update", { pageId: ids.target, status: "draft" }, ai);
    const issues = await expectBranchEqualsWhole();
    expect(issues.some((i) => i.targetPageId === ids.target)).toBe(true);
  }, 300_000);

  it("a branch's own content on a page links to a draft", async () => {
    await site.run(
      "pages.build_page",
      {
        page: { pageId: ids.lonely },
        modules: [
          {
            blockName: "content",
            displayName: `${PFX} branch body`,
            description: "A text written on the branch.",
            kind: "content",
            html: '<p><a href="{{more.href}}">draft</a></p>',
            fields: [{ name: "more", kind: "link", label: "More" }],
            content: { source: "inline", values: { more: { href: `caelo:page/${ids.draft}` } } },
          },
        ],
      },
      ai,
    );
    const issues = await expectBranchEqualsWhole();
    expect(issues.some((i) => i.pageIds.includes(ids.lonely as string))).toBe(true);
  }, 300_000);

  // Third review of #1926 — a branch compares the faces of its changed
  // pages and its drift only: a move recomposes the paths of the pages
  // below the moved one, which the branch has no change of.
  it("a parent moved on the branch: a literal link to the path the page below it takes resolves (third review of #1926)", async () => {
    const parent = await site.page("moving-parent");
    const child = await site.page("moving-child", { parentPageId: parent });
    const [row] = (await site.sql(
      (tx) => tx`SELECT current_path FROM pages WHERE id = ${child}::uuid`,
    )) as { current_path: string }[];
    if (row === undefined) throw new Error("the child page has no path");
    const moved = row.current_path.replace(`${PFX}-moving-parent`, `${PFX}-moved-away`);
    expect(moved).not.toBe(row.current_path);
    // On the main line the path names no page: the literal link is broken.
    const linker = await site.page("moving-linker");
    await literalBody(linker, moved);
    await check();
    // The literal link's own issue (the site's menu has others on every page).
    const broken = (issues: ReferenceIssue[]) =>
      issues.some(
        (i) =>
          i.problem === "broken-literal" &&
          i.pageIds.includes(linker) &&
          (i.target ?? "").includes(moved),
      );
    expect(broken(await expectBranchEqualsWhole())).toBe(true);
    // The branch moves the parent: the child answers the path now.
    await site.run("pages.update", { pageId: parent, slug: `${PFX}-moved-away` }, ai);
    expect(broken(await expectBranchEqualsWhole())).toBe(false);
  }, 300_000);

  it("links.publish_notice on the branch names what the whole branch names", async () => {
    const r = await site.run<{ notice: unknown }>(
      "links.publish_notice",
      { pageIds: [ids.lonely, ids.reader] },
      ai,
    );
    const whole = await adapter.withAdminTransaction(ai, (tx: TransactionRunner) =>
      wholeBranch(tx),
    );
    const blocking = whole.filter(
      (i) =>
        i.severity === "block" && i.pageIds.some((id) => id === ids.lonely || id === ids.reader),
    );
    // The notice the whole branch gives, its pages named as links.publish_notice names them.
    const named = [
      ...new Set(
        blocking.flatMap((i) => [...(i.targetPageId ? [i.targetPageId] : []), ...i.pageIds]),
      ),
    ];
    const rows = (await site.sql(
      (tx) => tx`SELECT id::text AS id, title, current_path AS path FROM pages
                 WHERE id::text IN (SELECT jsonb_array_elements_text((${JSON.stringify(named)}::text)::jsonb))
                   AND deleted_at IS NULL`,
    )) as { id: string; title: string; path: string }[];
    const expected = buildLinkNotice(
      blocking,
      new Map(rows.map((p) => [p.id, { title: p.title, path: p.path }])),
    );
    expect(r.notice).toEqual(expected);
  }, 300_000);

  it("a branch whose records are gone checks the whole branch in chunks", async () => {
    await site.sql(
      (tx) => tx`DELETE FROM stage_reference_state WHERE target_id = ${site.stagingTargetId}::uuid`,
    );
    await expectBranchEqualsWhole();
    await check();
  }, 300_000);
});
