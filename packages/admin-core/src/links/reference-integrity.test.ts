// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  createSiteLinkIndex,
  DEFAULT_LIST_TYPES,
  type LinkTargetLookup,
  type ListItem,
} from "@caelo-cms/shared";
import { referenceFindings } from "../quality/checks/references.js";
import type { LinkTargets } from "./link-targets.js";
import {
  findReferenceIssues,
  type ReferenceCheckEnv,
  referenceIssuesUnder,
  scanReferenceIntegrity,
} from "./reference-integrity.js";
import type {
  ReferenceSourceModel,
  SourceListType,
  SourceModule,
  SourcePluginValue,
} from "./reference-sources.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HOME = id(1);
const ABOUT = id(2);
const DRAFT = id(3);
const DE_HOME = id(4);
const GONE = id(99);
const TPL = id(10);
const LAYOUT = id(11);

const targets: LinkTargets = {
  pages: [
    { id: HOME, path: "/", status: "published", title: "Home" },
    { id: ABOUT, path: "/about", status: "published", title: "About" },
    { id: DRAFT, path: "/soon", status: "draft", title: "Soon" },
    { id: DE_HOME, path: "/de", status: "published", title: "Start" },
  ],
  media: [],
};

const lookup: LinkTargetLookup = {
  pageIdForPath: (p) => targets.pages.find((x) => x.path === p)?.id ?? null,
  mediaIdForSlug: () => null,
  pageExists: (pid) => targets.pages.some((x) => x.id === pid),
  mediaExists: () => false,
  isOwnHost: () => false,
};

/** The shipped list types, keyed by id like the loaded model. */
const TYPES = new Map<string, SourceListType>(
  DEFAULT_LIST_TYPES.map((def, i) => [id(500 + i), { id: id(500 + i), slug: def.slug, def }]),
);
const typeId = (slug: string) =>
  [...TYPES.values()].find((t) => t.slug === slug)?.id ?? `no type ${slug}`;

function mod(n: number, html: string, fields: SourceModule["fields"] = []): SourceModule {
  return { id: id(100 + n), slug: `m-${n}`, name: `Module ${n}`, html, fields };
}

function model(over: Partial<ReferenceSourceModel> = {}): ReferenceSourceModel {
  return {
    pageTemplates: new Map([
      [HOME, TPL],
      [ABOUT, TPL],
      [DRAFT, TPL],
      [DE_HOME, TPL],
    ]),
    placements: [],
    modules: new Map(),
    instances: new Map(),
    templates: new Map([[TPL, { id: TPL, name: "Tpl", html: "<main></main>", layoutId: LAYOUT }]]),
    layouts: new Map([[LAYOUT, { id: LAYOUT, name: "Main", html: "<body></body>", blocks: [] }]]),
    plugins: [],
    lists: new Map(),
    listTypes: TYPES,
    pageData: new Map(),
    ...over,
  };
}

function scan(
  m: ReferenceSourceModel,
  env: ReferenceCheckEnv,
  pageVariants?: Map<string, { variant: string; group: string | null }>,
) {
  const index = createSiteLinkIndex({
    pages: targets.pages,
    media: [],
    env,
    pageUrlStyle: "directory",
    ...(pageVariants ? { pageVariants } : {}),
  });
  return scanReferenceIntegrity({ model: m, lookup, targets, index, env });
}

/** A module with a `cta` url field placed on `pageId` with `href`. */
function placed(pageId: string, href: string, n = 1): Partial<ReferenceSourceModel> {
  const m = mod(n, '<a href="{{cta}}">x</a>', [{ name: "cta", kind: "url" }]);
  const ci = id(200 + n);
  return {
    modules: new Map([[m.id, m]]),
    instances: new Map([[ci, { id: ci, moduleId: m.id, values: { cta: href } }]]),
    placements: [
      { pageId, blockName: "content", moduleId: m.id, contentInstanceId: ci, syncMode: "unsynced" },
    ],
  };
}

