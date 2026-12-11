// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the weight of a fixture page like searchVIU's (`fixture.ts
 * --header-menu --article-kb`). Sampled on 2026-12-11, searchVIU's pages
 * are about 98 KB (median of 13): some 43 KB of their modules' inline
 * CSS, 15 KB of header (a mega menu), 6 KB of scripts, 22 KB of main
 * content and 7 KB of footer. The fixture's own pages are about 20 KB.
 * What a page carries as shared design (stylesheets, chrome) is stored
 * once; only the article's text is stored per page, as on a real site.
 */

/**
 * About `kb` KB of a module's stylesheet, as module CSS reads: rules on
 * the module's own classes, with a breakpoint every few rules. searchVIU's
 * pages carry most of their weight as the inline CSS of their modules
 * (about 43 of 98 KB, sampled 2026-12-11).
 */
export function moduleCss(prefix: string, kb: number): string {
  const rules: string[] = [];
  let size = 0;
  for (let i = 0; size < kb * 1024; i += 1) {
    const rule =
      `.${prefix}-${i}{display:flex;flex-wrap:wrap;gap:var(--spacing-md);padding:${i % 5}px ${i % 7}rem;` +
      `margin:0 auto ${i % 3}rem;color:var(--color-foreground);background:var(--color-card);` +
      `border:1px solid var(--color-border);border-radius:var(--radius-md);font:var(--font-weight-body) var(--text-body)/var(--leading-body) var(--font-body)}` +
      `.${prefix}-${i}:hover{color:var(--color-primary);box-shadow:var(--shadow-sm)}` +
      (i % 4 === 0
        ? `@media (min-width:${640 + 16 * i}px){.${prefix}-${i}{flex-direction:row;padding:var(--spacing-lg)}}`
        : "");
    rules.push(rule);
    size += rule.length;
  }
  return rules.join("\n");
}

/**
 * The SQL expression of a page's article body (`p.title` in scope): the
 * fixture's 0.6 KB of lorem ipsum, or about `kb` KB of paragraphs that
 * differ per page, so they compress like text and not like one repeated
 * sentence, each linking one of `linked` (page ids) as a page reference
 * (`caelo:page/<id>`, as an editor's link is stored).
 */
export function articleBodySql(kb: number | null, linked: readonly string[]): string {
  if (kb === null) return "'<p>' || repeat('Lorem ipsum dolor sit amet. ', 20) || '</p>'";
  if (linked.length === 0 || linked.some((id) => !/^[0-9a-f-]{36}$/.test(id))) {
    throw new Error("--article-kb needs the page ids its articles link");
  }
  // One paragraph is about 250 bytes.
  const paragraphs = Math.max(1, Math.round((kb * 1024) / 250));
  return `(SELECT string_agg(
             '<p>' || p.title || ', part ' || k || ': ' || md5(p.title || k) ||
             ' shows how a team ships pages with fewer mistakes, ' ||
             '<a href="caelo:page/' || (ARRAY['${linked.join("','")}'])[1 + k % ${linked.length}] || '">' ||
             'related ' || left(md5(k || p.title), 8) || '</a>' ||
             ' and keeps its site fast for every visitor.</p>', '' ORDER BY k)
           FROM generate_series(1, ${paragraphs}) k)`;
}
