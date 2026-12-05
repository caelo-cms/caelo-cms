// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — declared list sources and module templates: their schemas,
 * the split of `listSources`, and every rule of `checkDeclaredSources` and
 * `checkModuleTemplates`.
 */

import { describe, expect, it } from "bun:test";
import type { PluginConfigSchema } from "./config.js";
import { pluginConfigSchema } from "./config.js";
import {
  checkDeclaredSources,
  checkModuleTemplates,
  codeListSources,
  declaredListSource,
  declaredListSources,
  isDeclaredSource,
  MODULE_TEMPLATE_LIMITS,
  type PluginDeclaredSource,
  type PluginModuleTemplate,
  pluginModuleTemplate,
} from "./page-data.js";
import { type PluginTables, pluginTables } from "./tables.js";

const tables = pluginTables.parse({
  comments: {
    description: "Comments visitors wrote.",
    columns: {
      page_id: "uuid",
      group_id: "uuid",
      author_name: "string",
      author_email: "email",
      body: "text",
      status: "enum:pending,approved,spam",
      likes: "int",
      pinned: "bool",
      meta: "jsonb",
      ip_hash: "hash",
    },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["page_id", "author_name", "author_email", "body"] },
    retention: { live: "forever" },
    dailyCap: 500,
  },
  page_links: {
    description: "Related pages.",
    columns: { page: "ref:pages", target: "ref:pages:cascade", label: "string" },
    direction: { adminOnly: { draft: true } },
  },
}) as PluginTables;

const config: PluginConfigSchema = pluginConfigSchema.parse({
  show_comments: {
    type: "bool",
    label: "Show comments",
    description: "Whether pages show approved comments.",
    effect: "pages",
    default: true,
  },
  heading: {
    type: "string",
    label: "Heading",
    description: "The heading above the comments.",
    effect: "pages",
    maxLength: 80,
    default: "Comments",
  },
  privacy_page: {
    type: "pageRef",
    label: "Privacy page",
    description: "The page the form links to.",
    effect: "pages",
    default: null,
  },
  notify: {
    type: "emails",
    label: "Notify",
    description: "Who hears about new comments.",
    effect: "none",
    default: [],
  },
});

const approved = {
  name: "approved_comments",
  label: "Approved comments",
  description: "The approved comments of this page, newest first.",
  from: {
    table: "comments",
    key: { page: "page_id" },
    where: { status: "approved" },
    when: { config: "show_comments", equals: true },
    order: [
      { column: "pinned", dir: "desc" },
      { column: "created_at", dir: "desc" },
    ],
    max: 200,
  },
  fields: {
    author: { column: "author_name", type: "text", label: "Author" },
    body: { column: "body", type: "text", label: "Comment" },
    date: { column: "created_at", type: "date", label: "Date" },
    likes: { column: "likes", type: "number", label: "Likes" },
  },
} as const;

function problems(sources: readonly unknown[]): string[] {
  const listSources = sources.map((s) => declaredListSource.parse(s));
  const out: string[] = [];
  checkDeclaredSources({ listSources, tables, config }, (path, message) =>
    out.push(`${path.join(".")}: ${message}`),
  );
  return out;
}

function source(patch: Record<string, unknown>): Record<string, unknown> {
  return { ...approved, ...patch };
}

function from(patch: Record<string, unknown>): Record<string, unknown> {
  return source({ from: { ...approved.from, ...patch } });
}

describe("declared list sources: the schema", () => {
  it("accepts a table source and a config source", () => {
    expect(declaredListSource.safeParse(approved).success).toBe(true);
    expect(
      declaredListSource.safeParse({
        name: "comment_box",
        label: "Comment box",
        description: "The heading and privacy link of the comment form.",
        from: { config: { heading: "heading", privacy: "privacy_page" } },
        fields: {
          heading: { column: "heading", type: "text", label: "Heading" },
          privacy: { pageLink: "privacy", label: "Privacy page" },
        },
      }).success,
    ).toBe(true);
  });

  it("caps rows per page at 500 and order at three columns", () => {
    expect(declaredListSource.safeParse(from({ max: 501 })).success).toBe(false);
    expect(declaredListSource.safeParse(from({ max: 0 })).success).toBe(false);
    const four = [1, 2, 3, 4].map(() => ({ column: "likes", dir: "asc" }));
    expect(declaredListSource.safeParse(from({ order: four })).success).toBe(false);
  });

  it("names the field shape the entry carries when it is wrong", () => {
    const r = declaredListSource.safeParse(
      source({ fields: { x: { column: "body", type: "html", label: "X" } } }),
    );
    expect(r.error?.issues[0]?.message).toContain("type");
  });
});

