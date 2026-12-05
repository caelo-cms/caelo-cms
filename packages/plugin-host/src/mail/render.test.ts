// SPDX-License-Identifier: MPL-2.0

/** Epic #1893 part C — the one mail renderer. */

import { describe, expect, it } from "bun:test";
import {
  type PluginMailDecl,
  type PluginTables,
  pluginMailDecl,
  pluginTables,
} from "@caelo-cms/plugin-sdk";
import {
  checkMailFrame,
  type MailRenderInput,
  NEUTRAL_MAIL_FRAME,
  renderMail,
  VISITOR_INPUT_MARKER,
} from "./render.js";

const tables = pluginTables.parse({
  submissions: {
    description: "Form submissions.",
    columns: { form_id: "uuid", contact: "email", message: "text" },
    direction: { collect: { within: "24h" } },
    visitors: { insert: ["form_id", "contact", "message"] },
    retention: { live: "365d" },
    dailyCap: 100,
  },
}) as PluginTables;

const team = pluginMailDecl.parse({
  description: "Tells the team.",
  on: { insert: "submissions" },
  to: { team: "notify" },
  rowValues: true,
  template: {
    subject: "New message on {{site.name}}",
    text: ["A visitor wrote:", "{{visitor_input}}"],
  },
}) as PluginMailDecl;

const confirm = pluginMailDecl.parse({
  description: "Confirms a sign-up.",
  on: { operation: "subscribe" },
  to: { request: "email" },
  link: "confirm",
  template: { subject: "Confirm on {{site.name}}", text: ["Confirm here: {{link.url}}"] },
}) as PluginMailDecl;

const site = { name: "Acme & Co", url: "https://acme.example", logoUrl: null };

function input(over: Partial<MailRenderInput> = {}): MailRenderInput {
  return {
    frame: null,
    template: team.template,
    mail: team,
    plugin: { tables },
    values: {
      site,
      link: null,
      unsubscribeUrl: null,
      row: { contact: "eve@evil.example", message: "<b>hi</b>\nvisit evil.example/login" },
      showRow: true,
      slots: {},
    },
    environment: "live",
    ...over,
  };
}

