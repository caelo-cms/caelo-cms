// SPDX-License-Identifier: MPL-2.0

/**
 * Content instances and placements as a chat on the shared draft sees them.
 *
 *   - #1045 — `page_module_content.set` resolves (block, position) through
 *     the chat's branch-overlaid layout: after the chat reshaped the page
 *     (inserted a module, forked a synced placement, removed + rebuilt),
 *     the write hits the chat's placement, never main's row at the same
 *     position. `list_for_page` and `content_instances.list({ pageId })`
 *     read the same view.
 *   - #1067 — `content_instances.get` / `.list` / `.set_values` report
 *     placements as the branch sees them, and count nested parents (a
 *     child shown inside a parent's module-list is not an orphan);
 *     `content_instances.delete` refuses a child that still has a parent.
 *   - #1042 — nested-ref validation reads the owning module's fields as
 *     the chat edited them.
 *   - #1062 — `content_instances.list_module_peers` returns only the
 *     instances of the modules a write touched that hold a written value
 *     (#1269: an index lookup, not the module's instances).
 *
 * Integration tier against a throwaway Postgres (never the dev DB).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { getContentInstanceTool } from "../ai/tools/get-content-instance.js";
import { listContentInstancesTool } from "../ai/tools/list-content-instances.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const TS = Date.now().toString(36);
const HUMAN = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = { actorId: HUMAN, actorKind: "system", requestId: "cibv-sys" };

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let templateId = "";
let cardId = "";
let heroId = "";

async function run(ctx: ExecutionContext, name: string, input: unknown) {
  return execute(registry, adapter, ctx, name, input);
}

async function op<T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> {
  const r = await run(ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** A new chat on the site's shared draft, as the AI acting in it. */
async function draftChat(title: string): Promise<ExecutionContext> {
  const v = await op<{ chatSessionId: string; chatBranchId: string; branchKind: string }>(
    SYS,
    "chat.create_session",
    { title: `cibv-${title}-${TS}` },
  );
  expect(v.branchKind).toBe("draft");
  return {
    actorId: HUMAN,
    actorKind: "ai",
    requestId: `cibv-${title}`,
    chatBranchId: v.chatBranchId,
    chatTaskId: v.chatSessionId,
  };
}

async function createModule(
  slug: string,
  html: string,
  fields: Record<string, unknown>[],
): Promise<string> {
  return (
    await op<{ moduleId: string }>(SYS, "modules.create", {
      slug: `cibv-${slug}-${TS}`,
      displayName: `CIBV ${slug}`,
      html,
      fields,
    })
  ).moduleId;
}

/** A live page whose content block holds `moduleIds`, each filled with `titles[i]`. */
async function livePage(slug: string, titles: string[]): Promise<string> {
  const { pageId } = await op<{ pageId: string }>(SYS, "pages.create", {
    slug: `cibv-${slug}-${TS}`,
    shortTitle: slug,
    title: slug,
    templateId,
  });
  await op(SYS, "pages.set_modules", {
    pageId,
    blocks: [{ blockName: "content", moduleIds: titles.map(() => cardId) }],
  });
  for (let i = 0; i < titles.length; i += 1) {
    await op(SYS, "page_module_content.set", {
      pageId,
      blockName: "content",
      position: i,
      contentValues: { title: titles[i] },
    });
  }
  return pageId;
}

type Placement = { blockName: string; position: number; moduleSlug: string; values: unknown };

/** A placement of either read without `exclusive`, which only the one-page read answers. */
function comparable(placements: readonly unknown[]): unknown {
  return JSON.parse(
    JSON.stringify(placements, (key, value) => (key === "exclusive" ? undefined : value)),
  );
}

/**
 * A page's placements as `list_for_page` answers them. Every read of this
 * file is also made through the many-pages read (#1843), which must answer
 * the same placements: on main, on a chat's branch, after a layout change.
 */