describe("listSources: code and declared entries", () => {
  const code = { name: "language_links", label: "L", description: "D", node: { fields: [] } };
  it("tells them apart by `from`", () => {
    expect(isDeclaredSource(approved)).toBe(true);
    expect(isDeclaredSource(code)).toBe(false);
    const all = [code, approved];
    expect(codeListSources(all)).toEqual([code]);
    expect(declaredListSources(all)).toEqual([approved]);
    expect(codeListSources(undefined)).toEqual([]);
  });
});

describe("checkDeclaredSources", () => {
  it("accepts a sound source", () => {
    expect(problems([approved])).toEqual([]);
  });

  it("needs a declared table", () => {
    expect(problems([from({ table: "nothing" })])[0]).toContain("which tables does not declare");
  });

  it("needs a page key of uuid or ref:pages, and a group of a comparable type", () => {
    expect(problems([from({ key: { page: "author_name" } })])[0]).toStartWith(
      "listSources.0.from.key.page:",
    );
    expect(problems([from({ key: { group: "meta", page: "page_id" } })])[0]).toStartWith(
      "listSources.0.from.key.group:",
    );
    expect(problems([from({ key: { group: "nope", page: "page_id" } })])[0]).toContain(
      "is not a column",
    );
    expect(problems([from({ key: { group: "group_id", page: "page_id" } })])).toEqual([]);
    expect(problems([from({ key: "site" })])).toEqual([]);
  });

  it("type-checks where constants against their columns", () => {
    const out = problems([
      from({ where: { status: ["approved", "deleted"], likes: "many", nope: 1, pinned: true } }),
    ]);
    expect(out).toHaveLength(3);
    expect(out.some((p) => p.includes('"deleted"'))).toBe(true);
    expect(out.some((p) => p.includes('"many"'))).toBe(true);
    expect(out.some((p) => p.includes('names "nope"'))).toBe(true);
  });

  it("checks order columns", () => {
    const out = problems([
      from({
        order: [
          { column: "id", dir: "asc" },
          { column: "meta", dir: "asc" },
          { column: "meta", dir: "desc" },
        ],
      }),
    ]);
    expect(out.some((p) => p.includes("orders by id last"))).toBe(true);
    expect(out.some((p) => p.includes("cannot order rows"))).toBe(true);
    expect(out.some((p) => p.includes("twice"))).toBe(true);
  });

  it("keeps addresses and hashes off pages and matches field types", () => {
    const out = problems([
      source({
        fields: {
          mail: { column: "author_email", type: "text", label: "Mail" },
          hash: { column: "ip_hash", type: "text", label: "Hash" },
          likes: { column: "likes", type: "text", label: "Likes" },
          missing: { column: "nope", type: "text", label: "Missing" },
        },
      }),
    ]);
    expect(
      out.some(
        (p) => p.startsWith("listSources.0.fields.mail:") && p.includes("never reach a page"),
      ),
    ).toBe(true);
    expect(out.some((p) => p.startsWith("listSources.0.fields.hash:"))).toBe(true);
    expect(
      out.some((p) => p.startsWith("listSources.0.fields.likes:") && p.includes("is int")),
    ).toBe(true);
    expect(out.some((p) => p.startsWith("listSources.0.fields.missing:"))).toBe(true);
  });

  it("needs page columns for page links and the current-page flag", () => {
    const ok = {
      name: "related",
      label: "Related",
      description: "Pages related to this one.",
      from: {
        table: "page_links",
        key: { page: "page" },
        order: [{ column: "label", dir: "asc" }],
        max: 10,
      },
      fields: {
        link: { pageLink: "target", label: "Link" },
        current: { isCurrentPage: "target", label: "Current" },
        label: { column: "label", type: "text", label: "Label" },
      },
    };
    expect(problems([ok])).toEqual([]);
    const out = problems([{ ...ok, fields: { link: { pageLink: "label", label: "Link" } } }]);
    expect(out[0]).toContain("must be a uuid or ref:pages column");
  });

  it("checks a config source's leaves and field types", () => {
    const base = {
      name: "comment_box",
      label: "Comment box",
      description: "The comment form's heading.",
    };
    const out = problems([
      {
        ...base,
        from: {
          config: {
            heading: "heading",
            notify: "notify",
            gone: "missing.leaf",
            flag: "show_comments",
          },
        },
        fields: {
          heading: { column: "heading", type: "number", label: "Heading" },
          flag: { pageLink: "flag", label: "Flag" },
          other: { column: "absent", type: "text", label: "Other" },
        },
      },
    ]);
    expect(
      out.some(
        (p) => p.startsWith("listSources.0.from.config.notify:") && p.includes("emails leaf"),
      ),
    ).toBe(true);
    expect(out.some((p) => p.startsWith("listSources.0.from.config.gone:"))).toBe(true);
    expect(out.some((p) => p.startsWith("listSources.0.fields.heading:"))).toBe(true);
    expect(
      out.some((p) => p.startsWith("listSources.0.fields.flag:") && p.includes("pageRef")),
    ).toBe(true);
    expect(out.some((p) => p.startsWith("listSources.0.fields.other:"))).toBe(true);
  });

  it("skips code sources", () => {
    const out: string[] = [];
    checkDeclaredSources(
      { listSources: [{ name: "x", label: "X", description: "D", node: { fields: [] } }] },
      (path, message) => out.push(`${path.join(".")}: ${message}`),
    );
    expect(out).toEqual([]);
  });
});

