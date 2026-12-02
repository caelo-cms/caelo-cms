// SPDX-License-Identifier: MPL-2.0

/** Epic #1893 part C — the newsletter plugin's mails pass the SDK's mail checks. */

import { describe, expect, it } from "bun:test";
import { checkMails, pluginMails } from "@caelo-cms/plugin-sdk";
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
});
