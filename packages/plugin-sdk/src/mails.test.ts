// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — declared mails: the schema, the placeholder scan and every
 * rule of `checkMails`.
 */

import { describe, expect, it } from "bun:test";
import { type PluginConfigSchema, pluginConfigSchema } from "./config.js";
import {
  checkMails,
  mailCarriesRow,
  mailLinkOperation,
  mailPlaceholders,
  mailRecipientKind,
  mailTemplateProblems,
  type PluginMailDecl,
  type PluginMails,
  pluginMailDecl,
  pluginMails,
} from "./mails.js";
import { type PluginTables, pluginTables } from "./tables.js";

const tables = pluginTables.parse({
  forms: {
    description: "Form definitions.",
    columns: {
      title: "string",
      fields: "jsonb",
      notify: { list: "email", max: 5 },
      include_values: "bool",
    },
    direction: { publish: { when: "release", columns: ["title", "fields"] } },
  },
  submissions: {
    description: "Form submissions.",
    columns: {
      form_id: "uuid",
      answers: { fields: { table: "forms", key: "id", definition: "fields", rowKey: "form_id" } },
      contact: "email",
      status: "enum:new,spam",
    },
    direction: { collect: { within: "24h" } },
    visitors: { insert: ["form_id", "answers", "contact"] },
    retention: { live: "365d" },
    dailyCap: 100,
  },
  log: {
    description: "Admin log.",
    columns: { note: "text" },
    direction: { adminOnly: { draft: false } },
  },
}) as PluginTables;

const config: PluginConfigSchema = pluginConfigSchema.parse({
  notify: {
    type: "emails",
    label: "Notify",
    description: "Team addresses.",
    effect: "none",
    default: [],
  },
  heading: {
    type: "string",
    label: "Heading",
    description: "A heading.",
    effect: "pages",
    maxLength: 80,
    default: "Hi",
  },
});

const publicOperations = [
  {
    name: "subscribe",
    kind: "write",
    inputJsonSchema: {
      type: "object",
      properties: { email: { type: "string" } },
      required: ["email"],
    },
  },
  {
    name: "confirm",
    kind: "write",
    inputJsonSchema: {
      type: "object",
      properties: { token: { type: "string" } },
      required: ["token"],
    },
  },
  {
    name: "count",
    kind: "read",
    inputJsonSchema: {
      type: "object",
      properties: { token: { type: "string" } },
      required: ["token"],
    },
  },
  {
    name: "loose",
    kind: "write",
    inputJsonSchema: { type: "object", properties: { token: { type: "string" } } },
  },
];

const teamMail = {
  description: "Tells the team about a new submission.",
  on: { insert: "submissions", unless: { status: "spam" } },
  to: { team: "notify" },
  replyTo: { field: "answers.email" },
  rowValues: { switch: { table: "forms", match: { id: "form_id" }, column: "include_values" } },
  template: {
    subject: "New submission on {{site.name}}",
    text: ["{{visitor_input}}", "Status {{row.status}}"],
  },
} as const;

const receipt = {
  description: "Confirms a submission to the visitor.",
  on: { insert: "submissions" },
  to: { field: "contact" },
  template: { subject: "Thanks", text: ["We received your message on {{site.url}}."] },
} as const;

function problems(mails: Record<string, unknown>, extra: Record<string, unknown> = {}): string[] {
  const parsed = pluginMails.parse(mails) as PluginMails;
  const out: string[] = [];
  checkMails(
    {
      mails: parsed,
      tables,
      config,
      operations: ["send_campaign"],
      publicOperations,
      requires: ["email"],
      requestedCapabilities: ["email"],
      capabilityConstraints: { email: { maxDailySends: 500 } },
      ...extra,
    },
    (path, message) => out.push(`${path.join(".")}: ${message}`),
  );
  return out;
}

describe("mails: the schema", () => {
  it("accepts team, field, request, recipient and table-lookup mails", () => {
    expect(problems({ new_submission: teamMail, receipt })).toEqual([]);
    expect(
      problems(
        {
          per_form: {
            ...teamMail,
            to: { team: { table: "forms", match: { id: "form_id" }, column: "notify" } },
          },
          welcome: {
            description: "Welcome after a sign-up.",
            on: { operation: "subscribe" },
            to: { request: "email" },
            link: "confirm",
            template: { subject: "Confirm", text: ["Confirm here: {{link.url}}"] },
          },
          campaign: {
            description: "A campaign.",
            on: { send: true },
            to: { recipient: true },
            values: { body: { label: "Body", maxLength: 20_000, html: true } },
            template: { subject: "News", text: ["{{values.body}}", "{{mail.unsubscribe_url}}"] },
          },
        },
        { mailUnsubscribe: { operation: "loose" } },
      ),
    ).toEqual([]);
  });

  it("reports the issue of the trigger the value names", () => {
    const r = pluginMailDecl.safeParse({ ...receipt, on: { insert: "Bad Name" } });
    const issue = r.error?.issues[0];
    const where = [...(issue?.path ?? []), issue?.message].join(" ");
    expect(where).toContain("insert");
    expect(where).not.toContain("expected { insert");
  });

  it("caps a plugin at 16 mails", () => {
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`m${i}`, receipt]));
    expect(pluginMails.safeParse(many).success).toBe(false);
  });
});