describe("reference integrity policy (#724 decisions)", () => {
  it("a deleted target blocks at Stage and at Publish", () => {
    for (const env of ["staging", "production"] as const) {
      const issues = scan(model(placed(ABOUT, `caelo:page/${GONE}`)), env);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ problem: "missing-target", severity: "block" });
      expect(issues[0]?.fix.tool).toBe("set_page_module_content_many");
      expect(issues[0]?.message).toContain('"/about"');
    }
  });

  it("an unpublished target warns at Stage and blocks at Publish", () => {
    const m = model(placed(ABOUT, `caelo:page/${DRAFT}#x`));
    expect(scan(m, "staging")[0]).toMatchObject({
      problem: "unpublished-target",
      severity: "warning",
      target: '"/soon"',
    });
    expect(scan(m, "production")[0]?.severity).toBe("block");
    expect(scan(m, "production")[0]?.fix.hint).toContain("set_pages_status_many");
  });

  it("a synced placement on one page is fixed on its content instance", () => {
    // Regression (Codex on #893): a synced row placed on a single page was
    // not "shared", so the fix named set_page_module_content_many — which
    // refuses synced placements.
    const synced = placed(ABOUT, `caelo:page/${GONE}`);
    const pl = synced.placements?.[0];
    if (!pl) throw new Error("placement expected");
    const issues = scan(
      model({ ...synced, placements: [{ ...pl, syncMode: "synced" }] }),
      "staging",
    );
    expect(issues[0]?.fix.tool).toBe("set_content_instance_values_many");
    expect(issues[0]?.fix.hint).toContain(pl.contentInstanceId ?? "");
  });

  it("a problem only on a draft page ships nowhere: a warning, never a block", () => {
    const issues = scan(model(placed(DRAFT, `caelo:page/${GONE}`)), "production");
    expect(issues[0]).toMatchObject({
      problem: "missing-target",
      severity: "warning",
      shipped: false,
    });
    // A draft page linking another draft page is no issue at all.
    expect(scan(model(placed(DRAFT, `caelo:page/${DRAFT}`)), "production")).toEqual([]);
  });

  it("nested modules are checked only where the template dispatches them", () => {
    // Regression (Codex on #893): every declared `module` / `module-list`
    // field was walked, so a nested module the HTML no longer renders
    // (`{{>field}}` / `{{#field}}` removed) blocked Stage with links that
    // never ship. The renderer is lazy; the check follows it.
    const child = mod(2, '<a href="{{cta}}">x</a>', [{ name: "cta", kind: "url" }]);
    const childCi = id(302);
    const ref = { moduleId: child.id, contentInstanceId: childCi };
    const parentWith = (html: string) => {
      const parent = mod(1, html, [
        { name: "hero", kind: "module" },
        { name: "cards", kind: "module-list" },
      ]);
      const ci = id(301);
      return model({
        modules: new Map([
          [parent.id, parent],
          [child.id, child],
        ]),
        instances: new Map([
          [ci, { id: ci, moduleId: parent.id, values: { hero: ref, cards: [ref] } }],
          [childCi, { id: childCi, moduleId: child.id, values: { cta: `caelo:page/${GONE}` } }],
        ]),
        placements: [
          {
            pageId: ABOUT,
            blockName: "c",
            moduleId: parent.id,
            contentInstanceId: ci,
            syncMode: "unsynced",
          },
        ],
      });
    };
    for (const html of ["<div>{{>hero}}</div>", "<ul>{{#cards}}<li></li>{{/cards}}</ul>"]) {
      const issues = scan(parentWith(html), "staging");
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ problem: "missing-target", severity: "block" });
      expect(issues[0]?.place).toMatchObject({ kind: "content", nested: true });
    }
    expect(scan(parentWith("<div>no nested slot</div>"), "staging")).toEqual([]);
  });

  it("a working literal path is a warning naming its conversion; a broken one is a broken-literal warning", () => {
    const ok = scan(model(placed(ABOUT, "/about#team")), "production");
    expect(ok).toEqual([
      expect.objectContaining({ problem: "literal-link", severity: "warning", target: '"/about"' }),
    ]);
    const broken = scan(model(placed(ABOUT, "/nope")), "production");
    expect(broken[0]).toMatchObject({ problem: "broken-literal", severity: "warning" });
    // A literal to a draft page follows the unpublished policy.
    expect(scan(model(placed(ABOUT, "/soon")), "production")[0]).toMatchObject({
      problem: "unpublished-target",
      severity: "block",
    });
  });

  it("a literal site-root link is not legacy storage — chrome written before the homepage stays clean", () => {
    expect(scan(model(placed(ABOUT, "/")), "production")).toEqual([]);
    expect(scan(model(placed(ABOUT, "/#features")), "production")).toEqual([]);
  });

  it("text that looks like a path is not a link (#846)", () => {
    const m = mod(1, "<p>{{label}}</p>", [{ name: "label", kind: "text" }]);
    const ci = id(201);
    const issues = scan(
      model({
        modules: new Map([[m.id, m]]),
        instances: new Map([[ci, { id: ci, moduleId: m.id, values: { label: "/nope" } }]]),
        placements: [
          {
            pageId: ABOUT,
            blockName: "content",
            moduleId: m.id,
            contentInstanceId: ci,
            syncMode: "unsynced",
          },
        ],
      }),
      "production",
    );
    expect(issues).toEqual([]);
  });

  it("an href filled by a text-kind field or an undeclared stored key is checked (#852)", () => {
    const m = mod(
      1,
      '<a href="{{target}}">{{label}}</a><a href="{{extra}}">more</a><ul>{{#links}}<li><a href="{{link}}">{{label}}</a></li>{{/links}}</ul><p>{{stale}}</p>',
      [
        { name: "target", kind: "text" },
        { name: "label", kind: "text" },
        { name: "links", kind: "list", listType: "links" },
      ],
    );
    const ci = id(201);
    const issues = scan(
      model({
        modules: new Map([[m.id, m]]),
        instances: new Map([
          [
            ci,
            {
              id: ci,
              moduleId: m.id,
              values: {
                // A text field in an href: its literal path is a link.
                target: "/about",
                label: "/nope",
                // No field declares it, yet `{{extra}}` renders it into an href.
                extra: `caelo:page/${GONE}`,
                // A list entry's link value is a link wherever it renders.
                links: [
                  {
                    id: "00000000-0000-4000-9000-000000000001",
                    node: "link",
                    values: { label: "x", link: { href: "/gone-literal" } },
                  },
                ],
                // Undeclared and rendered as text: a path-like string is no link.
                stale: "/also-text",
                // Undeclared and rendered nowhere: ships nothing.
                unused: `caelo:page/${GONE}`,
              },
            },
          ],
        ]),
        placements: [
          {
            pageId: ABOUT,
            blockName: "content",
            moduleId: m.id,
            contentInstanceId: ci,
            syncMode: "unsynced",
          },
        ],
      }),
      "staging",
    );
    const found = issues.map((i) => `${i.problem}@${i.where}`).sort();
    expect(found).toEqual([
      "broken-literal@values.links[0].values.link.href",
      "literal-link@values.target",
      "missing-target@values.extra",
    ]);
  });

  it("a link without a same-language page is variant-missing on the rendering page only", () => {
    const m = model({
      ...placed(DE_HOME, `caelo:page/${ABOUT}`),
    });
    const variants = new Map([
      [HOME, { variant: "en", group: "home" }],
      [DE_HOME, { variant: "de", group: "home" }],
      [ABOUT, { variant: "en", group: "about" }],
    ]);
    // #1240 — reported by a Stage, blocked by Publish live.
    expect(scan(m, "staging", variants)[0]?.severity).toBe("warning");
    const issues = scan(m, "production", variants);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      problem: "variant-missing",
      variant: "de",
      severity: "block",
    });
    expect(issues[0]?.pageIds).toEqual([DE_HOME]);
    expect(issues[0]?.fix.hint).toContain("create_variant");
  });
});

