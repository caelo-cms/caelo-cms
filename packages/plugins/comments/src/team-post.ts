// SPDX-License-Identifier: MPL-2.0

/**
 * #1329, epic #1893 — a team post: a comment a team member writes under a
 * page from the admin (the panel's form) or the AI writes for one
 * (`post_team_comment`), e.g. the site owner answering a question.
 *
 * It goes straight into the admin table, approved, with `team_post` set,
 * so the comment section shows it with the team badge from the next
 * plugin-data tick (no Publish live). It never passes the outside table,
 * so no visitor can forge a post that looks like the team's. Routine
 * content: no approval card, like a moderation decision.
 *
 * The page is named by its id, or by words of its title or address
 * (`pages.search`): the panel's user knows the page, not its id.
 */

import type { PluginAdminQuery, PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { z } from "zod";
import { MAX_AUTHOR_LENGTH, MAX_CONTENT_LENGTH } from "./runtime.js";

/** Markup in a team post: the page shows text, so tags would show as text. */
const MARKUP = /<\/?[a-z][a-z0-9]*(?:\s[^<>]*)?\/?>/i;

/** `post_team_comment`: the page, the name it shows under, the text. */
export const teamPostInput = z
  .object({
    page: z.string().trim().min(1).max(200),
    authorName: z.string().trim().min(1).max(MAX_AUTHOR_LENGTH),
    content: z.string().trim().min(1).max(MAX_CONTENT_LENGTH),
  })
  .strict();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The pages `pages.search` answers with (the fields this file reads). */
interface FoundPage {
  readonly id: string;
  readonly title: string;
  readonly path?: string | null;
}

/** The page a post goes under: its id as given, or the one page the words name. */
async function pageOf(ctx: PluginContextTier1, page: string): Promise<string> {
  if (UUID.test(page)) return page.toLowerCase();
  if (!ctx.cms) throw new Error("comments: finding a page by its words needs the cms_admin grant");
  const { pages } = await ctx.cms.call<{ query: string; limit: number }, { pages: FoundPage[] }>(
    "pages.search",
    { query: page, limit: 3 },
  );
  const [first, second] = pages;
  if (!first)
    throw new Error(
      `no page matches "${page}": give words of its title or address, or its id (list_pages shows them)`,
    );
  if (second) {
    const named = pages.map((p) => `"${p.title}"${p.path ? ` (${p.path})` : ""}`).join(", ");
    throw new Error(
      `"${page}" names more than one page (${named}${pages.length > 2 ? ", …" : ""}): give more words of its title or address, or its id`,
    );
  }
  return first.id;
}

/**
 * Write a team post: approved at once, marked as the team's, with the
 * actor who posted it (the human a chat belongs to, not the AI actor).
 *
 * @returns the new comment's id and the page it went under
 */
export async function postTeamComment(
  ctx: PluginContextTier1,
  q: PluginAdminQuery,
  args: unknown,
): Promise<{ commentId: string; pageId: string }> {
  const input = teamPostInput.parse(args);
  if (MARKUP.test(input.content) || MARKUP.test(input.authorName))
    throw new Error(
      "post_team_comment: the text holds HTML tags; the page shows plain text, so write it without tags (line breaks are kept)",
    );
  const pageId = await pageOf(ctx, input.page);
  const postedBy = ctx.invocation.operatorActorId ?? ctx.invocation.actorId;
  const row = await q.insert("comments", {
    page_id: pageId,
    author_name: input.authorName,
    content: input.content,
    status: "approved",
    submitted_at: new Date().toISOString(),
    team_post: true,
    // The host keeps an actor's id only when it is a real uuid (a system
    // call's fixed actor is not): the post is the team's either way.
    ...(z.string().uuid().safeParse(postedBy).success ? { posted_by: postedBy } : {}),
  });
  return { commentId: row.id, pageId };
}