async function listForPage(ctx: ExecutionContext, pageId: string): Promise<Placement[]> {
  const one = (
    await op<{ placements: Placement[] }>(ctx, "page_module_content.list_for_page", { pageId })
  ).placements;
  const many = await op<{ pages: { pageId: string; placements: unknown[] }[] }>(
    { ...ctx, actorKind: "system" },
    "page_module_content.list_for_pages",
    { pageIds: [pageId] },
  );
  expect(many.pages.map((p) => p.pageId)).toEqual([pageId]);
  expect(comparable(many.pages[0]?.placements ?? [])).toEqual(
    comparable(
      (
        await op<{ placements: Placement[] }>(
          { ...ctx, actorKind: "system" },
          "page_module_content.list_for_page",
          { pageId },
        )
      ).placements,
    ),
  );
  return one;
}

type Got = {
  instance: { values: Record<string, unknown>; placementCount: number; nestedParentCount: number };
  placements: { pageId: string; position: number; syncMode: string }[];
  nestedParents: string[];
};

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  templateId = (
    await op<{ templateId: string }>(SYS, "templates.create", {
      pageType: "home",
      slug: `cibv-tpl-${TS}`,
      displayName: "CIBV tpl",
      html: `<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content"></caelo-slot></body></html>`,
      css: "",
    })
  ).templateId;
  await op(SYS, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  cardId = await createModule("card", "<p>{{title}}</p>", [
    { name: "title", kind: "text", label: "Title" },
  ]);
  heroId = await createModule("hero", "<h1>{{headline}}</h1>", [
    { name: "headline", kind: "text", label: "Headline" },
  ]);
});

afterAll(async () => {
  await adapter.close();
});

describe("#1045 — placement writes resolve through the chat's layout", () => {
  it("a module inserted on the draft takes the write at its position; main's row there is untouched", async () => {
    const pageId = await livePage("insert", ["A0", "A1", "A2"]);
    const chat = await draftChat("insert");
    // The chat inserts a hero at position 1: [card, hero, card, card].
    await op(chat, "pages.set_modules", {
      pageId,
      blocks: [{ blockName: "content", moduleIds: [cardId, heroId, cardId, cardId] }],
    });
    await op(chat, "page_module_content.set", {
      pageId,
      blockName: "content",
      position: 1,
      contentValues: { headline: "Inserted" },
    });

    const inChat = await listForPage(chat, pageId);
    expect(inChat.map((p) => p.values)).toEqual([
      { title: "A0" },
      { headline: "Inserted" },
      { title: "A1" },
      { title: "A2" },
    ]);
    expect(inChat[1]?.moduleSlug).toBe(`cibv-hero-${TS}`);
    // Main still shows its three cards with their own values.
    expect((await listForPage(SYS, pageId)).map((p) => p.values)).toEqual([
      { title: "A0" },
      { title: "A1" },
      { title: "A2" },
    ]);

    // list_content_instances({ pageId }) lists the chat's placements.
    const listed = await op<{ instances: { moduleId: string }[] }>(chat, "content_instances.list", {
      pageId,
    });
    expect(listed.instances.filter((i) => i.moduleId === heroId)).toHaveLength(1);
    const listedMain = await op<{ instances: { moduleId: string }[] }>(
      SYS,
      "content_instances.list",
      { pageId },
    );
    expect(listedMain.instances.filter((i) => i.moduleId === heroId)).toHaveLength(0);
  });

  it("a placement forked on the draft can be set right away (main's placement is still synced)", async () => {
    const shared = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: cardId,
      slug: `cibv-shared-${TS}`,
      displayName: "Shared card",
      purpose: "test",
      values: { title: "Shared" },
    });
    const pageId = await livePage("fork", ["F0"]);
    await op(SYS, "placement.set_content", {
      pageId,
      blockName: "content",
      position: 0,
      contentInstanceId: shared.contentInstanceId,
      syncMode: "synced",
    });
    const chat = await draftChat("fork");
    const forked = await op<{ contentInstanceId: string }>(chat, "placement.fork_content", {
      pageId,
      blockName: "content",
      position: 0,
    });
    await op(chat, "page_module_content.set", {
      pageId,
      blockName: "content",
      position: 0,
      contentValues: { title: "Local edit" },
    });
    expect((await listForPage(chat, pageId))[0]?.values).toEqual({ title: "Local edit" });
    const sharedInChat = await op<Got>(chat, "content_instances.get", {
      id: shared.contentInstanceId,
    });
    expect(sharedInChat.instance.values).toEqual({ title: "Shared" });
    // #1067 — the fork rebinds only the chat's layout: in the chat the
    // shared row has no placement any more, on main it still has one.
    expect(sharedInChat.placements).toHaveLength(0);
    expect(sharedInChat.instance.placementCount).toBe(0);
    const sharedOnMain = await op<Got>(SYS, "content_instances.get", {
      id: shared.contentInstanceId,
    });
    expect(sharedOnMain.placements).toHaveLength(1);
    expect(forked.contentInstanceId).not.toBe(shared.contentInstanceId);
  });

  it("after remove + build_page on the draft, the write hits the rebuilt instance", async () => {
    const pageId = await livePage("rebuild", ["Old"]);
    const oldInstance = (
      await op<{ instances: { id: string }[] }>(SYS, "content_instances.list", { pageId })
    ).instances[0]?.id as string;
    const chat = await draftChat("rebuild");
    await op(chat, "pages.set_modules", {
      pageId,
      blocks: [{ blockName: "content", moduleIds: [] }],
    });
    await op(chat, "pages.build_page", {
      page: { pageId },
      modules: [
        {
          blockName: "content",
          moduleId: cardId,
          content: { source: "inline", values: { title: "Built" } },
        },
      ],
    });
    await op(chat, "page_module_content.set", {
      pageId,
      blockName: "content",
      position: 0,
      contentValues: { title: "Edited" },
    });
    expect((await listForPage(chat, pageId)).map((p) => p.values)).toEqual([{ title: "Edited" }]);
    const old = await op<Got>(chat, "content_instances.get", { id: oldInstance });
    expect(old.instance.values).toEqual({ title: "Old" });
    expect(old.placements).toHaveLength(0);
  });
});

