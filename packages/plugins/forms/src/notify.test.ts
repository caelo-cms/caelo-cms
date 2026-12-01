// SPDX-License-Identifier: MPL-2.0

/**
 * #1525 — mail about new form submissions. The addresses are the Owner's
 * and set with a confirmation mail; the worker mails each new message in
 * the order it arrived, escaped, with the visitor's address as Reply-To,
 * bounds a flood to one summary, never mails the inbox's history and
 * retries a failed send without losing or repeating what went out.
 */

import { describe, expect, it } from "bun:test";
import { indexCheckedQuery, type PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { extractForms } from "./contract.js";
import plugin from "./index.js";
import {
  MAX_MAILS_PER_FORM_PER_RUN,
  newSubmissions,
  notifyRecipients,
  replyToOf,
  submissionMail,
} from "./notify.js";
import { skillMarkup } from "./test-dom.js";

const FIELDS = extractForms(skillMarkup())[0]?.fields ?? [];
const PAGE_ID = "11111111-1111-4111-8111-111111111111";

function submission(n: number, data: Record<string, unknown> = {}, extra = {}) {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    form_slug: "enquiry",
    page_id: PAGE_ID,
    data: {
      name: `Visitor ${n}`,
      email: `v${n}@example.org`,
      enquiry_type: "sales",
      message: "Hello",
      ...data,
    },
    status: "new",
    submitted_at: new Date(Date.UTC(2026, 11, 1, 10, 0, n)).toISOString(),
    ...extra,
  };
}

describe("notifyRecipients", () => {
  it("takes a list or the panel's text, lower-cased, without duplicates", () => {
    expect(notifyRecipients.parse(["Sales@Example.com", "info@example.com"])).toEqual([
      "sales@example.com",
      "info@example.com",
    ]);
    expect(notifyRecipients.parse("a@x.io, b@x.io;\nA@x.io")).toEqual(["a@x.io", "b@x.io"]);
    expect(notifyRecipients.parse("")).toEqual([]);
  });

  it("refuses something that is not one address, and more than five", () => {
    expect(notifyRecipients.safeParse(["a@x.io\r\nBcc: evil@x.io"]).success).toBe(false);
    expect(notifyRecipients.safeParse(["not an address"]).success).toBe(false);
    expect(notifyRecipients.safeParse("a@x.io b@x.io c@x.io d@x.io e@x.io f@x.io").success).toBe(
      false,
    );
  });
});

