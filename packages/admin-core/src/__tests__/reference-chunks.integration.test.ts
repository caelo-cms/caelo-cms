// SPDX-License-Identifier: MPL-2.0

/**
 * #1882 — the main line's reference check in chunks of pages finds exactly
 * what one scan of the whole site finds.
 *
 * The site has a finding of every kind a chunk boundary could change: a
 * link to a deleted page, to a draft page, a literal path and a broken
 * one; in page content, nested content, layout chrome (on every page), a
 * page's properties and a draft page (unshipped). A link to a draft page
 * shows only on published pages, so a place can render on a page of one
 * chunk without a finding there; three instances need the chunks to add
 * up their pages: one placed unsynced on two pages, one placed on a draft
 * page and nested on a published one, one nested on a draft page and
 * placed on a published one. Each is top-level, renders on two pages and
 * is fixed on the instance. The whole scan is the reader before #1882
 * (every row in one model); the chunked one runs with one, two, three and
 * four pages per chunk and with the default.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  DatabaseAdapter,
  execute,
  OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { createSiteLinkIndex, type ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { loadLinkTargetLookup } from "../links/canonicalise.js";
import { scanMainReferences } from "../links/reference-chunks.js";
import {
  findReferenceIssues,
  type ReferenceIssue,
  referenceIssuesUnder,
} from "../links/reference-integrity.js";
import { loadReferenceSources } from "../links/reference-sources.js";
import { loadPageRows } from "../lists/pages-view.js";
import { loadPublishPageUrlStyle } from "../ops/content/public-urls.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "ref-chunks",
};
const PFX = `t1882-${Date.now().toString(36)}`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
/** Instances whose place renders on two pages, one of them in another chunk. */
const acrossChunks: Record<"placedTwice" | "placedOnDraft" | "nestedOnDraft", string> = {
  placedTwice: "",
  placedOnDraft: "",
  nestedOnDraft: "",
};
/** A draft page every page's header links to. */
let draftTarget = "";

async function admin<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    return (await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await db.end();
  }
}

async function run<T = unknown>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** The check as it read the site before #1882: every row in one model. */
async function wholeScan(tx: TransactionRunner): Promise<ReferenceIssue[]> {
  const pageUrlStyle = await loadPublishPageUrlStyle(tx);
  if (pageUrlStyle === null) throw new Error("no default deploy target");
  const pageRows = await loadPageRows(tx, null);
  const lookup = await loadLinkTargetLookup(tx, null, [], null, { pageRows });
  const model = await loadReferenceSources(tx, null, { pageRows });
  const index = createSiteLinkIndex({
    pages: lookup.targets.pages,
    media: lookup.targets.media,
    env: "production",
    pageUrlStyle,
  });
  return referenceIssuesUnder(
    findReferenceIssues({ model, lookup, targets: lookup.targets, index }),
    "production",
  );
}

