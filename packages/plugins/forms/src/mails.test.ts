// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the forms plugin's mails pass the SDK's mail checks against
 * the plugin's own tables and manifest.
 */

import { describe, expect, it } from "bun:test";
import { checkMails, manifestFromDefinition, pluginMails } from "@caelo-cms/plugin-sdk";
import formsPlugin from "./index.js";
import { formsMails } from "./mails.js";
import { FORMS_TABLES } from "./tables.js";

describe("forms mails", () => {
  it("are valid declarations that resolve against the plugin's tables", () => {
    expect(pluginMails.safeParse(formsMails).success).toBe(true);
    const manifest = manifestFromDefinition(formsPlugin);
    const issues: string[] = [];
    checkMails(
      {
        mails: formsMails,
        tables: FORMS_TABLES,
        requires: manifest.requires,
        requestedCapabilities: manifest.requestedCapabilities,
        capabilityConstraints: manifest.capabilityConstraints,
      },
      (path, message) => issues.push(`${path.join(".")}: ${message}`),
    );
    expect(issues).toEqual([]);
  });

  it("mail per form, the answers by the form's switch, the visitor as Reply-To (#1848)", () => {
    const m = formsMails.new_submission;
    expect(m.on.insert).toBe("form_submissions");
    expect(m.to.team.table).toBe("form_notifications");
    expect(m.rowValues.switch).toEqual({
      table: "forms",
      match: { slug: "form_slug" },
      column: "mail_answers",
    });
    expect(m.replyTo.field).toBe("data.email");
    expect(m.template.subject).not.toContain("row.");
  });
});
