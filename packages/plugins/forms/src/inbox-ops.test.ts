// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the inbox and the mail addresses over the format-2 tables,
 * with in-memory stores behind the real index check:
 *   - an empty `status` reads as new; "new" filters and writes as empty;
 *   - `environment` filters live and staging (test) messages (#1857);
 *   - a status change resolves every id first, all or nothing;
 *   - only the Owner (an approved call or the Owner's panel) sets who gets
 *     the mails; the panel's typed addresses are checked like the tool's.
 */

import { describe, expect, it } from "bun:test";
import { indexCheckedQuery, type PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

type Row = Record<string, unknown> & { id: string };

function store(origin = "owner-panel") {
  const tables: Record<string, Row[]> = {
    form_submissions: [
      {
        id: A,
        form_slug: "enquiry",
        page_id: null,
        data: { message: "hi" },
        status: null,
        environment: "live",
        created_at: "2026-12-01T10:00:00.000Z",
      },
      {
        id: B,
        form_slug: "enquiry",
        page_id: null,
        data: { message: "test" },
        status: "read",
        environment: "staging",
        created_at: "2026-12-01T11:00:00.000Z",
      },
    ],
    forms: [{ id: "f1", slug: "enquiry" }],
    form_notifications: [],
  };
  const filters: Record<string, unknown>[] = [];
  let next = 0;
  const matches = (row: Row, filter: Record<string, unknown>) =>
    Object.entries(filter).every(
      ([k, v]) => ["limit", "orderBy", "orderDir"].includes(k) || row[k] === v,
    );
  const ctx = {
    invocation: { origin, actorId: "a" },
    adminQuery: indexCheckedQuery(plugin, "tables", {
      list: async (t: string, filter: Record<string, unknown> = {}) => {
        filters.push(filter);
        return (tables[t] ?? []).filter((r) => matches(r, filter));
      },
      readByKeys: async (t: string, column: string, values: unknown[]) =>
        (tables[t] ?? []).filter((r) => values.includes(r[column])),
      updateMany: async (t: string, ids: string[], values: Record<string, unknown>) => {
        for (const r of tables[t] ?? []) if (ids.includes(r.id)) Object.assign(r, values);
      },
      upsert: async (t: string, key: Record<string, unknown>, values: Record<string, unknown>) => {
        const rows = tables[t] as Row[];
        const found = rows.find((r) => matches(r, key));
        if (found) {
          Object.assign(found, values);
          return { id: found.id, created: false };
        }
        next += 1;
        rows.push({ id: `n${next}`, ...key, ...values });
        return { id: `n${next}`, created: true };
      },
      delete: async (t: string, id: string) => {
        tables[t] = (tables[t] ?? []).filter((r) => r.id !== id);
      },
    }),
  } as unknown as PluginContextTier1;
  return { ctx, tables, filters };
}

function op(name: string) {
  const fn = plugin.operations[name];
  if (!fn) throw new Error(`${name} missing`);
  return (ctx: PluginContextTier1, args?: unknown) => fn(ctx, args);
}

describe("inbox", () => {
  it("shows an empty status as new, with the environment of each message", async () => {
    const s = store();
    const r = (await op("list_submissions")(s.ctx, {})) as {
      submissions: { id: string; status: string; environment: string }[];
    };
    expect(r.submissions.map((x) => [x.id, x.status, x.environment])).toEqual([
      [A, "new", "live"],
      [B, "read", "staging"],
    ]);
    expect(s.filters[0]).toEqual({ orderBy: "created_at", orderDir: "desc", limit: 50 });
  });

  it("filters new as empty and staging as the test messages (#1857)", async () => {
    const s = store();
    const fresh = (await op("list_submissions")(s.ctx, { status: "new" })) as {
      submissions: { id: string }[];
    };
    expect(fresh.submissions.map((x) => x.id)).toEqual([A]);
    expect(s.filters[0]?.status).toBeNull();
    const test = (await op("list_submissions")(s.ctx, { environment: "staging" })) as {
      submissions: { id: string }[];
    };
    expect(test.submissions.map((x) => x.id)).toEqual([B]);
  });

  it("changes many statuses at once, new back to empty, and refuses an unknown id whole", async () => {
    const s = store();
    expect(
      await op("set_submission_status")(s.ctx, { submissionIds: [A, B], status: "spam" }),
    ).toEqual({ updated: 2, status: "spam" });
    await op("set_submission_status")(s.ctx, { submissionIds: [B], status: "new" });
    expect(s.tables.form_submissions?.map((r) => r.status)).toEqual(["spam", null]);
    await expect(
      op("set_submission_status")(s.ctx, { submissionIds: [A, C], status: "read" }),
    ).rejects.toThrow(/no submission cccccccc.*Nothing was changed/);
    expect(s.tables.form_submissions?.[0]?.status).toBe("spam");
    await op("mark_read")(s.ctx, { submissionId: B });
    await op("archive")(s.ctx, { submissionId: A });
    expect(s.tables.form_submissions?.map((r) => r.status)).toEqual(["archived", "read"]);
  });
});

describe("mail addresses", () => {
  it("are set by an approved call: stored, listed, and an empty list stops the mails", async () => {
    const s = store("approved");
    const r = (await op("set_form_notifications")(s.ctx, {
      items: [
        { formSlug: "enquiry", addresses: ["Team@Example.com", "team@example.com"] },
        { formSlug: "callback", addresses: ["sales@example.com"] },
      ],
    })) as { set: { formSlug: string; addresses: string[]; formRegistered: boolean }[] };
    expect(r.set).toEqual([
      { formSlug: "enquiry", addresses: ["team@example.com"], formRegistered: true },
      { formSlug: "callback", addresses: ["sales@example.com"], formRegistered: false },
    ]);
    expect(await op("list_form_notifications")(s.ctx)).toEqual({
      notifications: [
        { formSlug: "enquiry", addresses: ["team@example.com"] },
        { formSlug: "callback", addresses: ["sales@example.com"] },
      ],
    });
    await op("set_form_notifications")(s.ctx, { items: [{ formSlug: "callback", addresses: [] }] });
    expect(s.tables.form_notifications?.map((x) => x.form_slug)).toEqual(["enquiry"]);
  });

  it("refuse every origin but the Owner's, naming the way to ask", async () => {
    for (const origin of ["chat", "worker", "system"]) {
      const s = store(origin);
      await expect(
        op("set_form_notifications")(s.ctx, {
          items: [{ formSlug: "enquiry", addresses: ["a@example.com"] }],
        }),
      ).rejects.toThrow(/Owner's decision.*set_form_notifications.*Nothing was changed/);
      await expect(op("clear_form_notifications")(s.ctx, { formSlug: "enquiry" })).rejects.toThrow(
        /Owner's decision/,
      );
      expect(s.tables.form_notifications).toEqual([]);
    }
  });

  it("take the Owner's typed addresses in the panel, and refuse what is no address", async () => {
    const s = store("owner-panel");
    await op("set_form_notifications_panel")(s.ctx, {
      formSlug: "enquiry",
      addresses: "a@example.com,\nb@example.com",
    });
    expect(s.tables.form_notifications?.[0]?.addresses).toEqual(["a@example.com", "b@example.com"]);
    await expect(
      op("set_form_notifications_panel")(s.ctx, { formSlug: "enquiry", addresses: "not mail" }),
    ).rejects.toThrow(/e-mail addresses/);
    await op("clear_form_notifications")(s.ctx, { formSlug: "enquiry" });
    expect(s.tables.form_notifications).toEqual([]);
  });

  it("refuse a form named twice in one call", async () => {
    const s = store("approved");
    await expect(
      op("set_form_notifications")(s.ctx, {
        items: [
          { formSlug: "enquiry", addresses: ["a@example.com"] },
          { formSlug: "enquiry", addresses: [] },
        ],
      }),
    ).rejects.toThrow(/each form once/);
  });
});

describe("the declared tools", () => {
  it("gate who gets the mails behind the Owner's approval", () => {
    const tool = plugin.tools?.find((t) => t.name === "set_form_notifications");
    expect(tool?.approvalMode).toBe("user-approval");
    expect(tool?.requiredPermission).toBe("settings.write");
    expect(tool?.description).toContain("TWO-STEP");
  });
});
