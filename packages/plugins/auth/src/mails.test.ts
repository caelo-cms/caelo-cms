// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the auth plugin's mails pass the SDK's mail checks and are
 * the mails the visitor-login blocks name, declared as a block's mails.
 */

import { describe, expect, it } from "bun:test";
import { checkMails, PUBLIC_BLOCK_TABLE_CONTRACTS, pluginMails } from "@caelo-cms/plugin-sdk";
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

  it("declares every mail a visitor-login block names, as a block's mail", () => {
    const named = Object.entries(PUBLIC_BLOCK_TABLE_CONTRACTS)
      .filter(([block]) => block.startsWith("visitor-auth."))
      .flatMap(([, contract]) => contract?.mails ?? []);
    expect(named.sort()).toEqual(Object.keys(authMails).sort());
    for (const name of named) {
      const decl = authMails[name as keyof typeof authMails];
      expect(decl.on).toEqual({ send: true });
      expect(decl.to).toEqual({ recipient: true });
    }
  });
});