describe("reference integrity of a language's own plugin data (#1240)", () => {
  const variants = new Map([
    [HOME, { variant: "en", group: "home" }],
    [DE_HOME, { variant: "de", group: "home" }],
    [ABOUT, { variant: "en", group: "about" }],
  ]);
  const chrome = (variant: string | null, replaces: SourcePluginValue["replaces"] = null) =>
    model({
      plugins: [
        {
          pluginSlug: "international-site",
          label: "de version of Footer",
          area: "the footer",
          value: { links: [{ href: `caelo:page/${ABOUT}` }] },
          fields: null,
          variant,
          replaces,
        },
      ],
    });

  it("checks it on that language's pages, in that language", () => {
    const issues = scan(chrome("de"), "production", variants);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      problem: "variant-missing",
      variant: "de",
      severity: "block",
      area: "the footer",
    });
    expect(issues[0]?.pageIds).toEqual([DE_HOME]);
  });

  it("without a language it resolves as stored, as before", () => {
    expect(scan(chrome(null), "production", variants)).toEqual([]);
  });

  it("a language with no page renders it nowhere", () => {
    expect(scan(chrome("fr"), "production", variants)).toEqual([]);
  });

  it("a layout's chrome counts only on the pages of that layout", () => {
    const slot = { blockName: "footer", position: 0 };
    expect(scan(chrome("de", { layoutId: LAYOUT, ...slot }), "production", variants)).toHaveLength(
      1,
    );
    expect(
      scan(
        chrome("de", { layoutId: "00000000-0000-4000-8000-0000000000aa", ...slot }),
        "production",
        variants,
      ),
    ).toEqual([]);
  });
});