describe("#1843 — the content of many pages in one read", () => {
  it("answers each page what the one-page reads answer, on main and on a chat's branch, with nested content and SEO texts", async () => {
    const first = await livePage("many-a", ["One", "Two"]);
    const second = await livePage("many-b", ["Three"]);
    const empty = (
      await op<{ pageId: string }>(SYS, "pages.create", {
        slug: `cibv-many-c-${TS}`,
        shortTitle: "Empty",
        title: "Empty",
        templateId,
      })
    ).pageId;
    // A card nested in the second page's first placement.
    const child = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: cardId,
      displayName: "Nested card",
      purpose: "test",
      values: { title: "Nested card" },
    });
    const holder = await createModule(
      "many-holder",
      "<section><h2>{{title}}</h2>{{#cards}}{{>.}}{{/cards}}</section>",
      [
        { name: "title", kind: "text", label: "Title" },
        { name: "cards", kind: "module-list", label: "Cards" },
      ],
    );
    await op(SYS, "pages.set_modules", {
      pageId: second,
      blocks: [{ blockName: "content", moduleIds: [holder] }],
    });
    await op(SYS, "page_module_content.set", {
      pageId: second,
      blockName: "content",
      position: 0,
      contentValues: {
        title: "Holder",
        cards: [{ moduleId: cardId, contentInstanceId: child.contentInstanceId }],
      },
    });
    await op(SYS, "pages_seo.set_many", {
      items: [{ pageId: first, metaDescription: "About one and two.", ogTitle: "One and two" }],
    });
    // A chat changes the first page's copy and its SEO title.
    const chat = await draftChat("many");
    await op(chat, "page_module_content.set", {
      pageId: first,
      blockName: "content",
      position: 1,
      contentValues: { title: "Two, edited" },
    });
    await op(chat, "pages_seo.set_many", {
      items: [{ pageId: first, seoTitle: "A title of its own" }],
    });

    for (const ctx of [SYS, { ...chat, actorKind: "system" as const }]) {
      const many = await op<{
        pages: {
          pageId: string;
          seo: Record<string, string>;
          placements: { values: unknown; nested: { values: unknown }[] }[];
        }[];
      }>(ctx, "page_module_content.list_for_pages", { pageIds: [second, first, empty] });
      // In the order asked.
      expect(many.pages.map((p) => p.pageId)).toEqual([second, first, empty]);
      for (const page of many.pages) {
        const one = await op<{ placements: unknown[] }>(ctx, "page_module_content.list_for_page", {
          pageId: page.pageId,
        });
        expect(comparable(page.placements)).toEqual(comparable(one.placements));
        // The input takes a uuid in any case; the page reads the same
        // (Codex on #1845: the keyed loader answered an upper-case id empty).
        const upper = await op<{ placements: unknown[] }>(
          ctx,
          "page_module_content.list_for_page",
          { pageId: page.pageId.toUpperCase() },
        );
        expect(comparable(upper.placements)).toEqual(comparable(one.placements));
        const seo = await op<{ seo: Record<string, string> | null }>(ctx, "pages_seo.get", {
          pageId: page.pageId,
        });
        expect(page.seo).toEqual({
          metaDescription: seo.seo?.metaDescription ?? "",
          seoTitle: seo.seo?.seoTitle ?? "",
          ogTitle: seo.seo?.ogTitle ?? "",
          ogDescription: seo.seo?.ogDescription ?? "",
        });
      }
      const [b, a, c] = many.pages;
      expect(b?.placements[0]?.nested.map((n) => n.values)).toEqual([{ title: "Nested card" }]);
      expect(c?.placements).toEqual([]);
      const inChat = ctx !== SYS;
      expect(a?.placements.map((p) => p.values)).toEqual([
        { title: "One" },
        { title: inChat ? "Two, edited" : "Two" },
      ]);
      expect(a?.seo).toEqual({
        metaDescription: "About one and two.",
        seoTitle: inChat ? "A title of its own" : "",
        ogTitle: "One and two",
        ogDescription: "",
      });
    }
  });

  it("is the plugin's and the system's read, and takes at most 200 pages", async () => {
    const pageId = await livePage("many-scope", ["One"]);
    const asAi = await run({ ...SYS, actorKind: "ai" }, "page_module_content.list_for_pages", {
      pageIds: [pageId],
    });
    expect(asAi.ok).toBe(false);
    const tooMany = await run(SYS, "page_module_content.list_for_pages", {
      pageIds: Array.from({ length: 201 }, () => crypto.randomUUID()),
    });
    expect(tooMany.ok).toBe(false);
    // An id that names no page answers nothing for it.
    const unknown = crypto.randomUUID();
    const none = await op<{ pages: { pageId: string; placements: unknown[] }[] }>(
      SYS,
      "page_module_content.list_for_pages",
      { pageIds: [unknown] },
    );
    expect(none.pages).toEqual([
      {
        pageId: unknown,
        seo: { metaDescription: "", seoTitle: "", ogTitle: "", ogDescription: "" },
        placements: [],
      },
    ]);
  });
});