async function chunkedScan(tx: TransactionRunner, chunkPages?: number): Promise<ReferenceIssue[]> {
  const pageUrlStyle = await loadPublishPageUrlStyle(tx);
  if (pageUrlStyle === null) throw new Error("no default deploy target");
  const scan = await scanMainReferences(tx, {
    env: "production",
    pageUrlStyle,
    importTargets: null,
    ...(chunkPages === undefined ? {} : { chunkPages }),
  });
  return referenceIssuesUnder(scan.findings, "production");
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  const layoutId = await admin(async (tx) => {
    const rows = (await tx`
      INSERT INTO layouts (slug, display_name, html, css)
      VALUES (${`${PFX}-layout`}, 'Chunk Layout',
              '<body><caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot></body>', '')
      RETURNING id::text AS id
    `) as { id: string }[];
    const id = rows[0]?.id as string;
    await tx`INSERT INTO layout_blocks (layout_id, name, display_name, position)
             VALUES (${id}::uuid, 'header', 'Header', 0), (${id}::uuid, 'content', 'Content', 1)`;
    return id;
  });
  const templateId = (
    await run<{ templateId: string }>("templates.create", {
      pageType: "home",
      slug: `${PFX}-tpl`,
      displayName: "Chunk Template",
      layoutId,
      html: `<main><caelo-slot name="content">_</caelo-slot></main>`,
    })
  ).templateId;
  await run("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const promo = (
    await run<{ moduleId: string }>("modules.create", {
      slug: `${PFX}-promo`,
      displayName: "Chunk Promo",
      html: `<section><a href="{{cta}}">go</a></section>`,
      fields: [{ name: "cta", kind: "url", label: "CTA" }],
    })
  ).moduleId;
  const cards = (
    await run<{ moduleId: string }>("modules.create", {
      slug: `${PFX}-cards`,
      displayName: "Chunk Cards",
      html: "<div>{{#cards}}_{{/cards}}</div>",
      fields: [{ name: "cards", kind: "module-list", label: "Cards" }],
    })
  ).moduleId;

  await admin(async (tx) => {
    const pageType = (
      (await tx`SELECT id::text AS id FROM page_types
                WHERE slug = 'home' AND deleted_at IS NULL AND chat_branch_id IS NULL`) as {
        id: string;
      }[]
    )[0]?.id as string;
    /** A page, created one statement after the other: the scan's order. */
    const page = async (name: string, status: "draft" | "published"): Promise<string> => {
      const rows = (await tx`
        INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed,
                           current_path, status, first_published_at)
        VALUES (${`${PFX}-${name}`}, ${name}, ${name}, ${templateId}::uuid, ${pageType}::uuid, true,
                ${`/${PFX}-${name}`}, ${status}, ${status === "published" ? new Date() : null})
        RETURNING id::text AS id
      `) as { id: string }[];
      return rows[0]?.id as string;
    };
    const instance = async (moduleId: string, values: unknown): Promise<string> => {
      const rows = (await tx`
        INSERT INTO content_instances (module_id, "values")
        VALUES (${moduleId}::uuid, (${JSON.stringify(values)}::text)::jsonb)
        RETURNING id::text AS id
      `) as { id: string }[];
      return rows[0]?.id as string;
    };
    const place = async (
      pageId: string,
      moduleId: string,
      instanceId: string,
      syncMode: "synced" | "unsynced",
    ) => {
      await tx`INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
               VALUES (${pageId}::uuid, 'content', 0, ${moduleId}::uuid, ${instanceId}::uuid, ${syncMode})`;
    };

    const gone = await page("gone", "published");
    draftTarget = await page("draft-target", "draft");
    const toGone = { cta: `caelo:page/${gone}` };
    const toDraft = { cta: `caelo:page/${draftTarget}` };

    const nestIn = async (pageId: string, child: string) =>
      place(
        pageId,
        cards,
        await instance(cards, { cards: [{ moduleId: promo, contentInstanceId: child }] }),
        "unsynced",
      );
    // Chunk order: each pair below lies apart, the page without the
    // finding first and after.
    acrossChunks.nestedOnDraft = await instance(promo, toDraft);
    await nestIn(await page("p1", "draft"), acrossChunks.nestedOnDraft);
    acrossChunks.placedOnDraft = await instance(promo, toDraft);
    await place(await page("p1b", "draft"), promo, acrossChunks.placedOnDraft, "unsynced");
    acrossChunks.placedTwice = await instance(promo, toDraft);
    await place(await page("p1c", "published"), promo, acrossChunks.placedTwice, "unsynced");
    const shared = await instance(promo, toDraft);
    await place(await page("p2", "published"), promo, shared, "synced");
    await place(await page("p3", "published"), promo, await instance(promo, toGone), "unsynced");
    const card = await instance(promo, toGone);
    await place(
      await page("p4", "published"),
      cards,
      await instance(cards, { cards: [{ moduleId: promo, contentInstanceId: card }] }),
      "unsynced",
    );
    const p5 = await page("p5", "published");
    await place(p5, promo, await instance(promo, toDraft), "unsynced");
    await tx`UPDATE pages SET properties = (${JSON.stringify({ related: `caelo:page/${gone}` })}::text)::jsonb
             WHERE id = ${p5}::uuid`;
    await place(await page("p6", "published"), promo, acrossChunks.nestedOnDraft, "unsynced");
    await nestIn(await page("p6b", "published"), acrossChunks.placedOnDraft);
    await place(await page("p6c", "draft"), promo, acrossChunks.placedTwice, "unsynced");
    // Literal paths (the write path canonicalises them; old rows keep them).
    await place(
      await page("p7", "published"),
      promo,
      await instance(promo, { cta: `/${PFX}-p3` }),
      "unsynced",
    );
    await place(await page("p8", "published"), promo, shared, "synced");
    await place(
      await page("p9", "published"),
      promo,
      await instance(promo, { cta: `/${PFX}-nowhere` }),
      "unsynced",
    );
    await place(await page("unshipped", "draft"), promo, await instance(promo, toGone), "unsynced");
    await tx`UPDATE pages SET deleted_at = now() WHERE id = ${gone}::uuid`;

    // Layout chrome: its default links render on every page.
    await tx`UPDATE layouts SET html = replace(html, '<caelo-slot name="content">',
               ${`<a href="caelo:page/${draftTarget}">d</a><caelo-slot name="content">`})
             WHERE id = ${layoutId}::uuid`;
  });
  const header = await run<{ moduleId: string }>("modules.create", {
    slug: `${PFX}-header`,
    displayName: "Chunk Header",
    html: `<nav>{{#nav_links}}<a href="{{link}}">{{label}}</a>{{/nav_links}}</nav>`,
    fields: [
      {
        name: "nav_links",
        kind: "list",
        listType: "links",
        label: "Nav",
        default: [
          {
            id: "00000000-0000-4000-9000-000000000001",
            node: "link",
            values: { label: "Draft", link: { href: `caelo:page/${draftTarget}` } },
          },
        ],
      },
    ],
  });
  await run("layout_modules.set", { layoutId, blockName: "header", moduleIds: [header.moduleId] });
}, 120_000);

