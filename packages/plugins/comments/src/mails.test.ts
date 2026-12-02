// SPDX-License-Identifier: MPL-2.0

/** Epic #1893 part C — the comments plugin's mails pass the SDK's mail checks. */

import { describe, expect, it } from "bun:test";
import { checkMails, pluginMails } from "@caelo-cms/plugin-sdk";
import { commentsMails } from "./mails.js";

describe("comments mails", () => {
  it("are valid declarations that resolve against the plugin's table and config", () => {
    expect(pluginMails.safeParse(commentsMails).success).toBe(true);
    const issues: string[] = [];
    checkMails(
      {
        mails: commentsMails,
        tables: {
          comments: {
            description: "Comments visitors wrote.",
            columns: {
              page_id: "string",
              author_name: "string",
              content: "text",
              status: "enum:pending,approved,rejected,spam",
            },
            direction: { collect: { within: "1h" } },
            visitors: { insert: ["page_id", "author_name", "content"] },
          },
        },
        config: {
          notify: {
            type: "emails",
            label: "Mail new comments to",
            description: "The team's addresses.",
            effect: "none",
            default: [],
          },
        },
        requires: ["email"],
        requestedCapabilities: ["email"],
        capabilityConstraints: { email: { maxDailySends: 1000 } },
      },
      (path, message) => issues.push(`${path.join(".")}: ${message}`),
    );
    expect(issues).toEqual([]);
  });
});