describe("#1067 — placements and nested parents as the caller sees them", () => {
  it("a placement bound on the draft shows in get / list / set_values there, not on main", async () => {
    const shared = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: cardId,
      slug: `cibv-bound-${TS}`,
      displayName: "Bound on draft",
      purpose: "test",
      values: { title: "Bound" },
    });
    const pageId = await livePage("bind", ["B0"]);
    const chat = await draftChat("bind");
    await op(chat, "placement.set_content", {
      pageId,
      blockName: "content",
      position: 0,
      contentInstanceId: shared.contentInstanceId,
      syncMode: "synced",
    });
    const got = await op<Got>(chat, "content_instances.get", { id: shared.contentInstanceId });
    expect(got.placements).toEqual([
      expect.objectContaining({ pageId, position: 0, syncMode: "synced" }),
    ]);
    expect(got.instance.placementCount).toBe(1);
    const listed = await op<{ instances: { id: string; placementCount: number }[] }>(
      chat,
      "content_instances.list",
      { usage: true },
    );
    expect(listed.instances.find((i) => i.id === shared.contentInstanceId)?.placementCount).toBe(1);
    const written = await op<{ placementCount: number }>(chat, "content_instances.set_values", {
      id: shared.contentInstanceId,
      values: { title: "Bound v2" },
    });
    expect(written.placementCount).toBe(1);
    const onMain = await op<Got>(SYS, "content_instances.get", { id: shared.contentInstanceId });
    expect(onMain.placements).toHaveLength(0);
    // ...and the delete refuses in the chat, where the placement exists.
    const del = await run(chat, "content_instances.delete", { id: shared.contentInstanceId });
    expect(del.ok).toBe(false);
  });

  it("a child shown in a parent's module-list is not an orphan; delete refuses until it is removed", async () => {
    const listModule = await createModule("list", "<ul>{{#items}}{{>.}}{{/items}}</ul>", [
      { name: "items", kind: "module-list", label: "Items" },
    ]);
    const child = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: cardId,
      displayName: "Nested child",
      purpose: "test",
      values: { title: "Child" },
    });
    const parent = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: listModule,
      displayName: "Parent list",
      purpose: "test",
      values: { items: [{ moduleId: cardId, contentInstanceId: child.contentInstanceId }] },
    });

    const got = await op<Got>(SYS, "content_instances.get", { id: child.contentInstanceId });
    expect(got.placements).toHaveLength(0);
    expect(got.nestedParents).toEqual([parent.contentInstanceId]);
    expect(got.instance.nestedParentCount).toBe(1);
    const listed = await op<{ instances: { id: string; nestedParentCount: number }[] }>(
      SYS,
      "content_instances.list",
      { moduleId: cardId, usage: true },
    );
    expect(listed.instances.find((i) => i.id === child.contentInstanceId)?.nestedParentCount).toBe(
      1,
    );

    // The AI tool never calls it an orphan.
    const tool = await getContentInstanceTool.handler(SYS, { id: child.contentInstanceId }, {
      registry,
      adapter,
    } as unknown as Parameters<typeof getContentInstanceTool.handler>[2]);
    expect(tool.content).not.toContain("safe to delete");
    expect(tool.content).toContain(parent.contentInstanceId);

    const refused = await run(SYS, "content_instances.delete", { id: child.contentInstanceId });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    const message = "message" in refused.error ? refused.error.message : "";
    expect(message).toContain(parent.contentInstanceId);
    expect(message).toContain("set_content_instance_values_many");

    // In a chat, removing the child from the parent's list frees it there.
    const chat = await draftChat("nested");
    await op(chat, "content_instances.set_values", {
      id: parent.contentInstanceId,
      values: { items: [] },
    });
    const inChat = await op<Got>(chat, "content_instances.get", { id: child.contentInstanceId });
    expect(inChat.nestedParents).toEqual([]);
    expect((await run(chat, "content_instances.delete", { id: child.contentInstanceId })).ok).toBe(
      true,
    );
    // Main still has the parent showing the child.
    expect(
      (await op<Got>(SYS, "content_instances.get", { id: child.contentInstanceId })).nestedParents,
    ).toEqual([parent.contentInstanceId]);
  });
});