afterAll(async () => {
  // Templates and layouts survive the per-file reset: remove ours.
  await admin(async (tx) => {
    await tx`UPDATE pages SET deleted_at = now() WHERE slug LIKE ${`${PFX}%`}`;
    await tx`UPDATE templates SET deleted_at = now() WHERE slug LIKE ${`${PFX}%`}`;
    await tx`UPDATE layouts SET deleted_at = now() WHERE slug LIKE ${`${PFX}%`}`;
  });
  await adapter.close();
});

describe("#1882 — the reference check in chunks of pages", () => {
  it("finds exactly what one scan of the whole site finds, however the pages are split", async () => {
    const whole = await adapter.withAdminTransaction(SYS, wholeScan);
    const problems = new Set(whole.map((i) => i.problem));
    for (const p of ["missing-target", "unpublished-target", "literal-link", "broken-literal"]) {
      expect(problems.has(p as ReferenceIssue["problem"])).toBe(true);
    }
    const kinds = new Set(whole.map((i) => i.place.kind));
    for (const k of ["content", "module-default", "layout-html", "page"]) {
      expect(kinds.has(k as ReferenceIssue["place"]["kind"])).toBe(true);
    }
    expect(whole.some((i) => !i.shipped)).toBe(true);
    // Top-level, on two pages (the finding on one): fixed on the instance.
    for (const [name, id] of Object.entries(acrossChunks)) {
      const issue = whole.find(
        (i) => i.place.kind === "content" && i.place.contentInstanceId === id,
      );
      expect({ name, place: issue?.place }).toMatchObject({ name, place: { nested: false } });
      expect({ name, pages: issue?.pageIds.length }).toEqual({ name, pages: 1 });
      expect({ name, tool: issue?.fix.tool }).toEqual({
        name,
        tool: "set_content_instance_values_many",
      });
    }

    for (const chunkPages of [1, 2, 3, 4, undefined]) {
      const chunked = await adapter.withAdminTransaction(SYS, (tx) => chunkedScan(tx, chunkPages));
      expect({ chunkPages, issues: chunked }).toEqual({ chunkPages, issues: whole });
    }
  });
});