describe("submissionMail", () => {
  it("lists every field in the form's order, escaped, with the page and Reply-To", () => {
    const s = newSubmissions(
      [submission(1, { message: "<script>x</script>\nLine 2", name: "Ada & Co" })],
      new Date(0),
    ).ordered[0];
    if (!s) throw new Error("parsed");
    const mail = submissionMail({
      siteName: "Example GmbH",
      submission: s,
      fields: FIELDS,
      page: { title: "Contact", path: "/contact/" },
    });
    expect(mail.subject).toBe('New message from the form "enquiry" on Example GmbH');
    expect(mail.replyTo).toBe("v1@example.org");
    expect(mail.html).toContain("Ada &amp; Co");
    expect(mail.html).toContain("&lt;script&gt;x&lt;/script&gt;<br>Line 2");
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("Contact (/contact/)");
    const order = ["name", "email", "enquiry_type", "message"].map((n) =>
      mail.html.indexOf(`>${n}<`),
    );
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("puts no visitor text into the subject and no unchecked value into Reply-To", () => {
    const s = newSubmissions(
      [submission(2, { email: "evil@x.io\r\nBcc: a@b.c", name: "Subject: spam" })],
      new Date(0),
    ).ordered[0];
    if (!s) throw new Error("parsed");
    const mail = submissionMail({ siteName: null, submission: s, fields: FIELDS, page: undefined });
    expect(mail.subject).not.toContain("spam");
    expect(mail.replyTo).toBeUndefined();
    expect(replyToOf({ email: "ok@x.io" }, undefined)).toBeUndefined();
  });
});

describe("newSubmissions", () => {
  it("keeps what came after the cursor in arrival order, skips spam and counts malformed rows", () => {
    const r = newSubmissions(
      [
        submission(3),
        submission(1),
        submission(2, {}, { status: "spam" }),
        { id: "x", form_slug: "enquiry" },
        submission(0),
      ],
      new Date(Date.UTC(2026, 11, 1, 10, 0, 0)),
    );
    expect(r.ordered.map((s) => s.id.slice(-1))).toEqual(["1", "3"]);
    expect(r.malformed).toBe(1);
    expect(r.newest?.toISOString()).toBe(submission(3).submitted_at);
  });
});

/** Private storage, the inbox, core reads and a transport, as the worker meets them. */
function site(opts: {
  notify?: Record<string, string[]>;
  cursor?: string | null;
  inbox?: unknown[];
  failOn?: (to: string, subject: string) => boolean;
  email?: boolean;
}) {
  const rows: Record<string, Record<string, unknown>[]> = {
    forms: [{ id: "f1", slug: "enquiry", schema_json: { fields: FIELDS } }],
    notify_settings: Object.entries(opts.notify ?? {}).map(([slug, recipients], i) => ({
      id: `n${i}`,
      form_slug: slug,
      recipients,
      updated_at: "x",
    })),
    notify_state:
      opts.cursor === null || opts.cursor === undefined
        ? []
        : [{ id: "s1", name: "cursor", cursor_at: opts.cursor }],
  };
  const sent: { to: string; subject: string; replyTo?: string }[] = [];
  const ctx = {
    invocation: { origin: "worker", actorId: "w" },
    adminQuery: indexCheckedQuery(plugin, "adminSchema", {
      list: async (t: string, f: Record<string, unknown>) =>
        (rows[t] ?? []).filter((r) =>
          Object.entries(f).every(
            ([k, v]) => ["orderBy", "orderDir", "limit"].includes(k) || r[k] === v,
          ),
        ),
      upsert: async (t: string, key: Record<string, unknown>, values: Record<string, unknown>) => {
        if (!rows[t]) rows[t] = [];
        const list = rows[t];
        const known = list.find((r) => Object.entries(key).every(([k, v]) => r[k] === v));
        if (known) Object.assign(known, values);
        else list.push({ id: `r${list.length}`, ...key, ...values });
        return { id: "r", created: !known };
      },
      delete: async (t: string, id: string) => {
        rows[t] = (rows[t] ?? []).filter((r) => r.id !== id);
      },
    }),
    query: indexCheckedQuery(plugin, "schema", { list: async () => opts.inbox ?? [] }),
    cms: {
      call: async (op: string) => {
        if (op === "site_defaults.get") return { defaults: { siteName: "Example GmbH" } };
        if (op === "pages.list")
          return { pages: [{ id: PAGE_ID, title: "Contact", currentPath: "/contact/" }] };
        throw new Error(`unexpected ${op}`);
      },
    },
    ...(opts.email === false
      ? {}
      : {
          email: {
            send: async (m: { to: string; subject: string; replyTo?: string }) => {
              if (opts.failOn?.(m.to, m.subject)) throw new Error("smtp send failed (421)");
              sent.push({ to: m.to, subject: m.subject, replyTo: m.replyTo });
              return { messageId: "m" };
            },
          },
        }),
  } as unknown as PluginContextTier1;
  const op = (name: string) => (args: unknown) => {
    const fn = plugin.operations[name];
    if (!fn) throw new Error(name);
    return fn(ctx, args);
  };
  return { ctx, rows, sent, op };
}

const CURSOR = new Date(Date.UTC(2026, 11, 1, 9, 0, 0)).toISOString();

describe("set_notifications", () => {
  it("confirms each new address by mail, then saves the list", async () => {
    const s = site({});
    const r = await s.op("set_notifications")({ formSlug: "enquiry", to: ["Sales@x.io"] });
    expect(r).toMatchObject({ to: ["sales@x.io"], confirmed: ["sales@x.io"] });
    expect(s.sent.map((m) => m.to)).toEqual(["sales@x.io"]);
    expect(s.rows.notify_settings?.[0]?.recipients).toEqual(["sales@x.io"]);
    await s.op("set_notifications")({ formSlug: "enquiry", to: ["sales@x.io", "info@x.io"] });
    expect(s.sent.map((m) => m.to)).toEqual(["sales@x.io", "info@x.io"]);
  });

  it("saves nothing when the confirmation cannot be sent, and turns the mail off with an empty list", async () => {
    const failing = site({ failOn: () => true });
    await expect(
      failing.op("set_notifications")({ formSlug: "enquiry", to: ["a@x.io"] }),
    ).rejects.toThrow(/not saved — smtp send failed/);
    expect(failing.rows.notify_settings).toEqual([]);
    const off = site({ notify: { enquiry: ["a@x.io"] } });
    await off.op("set_notifications")({ formSlug: "enquiry", to: [] });
    expect(off.rows.notify_settings).toEqual([]);
    expect(off.sent).toEqual([]);
  });
});

describe("the notification worker", () => {
  it("only sets its cursor on the first run: turning mail on never mails the history", async () => {
    const s = site({ notify: { enquiry: ["a@x.io"] }, cursor: null, inbox: [submission(1)] });
    expect(await s.op("_notify")({})).toMatchObject({ started: true });
    expect(s.sent).toEqual([]);
    // After the newest message there is, by the database's clock.
    expect(s.rows.notify_state?.[0]?.cursor_at).toBe(submission(1).submitted_at);
  });

  it("mails each new message to every address with Reply-To, then moves the cursor", async () => {
    const s = site({
      notify: { enquiry: ["a@x.io", "b@x.io"] },
      cursor: CURSOR,
      inbox: [submission(2), submission(1)],
    });
    expect(await s.op("_notify")({})).toMatchObject({ mailed: 2, summed: 0 });
    expect(s.sent.map((m) => `${m.to} ${m.replyTo}`)).toEqual([
      "a@x.io v1@example.org",
      "b@x.io v1@example.org",
      "a@x.io v2@example.org",
      "b@x.io v2@example.org",
    ]);
    expect(s.rows.notify_state?.[0]?.cursor_at).toBe(submission(2).submitted_at);
    // A second run finds nothing new.
    expect(await s.op("_notify")({})).toMatchObject({ mailed: 0 });
    expect(s.sent).toHaveLength(4);
  });

  it("sums up a flood in one mail", async () => {
    const flood = Array.from({ length: MAX_MAILS_PER_FORM_PER_RUN + 7 }, (_, i) =>
      submission(i + 1),
    );
    const s = site({ notify: { enquiry: ["a@x.io"] }, cursor: CURSOR, inbox: flood });
    expect(await s.op("_notify")({})).toMatchObject({
      mailed: MAX_MAILS_PER_FORM_PER_RUN,
      summed: 7,
    });
    expect(s.sent.at(-1)?.subject).toBe('7 more messages from the form "enquiry" on Example GmbH');
  });

  it("mails nothing for a form without addresses, but reads past it", async () => {
    const s = site({ notify: { other: ["a@x.io"] }, cursor: CURSOR, inbox: [submission(1)] });
    await s.op("_notify")({});
    expect(s.sent).toEqual([]);
    expect(s.rows.notify_state?.[0]?.cursor_at).toBe(submission(1).submitted_at);
  });

  it("reads no inbox while no form mails anyone, and forgets its cursor", async () => {
    const s = site({ notify: {}, cursor: CURSOR, inbox: [submission(1)] });
    expect(await s.op("_notify")({})).toMatchObject({ idle: true });
    expect(s.rows.notify_state).toEqual([]);
    expect(s.sent).toEqual([]);
  });

  it("retries a failed send on the next run without repeating what went out", async () => {
    let down = true;
    const s = site({
      notify: { enquiry: ["a@x.io"] },
      cursor: CURSOR,
      inbox: [submission(1), submission(2), submission(3)],
      failOn: (_to, _subject) => down && s.sent.length === 1,
    });
    await expect(s.op("_notify")({})).rejects.toThrow(/retried on the next run/);
    expect(s.sent).toHaveLength(1);
    down = false;
    await s.op("_notify")({});
    expect(s.sent.map((m) => m.replyTo)).toEqual([
      "v1@example.org",
      "v2@example.org",
      "v3@example.org",
    ]);
  });
});
