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
import { ORACLE_SYS, OracleSite } from "./fixtures/incremental-oracle.js";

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
    (tx) => tx`SELECT page_id::text AS page_id, keys, issues, pending_import
               FROM stage_reference_pages WHERE target_id = ${site.stagingTargetId}::uuid
               ORDER BY page_id`,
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
      () => site.run("pages.update", { pageId: ids.draft, slug: `${PFX}-draft-moved` }),
      pagesOnly(3),
    );
  });

  proof("a page unpublished: the pages that link to it are checked again", async () => {
    const c = await mutateAndCheck(
      () => site.run("pages.update", { pageId: ids.target, status: "draft" }),
      pagesOnly(3),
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

  proof("a page's meta description: that page is checked again, no other", async () => {
    await mutateAndCheck(
      () =>
        site.run("pages_seo.set_many", {
          items: [{ pageId: ids.lonely, metaDescription: "Nobody links here." }],
        }),
      pagesOnly(1),
    );
  });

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

  it("a media file, a kind the check does not follow page by page: every page is checked again", async () => {
    await mutateAndCheck(
      () => site.media("a-new-picture"),
      (c) => expect(c.everyPage).toContain("does not yet follow page by page"),
    );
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
