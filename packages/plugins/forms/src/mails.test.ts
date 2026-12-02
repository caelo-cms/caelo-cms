// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part C — the forms plugin's mails pass the SDK's mail checks
 * against the tables they need (package D declares them in the manifest).
 */

import { describe, expect, it } from "bun:test";
import { checkMails, pluginMails } from "@caelo-cms/plugin-sdk";
import { formsMails } from "./mails.js";

const tables = {
  forms: {
    description: "Form definitions.",
    columns: { slug: "string", schema_json: "jsonb" },
    direction: { publish: { when: "release", columns: ["slug", "schema_json"] } },
  },
  submissions: {
    description: "What visitors sent.",
    columns: {
      form_slug: "string",
      page_id: "string",
      data: {
        fields: { table: "forms", key: "slug", definition: "schema_json", rowKey: "form_slug" },
      },
      status: "enum:new,read,archived,spam",
    },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["form_slug", "page_id", "data"] },
    team: { update: ["status"], delete: true },
  },
  form_notifications: {
    description: "Who each form's messages are mailed to.",
    columns: { form_slug: "string", addresses: { list: "email", max: 5 } },
    direction: { adminOnly: { draft: false } },
  },
} as const;

describe("forms mails", () => {
  it("are valid declarations that resolve against the plugin's tables", () => {
    expect(pluginMails.safeParse(formsMails).success).toBe(true);
    const issues: string[] = [];
    checkMails(
      {
        mails: formsMails,
        tables,
        requires: ["email"],
        requestedCapabilities: ["email"],
        capabilityConstraints: { email: { maxDailySends: 1000 } },
      },
      (path, message) => issues.push(`${path.join(".")}: ${message}`),
    );
    expect(issues).toEqual([]);
  });

  it("mail per form, with the full message and the visitor as Reply-To (#1848)", () => {
    const m = formsMails.new_submission;
    expect(m.to.team.table).toBe("form_notifications");
    expect(m.rowValues).toBe(true);
    expect(m.replyTo.field).toBe("data.email");
    expect(m.template.subject).not.toContain("row.");
  });
});