describe("#1042 — nested-ref validation reads the chat's module schema", () => {
  it("a field the chat turned from module into module-list accepts a list", async () => {
    const holder = await createModule("holder", "<div>{{>cta}}</div>", [
      { name: "cta", kind: "module", label: "CTA" },
    ]);
    const card = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: cardId,
      displayName: "CTA card",
      purpose: "test",
      values: { title: "CTA" },
    });
    const instance = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: holder,
      displayName: "Holder",
      purpose: "test",
      values: { cta: { moduleId: cardId, contentInstanceId: card.contentInstanceId } },
    });
    const chat = await draftChat("schema");
    await op(chat, "modules.update", {
      moduleId: holder,
      html: "<div>{{#cta}}{{>.}}{{/cta}}</div>",
      fields: [{ name: "cta", kind: "module-list", label: "CTAs" }],
    });
    await op(chat, "content_instances.set_values", {
      id: instance.contentInstanceId,
      values: { cta: [] },
    });
    const got = await op<Got>(chat, "content_instances.get", { id: instance.contentInstanceId });
    expect(got.instance.values).toEqual({ cta: [] });
    // Main's schema still says `module`: the same write without the chat fails there.
    expect(
      (
        await run(SYS, "content_instances.set_values", {
          id: instance.contentInstanceId,
          values: { cta: [] },
        })
      ).ok,
    ).toBe(false);
  });
});