describe("mailPlaceholders", () => {
  it("finds every placeholder and flags triple braces", () => {
    expect(
      mailPlaceholders({
        subject: "{{ site.name }}",
        text: ["{{row.x}}"],
        html: "<p>{{{raw}}}</p>",
      }),
    ).toEqual({ names: ["site.name", "row.x", "raw"], raw: true });
  });
});

describe("mailPlaceholders reads in linear time (CodeQL js/polynomial-redos)", () => {
  it("reads an open placeholder followed by a long run of blanks quickly, and trims names", () => {
    const t0 = performance.now();
    mailPlaceholders({ subject: `{{{{${"\t".repeat(100_000)}`, text: [] });
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(mailPlaceholders({ subject: "{{  site.name\t}}", text: [] }).names).toEqual([
      "site.name",
    ]);
  });
});

describe("checkMails", () => {
  it("needs requires: [email] and the email capability", () => {
    const out = problems({ receipt }, { requires: [], requestedCapabilities: [] });
    expect(out).toHaveLength(2);
    expect(out.every((p) => p.startsWith("mails:"))).toBe(true);
  });

  it("needs a daily mail cap (#1735)", () => {
    expect(problems({ receipt }, { capabilityConstraints: {} })).toEqual([
      expect.stringContaining(
        "capabilityConstraints.email.maxDailySends: a plugin that declares mails",
      ),
    ]);
  });

  it("checks the trigger", () => {
    const out = problems({
      a: { ...receipt, on: { insert: "nothing" } },
      b: { ...teamMail, on: { insert: "log" } },
      c: { ...teamMail, on: { insert: "submissions", unless: { nope: 1 } } },
      d: { ...receipt, on: { operation: "missing" } },
    });
    expect(out.some((p) => p.startsWith("mails.a.on.insert:"))).toBe(true);
    expect(
      out.some((p) => p.startsWith("mails.b.on.insert:") && p.includes("nobody inserts")),
    ).toBe(true);
    expect(out.some((p) => p.startsWith("mails.c.on.unless.nope:"))).toBe(true);
    expect(out.some((p) => p.startsWith("mails.d.on.operation:"))).toBe(true);
  });

  it("resolves team recipients to an emails leaf or an address column", () => {
    const out = problems({
      leaf: { ...teamMail, to: { team: "heading" } },
      missing: { ...teamMail, to: { team: "nope" } },
      column: {
        ...teamMail,
        to: { team: { table: "forms", match: { id: "form_id" }, column: "title" } },
      },
      match: {
        ...teamMail,
        to: { team: { table: "forms", match: { nope: "gone" }, column: "notify" } },
      },
      visitor_rows: {
        ...teamMail,
        to: { team: { table: "submissions", match: { id: "id" }, column: "contact" } },
      },
    });
    expect(
      out.some(
        (p) =>
          p.startsWith("mails.visitor_rows.to.team.table:") &&
          p.includes("visitors write the rows"),
      ),
    ).toBe(true);
    expect(
      out.some((p) => p.startsWith("mails.leaf.to.team:") && p.includes("a string leaf")),
    ).toBe(true);
    expect(
      out.some((p) => p.startsWith("mails.missing.to.team:") && p.includes("not a leaf")),
    ).toBe(true);
    expect(out.some((p) => p.startsWith("mails.column.to.team.column:"))).toBe(true);
    expect(out.filter((p) => p.startsWith("mails.match.to.team.match.nope:"))).toHaveLength(2);
  });

  it("needs an address column for field recipients and an input for request recipients", () => {
    const out = problems({
      notemail: { ...receipt, to: { field: "status" } },
      notfields: { ...receipt, to: { field: "contact.email" } },
      notrow: { ...receipt, on: { operation: "subscribe" } },
      noop: { ...receipt, to: { request: "email" } },
      noinput: { ...receipt, on: { operation: "subscribe" }, to: { request: "address" } },
      norecipient: { ...receipt, to: { recipient: true } },
    });
    expect(
      out.some((p) => p.startsWith("mails.notemail.to.field:") && p.includes("email column")),
    ).toBe(true);
    expect(
      out.some(
        (p) => p.startsWith("mails.notfields.to.field:") && p.includes("not a fields column"),
      ),
    ).toBe(true);
    expect(
      out.some((p) => p.startsWith("mails.notrow.to.field:") && p.includes("on: { insert")),
    ).toBe(true);
    expect(out.some((p) => p.startsWith("mails.noop.to.request:"))).toBe(true);
    expect(
      out.some(
        (p) => p.startsWith("mails.noinput.to.request:") && p.includes('takes no "address"'),
      ),
    ).toBe(true);
    expect(out.some((p) => p.startsWith("mails.norecipient.to.recipient:"))).toBe(true);
  });

  it("keeps visitor content and replies to team mails", () => {
    const out = problems({
      reply: { ...receipt, replyTo: { field: "contact" } },
      rows: { ...receipt, rowValues: true },
      text: {
        ...receipt,
        template: { subject: "Hi", text: ["{{row.contact}}", "{{visitor_input}}"] },
      },
    });
    expect(out.some((p) => p.startsWith("mails.reply.replyTo:"))).toBe(true);
    expect(out.some((p) => p.startsWith("mails.rows.rowValues:"))).toBe(true);
    expect(out.filter((p) => p.startsWith("mails.text.template:"))).toHaveLength(2);
  });

  it("needs rowValues for row placeholders even in team mails, and a real column", () => {
    const out = problems({
      plain: { ...teamMail, rowValues: false },
      column: { ...teamMail, template: { subject: "x", text: ["{{row.nope}}"] } },
    });
    expect(out.filter((p) => p.startsWith("mails.plain.template:"))).toHaveLength(2);
    expect(out.some((p) => p.startsWith("mails.column.template:") && p.includes('"nope"'))).toBe(
      true,
    );
  });

  it("needs a bool switch column on site content", () => {
    const out = problems({
      sw: {
        ...teamMail,
        rowValues: { switch: { table: "forms", match: { id: "form_id" }, column: "title" } },
      },
      log: {
        ...teamMail,
        rowValues: { switch: { table: "log", match: { id: "form_id" }, column: "note" } },
      },
    });
    expect(out.some((p) => p.startsWith("mails.sw.rowValues.switch.column:"))).toBe(true);
    expect(
      out.some(
        (p) => p.startsWith("mails.log.rowValues.switch.table:") && p.includes("site content"),
      ),
    ).toBe(true);
  });

  it("links only to a public write operation that requires token", () => {
    const out = problems({
      read: { ...receipt, link: "count" },
      loose: { ...receipt, link: "loose" },
      gone: { ...receipt, link: "nothing" },
      ok: { ...receipt, link: "confirm", template: { subject: "x", text: ["{{link.url}}"] } },
    });
    expect(out.some((p) => p.startsWith("mails.read.link:") && p.includes("write operation"))).toBe(
      true,
    );
    expect(out.some((p) => p.startsWith("mails.loose.link:") && p.includes('"token"'))).toBe(true);
    expect(out.some((p) => p.startsWith("mails.gone.link:"))).toBe(true);
    expect(out.some((p) => p.startsWith("mails.ok."))).toBe(false);
  });

  it("checks values, the link and unsubscribe placeholders, and unknown or raw placeholders", () => {
    const out = problems({
      values: { ...receipt, values: { body: { label: "Body", maxLength: 100 } } },
      slot: { ...receipt, template: { subject: "x", text: ["{{values.body}}"] } },
      link: { ...receipt, template: { subject: "x", text: ["{{link.url}}"] } },
      unsub: { ...receipt, template: { subject: "x", text: ["{{mail.unsubscribe_url}}"] } },
      unknown: { ...receipt, template: { subject: "{{page.title}}", text: ["x"] } },
      raw: { ...receipt, template: { subject: "{{{site.name}}}", text: ["x"] } },
    });
    expect(out.some((p) => p.startsWith("mails.values.values:"))).toBe(true);
    expect(
      out.some((p) => p.startsWith("mails.slot.template:") && p.includes("declare it in values")),
    ).toBe(true);
    expect(
      out.some((p) => p.startsWith("mails.link.template:") && p.includes("declare link")),
    ).toBe(true);
    expect(
      out.some((p) => p.startsWith("mails.unsub.template:") && p.includes("mailUnsubscribe")),
    ).toBe(true);
    expect(
      out.some((p) => p.startsWith("mails.unknown.template:") && p.includes("unknown placeholder")),
    ).toBe(true);
    expect(
      out.some((p) => p.startsWith("mails.raw.template:") && p.includes("always escaped")),
    ).toBe(true);
  });

  it("limits the HTML body", () => {
    const out = problems({
      big: { ...receipt, template: { ...receipt.template, html: "x".repeat(102_401) } },
    });
    expect(out[0]).toStartWith("mails.big.template.html:");
  });
});