describe("a language's own chrome replaces the source where it renders (#1240)", () => {
  // DRAFT is a German page too, so the language has a published page
  // (DE_HOME) and a draft one, and a place can show on just one of them.
  const variants = new Map([
    [HOME, { variant: "en", group: "home" }],
    [DE_HOME, { variant: "de", group: "home" }],
    [DRAFT, { variant: "de", group: "soon" }],
    [ABOUT, { variant: "en", group: "about" }],
  ]);
  const about = `caelo:page/${ABOUT}`;
  const fields: SourceModule["fields"] = [{ name: "cta", kind: "url" }];
  const pluginValue = (
    value: unknown,
    replaces: SourcePluginValue["replaces"],
    variant = "de",
  ): SourcePluginValue => ({
    pluginSlug: "international-site",
    label: "de version",
    area: "the shared section",
    value,
    fields,
    variant,
    replaces,
  });
  const languageIssues = (m: ReferenceSourceModel) =>
    scan(m, "production", variants).filter((i) => i.problem === "variant-missing");

  describe("shared content", () => {
    const m = mod(1, '<a href="{{cta}}">x</a>', fields);
    const ci = id(201);
    const shared = (syncMode: "synced" | "unsynced"): Partial<ReferenceSourceModel> => ({
      modules: new Map([[m.id, m]]),
      instances: new Map([[ci, { id: ci, moduleId: m.id, values: { cta: "https://x.test/" } }]]),
      placements: [HOME, DRAFT].map((pageId) => ({
        pageId,
        blockName: "content",
        moduleId: m.id,
        contentInstanceId: ci,
        syncMode,
      })),
      plugins: [pluginValue({ cta: about }, { contentInstanceId: ci })],
    });

    it("counts only on the pages of that language that place the instance", () => {
      // Codex on #1506: placed only on a German draft, the variant shipped
      // nowhere, yet a published German page elsewhere made it block.
      const issues = languageIssues(model(shared("synced")));
      expect(issues).toHaveLength(1);
      expect(issues[0]?.pageIds).toEqual([DRAFT]);
      expect(issues[0]).toMatchObject({ severity: "warning", shipped: false });
    });

    it("renders nowhere on an unsynced placement: the build applies it to synced ones only", () => {
      expect(languageIssues(model(shared("unsynced")))).toEqual([]);
    });

    it("the instance's own value no longer counts on those pages", () => {
      const over = shared("synced");
      const issues = languageIssues(
        model({
          ...over,
          instances: new Map([[ci, { id: ci, moduleId: m.id, values: { cta: about } }]]),
          plugins: [pluginValue({ cta: "https://x.test/" }, { contentInstanceId: ci })],
        }),
      );
      expect(issues).toEqual([]);
    });
  });

  describe("layout chrome", () => {
    const header = mod(2, '<a href="{{cta}}">x</a>', [
      { name: "cta", kind: "url", default: about },
    ]);
    const slot = { layoutId: LAYOUT, blockName: "header", position: 0 };
    const layouts = new Map([
      [
        LAYOUT,
        {
          id: LAYOUT,
          name: "Main",
          html: "<body></body>",
          blocks: [{ blockName: "header", moduleIds: [header.id] }],
        },
      ],
    ]);
    const base = { modules: new Map([[header.id, header]]), layouts };

    it("a default the variant replaces does not count on that language's pages", () => {
      const issues = languageIssues(
        model({ ...base, plugins: [pluginValue({ cta: "https://x.test/" }, slot)] }),
      );
      expect(issues).toEqual([]);
    });

    it("a default the variant leaves out still renders, so it still counts", () => {
      const issues = languageIssues(model({ ...base, plugins: [pluginValue({}, slot)] }));
      expect(issues.map((i) => i.place.kind)).toEqual(["module-default"]);
      expect(issues[0]?.pageIds).toEqual([DE_HOME, DRAFT].sort());
    });

    it("the source's default still counts for a language with no chrome of its own", () => {
      const issues = languageIssues(
        model({ ...base, plugins: [pluginValue({ cta: "https://x.test/" }, slot, "fr")] }),
      );
      expect(issues.map((i) => i.place.kind)).toEqual(["module-default"]);
    });

    it("the language's own module replaces the source, and its links count instead", () => {
      const source = mod(3, `<a href="${about}">source</a>`);
      const own = mod(4, `<a href="${about}">own</a>`);
      const issues = languageIssues(
        model({
          modules: new Map([
            [source.id, source],
            [own.id, own],
          ]),
          layouts: new Map([
            [
              LAYOUT,
              {
                id: LAYOUT,
                name: "Main",
                html: "<body></body>",
                blocks: [{ blockName: "header", moduleIds: [source.id] }],
              },
            ],
          ]),
          plugins: [{ ...pluginValue({}, slot), moduleId: own.id }],
        }),
      );
      expect(issues.map((i) => i.place)).toEqual([
        { kind: "module-html", moduleId: own.id, moduleName: own.name },
      ]);
    });
  });
});

