// SPDX-License-Identifier: MPL-2.0

/** Epic #1893 part C — the auth plugin's mails pass the SDK's mail checks. */

import { describe, expect, it } from "bun:test";
import { checkMails, pluginMails } from "@caelo-cms/plugin-sdk";
import { authMails } from "./mails.js";

const write = (name: string, ...required: string[]) => ({
  name,
  kind: "write",
  inputJsonSchema: {
    type: "object",
    properties: Object.fromEntries(required.map((r) => [r, { type: "string" }])),
    required,
  },
});

describe("auth mails", () => {
  it("are valid declarations that resolve against the plugin's operations", () => {
    expect(pluginMails.safeParse(authMails).success).toBe(true);
    const issues: string[] = [];
    checkMails(
      {
        mails: authMails,
        publicOperations: [
          write("signup", "email", "password"),
          write("verify_email", "token", "password"),
          write("request_password_reset", "email"),
          write("reset_password", "token", "newPassword"),
        ],
        requires: ["email"],
        requestedCapabilities: ["email"],
        capabilityConstraints: { email: { maxDailySends: 1000 } },
      },
      (path, message) => issues.push(`${path.join(".")}: ${message}`),
    );
    expect(issues).toEqual([]);
  });
});
