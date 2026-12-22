// SPDX-License-Identifier: MPL-2.0

/**
 * Regression: deployed pages lost every nested module. The static
 * generator composed placed modules only; a `module-list` of cards (or a
 * single `module` field) rendered as
 * `<!-- caelo:module-list cards needs recursive renderer (compose path) -->`
 * — an empty pricing grid / card grid / FAQ on the live site, while the
 * editor preview (which recursed) showed everything. The build also
 * passed, because the marker is an HTML comment.
 *
 * Covers, against a real Postgres:
 *   - cards of a module-list and a single nested module render in the
 *     built HTML, with the nested module's CSS in the page bundle;
 *   - an edit to a nested, placement-less instance made in a chat
 *     reaches the build after Stage's merge (chat.merge_to_main);
 *   - a broken nested ref fails the build, naming page, module and field,
 *     before any page file is written;
 *   - #1433: a top-level `link` field's paths render the same in the
 *     preview and the build, and a path stored before the write refusal
 *     existed stops the build instead of shipping `{{…}}`.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAdminOps } from "@caelo-cms/admin-core";
import { localBuildPluginServices } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, isFieldPathMarker } from "@caelo-cms/shared";
import { SQL } from "bun";
import { generateSite, pageOutputPath } from "./generate.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "nested-modules-build-test",
};

const TS = Date.now().toString(36);
const PFX = `nmb-${TS}`;
const TPL_SLUG = `${PFX}-tpl`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let templateId = "";
let baseBefore: string | null = null;
let languageBefore: string | null = null;

async function asSystem<T>(query: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return query(tx);
    });
  } finally {
    await sql.end();
  }
}

async function wipe(): Promise<void> {
  await asSystem(async (tx) => {
    await tx`DELETE FROM chat_entity_locks WHERE chat_session_id IN (SELECT id FROM chat_sessions WHERE title LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM chat_sessions WHERE title LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE display_name LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${TPL_SLUG})`;
    await tx`DELETE FROM templates WHERE slug = ${TPL_SLUG}`;
  });
}

beforeAll(async () => {
  await wipe();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);

  const row = await asSystem(
    (tx) => tx`SELECT site_base_url, site_language FROM site_defaults WHERE id = 1`,
  );
  const settings = row[0] as { site_base_url: string | null; site_language: string | null };
  baseBefore = settings.site_base_url;
  languageBefore = settings.site_language;
  await asSystem(
    (tx) =>
      tx`UPDATE site_defaults SET site_base_url = 'https://nested.example', site_language = 'en' WHERE id = 1`,
  );

  const tpl = await execute(registry, adapter, SYSTEM, "templates.create", {
    pageType: "home",
    slug: TPL_SLUG,
    displayName: `${PFX} TPL`,
    html: `<body><caelo-slot name="content">_</caelo-slot></body>`,
  });
  if (!tpl.ok) throw new Error(`template seed failed: ${JSON.stringify(tpl.error)}`);
  templateId = (tpl.value as { templateId: string }).templateId;
  const blocks = await execute(registry, adapter, SYSTEM, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  if (!blocks.ok) throw new Error(`template blocks seed failed: ${JSON.stringify(blocks.error)}`);
});

afterAll(async () => {
  await wipe();
  await asSystem(
    (tx) =>
      tx`UPDATE site_defaults SET site_base_url = ${baseBefore}, site_language = ${languageBefore} WHERE id = 1`,
  );
  await adapter.close();
});

interface BuiltPage {
  pageId: string;
  /** The two card instances (module-list elements), in order. */
  cards: { moduleId: string; contentInstanceId: string }[];
  /** The single nested module's instance. */
  featured: { moduleId: string; contentInstanceId: string };
}

/**
 * One page: a pricing grid placed in `content` whose `plans` module-list
 * holds two plan cards and whose `featured` module field holds a badge.
 * Only the grid has a placement; cards and badge are nested-only.
 */