describe("reference integrity places", () => {
  it("module HTML shared by several pages is one issue listing its pages, fixed once with edit_content", () => {
    const m = mod(1, `<a href="caelo:page/${GONE}">x</a>`);
    const issues = scan(
      model({
        modules: new Map([[m.id, m]]),
        placements: [HOME, ABOUT].map((pageId) => ({
          pageId,
          blockName: "content",
          moduleId: m.id,
          contentInstanceId: null,
          syncMode: null,
        })),
      }),
      "staging",
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.place.kind).toBe("module-html");
    expect(issues[0]?.pageIds).toEqual([HOME, ABOUT].sort());
    expect(issues[0]?.fix.tool).toBe("edit_content");
  });

  it("layout chrome renders its field defaults on every page of the layout", () => {
    const header = mod(2, "<nav></nav>", [
      {
        name: "links",
        kind: "list",
        listType: "links",
        default: [
          {
            id: "00000000-0000-4000-9000-000000000001",
            node: "link",
            values: { label: "x", link: { href: `caelo:page/${GONE}` } },
          },
        ],
      },
    ]);
    const issues = scan(
      model({
        modules: new Map([[header.id, header]]),
        layouts: new Map([
          [
            LAYOUT,
            {
              id: LAYOUT,
              name: "Main",
              html: `<body><a href="caelo:page/${GONE}">x</a></body>`,
              blocks: [{ blockName: "header", moduleIds: [header.id] }],
            },
          ],
        ]),
      }),
      "staging",
    );
    const kinds = issues.map((i) => i.place.kind).sort();
    expect(kinds).toEqual(["layout-html", "module-default"]);
    expect(issues.every((i) => i.severity === "block")).toBe(true);
    expect(issues.find((i) => i.place.kind === "layout-html")?.fix.tool).toBe(
      "propose_update_layout",
    );
  });

  it("plugin data is site-wide and names the plugin", () => {
    const issues = scan(
      model({
        plugins: [
          {
            pluginSlug: "international-site",
            label: "German footer",
            value: { links: [{ href: `caelo:page/${GONE}` }] },
            fields: null,
            area: null,
            variant: null,
            replaces: null,
          },
        ],
      }),
      "production",
    );
    expect(issues[0]).toMatchObject({ problem: "missing-target", severity: "block", pageIds: [] });
    expect(issues[0]?.message).toContain('plugin "international-site": German footer');
  });
});

describe("references quality check findings", () => {
  it("maps blocks to errors, keeps page-bound content on its page and leaves broken literals to the links check", () => {
    const content = scan(model(placed(ABOUT, `caelo:page/${DRAFT}`)), "production");
    const broken = scan(model(placed(HOME, "/nope", 2)), "production");
    const findings = referenceFindings([...content, ...broken], true, new Set([HOME, ABOUT]));
    expect(findings.map((f) => [f.ruleId, f.severity, f.pageId])).toEqual([
      ["references/unpublished-target", "error", ABOUT],
      ["references/limit-reached", "info", undefined],
    ]);
  });

  it("an issue stored on a draft page stays site-scoped: the staged build has no such page", () => {
    // Regression (Codex on #893): naming a page outside the staged build made
    // the runner reject the whole `references` check, failing the audit
    // instead of reporting a non-blocking warning.
    const issues = scan(model(placed(DRAFT, `caelo:page/${GONE}`)), "production");
    expect(issues[0]?.pageIds).toEqual([DRAFT]);
    const findings = referenceFindings(issues, false, new Set([HOME, ABOUT, DE_HOME]));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ ruleId: "references/missing-target", severity: "warning" });
    expect(findings[0]?.pageId).toBeUndefined();
    expect(findings[0]?.message).toContain('"/soon"');
  });
});

