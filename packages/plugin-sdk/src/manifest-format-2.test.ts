// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a format-2 manifest end to end: `manifestFromDefinition`
 * carries `tables`, declared list sources, module templates and mails, and
 * the manifest checks run the new lints and resolve run references against
 * `tables`.
 */

import { describe, expect, it } from "bun:test";
import { manifestFromDefinition, type PluginTables } from "./index.js";

const tables = {
  forms: {
    description: "Form definitions the editors build.",
    columns: { title: "string", fields: "jsonb", policy: "int" },
    direction: { publish: { when: "release", columns: ["title", "fields", "policy"] } },
  },
  submissions: {
    description: "What visitors sent through a form.",
    columns: {
      page_id: "uuid",
      form_id: "uuid",
      answers: { fields: { table: "forms", key: "id", definition: "fields", rowKey: "form_id" } },
      contact: "email",
      status: "enum:new,approved,spam",
      author: "string",
    },
    direction: { collect: { within: "24h" } },
    visitors: { insert: ["page_id", "form_id", "answers", "contact", "author"] },
    team: { update: ["status"], delete: true },
    retention: { live: "365d" },
    dailyCap: 5000,
    indexes: [["form_id", "created_at"]],
  },
} satisfies PluginTables;

const base = {
  slug: "forms",
  version: "2.0.0",
  tier: 1 as const,
  manifestFormat: 2 as const,
  schema: {},
  tables,
  operations: { tidy: async () => ({}) },
  requires: ["email" as const],
  requestedCapabilities: ["email" as const, "list_sources" as const],
  capabilityConstraints: { email: { maxDailySends: 1000 } },
  config: {
    notify: {
      type: "emails" as const,
      label: "Notify",
      description: "Who hears about new submissions.",
      effect: "none" as const,
      default: [],
    },
  },
  listSources: [
    {
      name: "approved_entries",
      label: "Approved entries",
      description: "The approved entries of this page, newest first.",
      from: {
        table: "submissions",
        key: { page: "page_id" },
        where: { status: "approved" },
        order: [{ column: "created_at", dir: "desc" as const }],
        max: 100,
      },
      fields: { author: { column: "author", type: "text" as const, label: "Author" } },
    },
  ],
  moduleTemplates: [
    {
      name: "entry-list",
      description: "The approved entries under a page.",
      kind: "content" as const,
      html: "<ul>{{#approved_entries}}<li>{{author}}</li>{{/approved_entries}}</ul>",
      css: "",
      fields: [],
      sources: ["approved_entries"],
    },
  ],
  mails: {
    new_submission: {
      description: "Tells the team about a new submission.",
      on: { insert: "submissions" },
      to: { team: "notify" },
      replyTo: { field: "contact" },
      rowValues: true,
      template: { subject: "New submission", text: ["{{visitor_input}}"] },
    },
    receipt: {
      description: "Confirms a submission to the visitor.",
      on: { insert: "submissions" },
      to: { field: "contact" },
      template: { subject: "Thank you", text: ["We received your message."] },
    },
  },
};

describe("format-2 manifest", () => {
  it("carries tables, declared sources, module templates and mails", () => {
    const m = manifestFromDefinition(base);
    expect(m.manifestFormat).toBe(2);
    expect(Object.keys(m.tables ?? {})).toEqual(["forms", "submissions"]);
    expect(m.listSources?.[0]?.name).toBe("approved_entries");
    expect(m.moduleTemplates?.[0]?.name).toBe("entry-list");
    expect(Object.keys(m.mails ?? {})).toEqual(["new_submission", "receipt"]);
  });

  it("asks for manifestFormat: 2 when tables are declared without it", () => {
    const { manifestFormat: _, ...rest } = base;
    expect(() => manifestFromDefinition(rest)).toThrow("set manifestFormat: 2");
  });

  it("refuses format-1 fields next to tables", () => {
    expect(() =>
      manifestFromDefinition({ ...base, adminSchema: { extra: { a: "string" } } }),
    ).toThrow("adminSchema is manifest format 1");
  });

  it("resolves run references against tables and names tables in the message", () => {
    expect(
      manifestFromDefinition({ ...base, aiReadableTables: ["forms"] }).aiReadableTables,
    ).toEqual(["forms"]);
    expect(() => manifestFromDefinition({ ...base, aiReadableTables: ["gone"] })).toThrow(
      "which tables does not declare",
    );
  });

  it("does not count declared sources as a render point code answers", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: { listSources: { tables: ["submissions"] } },
      }),
    ).toThrow("renderOwnRows.listSources names a render point the plugin does not answer");
  });

  it("names both list source shapes when an entry has neither", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        listSources: [{ name: "x", label: "X", description: "D" } as never],
      }),
    ).toThrow("(answered by listSourcesOperation) or");
  });

  it("reads the consent policy version from a published column", () => {
    const consentProvider = {
      policyVersion: { table: "forms", column: "policy" },
      strictness: ["strict"],
    };
    expect(manifestFromDefinition({ ...base, consentProvider }).consentProvider).toBeDefined();
    expect(() =>
      manifestFromDefinition({
        ...base,
        consentProvider: {
          ...consentProvider,
          policyVersion: { table: "submissions", column: "status" },
        },
      }),
    ).toThrow("which tables.submissions does not publish");
  });

  it("runs the mail lints", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        mails: { ...base.mails, receipt: { ...base.mails.receipt, rowValues: true } },
      }),
    ).toThrow("only team mails carry visitor content");
  });

  describe('a table of writes: "approved"', () => {
    const recipients = {
      description: "Who gets a mail for each new message of a form.",
      columns: { form_id: "uuid", addresses: { list: "email", max: 5 } },
      direction: { adminOnly: { draft: false } },
      writes: "approved",
      indexes: [["form_id"]],
    } satisfies PluginTables[string];
    const gated = {
      ...base,
      tables: { ...tables, recipients },
      operations: { ...base.operations, set_recipients: async () => ({}) },
      tools: [
        {
          name: "set_recipients",
          description: "TWO-STEP: sets who gets the mails once a person approves.",
          operationName: "set_recipients",
          inputJsonSchema: { type: "object" },
          approvalMode: "user-approval" as const,
        },
      ],
    };

    it("is carried into the manifest, so the digest covers it", () => {
      expect(manifestFromDefinition(gated).tables?.recipients?.writes).toBe("approved");
    });

    it("needs an approval-gated tool or an admin page", () => {
      expect(() =>
        manifestFromDefinition({
          ...gated,
          tools: gated.tools.map(({ approvalMode: _, ...t }) => t),
        }),
      ).toThrow(/nobody could change .*recipients/);
    });

    it("is never what a draft pass removes rows of on its own", () => {
      const feed = (keepWhenGone?: true) => ({
        ...gated,
        requestedCapabilities: [
          ...base.requestedCapabilities,
          "change_journal" as const,
          "cms_admin" as const,
        ],
        operations: { ...gated.operations, feed: async () => ({}) },
        contentFeed: {
          operation: "feed",
          subscriptions: [
            {
              name: "pages",
              feed: "draft" as const,
              items: "pages" as const,
              lines: "main" as const,
              ownRows: [
                { table: "recipients", key: "form_id", ...(keepWhenGone ? { keepWhenGone } : {}) },
              ],
            },
          ],
        },
      });
      expect(() => manifestFromDefinition(feed())).toThrow(
        /contentFeed ownRows names .*recipients.*, which changes only with a person's approval/,
      );
      expect(manifestFromDefinition(feed(true)).contentFeed?.subscriptions[0]?.name).toBe("pages");
    });
  });
});