async function buildPricingPage(slug: string, tag: string): Promise<BuiltPage> {
  const r = await execute(registry, adapter, SYSTEM, "pages.build_page", {
    page: { slug, title: `${PFX} Pricing`, templateId },
    modules: [
      {
        ref: "plan_a",
        displayName: `${PFX} ${tag} Plan Card`,
        description: "One pricing plan card.",
        kind: "content",
        html: '<article class="plan">{{plan_name}}</article>',
        css: ".plan{border:1px solid}",
        fields: [{ name: "plan_name", kind: "text", label: "Plan name" }],
        content: { source: "inline", values: { plan_name: "Starter" } },
      },
      {
        ref: "plan_b",
        moduleId: { $ref: "plan_a" },
        content: { source: "inline", values: { plan_name: "Business" } },
      },
      {
        ref: "badge",
        displayName: `${PFX} ${tag} Badge`,
        description: "Highlight badge above the plans.",
        kind: "content",
        html: '<p class="badge">{{badge_text}}</p>',
        fields: [{ name: "badge_text", kind: "text", label: "Badge text" }],
        content: { source: "inline", values: { badge_text: "Most popular" } },
      },
      {
        blockName: "content",
        displayName: `${PFX} ${tag} Pricing Grid`,
        description: "Pricing table: a badge plus a grid of plan cards.",
        kind: "content",
        html: '<section class="ps">{{>featured}}<div class="ps__grid">{{#plans}}{{/plans}}</div></section>',
        fields: [
          { name: "featured", kind: "module", label: "Featured badge" },
          { name: "plans", kind: "module-list", label: "Plans" },
        ],
        content: {
          source: "inline",
          values: { featured: { $ref: "badge" }, plans: [{ $ref: "plan_a" }, { $ref: "plan_b" }] },
        },
      },
    ],
  });
  if (!r.ok) throw new Error(`build_page failed: ${JSON.stringify(r.error)}`);
  const v = r.value as {
    pageId: string;
    detached: { ref: string; moduleId: string; contentInstanceId: string }[];
  };
  const byRef = new Map(v.detached.map((d) => [d.ref, d]));
  const pick = (ref: string) => {
    const d = byRef.get(ref);
    if (!d) throw new Error(`detached ${ref} missing`);
    return { moduleId: d.moduleId, contentInstanceId: d.contentInstanceId };
  };
  return { pageId: v.pageId, cards: [pick("plan_a"), pick("plan_b")], featured: pick("badge") };
}

// One repo root for every build in this file: the generator's font cache
// lives under it and the resolver memoises resolved files per process.
const root = mkdtempSync(join(tmpdir(), "caelo-nested-build-"));

/**
 * Build the site (dev target) as run `runId`. Every build renders every
 * page (#1812), so a test that breaks a page on purpose deletes it once it
 * has seen the refusal.
 */
function build(runId: string): { run: Promise<unknown>; buildDir: string } {
  const run = adapter.withAdminTransaction(SYSTEM, (tx) =>
    generateSite({
      publishAt: new Date().toISOString(),
      tx,
      plugins: localBuildPluginServices,
      target: {
        id: "00000000-0000-0000-0000-0000000000a7",
        name: "dev",
        env: "dev",
        outDir: "out",
        baseUrl: "https://nested.example",
        robotsDefault: "noindex",
      },
      runId,
      repoRoot: root,
    }),
  );
  return { run, buildDir: join(root, "out", "builds", runId) };
}

async function pageFile(pageId: string, buildDir: string): Promise<string> {
  const rows = await asSystem(
    (tx) => tx`SELECT current_path FROM pages WHERE id = ${pageId}::uuid`,
  );
  const currentPath = (rows[0] as { current_path: string }).current_path;
  return join(buildDir, pageOutputPath(currentPath));
}