describe("checkMails: links and subjects (part C)", () => {
  it("takes a link as an operation name or as a button with a done text", () => {
    const out = problems({
      named: {
        ...receipt,
        link: { operation: "confirm", label: "Confirm", done: "Confirmed." },
        template: { subject: "x", text: ["Open {{link.url}}"] },
      },
    });
    expect(out).toEqual([]);
  });

  it("needs the link's operation to require every field the page sends", () => {
    const link = {
      operation: "confirm",
      label: "Set password",
      done: "Done.",
      fields: [{ name: "newPassword", label: "New password", type: "password" }],
    };
    const linking = { ...receipt, link, template: { subject: "x", text: ["{{link.url}}"] } };
    expect(
      problems({ reset: linking }).some(
        (p) => p.startsWith("mails.reset.link:") && p.includes('"newPassword"'),
      ),
    ).toBe(true);
    const takesIt = {
      name: "confirm",
      kind: "write",
      inputJsonSchema: {
        type: "object",
        properties: { token: { type: "string" }, newPassword: { type: "string" } },
        required: ["token", "newPassword"],
      },
    };
    expect(
      problems(
        { reset: linking },
        { publicOperations: [...publicOperations.filter((o) => o.name !== "confirm"), takesIt] },
      ),
    ).toEqual([]);
  });

  it("needs {{link.url}} in the text of a linking mail", () => {
    const out = problems({
      htmlonly: {
        ...receipt,
        link: "confirm",
        template: { subject: "x", text: ["Hello"], html: '<a href="{{link.url}}">Go</a>' },
      },
    });
    expect(out.some((p) => p.startsWith("mails.htmlonly.template.text:"))).toBe(true);
  });

  it("refuses the unsubscribe operation as a link", () => {
    const out = problems(
      { both: { ...receipt, link: "confirm", template: { subject: "x", text: ["{{link.url}}"] } } },
      { mailUnsubscribe: { operation: "confirm" } },
    );
    expect(out.some((p) => p.startsWith("mails.both.link:") && p.includes("mailUnsubscribe"))).toBe(
      true,
    );
  });

  it("keeps visitor text out of every subject, team mails included", () => {
    const out = problems({
      subj: {
        ...teamMail,
        template: { subject: "From {{row.contact}}", text: ["{{visitor_input}}"] },
      },
    });
    expect(out.some((p) => p.startsWith("mails.subj.template.subject:"))).toBe(true);
  });

  it("applies the mail HTML rules to the template's html", () => {
    const out = problems({
      script: {
        ...receipt,
        template: { ...receipt.template, html: "<p onclick='x()'>Hi</p><script>1</script>" },
      },
    });
    expect(out.filter((p) => p.startsWith("mails.script.template.html:"))).toHaveLength(2);
  });

  it("refuses values on a mail that is not sent by code", () => {
    const out = problems({
      v: { ...receipt, values: { body: { label: "Body", maxLength: 10 } } },
    });
    expect(out.some((p) => p.startsWith("mails.v.values:"))).toBe(true);
  });
});

