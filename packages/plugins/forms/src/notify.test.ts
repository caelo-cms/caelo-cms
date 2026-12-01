// SPDX-License-Identifier: MPL-2.0

/**
 * #1525 — mail about new form submissions. The addresses are the Owner's,
 * set for a registered form with a confirmation mail; the worker mails
 * each new message once to each address, in arrival order, escaped, with
 * the visitor's address as Reply-To; it never mails a form's history,
 * keeps to an hourly budget and sums up the rest, and resumes a failed
 * send without losing or repeating a mail.
 */

import { describe, expect, it } from "bun:test";
import { indexCheckedQuery, type PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { extractForms } from "./contract.js";
import plugin from "./index.js";
import {
  advance,
  INBOX_START,
  type InboxPosition,
  MAX_MESSAGES_PER_HOUR,
  NOTIFY_READ_LIMIT,
  newSubmissions,
  notifyRecipients,
  replyToOf,
  submissionMail,
  untrustedSubmission,
} from "./notify.js";
import { skillMarkup } from "./test-dom.js";

const FIELDS = extractForms(skillMarkup())[0]?.fields ?? [];
const PAGE_ID = "11111111-1111-4111-8111-111111111111";
const BASE = Date.UTC(2026, 11, 1, 10, 0, 0);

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
    submitted_at: new Date(BASE + n * 1000).toISOString(),
    ...extra,
  };
}

/** The position right after submission `n`. */
function after(n: number): InboxPosition {
  return advance(INBOX_START, untrustedSubmission.parse(submission(n)));
}

function parsed(n: number, data: Record<string, unknown> = {}) {
  const s = newSubmissions([submission(n, data)], INBOX_START, NOTIFY_READ_LIMIT).ordered[0];
  if (!s) throw new Error("parsed");
  return s;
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
    const mail = submissionMail({
      siteName: "Example GmbH",
      submission: parsed(1, { message: "<script>x</script>\nLine 2", name: "Ada & Co" }),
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
    const mail = submissionMail({
      siteName: null,
      submission: parsed(2, { email: "evil@x.io\r\nBcc: a@b.c", name: "Subject: spam" }),
      fields: FIELDS,
      page: undefined,
    });
    expect(mail.subject).not.toContain("spam");
    expect(mail.replyTo).toBeUndefined();
    expect(replyToOf({ email: "ok@x.io" }, undefined)).toBeUndefined();
  });
});

describe("newSubmissions", () => {
  it("keeps what came after the position in arrival order and counts malformed rows", () => {
    const r = newSubmissions(
      [
        submission(3),
        submission(1),
        { id: "x", form_slug: "enquiry" },
        // A forged row cannot put a header into a subject: its slug is no slug.
        submission(4, {}, { form_slug: "enquiry\r\nBcc: evil@x.io" }),
        submission(0),
      ],
      after(0),
      NOTIFY_READ_LIMIT,
    );
    expect(r.ordered.map((s) => s.id.slice(-1))).toEqual(["1", "3"]);
    expect(r.malformed).toBe(2);
    expect(r.cut).toBe(false);
  });

  it("keeps a second message of the same millisecond", () => {
    const first = submission(5);
    const twin = { ...submission(6), submitted_at: first.submitted_at };
    const pos = advance(INBOX_START, untrustedSubmission.parse(first));
    expect(newSubmissions([twin, first], pos, NOTIFY_READ_LIMIT).ordered.map((s) => s.id)).toEqual([
      twin.id,
    ]);
  });

  it("says when a full read may not reach back to the position", () => {
    const rows = Array.from({ length: 3 }, (_, i) => submission(i + 10));
    expect(newSubmissions(rows, after(1), 3).cut).toBe(true);
    expect(newSubmissions(rows, after(10), 3).cut).toBe(false);
  });
});