describe("static build renders nested modules", () => {
  let page: BuiltPage;

  beforeAll(async () => {
    page = await buildPricingPage(`${PFX}-pricing`, "ok");
  });

  it("ships the module-list cards and the single nested module, with their CSS", async () => {
    const { run, buildDir } = build(`${PFX}-ok`);
    await run;
    const html = await readFile(await pageFile(page.pageId, buildDir), "utf8");
    // Each nested root carries its own module id (#1027).
    const id = (m: { moduleId: string }) => `data-caelo-module-id="${m.moduleId}"`;
    expect(html).toContain(`<p class="badge" ${id(page.featured)}>Most popular</p>`);
    const [starter, business] = page.cards;
    if (!starter || !business) throw new Error("fixture has two cards");
    expect(html).toContain(
      `<div class="ps__grid"><article class="plan" ${id(starter)}>Starter</article><article class="plan" ${id(business)}>Business</article></div>`,
    );
    expect(html).toContain(".plan{border:1px solid}");
    expect(html).not.toContain("needs recursive renderer");
    expect(html).not.toContain("caelo:missing");
  });

  it("an edit to a placement-less nested instance in a chat reaches the build after Stage's merge", async () => {
    // An isolated (experiment) chat: its edit stays off main until the
    // merge, which is the window the pre-merge build below checks. A
    // shared-draft chat (#620) is staged through the draft instead.
    const chat = await execute(registry, adapter, SYSTEM, "chat.create_session", {
      title: `${PFX} chat`,
      isolation: "experiment",
    });
    if (!chat.ok) throw new Error(`chat seed failed: ${JSON.stringify(chat.error)}`);
    const { chatSessionId, chatBranchId } = chat.value as {
      chatSessionId: string;
      chatBranchId: string;
    };
    const card = page.cards[1];
    if (!card) throw new Error("card seed missing");
    const edit = await execute(
      registry,
      adapter,
      { ...SYSTEM, chatBranchId, requestId: "nested-modules-build-chat-edit" },
      "content_instances.set_values",
      { id: card.contentInstanceId, values: { plan_name: "Enterprise" } },
    );
    expect(edit.ok).toBe(true);
    // Nested-only: no placement of its own, but listed by the grid — not
    // an orphan (the AI used to be told "Orphan — no placements affected").
    expect(edit.value as { placementCount: number; nestedParentCount: number }).toMatchObject({
      placementCount: 0,
      nestedParentCount: 1,
    });

    // Branched: main (and so the build) is unchanged until the merge.
    const before = build(`${PFX}-pre-merge`);
    await before.run;
    expect(await readFile(await pageFile(page.pageId, before.buildDir), "utf8")).toContain(
      "Business",
    );

    const merged = await execute(registry, adapter, SYSTEM, "chat.merge_to_main", {
      chatSessionId,
    });
    expect(merged.ok).toBe(true);

    const after = build(`${PFX}-post-merge`);
    await after.run;
    const html = await readFile(await pageFile(page.pageId, after.buildDir), "utf8");
    expect(html).toContain(
      `<article class="plan" data-caelo-module-id="${card.moduleId}">Enterprise</article>`,
    );
    expect(html).not.toContain("Business");
  });

  it("an optional single module field left unset or null builds as an empty slot (#1041)", async () => {
    const slug = `${PFX}-empty-slot`;
    const r = await execute(registry, adapter, SYSTEM, "pages.build_page", {
      page: { slug, title: `${PFX} Empty slot`, templateId },
      modules: [
        {
          blockName: "content",
          displayName: `${PFX} empty Card Grid`,
          description: "Card grid with an optional status block after it.",
          kind: "content",
          html: '<section class="cg"><h2>{{title}}</h2>{{>after}}</section>',
          fields: [
            { name: "title", kind: "text", label: "Title" },
            { name: "after", kind: "module", label: "Optional block after the grid" },
          ],
          content: { source: "inline", values: { title: "Cards" } },
        },
      ],
    });
    if (!r.ok) throw new Error(`build_page failed: ${JSON.stringify(r.error)}`);
    const pageId = (r.value as { pageId: string }).pageId;

    const unset = build(`${PFX}-empty-unset`);
    await unset.run;
    const html = await readFile(await pageFile(pageId, unset.buildDir), "utf8");
    expect(html).toContain("<h2>Cards</h2></section>");
    expect(html).not.toContain("caelo:missing");

    // Explicit null — the value the AI writes to say "leave it empty".
    const ci = (
      (await asSystem(
        (tx) =>
          tx`SELECT pm.content_instance_id AS id FROM page_modules pm WHERE pm.page_id = ${pageId}::uuid LIMIT 1`,
      )) as { id: string }[]
    )[0]?.id;
    if (!ci) throw new Error("placement instance missing");
    const set = await execute(registry, adapter, SYSTEM, "content_instances.set_values", {
      id: ci,
      values: { title: "Cards", after: null },
    });
    expect(set.ok).toBe(true);
    const nulled = build(`${PFX}-empty-null`);
    await nulled.run;
    expect(await readFile(await pageFile(pageId, nulled.buildDir), "utf8")).not.toContain(
      "caelo:missing",
    );
  });

  it("fails the build, naming page, module and field, when a nested ref is broken", async () => {
    const broken = await buildPricingPage(`${PFX}-broken`, "broken");
    const gone = broken.cards[1];
    if (!gone) throw new Error("card seed missing");
    // The referenced card's instance disappears behind the list's back.
    await asSystem(
      (tx) =>
        tx`UPDATE content_instances SET deleted_at = now() WHERE id = ${gone.contentInstanceId}::uuid`,
    );
    const gridSlug = (
      (await asSystem(
        (tx) =>
          tx`SELECT slug FROM modules WHERE display_name = ${`${PFX} broken Pricing Grid`} LIMIT 1`,
      )) as { slug: string }[]
    )[0]?.slug;

    const { run, buildDir } = build(`${PFX}-broken`);
    await expect(run).rejects.toThrow(`page "${PFX}-broken"`);
    await expect(build(`${PFX}-broken-2`).run).rejects.toThrow(
      `module "${gridSlug}" (block content) field "plans[1]": content-instance-missing:${gone.contentInstanceId}`,
    );
    expect(existsSync(await pageFile(broken.pageId, buildDir))).toBe(false);
    await asSystem(
      (tx) => tx`UPDATE pages SET deleted_at = now() WHERE id = ${broken.pageId}::uuid`,
    );
  });
});