const template = {
  name: "comment-list",
  description: "The approved comments under an article, newest first.",
  kind: "content",
  html: "<section>{{#comments}}<p>{{author}}</p>{{/comments}}</section>",
  css: "section{margin:0}",
  fields: [
    {
      name: "comments",
      kind: "list",
      label: "Comments",
      listType: "comments",
      bind: "source",
      source: { kind: "plugin", name: "approved_comments" },
    },
    { name: "heading", kind: "text", label: "Heading" },
  ],
  sources: ["approved_comments"],
  pageTypes: ["article"],
} as const;

function templateProblems(
  templates: readonly unknown[],
  sourceNames = ["approved_comments"],
): string[] {
  const parsed = templates.map((t) => pluginModuleTemplate.parse(t)) as PluginModuleTemplate[];
  const out: string[] = [];
  checkModuleTemplates(
    { moduleTemplates: parsed, listSources: sourceNames.map((name) => ({ name })) },
    (path, message) => out.push(`${path.join(".")}: ${message}`),
  );
  return out;
}

describe("module templates", () => {
  it("accepts a sound template", () => {
    expect(templateProblems([template])).toEqual([]);
  });

  it("refuses a name that is not a slug", () => {
    expect(pluginModuleTemplate.safeParse({ ...template, name: "Comment List" }).success).toBe(
      false,
    );
  });

  it("refuses a name declared twice and a field declared twice", () => {
    const out = templateProblems([
      template,
      { ...template, fields: [template.fields[1], template.fields[1]], sources: [] },
    ]);
    expect(out.some((p) => p.startsWith("moduleTemplates.1.name:"))).toBe(true);
    expect(out.some((p) => p.startsWith("moduleTemplates.1.fields.1.name:"))).toBe(true);
  });

  it("enforces the size limits in bytes", () => {
    const big = "é".repeat(MODULE_TEMPLATE_LIMITS.cssBytes / 2 + 1);
    const out = templateProblems([{ ...template, css: big }]);
    expect(out[0]).toStartWith("moduleTemplates.0.css:");
  });

  it("names only the plugin's own sources, and lists every source a list field binds", () => {
    expect(templateProblems([template], [])[0]).toStartWith("moduleTemplates.0.sources.0:");
    expect(templateProblems([{ ...template, sources: [] }])[0]).toStartWith(
      "moduleTemplates.0.fields.0.source:",
    );
  });

  it("refuses a page type named twice", () => {
    expect(templateProblems([{ ...template, pageTypes: ["article", "article"] }])[0]).toStartWith(
      "moduleTemplates.0.pageTypes:",
    );
  });

  it("keeps the type of a parsed template", () => {
    const t: PluginModuleTemplate = pluginModuleTemplate.parse(template);
    const s: PluginDeclaredSource = declaredListSource.parse(approved) as PluginDeclaredSource;
    expect(t.sources).toEqual(["approved_comments"]);
    expect(s.name).toBe("approved_comments");
  });
});
