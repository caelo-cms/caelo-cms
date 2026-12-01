// SPDX-License-Identifier: MPL-2.0

/**
 * The staged site of the scale-gate fixture, rendered the way a build
 * renders it: the fixture builds no Stage, so the audit harnesses
 * (`audit-check.ts`, `audit-attempts.ts`) render its published pages here,
 * each with a header menu, the hreflang of its language group, 40
 * paragraphs with five links and a footer.
 */

import type { SQL } from "bun";

/** The site's public origin in the rendered pages. */
export const SITE = "https://scale-gate.example";

/** One published page of the fixture and its language group. */
export interface PageRow {
  readonly id: string;
  readonly path: string;
  readonly locale: string | null;
  readonly group: string | null;
}

/** The build's pages, each with its variant group (international-site's table). */
export async function readPages(admin: SQL): Promise<PageRow[]> {
  return (await admin.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    // The plugin's own table answers its own plugin id only (RLS).
    const plugin = await tx`SELECT id::text AS id FROM plugins WHERE slug = 'international-site'`;
    await tx`SELECT set_config('caelo.plugin_id', ${plugin[0]?.id as string}, true)`;
    return tx.unsafe(`
      SELECT p.id::text AS id, p.current_path AS path, v.locale_code AS locale, v.group_id::text AS "group"
      FROM pages p
      LEFT JOIN plugin_international_site.page_variants v ON v.page_id = p.id
      WHERE p.status = 'published' AND p.deleted_at IS NULL AND p.chat_branch_id IS NULL
      ORDER BY (p.current_path = '/') DESC, p.current_path`);
  })) as PageRow[];
}

/** A staged page as a build renders one: menu, hreflang, copy with links, footer. */
function render(
  page: PageRow,
  byGroup: ReadonlyMap<string, PageRow[]>,
  sameLanguage: readonly PageRow[],
  n: number,
): string {
  const lang = page.locale ?? "en";
  const group = page.group ? (byGroup.get(page.group) ?? []) : [];
  const alternates = group
    .map((m) => `<link rel="alternate" hreflang="${m.locale}" href="${SITE}${m.path}">`)
    .join("");
  const xDefault = group.find((m) => m.locale === "en");
  const menu = sameLanguage
    .slice(0, 10)
    .map((q, i) => `<a href="${q.path}">${lang === "de" ? "Menü" : "Menu"} ${i}</a>`)
    .join("");
  const footer = sameLanguage
    .slice(10, 20)
    .map((q, i) => `<a href="${q.path}">${lang === "de" ? "Verweis" : "Link"} ${i}</a>`)
    .join("");
  const switcher = group
    .filter((m) => m.id !== page.id)
    .map((m) => `<a href="${m.path}" hreflang="${m.locale}">${m.locale}</a>`)
    .join("");
  const runs: string[] = [];
  for (let i = 0; i < 40; i++) {
    runs.push(
      lang === "de"
        ? `<p>Absatz ${i} der Seite ${n}: unsere Plattform hilft Teams, schneller zu liefern.</p>`
        : `<p>Paragraph ${i} of page ${n}: our platform helps teams ship faster with fewer mistakes.</p>`,
    );
    if (i < 5) {
      const q = sameLanguage[(n * 7 + i * 13) % sameLanguage.length] as PageRow;
      runs.push(`<p><a href="${q.path}">${lang === "de" ? "Lesen" : "Read"} ${i}</a></p>`);
    }
  }
  return `<html lang="${lang}"><head><title>${page.path}</title><link rel="canonical" href="${SITE}${page.path}">${alternates}${xDefault ? `<link rel="alternate" hreflang="x-default" href="${SITE}${xDefault.path}">` : ""}</head>
<body><header data-caelo-module-id="sg-header">${menu}${switcher}</header>
<main><section data-caelo-module-id="sg-body">${runs.join("")}</section></main>
<footer data-caelo-module-id="sg-footer">${footer}<p>All rights reserved</p></footer></body></html>`;
}

/** Every page rendered, by id, with the groups and languages the rendering reads. */
export function renderSite(rows: readonly PageRow[]): Map<string, string> {
  const byGroup = new Map<string, PageRow[]>();
  for (const r of rows) {
    if (!r.group) continue;
    byGroup.set(r.group, [...(byGroup.get(r.group) ?? []), r]);
  }
  const byLanguage = new Map<string, PageRow[]>();
  for (const r of rows) {
    const l = r.locale ?? "en";
    byLanguage.set(l, [...(byLanguage.get(l) ?? []), r]);
  }
  return new Map(
    rows.map((r, n) => [r.id, render(r, byGroup, byLanguage.get(r.locale ?? "en") ?? [], n)]),
  );
}