describe("#1433 a top-level link field in preview and build", () => {
  async function ctaPage(
    slug: string,
    html: string,
    href: string,
  ): Promise<{ pageId: string; moduleId: string }> {
    const r = await execute(registry, adapter, SYSTEM, "pages.build_page", {
      page: { slug, title: `${PFX} ${slug}`, templateId },
      modules: [
        {
          blockName: "content",
          displayName: `${PFX} ${slug} Hero`,
          description: "Hero with one call to action.",
          kind: "hero",
          html,
          fields: [{ name: "primary_cta", kind: "link", label: "Primary CTA" }],
          content: { source: "inline", values: { primary_cta: { href } } },
        },
      ],
    });
    if (!r.ok) throw new Error(`build_page failed: ${JSON.stringify(r.error)}`);
    const rows = await asSystem(
      (tx) => tx`SELECT id::text AS id FROM modules WHERE display_name = ${`${PFX} ${slug} Hero`}`,
    );
    const moduleId = (rows as { id: string }[])[0]?.id;
    if (!moduleId) throw new Error("placed module missing");
    return { pageId: (r.value as { pageId: string }).pageId, moduleId };
  }

  const HTML = '<div><a class="cta" href="{{primary_cta.href}}">{{primary_cta}}</a></div>';
  const EXTERNAL = "https://example.com/pricing";

  it("renders the same anchor in the preview and in the built file", async () => {
    const { pageId } = await ctaPage(`${PFX}-cta`, HTML, EXTERNAL);
    const expected = `<a class="cta" href="${EXTERNAL}">${EXTERNAL}</a>`;

    const preview = await execute(registry, adapter, SYSTEM, "pages.render_preview", { pageId });
    if (!preview.ok) throw new Error(JSON.stringify(preview.error));
    const rendered = preview.value as { html: string; missingSlots: string[] };
    expect(rendered.html).toContain(expected);
    expect(rendered.missingSlots.filter(isFieldPathMarker)).toEqual([]);

    const { run, buildDir } = build(`${PFX}-cta`);
    await run;
    expect(await readFile(await pageFile(pageId, buildDir), "utf8")).toContain(expected);
  });

  it("reads an internal link's page title in both", async () => {
    const target = `/${PFX}-pricing`;
    const { pageId } = await ctaPage(
      `${PFX}-cta-title`,
      "<div><b>{{primary_cta.title}}</b></div>",
      target,
    );
    const expected = `<b>${PFX} Pricing</b>`;
    const preview = await execute(registry, adapter, SYSTEM, "pages.render_preview", { pageId });
    if (!preview.ok) throw new Error(JSON.stringify(preview.error));
    const body = (preview.value as { html: string }).html;
    expect(body).toContain(expected);
    const { run, buildDir } = build(`${PFX}-cta-title`);
    await run;
    expect(await readFile(await pageFile(pageId, buildDir), "utf8")).toContain(expected);
  });

  it("a stored path no value answers shows in the preview and stops the build", async () => {
    const { pageId, moduleId } = await ctaPage(`${PFX}-cta-bad`, HTML, EXTERNAL);
    // The write tools refuse this now; a module stored before that has it.
    await asSystem(
      (tx) =>
        tx`UPDATE modules SET html = '<a href="{{primary_cta.label}}">x</a>' WHERE id = ${moduleId}::uuid`,
    );
    const preview = await execute(registry, adapter, SYSTEM, "pages.render_preview", { pageId });
    if (!preview.ok) throw new Error(JSON.stringify(preview.error));
    expect((preview.value as { missingSlots: string[] }).missingSlots).toContain(
      "field-path-unknown:primary_cta.label",
    );

    const { run, buildDir } = build(`${PFX}-cta-bad`);
    await expect(run).rejects.toThrow("field-path-unknown:primary_cta.label");
    expect(existsSync(await pageFile(pageId, buildDir))).toBe(false);
  });
});