/** Private storage, the inbox, core reads and a transport, as the worker meets them. */
function site(opts: {
  notify?: Record<string, { to: string[]; baseline?: InboxPosition }>;
  state?: Record<string, unknown> | null;
  inbox?: unknown[];
  forms?: string[];
  failOn?: (to: string, subject: string, sentSoFar: number) => boolean;
}) {
  const rows: Record<string, Record<string, unknown>[]> = {
    forms: (opts.forms ?? ["enquiry"]).map((slug, i) => ({
      id: `f${i}`,
      slug,
      schema_json: { fields: FIELDS },
    })),
    notify_settings: Object.entries(opts.notify ?? {}).map(([slug, n], i) => ({
      id: `n${i}`,
      form_slug: slug,
      recipients: n.to,
      baseline: n.baseline ?? INBOX_START,
    })),
    notify_state: opts.state ? [{ id: "s1", name: "cursor", ...opts.state }] : [],
  };
  const sent: { to: string; subject: string; replyTo?: string }[] = [];
  const inbox = opts.inbox ?? [];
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
    query: indexCheckedQuery(plugin, "schema", {
      list: async (_t: string, f: Record<string, unknown>) => {
        const list = [...inbox]
          .filter((r) => !f.form_slug || (r as { form_slug: string }).form_slug === f.form_slug)
          .sort((a, b) =>
            String((b as { submitted_at: string }).submitted_at).localeCompare(
              String((a as { submitted_at: string }).submitted_at),
            ),
          );
        return list.slice(0, Number(f.limit ?? 1000));
      },
    }),
    cms: {
      call: async (op: string) => {
        if (op === "site_defaults.get") return { defaults: { siteName: "Example GmbH" } };
        if (op === "pages.list") {
          return { pages: [{ id: PAGE_ID, title: "Contact", currentPath: "/contact/" }] };
        }
        throw new Error(`unexpected ${op}`);
      },
    },
    email: {
      send: async (m: { to: string; subject: string; replyTo?: string }) => {
        if (opts.failOn?.(m.to, m.subject, sent.length)) throw new Error("smtp send failed (421)");
        sent.push({ to: m.to, subject: m.subject, replyTo: m.replyTo });
        return { messageId: "m" };
      },
    },
  } as unknown as PluginContextTier1;
  const op = (name: string) => (args: unknown) => {
    const fn = plugin.operations[name];
    if (!fn) throw new Error(name);
    return fn(ctx, args);
  };
  return { ctx, rows, sent, inbox, op };
}

/** A worker state that has read up to `pos`, budget unused. */
function stateAt(pos: InboxPosition, extra: Record<string, unknown> = {}) {
  return {
    cursor: pos,
    partial: null,
    pending: {},
    hour_start: new Date().toISOString(),
    hour_count: 0,
    ...extra,
  };
}

describe("set_notifications", () => {
  it("confirms each new address by mail, then saves the list, starting after the form's newest message", async () => {
    const s = site({ inbox: [submission(1), submission(2)] });
    const r = await s.op("set_notifications")({ formSlug: "enquiry", to: ["Sales@x.io"] });
    expect(r).toMatchObject({ to: ["sales@x.io"], confirmed: ["sales@x.io"] });
    expect(s.sent.map((m) => m.to)).toEqual(["sales@x.io"]);
    expect(s.rows.notify_settings?.[0]).toMatchObject({
      recipients: ["sales@x.io"],
      baseline: after(2),
    });
    // Adding an address keeps where the mail started.
    s.inbox.push(submission(3));
    await s.op("set_notifications")({ formSlug: "enquiry", to: ["sales@x.io", "info@x.io"] });
    expect(s.sent.map((m) => m.to)).toEqual(["sales@x.io", "info@x.io"]);
    expect(s.rows.notify_settings?.[0]?.baseline).toEqual(after(2));
  });

  it("refuses a form the site has not registered, before mailing anyone", async () => {
    const s = site({});
    await expect(
      s.op("set_notifications")({ formSlug: "enquiri", to: ["a@x.io"] }),
    ).rejects.toThrow(/no registered form "enquiri"/);
    expect(s.sent).toEqual([]);
  });

  it("saves nothing when the confirmation cannot be sent, and turns the mail off with an empty list", async () => {
    const failing = site({ failOn: () => true });
    await expect(
      failing.op("set_notifications")({ formSlug: "enquiry", to: ["a@x.io"] }),
    ).rejects.toThrow(/not saved — smtp send failed/);
    expect(failing.rows.notify_settings).toEqual([]);
    const off = site({ notify: { enquiry: { to: ["a@x.io"] } } });
    await off.op("set_notifications")({ formSlug: "enquiry", to: [] });
    expect(off.rows.notify_settings).toEqual([]);
    expect(off.sent).toEqual([]);
  });

  it("deleting a form drops its addresses, so a slug used again mails nobody unasked", async () => {
    const s = site({ notify: { enquiry: { to: ["a@x.io"] } } });
    await s.op("delete_forms")({ slugs: ["enquiry"] });
    expect(s.rows.notify_settings).toEqual([]);
  });
});

