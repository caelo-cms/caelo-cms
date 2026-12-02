// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the newsletter plugin's mails pass the SDK's mail checks,
 * and the confirmation is declared as the double-opt-in block's mail.
 */

import { describe, expect, it } from "bun:test";
import { checkMails, PUBLIC_BLOCK_TABLE_CONTRACTS, pluginMails } from "@caelo-cms/plugin-sdk";
import { newsletterMails } from "./mails.js";

const write = (name: string, ...required: string[]) => ({
  name,
  kind: "write",
  inputJsonSchema: {
    type: "object",
    properties: Object.fromEntries(required.map((r) => [r, { type: "string" }])),
    required,
  },
});

describe("newsletter mails", () => {
  it("are valid declarations that resolve against the plugin's operations", () => {
    expect(pluginMails.safeParse(newsletterMails).success).toBe(true);
    const issues: string[] = [];
    checkMails(
      {
        mails: newsletterMails,
        publicOperations: [
          write("subscribe", "email"),
          write("confirm", "token"),
          write("unsubscribe", "token"),
        ],
        mailUnsubscribe: { operation: "unsubscribe" },
        requires: ["email"],
        requestedCapabilities: ["email"],
        capabilityConstraints: { email: { maxDailySends: 1000 } },
      },
      (path, message) => issues.push(`${path.join(".")}: ${message}`),
    );
    expect(issues).toEqual([]);
  });

  it("declares the double opt-in's confirmation as the block's mail", () => {
    // The block names the mail its `options.mail` gives.
    expect(PUBLIC_BLOCK_TABLE_CONTRACTS["double-opt-in.subscribe"]?.mails).toEqual(["<mail>"]);
    expect(newsletterMails.confirm_subscription.on).toEqual({ send: true });
    expect(newsletterMails.confirm_subscription.to).toEqual({ recipient: true });
  });
});