describe("mail helpers", () => {
  const team = pluginMailDecl.parse(teamMail) as PluginMailDecl;
  const field = pluginMailDecl.parse(receipt) as PluginMailDecl;

  it("names the recipient kind, the link operation and whether the row rides along", () => {
    expect(mailRecipientKind(team)).toBe("team");
    expect(mailRecipientKind(field)).toBe("field");
    expect(mailCarriesRow(team)).toBe(true);
    expect(mailCarriesRow(field)).toBe(false);
    expect(mailLinkOperation(field)).toBeNull();
    expect(mailLinkOperation({ link: "confirm" })).toBe("confirm");
    expect(mailLinkOperation({ link: { operation: "reset", label: "Set", done: "Done." } })).toBe(
      "reset",
    );
  });

  it("checks a site's override with the declaration's rules", () => {
    const ok = mailTemplateProblems(
      team,
      { tables },
      {
        subject: "New on {{site.name}}",
        text: ["{{visitor_input}}"],
      },
    );
    expect(ok).toEqual([]);
    const bad = mailTemplateProblems(
      field,
      { tables },
      {
        subject: "Hi",
        text: ["You wrote {{row.contact}}"],
      },
    );
    expect(bad).toHaveLength(1);
    expect(bad[0]?.message).toContain("carries no visitor text");
  });
});