describe("list references (epic #1107)", () => {
  const MENU = id(600);
  const TAGS = id(601);
  const TAG_A = id(610);
  const GONE_ITEM = id(611);
  const entry = (n: number, href: string): ListItem => ({
    id: id(700 + n),
    node: "entry",
    values: { label: `E${n}`, link: { href } },
  });
  const lists = (menuItems: ListItem[] = [entry(1, `caelo:page/${HOME}`)]) =>
    new Map([
      [
        MENU,
        {
          id: MENU,
          slug: "main-nav",
          name: "Main navigation",
          listTypeId: typeId("menu"),
          items: menuItems,
        },
      ],
      [
        TAGS,
        {
          id: TAGS,
          slug: "tags",
          name: "Tags",
          listTypeId: typeId("tags"),
          items: [{ id: TAG_A, node: "tag", values: { name: "A", slug: "a" } }],
        },
      ],
    ]);
  /** A header module with a shared `nav` field placed on `pageId`, bound via its value. */
  const navPlaced = (pageId: string, listRef: string): Partial<ReferenceSourceModel> => {
    const m = mod(1, '<nav>{{#nav}}<a href="{{link}}">{{label}}</a>{{/nav}}</nav>', [
      {
        name: "nav",
        kind: "list",
        listType: "menu",
        bind: "shared",
      } as SourceModule["fields"][number],
    ]);
    const ci = id(201);
    return {
      modules: new Map([[m.id, m]]),
      instances: new Map([[ci, { id: ci, moduleId: m.id, values: { nav: listRef } }]]),
      placements: [
        {
          pageId,
          blockName: "header",
          moduleId: m.id,
          contentInstanceId: ci,
          syncMode: "unsynced",
        },
      ],
    };
  };

  it("a deleted list still bound by a placement blocks, naming the module, field and page", () => {
    for (const env of ["staging", "production"] as const) {
      const issues = scan(
        model({ ...navPlaced(ABOUT, `caelo:list/${GONE}`), lists: lists() }),
        env,
      );
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        problem: "missing-list",
        severity: "block",
        where: "values.nav",
      });
      expect(issues[0]?.message).toContain('field "nav" of module "Module 1"');
      expect(issues[0]?.message).toContain('"/about"');
      expect(issues[0]?.message).toContain("list_lists");
      expect(issues[0]?.fix.tool).toBe("set_page_module_content_many");
    }
  });

  it("a bound shared list's entries are checked on the pages that render it", () => {
    const issues = scan(
      model({
        ...navPlaced(ABOUT, `caelo:list/${MENU}`),
        lists: lists([entry(1, `caelo:page/${HOME}`), entry(2, `caelo:page/${GONE}`)]),
      }),
      "staging",
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      problem: "missing-target",
      severity: "block",
      pageIds: [ABOUT],
      place: { kind: "list", listId: MENU },
    });
    expect(issues[0]?.where).toBe(`entry ${id(702)}`);
    expect(issues[0]?.fix.tool).toBe("patch_list_items_many");
    expect(issues[0]?.fix.hint).toContain(`entry ${id(702)}`);
    // An unbound list renders nowhere: its broken entry ships nothing.
    const unbound = scan(model({ lists: lists([entry(2, `caelo:page/${GONE}`)]) }), "staging");
    expect(unbound).toEqual([]);
  });

  it("a dangling page term blocks on that page; a removed vocabulary is named", () => {
    const issues = scan(
      model({
        lists: lists(),
        pageData: new Map([
          [
            ABOUT,
            {
              properties: {},
              terms: [`caelo:term/${TAGS}/${TAG_A}`, `caelo:term/${TAGS}/${GONE_ITEM}`],
            },
          ],
          [HOME, { properties: {}, terms: [`caelo:term/${GONE}/${TAG_A}`] }],
        ]),
      }),
      "staging",
    );
    expect(issues.map((i) => [i.problem, i.severity, i.pageIds[0]])).toEqual(
      expect.arrayContaining([
        ["missing-term", "block", ABOUT],
        ["missing-term", "block", HOME],
      ]),
    );
    expect(issues).toHaveLength(2);
    const about = issues.find((i) => i.pageIds[0] === ABOUT);
    expect(about?.target).toContain(`entry ${GONE_ITEM} of vocabulary "tags"`);
    expect(about?.fix.tool).toBe("update_pages_many");
    expect(about?.message).toContain('in the terms of page "/about"');
    // On a draft page it does not ship: a warning.
    const draft = scan(
      model({
        lists: lists(),
        pageData: new Map([
          [DRAFT, { properties: {}, terms: [`caelo:term/${TAGS}/${GONE_ITEM}`] }],
        ]),
      }),
      "production",
    );
    expect(draft[0]).toMatchObject({ problem: "missing-term", severity: "warning" });
  });

  it("a dangling term in a query (entry query, source override, field source) blocks", () => {
    const newsType: SourceListType = {
      id: id(520),
      slug: "news-feed",
      def: {
        slug: "news-feed",
        name: "News feed",
        purpose: "latest news",
        role: "content",
        root: { allow: ["feed"] },
        nodes: {
          feed: {
            label: "Feed",
            fields: [{ name: "title", label: "Title", type: "text" }],
            source: {
              kind: "query",
              editable: ["terms", "limit"],
              defaults: {
                terms: [`caelo:term/${TAGS}/${GONE_ITEM}`],
                order: "published_desc",
                limit: 3,
              },
            },
          },
        },
      },
    };
    const types = new Map([...TYPES, [newsType.id, newsType]]);
    const feed = id(630);
    const allLists = new Map([
      ...lists(),
      [
        feed,
        {
          id: feed,
          slug: "news",
          name: "News",
          listTypeId: newsType.id,
          items: [
            {
              id: id(631),
              node: "feed",
              values: { title: "Latest" },
              query: { terms: [`caelo:term/${TAGS}/${GONE_ITEM}`] },
            },
          ],
        },
      ],
    ]);
    const m = mod(
      3,
      "<div>{{#news}}{{#items}}{{title}}{{/items}}{{/news}}{{#q}}{{title}}{{/q}}</div>",
      [
        {
          name: "news",
          kind: "list",
          listType: "news-feed",
          bind: "shared",
          list: `caelo:list/${feed}`,
        },
        {
          name: "q",
          kind: "list",
          listType: "news-feed",
          bind: "source",
          source: {
            kind: "query",
            editable: ["terms"],
            defaults: { order: "published_desc", limit: 3 },
          },
        },
      ] as unknown as SourceModule["fields"],
    );
    const ci = id(232);
    const issues = scan(
      model({
        modules: new Map([[m.id, m]]),
        instances: new Map([
          [
            ci,
            { id: ci, moduleId: m.id, values: { q: { terms: [`caelo:term/${GONE}/${TAG_A}`] } } },
          ],
        ]),
        placements: [
          {
            pageId: ABOUT,
            blockName: "c",
            moduleId: m.id,
            contentInstanceId: ci,
            syncMode: "unsynced",
          },
        ],
        lists: allLists,
        listTypes: types,
      }),
      "staging",
    );
    const found = issues.map((i) => `${i.problem}@${i.place.kind}:${i.where}`).sort();
    expect(found).toEqual([
      `missing-term@content:values.q`,
      `missing-term@list-type:nodes.feed.source`,
      `missing-term@list:entry ${id(631)}`,
    ]);
    expect(issues.every((i) => i.severity === "block")).toBe(true);
    expect(issues.find((i) => i.place.kind === "list-type")?.fix.tool).toBe(
      "upsert_list_types_many",
    );
  });

  it("a list entry embedding a deleted module blocks; a live one renders and is checked", () => {
    const withModule: SourceListType = {
      id: id(521),
      slug: "promo-slots",
      def: {
        slug: "promo-slots",
        name: "Promo slots",
        purpose: "promos in the mega menu",
        role: "content",
        root: { allow: ["slot"] },
        nodes: {
          slot: { label: "Slot", fields: [{ name: "promo", label: "Promo", type: "module" }] },
        },
      },
    };
    const promo = mod(4, '<a href="{{cta}}">x</a>', [{ name: "cta", kind: "url" }]);
    const promoCi = id(240);
    const host = mod(5, "<div>{{#slots}}{{>promo}}{{/slots}}</div>", [
      { name: "slots", kind: "list", listType: "promo-slots" },
    ] as unknown as SourceModule["fields"]);
    const hostCi = id(241);
    const slots = [
      {
        id: id(750),
        node: "slot",
        values: { promo: { moduleId: promo.id, contentInstanceId: promoCi } },
      },
      {
        id: id(751),
        node: "slot",
        values: { promo: { moduleId: GONE, contentInstanceId: id(242) } },
      },
    ];
    const issues = scan(
      model({
        modules: new Map([
          [promo.id, promo],
          [host.id, host],
        ]),
        instances: new Map([
          [promoCi, { id: promoCi, moduleId: promo.id, values: { cta: `caelo:page/${GONE}` } }],
          [hostCi, { id: hostCi, moduleId: host.id, values: { slots } }],
        ]),
        placements: [
          {
            pageId: ABOUT,
            blockName: "c",
            moduleId: host.id,
            contentInstanceId: hostCi,
            syncMode: "unsynced",
          },
        ],
        listTypes: new Map([...TYPES, [withModule.id, withModule]]),
      }),
      "staging",
    );
    const found = issues.map((i) => `${i.problem}@${i.place.kind}`).sort();
    expect(found).toEqual(["missing-module@content", "missing-target@content"]);
    const missing = issues.find((i) => i.problem === "missing-module");
    expect(missing?.where).toBe(`values.slots entry ${id(751)}.values.promo`);
    expect(missing?.target).toBe(`a deleted module (${GONE})`);
    // The live embedded module's own link was checked as nested content.
    expect(issues.find((i) => i.problem === "missing-target")?.place).toMatchObject({
      kind: "content",
      nested: true,
      contentInstanceId: promoCi,
    });
  });

  it("maps page-bound list findings onto their page in the references check", () => {
    const issues = scan(
      model({
        lists: lists(),
        pageData: new Map([
          [ABOUT, { properties: {}, terms: [`caelo:term/${TAGS}/${GONE_ITEM}`] }],
        ]),
      }),
      "production",
    );
    const findings = referenceFindings(issues, false, new Set([HOME, ABOUT]));
    expect(findings.map((f) => [f.ruleId, f.severity, f.pageId])).toEqual([
      ["references/missing-term", "error", ABOUT],
    ]);
  });
});