describe("the notification worker", () => {
  it("sets its cursor after the newest message on the first run and mails nothing", async () => {
    const s = site({ notify: { enquiry: { to: ["a@x.io"] } }, inbox: [submission(1)] });
    expect(await s.op("_notify")({})).toMatchObject({ started: true });
    expect(s.sent).toEqual([]);
    expect(s.rows.notify_state?.[0]?.cursor).toEqual(after(1));
  });

  it("mails each new message to every address with Reply-To, then moves the cursor", async () => {
    const s = site({
      notify: { enquiry: { to: ["a@x.io", "b@x.io"] } },
      state: stateAt(after(0)),
      inbox: [submission(2), submission(1)],
    });
    expect(await s.op("_notify")({})).toMatchObject({ mailed: 2, summed: 0 });
    expect(s.sent.map((m) => `${m.to} ${m.replyTo}`)).toEqual([
      "a@x.io v1@example.org",
      "b@x.io v1@example.org",
      "a@x.io v2@example.org",
      "b@x.io v2@example.org",
    ]);
    expect(s.rows.notify_state?.[0]?.cursor).toEqual(after(2));
    expect(await s.op("_notify")({})).toMatchObject({ mailed: 0 });
    expect(s.sent).toHaveLength(4);
  });

  it("never mails a form's history when it is turned on after another form's mail", async () => {
    const s = site({
      forms: ["enquiry", "callback"],
      notify: {
        enquiry: { to: ["a@x.io"] },
        callback: { to: ["b@x.io"], baseline: after(3) },
      },
      state: stateAt(after(0)),
      inbox: [
        submission(1, {}, { form_slug: "callback" }),
        submission(2, {}, { form_slug: "callback" }),
        submission(4, {}, { form_slug: "callback" }),
      ],
    });
    await s.op("_notify")({});
    expect(s.sent.map((m) => `${m.to} ${m.replyTo}`)).toEqual(["b@x.io v4@example.org"]);
  });

  it("keeps to the hourly budget and sums up the rest, also on the next run", async () => {
    const flood = Array.from({ length: MAX_MESSAGES_PER_HOUR + 7 }, (_, i) => submission(i + 1));
    const s = site({
      notify: { enquiry: { to: ["a@x.io"] } },
      state: stateAt(after(0)),
      inbox: flood,
    });
    expect(await s.op("_notify")({})).toMatchObject({
      mailed: MAX_MESSAGES_PER_HOUR,
      summed: 7,
    });
    expect(s.sent.at(-1)?.subject).toBe('7 more messages from the form "enquiry" on Example GmbH');
    s.inbox.push(submission(100), submission(101));
    expect(await s.op("_notify")({})).toMatchObject({ mailed: 0, summed: 2 });
  });

  it("says 'at least' when more arrived than one run reads", async () => {
    const flood = Array.from({ length: NOTIFY_READ_LIMIT }, (_, i) => submission(i + 2));
    const s = site({
      notify: { enquiry: { to: ["a@x.io"] } },
      state: stateAt(after(0), { hour_count: MAX_MESSAGES_PER_HOUR }),
      inbox: [submission(1), ...flood],
    });
    await s.op("_notify")({});
    expect(s.sent.at(-1)?.subject).toBe(
      `At least ${NOTIFY_READ_LIMIT} more messages from the form "enquiry" on Example GmbH`,
    );
  });

  it("mails nothing for a form without addresses, but reads past it", async () => {
    const s = site({
      notify: { other: { to: ["a@x.io"] } },
      state: stateAt(after(0)),
      inbox: [submission(1)],
    });
    await s.op("_notify")({});
    expect(s.sent).toEqual([]);
    expect(s.rows.notify_state?.[0]?.cursor).toEqual(after(1));
  });

  it("reads no inbox while no form mails anyone, and forgets its state", async () => {
    const s = site({ notify: {}, state: stateAt(after(0)), inbox: [submission(1)] });
    expect(await s.op("_notify")({})).toMatchObject({ idle: true });
    expect(s.rows.notify_state).toEqual([]);
  });

  it("resumes a failed send at the address it failed on: none lost, none twice", async () => {
    let down = true;
    const s = site({
      notify: { enquiry: { to: ["a@x.io", "b@x.io"] } },
      state: stateAt(after(0)),
      inbox: [submission(1), submission(2)],
      failOn: (to, _subject, n) => down && to === "b@x.io" && n === 3,
    });
    await expect(s.op("_notify")({})).rejects.toThrow(/next run resumes/);
    // Message 1 went to both; message 2 reached a@ only.
    expect(s.sent.map((m) => `${m.to} ${m.replyTo}`)).toEqual([
      "a@x.io v1@example.org",
      "b@x.io v1@example.org",
      "a@x.io v2@example.org",
    ]);
    down = false;
    await s.op("_notify")({});
    expect(s.sent.map((m) => `${m.to} ${m.replyTo}`).slice(3)).toEqual(["b@x.io v2@example.org"]);
  });

  it("keeps a summary that could not be sent for the next run, without repeating single mails", async () => {
    let down = true;
    const flood = Array.from({ length: MAX_MESSAGES_PER_HOUR + 2 }, (_, i) => submission(i + 1));
    const s = site({
      notify: { enquiry: { to: ["a@x.io"] } },
      state: stateAt(after(0)),
      inbox: flood,
      failOn: (_to, subject) => down && subject.includes("more messages"),
    });
    await expect(s.op("_notify")({})).rejects.toThrow(/summary mail/);
    expect(s.sent).toHaveLength(MAX_MESSAGES_PER_HOUR);
    down = false;
    await s.op("_notify")({});
    expect(s.sent).toHaveLength(MAX_MESSAGES_PER_HOUR + 1);
    expect(s.sent.at(-1)?.subject).toContain("2 more messages");
  });
});