describe("renderMail", () => {
  it("renders a team mail with the row marked as visitor input, escaped and not linkable", () => {
    const r = renderMail(input());
    if (!r.ok) throw new Error(r.problems.join("; "));
    expect(r.subject).toBe("New message on Acme & Co");
    expect(r.html).toContain(VISITOR_INPUT_MARKER);
    expect(r.html).toContain("&lt;b&gt;hi&lt;/b&gt;<br>");
    expect(r.html).not.toContain("<b>hi</b>");
    // A mail client would make links of these without the zero-width space.
    expect(r.html).toContain("evil.&#8203;example/login");
    expect(r.html).toContain("eve@&#8203;evil.&#8203;example");
    expect(r.html).toContain("Acme &amp; Co");
    expect(r.text).toContain(`${VISITOR_INPUT_MARKER}:`);
    expect(r.text).toContain("message: <b>hi</b>");
    // The neutral frame was used.
    expect(r.html).toContain('href="https://acme.example"');
  });

  it("leaves the row out when the switch is off", () => {
    const r = renderMail(input({ values: { ...input().values, showRow: false } }));
    if (!r.ok) throw new Error(r.problems.join("; "));
    expect(r.html).not.toContain("eve@");
    expect(r.text).toContain("not included");
  });

  it("never carries the row on a mail without rowValues", () => {
    const plain = { ...team, rowValues: false } as PluginMailDecl;
    const r = renderMail(
      input({ mail: plain, template: { subject: "New", text: ["Something arrived."] } }),
    );
    if (!r.ok) throw new Error(r.problems.join("; "));
    expect(r.html).not.toContain("eve@");
  });

  it("refuses visitor placeholders in a mail to a visitor's address", () => {
    const r = renderMail(
      input({
        mail: confirm,
        template: { subject: "Hi", text: ["You wrote {{row.message}} {{link.url}}"] },
        values: { ...input().values, link: "https://acme.example/l" },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join(" ")).toContain("carries no visitor text");
  });

  it("needs a link for a linking mail and marks staging and test mails", () => {
    const missing = renderMail(input({ mail: confirm, template: confirm.template }));
    expect(missing.ok).toBe(false);
    const r = renderMail(
      input({
        mail: confirm,
        template: confirm.template,
        values: {
          ...input().values,
          link: "https://acme.example/api/_caelo/mail-link/x/confirm?token=a.b",
        },
        environment: "staging",
        test: true,
      }),
    );
    if (!r.ok) throw new Error(r.problems.join("; "));
    expect(r.subject).toBe("[Test] [Staging] Confirm on Acme & Co");
    expect(r.text).toContain("token=a.b");
    expect(r.text).toContain("only members of the site's team");
  });

  it("puts the body into the site's frame and makes site paths absolute", () => {
    const frame =
      '<div style="color:#123"><img src="/_caelo/media/logo.png" alt="">{{content}}<a href="/imprint">Imprint</a></div>';
    expect(checkMailFrame(frame)).toEqual([]);
    const r = renderMail(input({ frame }));
    if (!r.ok) throw new Error(r.problems.join("; "));
    expect(r.html).toContain('src="https://acme.example/_caelo/media/logo.png"');
    expect(r.html).toContain('href="https://acme.example/imprint"');
    expect(r.html).toStartWith('<div style="color:#123">');
  });

  it("refuses a frame without exactly one {{content}} or with other placeholders", () => {
    expect(checkMailFrame("<p>no body</p>")).toHaveLength(1);
    expect(checkMailFrame("{{content}}{{content}}")).toHaveLength(1);
    expect(checkMailFrame("{{content}}{{row.x}}")).toHaveLength(1);
    expect(checkMailFrame(NEUTRAL_MAIL_FRAME)).toEqual([]);
    const r = renderMail(input({ frame: "<script>x</script>{{content}}" }));
    expect(r.ok).toBe(false);
  });

  it("fills send-time values, HTML only where declared, and checks them", () => {
    const campaign = pluginMailDecl.parse({
      description: "A campaign.",
      on: { send: true },
      to: { recipient: true },
      values: {
        body: { label: "Body", maxLength: 1000, html: true },
        intro: { label: "Intro", maxLength: 50 },
      },
      template: {
        subject: "News",
        text: ["{{values.intro}}", "{{values.body}}"],
        html: "<p>{{values.intro}}</p>{{values.body}}",
      },
    }) as PluginMailDecl;
    const base = input({ mail: campaign, template: campaign.template });
    const r = renderMail({
      ...base,
      values: {
        ...base.values,
        row: null,
        slots: { body: "<p>Hello <b>all</b></p>", intro: "<i>x</i>" },
      },
    });
    if (!r.ok) throw new Error(r.problems.join("; "));
    expect(r.html).toContain("<p>Hello <b>all</b></p>");
    expect(r.html).toContain("&lt;i&gt;x&lt;/i&gt;");
    expect(r.text).toContain("Hello all");
    const bad = renderMail({
      ...base,
      values: { ...base.values, row: null, slots: { body: "<script>1</script>", intro: "x" } },
    });
    expect(bad.ok).toBe(false);
  });

  it("fills placeholders in linear time, and a campaign's text part reads its HTML as text (CodeQL)", () => {
    const t0 = performance.now();
    const slow = renderMail(
      input({ template: { subject: `{{{{${"\t".repeat(100_000)}`, text: ["x"] } }),
    );
    expect(performance.now() - t0).toBeLessThan(1_000);
    // An unclosed placeholder is text: the mail renders it as written.
    expect(slow.ok && slow.subject.startsWith("{{{{")).toBe(true);
    const campaign = pluginMailDecl.parse({
      description: "A campaign.",
      on: { send: true },
      to: { recipient: true },
      values: { body: { label: "Body", maxLength: 1000, html: true } },
      template: { subject: "News", text: ["{{values.body}}"], html: "{{values.body}}" },
    }) as PluginMailDecl;
    const base = input({ mail: campaign, template: campaign.template });
    const r = renderMail({
      ...base,
      values: {
        ...base.values,
        row: null,
        slots: { body: "<p>Fish &amp; chips&nbsp;now</p><p>a<br>b &lt;3</p>" },
      },
    });
    if (!r.ok) throw new Error(r.problems.join("; "));
    expect(r.text).toContain("Fish & chips now\na\nb <3");
  });

  it("refuses a site without an http(s) address or without a name", () => {
    const r = renderMail(input({ values: { ...input().values, site: { ...site, url: "" } } }));
    expect(r.ok).toBe(false);
    const n = renderMail(input({ values: { ...input().values, site: { ...site, name: " " } } }));
    expect(n.ok).toBe(false);
    if (!n.ok) expect(n.problems.join(" ")).toContain("the site has no name");
  });
});