describe("#1062 — list_module_peers reads only the touched modules' instances holding a written value", () => {
  it("matches the written values, in the caller's view; other modules and other values are absent", async () => {
    const same = `A repeated card title for the peer hint ${TS}`;
    const pageId = await livePage("peers", [same, same, `A different card title ${TS}`]);
    const other = await livePage("peers-2", [same]);
    // The same prose with surrounding white space is the same copy (the guard trims).
    await livePage("peers-ws", [`\n  ${same} \t`]);
    type Peers = { instances: { id: string; moduleId: string; values: { title?: string } }[] };
    const matches = [{ field: "title", value: same }];
    const onMain = await op<Peers>(SYS, "content_instances.list_module_peers", {
      moduleIds: [cardId],
      matches,
    });
    expect(onMain.instances).toHaveLength(4);
    expect(
      onMain.instances.every((i) => i.moduleId === cardId && i.values.title?.trim() === same),
    ).toBe(true);
    // Another module holds none of them.
    const hero = await op<Peers>(SYS, "content_instances.list_module_peers", {
      moduleIds: [heroId],
      matches,
    });
    expect(hero.instances).toEqual([]);

    // In a chat: the third card gets the same title, the copy on the other
    // page another one. The chat's view decides; main is unchanged.
    const chat = await draftChat("peers");
    await op(chat, "page_module_content.set", {
      pageId,
      blockName: "content",
      position: 2,
      contentValues: { title: same },
    });
    await op(chat, "page_module_content.set", {
      pageId: other,
      blockName: "content",
      position: 0,
      contentValues: { title: `Changed in the chat ${TS}` },
    });
    const inChat = await op<Peers>(chat, "content_instances.list_module_peers", {
      placements: [{ pageId, blockName: "content", position: 0 }],
      matches,
    });
    expect(inChat.instances).toHaveLength(4);
    expect(inChat.instances.every((i) => i.values.title?.trim() === same)).toBe(true);
    const mainAgain = await op<Peers>(SYS, "content_instances.list_module_peers", {
      moduleIds: [cardId],
      matches,
    });
    expect(mainAgain.instances.map((i) => i.id).sort()).toEqual(
      onMain.instances.map((i) => i.id).sort(),
    );

    // Without a value to match there is nothing to read: refused.
    const none = await run(SYS, "content_instances.list_module_peers", { moduleIds: [cardId] });
    expect(none.ok).toBe(false);
  });

  it("the rebuild finds the value hashes the triggers kept exact (0658)", async () => {
    const r = await op<{ rows: number; drift: { missing: number; extra: number } }>(
      SYS,
      "content_instances.rebuild_value_hashes",
      {},
    );
    expect(r.drift).toEqual({ missing: 0, extra: 0 });
    expect(r.rows).toBeGreaterThan(0);
  });
});