describe("one scan answers both gates (#1873)", () => {
  const variants = new Map([
    [HOME, { variant: "en", group: "home" }],
    [DE_HOME, { variant: "de", group: "home" }],
    [ABOUT, { variant: "en", group: "about" }],
    [DRAFT, { variant: "en", group: "soon" }],
  ]);
  const mixed = (): ReferenceSourceModel => {
    const a = placed(ABOUT, `caelo:page/${GONE}`, 1);
    const b = placed(DE_HOME, `caelo:page/${ABOUT}`, 2);
    const c = placed(HOME, `caelo:page/${DRAFT}#x`, 3);
    const d = placed(DRAFT, "/about", 4);
    const e = placed(HOME, "/nowhere-at-all", 5);
    const all = [a, b, c, d, e];
    return model({
      modules: new Map(all.flatMap((x) => [...(x.modules ?? new Map())])),
      instances: new Map(all.flatMap((x) => [...(x.instances ?? new Map())])),
      placements: all.flatMap((x) => x.placements ?? []),
    });
  };

  it("the Stage's findings under Publish live's policy are exactly Publish live's own scan", () => {
    for (const pageVariants of [undefined, variants]) {
      const index = (env: ReferenceCheckEnv) =>
        createSiteLinkIndex({
          pages: targets.pages,
          media: [],
          env,
          pageUrlStyle: "directory",
          ...(pageVariants ? { pageVariants } : {}),
        });
      const m = mixed();
      const findings = findReferenceIssues({ model: m, lookup, targets, index: index("staging") });
      for (const env of ["staging", "production"] as const) {
        const own = scanReferenceIntegrity({ model: m, lookup, targets, index: index(env), env });
        // Same issues, same order, same fields in the same order.
        expect(JSON.stringify(referenceIssuesUnder(findings, env))).toBe(JSON.stringify(own));
      }
      // The mix covers every policy difference between the two gates.
      const severities = (env: ReferenceCheckEnv) =>
        referenceIssuesUnder(findings, env).map((i) => `${i.problem}:${i.severity}`);
      expect(severities("staging")).toContain("unpublished-target:warning");
      expect(severities("production")).toContain("unpublished-target:block");
      if (pageVariants) {
        expect(severities("staging")).toContain("variant-missing:warning");
        expect(severities("production")).toContain("variant-missing:block");
      }
    }
  });
});
