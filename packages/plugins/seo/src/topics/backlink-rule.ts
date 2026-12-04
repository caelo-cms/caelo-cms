// SPDX-License-Identifier: MPL-2.0

/**
 * #1759 — article ↔ topic page: a page carrying a term whose topic page
 * exists links back to that topic page. The topic page lists the article
 * (its page query); the article's term chip leads readers and crawlers to
 * the topic. Only when the topic page exists: a term without one has no URL
 * and nothing to link (maintainer decision: curated topic pages only).
 *
 * Objective (the link is on the staged page or not), reported as a warning:
 * the page works without it.
 */

import type { PluginAuditFinding } from "@caelo-cms/plugin-sdk";
import type { SeoAuditRule } from "../checks/index.js";

/** A path without its trailing slash (the root stays `/`). */
function bare(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * The `topic-backlink` rule family, one page at a time from the content
 * feed: the page's terms and links (its output facts, links with the page
 * they lead to) against the run's topic pages (the vocabularies, read once
 * per run). A vocabulary change that gives a term a topic page reaches
 * pages whose HTML did not change through the plugin's own full pass
 * (../feed.ts asks for one when the topic pages change).
 */
export const TOPIC_BACKLINK_RULES: SeoAuditRule = {
  name: "topic-pages",
  page: ({ audit, output }, { topics }) => {
    const linkedIds = new Set(
      output.links.flatMap((l) => (l.targetPageId ? [l.targetPageId] : [])),
    );
    const linkedPaths = new Set(
      audit.links.flatMap((l) => (l.path === null ? [] : [bare(l.path)])),
    );
    const own = bare(output.path);
    const missing = new Map<string, string>();
    for (const [vocab, ids] of Object.entries(output.terms)) {
      for (const id of ids) {
        const topic = topics.get(`${vocab}/${id}`);
        if (!topic) continue;
        if (
          topic.pageId !== null &&
          (topic.pageId === output.pageId || linkedIds.has(topic.pageId))
        )
          continue;
        if (topic.path !== null && (bare(topic.path) === own || linkedPaths.has(bare(topic.path))))
          continue;
        missing.set(topic.path ?? topic.pageId ?? id, topic.name);
      }
    }
    const findings: PluginAuditFinding[] = [];
    for (const [where, name] of missing) {
      findings.push({
        rule: "topic-backlink",
        severity: "warning",
        pageId: output.pageId,
        message: `Topic page not linked: the page carries the term "${name}", whose topic page ${where} lists it, but does not link back to it.`,
        fix: {
          tool: "update_modules_many",
          hint: "show the page's terms as chips that link their overview page ({{#page.terms.<vocabulary>}}{{#link}}<a href=\"{{link}}\">{{name}}</a>{{/link}}{{/page.terms.<vocabulary>}}) in the page type's template",
        },
      });
    }
    return findings;
  },
};