// The retired `## Content Library` prompt block gave the AI each shared
// row's purpose for the reuse-vs-mint decision (CLAUDE.md §1A); with the
// prompt static, list_content_instances is where the AI reads it. #1853 —
// it pages off an index (named rows first) instead of ranking the whole
// site in memory, which failed on a 3,620-page site.
describe("list_content_instances carries the reuse decision support", () => {
  type ToolInput = Parameters<typeof listContentInstancesTool.handler>[1];
  type ToolCtx = Parameters<typeof listContentInstancesTool.handler>[2];
  const callTool = (input: ToolInput) =>
    listContentInstancesTool.handler(SYS, input, { registry, adapter } as unknown as ToolCtx);

  it("lists named rows before the private ones a placement mints, with purpose and module kind, page by page", async () => {
    const libModule = await createModule("lib", "<p>{{title}}</p>", [
      { name: "title", kind: "text", label: "Title" },
    ]);
    // Oldest first: two private rows (each placement mints one), then two named rows.
    const { pageId } = await op<{ pageId: string }>(SYS, "pages.create", {
      slug: `cibv-lib-${TS}`,
      shortTitle: "lib",
      title: "lib",
      templateId,
    });
    await op(SYS, "pages.set_modules", {
      pageId,
      blocks: [{ blockName: "content", moduleIds: [libModule, libModule] }],
    });
    const lonely = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: libModule,
      slug: `cibv-lib-lonely-${TS}`,
      displayName: "Lonely",
      purpose: "Unused draft row",
      values: { title: "Lonely" },
    });
    const shared = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: libModule,
      slug: `cibv-lib-shared-${TS}`,
      displayName: "Shared hero",
      purpose: "Brand hero shown on every product page",
      values: { title: "Shared" },
    });
    await op(SYS, "placement.set_content", {
      pageId,
      blockName: "content",
      position: 1,
      contentInstanceId: shared.contentInstanceId,
      syncMode: "synced",
    });

    const all = await callTool({ moduleId: libModule, full: true });
    expect(all.content).toContain(
      "{id,module,kind,slug,displayName,purpose,placements,parents,pages}",
    );
    expect(all.content).toContain("Brand hero shown on every product page");
    const ids = [...all.content.matchAll(/^ {2}([0-9a-f-]{36}),/gm)].map((m) => m[1]);
    // The named rows, oldest first, then the private rows the placements minted.
    expect(ids.length).toBeGreaterThanOrEqual(3);
    expect(ids.slice(0, 2)).toEqual([lonely.contentInstanceId, shared.contentInstanceId]);
    expect(all.content).not.toContain("next cursor");

    // One row per page: each page continues where the last one stopped.
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i <= ids.length; i += 1) {
      const page = await callTool({ moduleId: libModule, limit: 1, ...(cursor ? { cursor } : {}) });
      const row = /^ {2}([0-9a-f-]{36}),/m.exec(page.content)?.[1];
      if (row) seen.push(row);
      cursor = /next cursor: (\S+)/.exec(page.content)?.[1];
      if (!cursor) break;
    }
    expect(seen).toEqual(ids as string[]);

    // The filter searches the named rows' slug, display name and purpose.
    const found = await callTool({ moduleId: libModule, filter: "product page" });
    expect(found.content).toContain(shared.contentInstanceId);
    expect(found.content).not.toContain(lonely.contentInstanceId);
  });

  it("refuses a cursor of the other order, and shared-first without a limit", async () => {
    const created = await op<{ nextCursor: string | null }>(SYS, "content_instances.list", {
      moduleId: cardId,
      limit: 1,
    });
    expect(created.nextCursor).not.toBeNull();
    const crossed = await run(SYS, "content_instances.list", {
      moduleId: cardId,
      limit: 1,
      order: "shared-first",
      cursor: created.nextCursor,
    });
    expect(crossed.ok).toBe(false);
    if (!crossed.ok) expect(crossed.error.message).toContain('order "shared-first"');
    const unbounded = await run(SYS, "content_instances.list", { order: "shared-first" });
    expect(unbounded.ok).toBe(false);
    if (!unbounded.ok) expect(unbounded.error.message).toContain("send limit");
  });

  it("counts pages up to the cap and says when there are more", async () => {
    const shared = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: cardId,
      slug: `cibv-cap-${TS}`,
      purpose: "Shown on three pages",
      values: { title: "Capped" },
    });
    for (const n of [0, 1, 2]) {
      const pageId = await livePage(`cap${n}`, ["C"]);
      await op(SYS, "placement.set_content", {
        pageId,
        blockName: "content",
        position: 0,
        contentInstanceId: shared.contentInstanceId,
        syncMode: "synced",
      });
    }
    type Row = { renderedPageCount: number; placementCount: number; renderedPagesCapped?: boolean };
    const capped = await op<{ instances: Row[] }>(SYS, "content_instances.list", {
      ids: [shared.contentInstanceId],
      usage: true,
      usagePageCap: 2,
    });
    expect(capped.instances[0]).toMatchObject({
      renderedPageCount: 2,
      placementCount: 2,
      renderedPagesCapped: true,
    });
    const exact = await op<{ instances: Row[] }>(SYS, "content_instances.list", {
      ids: [shared.contentInstanceId],
      usage: true,
      usagePageCap: 3,
    });
    expect(exact.instances[0]).toMatchObject({
      renderedPageCount: 3,
      placementCount: 3,
      renderedPagesCapped: false,
    });
  });
});

