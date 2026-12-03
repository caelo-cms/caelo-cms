// SPDX-License-Identifier: MPL-2.0

/**
 * The mails of the comments plugin (epic #1893 part C, docs/dev/mail.md;
 * the comments half of #1525).
 *
 * `new_comment` tells the team about every comment waiting for moderation,
 * with its text (marked as visitor input). The live gateway sends it inside
 * the visitor's request; past the team budget the team gets one summary an
 * hour instead. Staging mails only the site's own accounts.
 *
 * The plugin's `comments` table (collect) takes `page_id`, `author_name`
 * and `content` from visitors; `status` is the team's (empty while a
 * comment waits). The config leaf `notify` (type `emails`) holds the
 * team's addresses, set by the Owner; empty sends nothing. Imported
 * comments send no mail.
 */

import type { PluginMails } from "@caelo-cms/plugin-sdk";

/** The comments plugin's declared mails. */
export const commentsMails = {
  new_comment: {
    description: "Tells the team about a new comment that waits for moderation, with its text.",
    on: { insert: "comments" },
    to: { team: "notify" },
    rowValues: true,
    template: {
      subject: "A new comment waits for moderation on {{site.name}}",
      text: [
        "A visitor wrote a comment on {{site.name}}. It shows on the site once the team approves it.",
        "{{visitor_input}}",
      ],
    },
  },
} satisfies PluginMails;
