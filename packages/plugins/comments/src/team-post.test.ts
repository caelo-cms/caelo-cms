// SPDX-License-Identifier: MPL-2.0

/**
 * #1329, epic #1893 — a team post goes into the comments table approved,
 * marked as the team's and with who posted it; its page is named by id or
 * by words; markup and ambiguous words are refused with the next step.
 * The template shows the badge for a team post only.
 */

import { describe, expect, it } from "bun:test";
import type { PluginAdminQuery, PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { COMMENT_SECTION, COMMENTS_TABLES } from "./data.js";
import plugin from "./index.js";
import { postTeamComment } from "./team-post.js";

const PAGE = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const AI = "33333333-3333-4333-8333-333333333333";

function world(found: { id: string; title: string; path: string }[] = []) {
  const inserted: Record<string, unknown>[] = [];
  const searched: unknown[] = [];
  const q = {
    insert: async (_table: string, row: Record<string, unknown>) => {
      inserted.push(row);
      return { id: "c1" };
    },
  } as unknown as PluginAdminQuery;
  const ctx = (invocation: Record<string, unknown>) =>
    ({
      invocation,
      cms: {
        call: async (op: string, input: unknown) => {
          searched.push([op, input]);
          return { pages: found };
        },
      },
    }) as unknown as PluginContextTier1;
  return { q, ctx, inserted, searched };
}

describe("post_team_comment (#1329)", () => {
  it("writes an approved team post with the human a chat belongs to", async () => {
    const w = world();
    const r = await postTeamComment(
      w.ctx({ origin: "chat", actorId: AI, operatorActorId: OWNER }),
      w.q,
      { page: PAGE, authorName: "Anna", content: "Thanks!" },
    );
    expect(r).toEqual({ commentId: "c1", pageId: PAGE });
    expect(w.inserted[0]).toMatchObject({
      page_id: PAGE,
      author_name: "Anna",
      content: "Thanks!",
      status: "approved",
      team_post: true,
      posted_by: OWNER,
    });
    expect(w.searched).toEqual([]);
  });

  it("finds the page by words when exactly one page matches", async () => {
    const w = world([{ id: PAGE, title: "Pricing", path: "/pricing/" }]);
    const r = await postTeamComment(w.ctx({ origin: "owner-panel", actorId: OWNER }), w.q, {
      page: "pricing",
      authorName: "Anna",
      content: "See the new plans.",
    });
    expect(r.pageId).toBe(PAGE);
    expect(w.searched).toEqual([["pages.search", { query: "pricing", limit: 3 }]]);
  });

  it("refuses no match, several matches and markup, naming the next step", async () => {
    const none = world();
    await expect(
      postTeamComment(none.ctx({ origin: "owner-panel", actorId: OWNER }), none.q, {
        page: "nothing",
        authorName: "Anna",
        content: "x",
      }),
    ).rejects.toThrow('no page matches "nothing": give words of its title or address, or its id');
    const two = world([
      { id: PAGE, title: "Pricing", path: "/pricing/" },
      { id: OWNER, title: "Pricing archive", path: "/pricing/archive/" },
    ]);
    await expect(
      postTeamComment(two.ctx({ origin: "owner-panel", actorId: OWNER }), two.q, {
        page: "pricing",
        authorName: "Anna",
        content: "x",
      }),
    ).rejects.toThrow('"Pricing" (/pricing/), "Pricing archive" (/pricing/archive/)');
    const tags = world();
    await expect(
      postTeamComment(tags.ctx({ origin: "owner-panel", actorId: OWNER }), tags.q, {
        page: PAGE,
        authorName: "Anna",
        content: "<b>hi</b>",
      }),
    ).rejects.toThrow("the text holds HTML tags");
    expect(tags.inserted).toEqual([]);
  });

  it("is declared for the team only: visitors insert no mark, the template shows the badge", () => {
    const table = COMMENTS_TABLES.comments;
    expect(table.visitors.insert).not.toContain("team_post");
    expect(table.team.insert).toContain("team_post");
    expect(COMMENT_SECTION.html).toContain(
      '{{#team_post}} <span class="comment-team">{{team_label}}</span>{{/team_post}}',
    );
    const tool = plugin.tools?.find((t) => t.name === "post_team_comment");
    expect(tool?.operationName).toBe("post_team");
    expect(plugin.operations.post_team).toBeDefined();
  });
});