describe("#1853 — list_content_instances pages and filters as the AI reads them", () => {
  type ToolInput = Parameters<typeof listContentInstancesTool.handler>[1];
  type ToolCtx = Parameters<typeof listContentInstancesTool.handler>[2];
  const callTool = (ctx: ExecutionContext, input: ToolInput) =>
    listContentInstancesTool.handler(ctx, input, { registry, adapter } as unknown as ToolCtx);
  const rowIds = (content: string) =>
    [...content.matchAll(/^ {2}([0-9a-f-]{36}),/gm)].map((m) => m[1] as string);

  it("a page whose rows the chat deleted in its draft reads on: never empty while rows follow", async () => {
    const mod = await createModule("gone", "<p>{{title}}</p>", [
      { name: "title", kind: "text", label: "Title" },
    ]);
    const made: string[] = [];
    for (const n of [0, 1, 2, 3, 4]) {
      const c = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
        moduleId: mod,
        slug: `cibv-gone-${n}-${TS}`,
        displayName: `Gone ${n}`,
        purpose: "A named row of the paging test",
        values: { title: `G${n}` },
      });
      made.push(c.contentInstanceId);
    }
    const chat = await draftChat("gone");
    for (const id of made.slice(0, 3)) {
      expect((await run(chat, "content_instances.delete", { id })).ok).toBe(true);
    }
    // The first page's rows are all deleted in the draft: the AI still gets
    // the next named rows, not "none match" (which would make it mint a twin).
    const first = await callTool(chat, { moduleId: mod, limit: 2 });
    expect(rowIds(first.content)).toEqual([made[3], made[4]]);
    expect(first.content).not.toContain("No content_instances match");
    // The op fills each page and pages on past the deleted rows.
    type Page = { instances: { id: string }[]; nextCursor: string | null };
    const one = await op<Page>(chat, "content_instances.list", {
      moduleId: mod,
      limit: 1,
      order: "shared-first",
    });
    expect(one.instances.map((i) => i.id)).toEqual([made[3]]);
    expect(one.nextCursor).not.toBeNull();
    const two = await op<Page>(chat, "content_instances.list", {
      moduleId: mod,
      limit: 1,
      order: "shared-first",
      cursor: one.nextCursor,
    });
    expect(two.instances.map((i) => i.id)).toEqual([made[4]]);
    expect(two.nextCursor).toBeNull();
    // Main still has all five.
    const onMain = await op<Page>(SYS, "content_instances.list", {
      moduleId: mod,
      limit: 10,
      order: "shared-first",
    });
    expect(onMain.instances.map((i) => i.id)).toEqual(made);
  });

  it("the filter matches a module's slug, and an instance id or its first digits", async () => {
    const mod = await createModule("findme", "<p>{{title}}</p>", [
      { name: "title", kind: "text", label: "Title" },
    ]);
    // A private row (the placement mints it) and a named one.
    const { pageId } = await op<{ pageId: string }>(SYS, "pages.create", {
      slug: `cibv-findme-${TS}`,
      shortTitle: "findme",
      title: "findme",
      templateId,
    });
    await op(SYS, "pages.set_modules", {
      pageId,
      blocks: [{ blockName: "content", moduleIds: [mod] }],
    });
    const named = await op<{ contentInstanceId: string }>(SYS, "content_instances.create", {
      moduleId: mod,
      slug: `cibv-named-${TS}`,
      displayName: "Named",
      values: { title: "Named" },
    });
    const all = await op<{ instances: { id: string }[] }>(SYS, "content_instances.list", {
      moduleId: mod,
    });
    const privateRow = all.instances.map((i) => i.id).find((id) => id !== named.contentInstanceId);
    expect(privateRow).toBeDefined();
    // The module's slug: its named and its private rows, named first.
    const byModule = await callTool(SYS, { filter: `findme-${TS}` });
    expect(rowIds(byModule.content)).toEqual([named.contentInstanceId, privateRow as string]);
    // The whole id, and its first eight digits.
    for (const filter of [privateRow as string, (privateRow as string).slice(0, 8)]) {
      const byId = await callTool(SYS, { filter });
      expect(rowIds(byId.content)).toContain(privateRow as string);
    }
    const exact = await callTool(SYS, { filter: privateRow as string });
    expect(rowIds(exact.content)).toEqual([privateRow as string]);
  });
});
