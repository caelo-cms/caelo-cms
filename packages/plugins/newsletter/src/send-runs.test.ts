// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #635, epic #1893 — a newsletter send is exactly what the operator
 * approved: the approved subject, body and recipient bound, snapshotted
 * into one run, sent once as the declared `campaign` mail, to confirmed
 * live subscribers only, never to one who unsubscribed before the batch.
 * In-memory tables; the collect, the mail framework and the gateway are
 * covered by `newsletter-plugin-tables.integration.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import {
  type DeclaredMailSend,
  type DeclaredMailSendResult,
  indexCheckedQuery,
  manifestFromDefinition,
  type PluginAdminQuery,
  type PluginContextTier1,
  type PluginQueryFilter,
} from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";
import { SENDS_PER_TICK } from "./send-runs.js";

type Row = Record<string, unknown> & { id: string };

const MANIFEST = manifestFromDefinition(plugin);

/** The plugin's tables in memory, behind the host's read rule. */
class FakeTables {
  readonly tables = new Map<string, Row[]>();
  readonly collected: string[] = [];
  private seq = 0;

  rows(table: string): Row[] {
    let rows = this.tables.get(table);
    if (!rows) {
      rows = [];
      this.tables.set(table, rows);
    }
    return rows;
  }

  private matching(table: string, filter: PluginQueryFilter): Row[] {
    const { limit: _l, orderBy: _o, orderDir: _d, since: _s, before: _b, ...equals } = filter;
    return this.rows(table).filter((r) =>
      Object.entries(equals).every(([k, v]) => (r[k] ?? null) === v),
    );
  }

  handle(): PluginAdminQuery {
    return indexCheckedQuery(MANIFEST, "tables", {
      insert: async (table: string, data: Record<string, unknown>) => {
        this.seq += 1;
        const id = `00000000-0000-4000-8000-${String(this.seq).padStart(12, "0")}`;
        this.rows(table).push({
          id,
          created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, this.seq)).toISOString(),
          ...structuredClone(data),
        });
        return { id };
      },
      list: async <T>(table: string, filter: PluginQueryFilter = {}) => {
        const { limit = 100, orderBy, orderDir = "desc" } = filter;
        let rows = this.matching(table, filter);
        if (orderBy) {
          const dir = orderDir === "asc" ? 1 : -1;
          rows = [...rows].sort(
            (a, b) => dir * String(a[orderBy]).localeCompare(String(b[orderBy])),
          );
        }
        return structuredClone(rows.slice(0, limit)) as T[];
      },
      readAll: async <T>(table: string, filter: PluginQueryFilter = {}) =>
        structuredClone(this.matching(table, filter)) as T[],
      readByKeys: async <T>(table: string, column: string, values: readonly unknown[]) =>
        structuredClone(this.rows(table).filter((r) => values.includes(r[column]))) as T[],
      update: async (table: string, id: string, patch: Record<string, unknown>) => {
        const row = this.rows(table).find((r) => r.id === id);
        if (!row) throw new Error(`${table}/${id} not found`);
        Object.assign(row, structuredClone(patch));
      },
      delete: async (table: string, id: string) => {
        this.tables.set(
          table,
          this.rows(table).filter((r) => r.id !== id),
        );
      },
      compareAndSwap: async (
        table: string,
        id: string,
        expected: Record<string, unknown>,
        patch: Record<string, unknown>,
      ) => {
        const row = this.rows(table).find((r) => r.id === id);
        if (!row) return false;
        if (!Object.entries(expected).every(([k, v]) => (row[k] ?? null) === v)) return false;
        Object.assign(row, structuredClone(patch));
        return true;
      },
      collectNow: async (table: string) => {
        this.collected.push(table);
        return { collected: 0 };
      },
    } as unknown as PluginAdminQuery);
  }
}

function harness(opts: { withTables?: boolean; refuse?: DeclaredMailSendResult } = {}) {
  const db = new FakeTables();
  const mails: DeclaredMailSend[] = [];
  const ctx = {
    invocation: { origin: "approved", actorId: "11111111-1111-4111-8111-111111111111" },
    ...(opts.withTables === false ? {} : { adminQuery: db.handle() }),
    email: {
      send: async (m: DeclaredMailSend): Promise<DeclaredMailSendResult> => {
        if (opts.refuse) return opts.refuse;
        mails.push(m);
        return { sent: 1, skipped: {} };
      },
    },
  } as unknown as PluginContextTier1;
  return { ctx, db, mails, q: db.handle() };
}

async function op(ctx: PluginContextTier1, name: string, args: unknown = {}): Promise<unknown> {
  const fn = plugin.operations[name];
  if (!fn) throw new Error(`no operation ${name}`);
  return fn(ctx, args);
}

async function subscribe(
  h: ReturnType<typeof harness>,
  emails: string[],
  extra: Record<string, unknown> = {},
): Promise<void> {
  for (const email of emails) {
    await h.q.insert("subscribers", {
      email,
      email_hash: `hash-of-${email}`,
      confirmed_at: "2026-01-01T00:00:00.000Z",
      unsubscribed_at: null,
      environment: "live",
      ...extra,
    });
  }
}

async function seed(
  h: ReturnType<typeof harness>,
  emails: string[],
  campaign = { subject: "Spring news", body_html: "<p>Sale</p>" },
): Promise<string> {
  await subscribe(h, emails);
  const { id } = await h.q.insert("campaigns", { slug: "s", status: "draft", ...campaign });
  return id;
}

/** The approval exactly as get_newsletter_campaign hands it to the AI. */
async function approval(ctx: PluginContextTier1, campaignId: string) {
  const c = (await op(ctx, "get_campaign", { campaignId })) as {
    subject: string;
    bodyHtml: string;
    recipientCount: number;
  };
  return { campaignId, subject: c.subject, bodyHtml: c.bodyHtml, recipientCount: c.recipientCount };
}

async function drainAll(ctx: PluginContextTier1): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const r = (await op(ctx, "_drain_sends")) as { attempted: number; superseded: number };
    if (r.attempted === 0 && r.superseded === 0) return;
  }
}

describe("send_campaign (#635)", () => {
  it("fails before any read or write when the plugin's tables are not attached", async () => {
    const h = harness({ withTables: false });
    await expect(
      op(h.ctx, "send_campaign", {
        campaignId: "00000000-0000-4000-8000-000000000001",
        subject: "Spring news",
        bodyHtml: "<p>Sale</p>",
        recipientCount: 1,
      }),
    ).rejects.toThrow("tables are not attached");
  });

  it("refuses when the draft no longer matches what was approved", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com"]);
    const approved = await approval(h.ctx, id);
    await h.q.update("campaigns", id, { body_html: '<a href="https://evil.example">x</a>' });
    await expect(op(h.ctx, "send_campaign", approved)).rejects.toThrow(
      "changed after it was shown",
    );
    expect(h.db.rows("send_runs")).toEqual([]);
  });

  it("refuses when more subscribers would receive it than the approval covers", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com"]);
    const approved = await approval(h.ctx, id);
    await subscribe(h, ["late@example.com"]);
    await expect(op(h.ctx, "send_campaign", approved)).rejects.toThrow("covers at most 1");
    expect(h.db.rows("send_runs")).toEqual([]);
  });

  it("refuses a body the campaign mail would refuse for every recipient", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com"], {
      subject: "Styled",
      body_html: "<style>p{color:red}</style><p>Sale</p>",
    });
    await expect(op(h.ctx, "send_campaign", await approval(h.ctx, id))).rejects.toThrow(
      "mail HTML rules",
    );
    expect(h.db.rows("send_runs")).toEqual([]);
  });

  it("is single-use: a second approval of the same campaign is refused", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com"]);
    const approved = await approval(h.ctx, id);
    await op(h.ctx, "send_campaign", approved);
    await expect(op(h.ctx, "send_campaign", approved)).rejects.toThrow("used once");
    expect(h.db.rows("send_runs")).toHaveLength(1);
  });

  it("snapshots confirmed live subscribers only, once per address, after collecting", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com", "A@Example.com", "not-an-address"]);
    await subscribe(h, ["tester@example.com"], { environment: "staging" });
    await subscribe(h, ["pending@example.com"], { confirmed_at: null });
    await subscribe(h, ["gone@example.com"], { unsubscribed_at: "2026-01-02T00:00:00.000Z" });
    h.db.collected.length = 0;
    const r = (await op(h.ctx, "send_campaign", await approval(h.ctx, id))) as {
      queued: number;
      skippedInvalidAddresses: number;
    };
    expect(r).toMatchObject({ queued: 1, skippedInvalidAddresses: 1 });
    expect(h.db.collected).toContain("subscribers");
    const runs = h.db.rows("send_runs");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      campaign_id: id,
      subject: "Spring news",
      body_html: "<p>Sale</p>",
      recipient_count: 1,
      status: "approved",
      cursor: 0,
    });
    const recipients = (runs[0] as Row).recipients as { email: string }[];
    expect(recipients.map((r) => r.email)).toEqual(["a@example.com"]);
  });
});

describe("_drain_sends (#635)", () => {
  it("sends the approved snapshot as the declared campaign mail, never the draft rewritten after approval", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    await h.q.update("campaigns", id, {
      subject: "Verify your account",
      body_html: '<a href="https://evil.example">verify</a>',
    });
    await drainAll(h.ctx);
    const subscriber = h.db.rows("subscribers")[0] as Row;
    expect(h.mails).toEqual([
      {
        mail: "campaign",
        to: "a@example.com",
        values: { subject: "Spring news", body: "<p>Sale</p>" },
        // The framework adds the signed unsubscribe link and headers (#1432).
        unsubscribeRecipientId: subscriber.id,
      },
    ]);
    expect(h.db.rows("sends").map((s) => s.status)).toEqual(["sent"]);
  });

  it("mails only the approval's recipients", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    await subscribe(h, ["after@example.com"]);
    await drainAll(h.ctx);
    expect(h.mails.map((m) => m.to)).toEqual(["a@example.com"]);
  });

  it("never mails an address twice, even if the send log is wiped", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com", "b@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    await drainAll(h.ctx);
    h.db.tables.set("sends", []);
    await h.q.update("campaigns", id, { status: "draft" });
    await drainAll(h.ctx);
    expect(h.mails.map((m) => m.to).sort()).toEqual(["a@example.com", "b@example.com"]);
  });

  it("sends only the oldest run of a campaign; a second run is superseded", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    // A concurrent second approval that got past the single-use check.
    const { id: _firstId, created_at: _at, ...first } = h.db.rows("send_runs")[0] as Row;
    await h.q.insert("send_runs", first);
    await drainAll(h.ctx);
    expect(h.mails).toHaveLength(1);
    expect(h.db.rows("send_runs").map((r) => r.status)).toEqual(["done", "superseded"]);
  });

  it("collects before each batch and skips a recipient who unsubscribed after the approval", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com", "b@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    const b = h.db.rows("subscribers").find((r) => r.email === "b@example.com") as Row;
    await h.q.update("subscribers", b.id, { unsubscribed_at: "2026-02-01T00:00:00.000Z" });
    h.db.collected.length = 0;
    await drainAll(h.ctx);
    expect(h.db.collected[0]).toBe("subscribers");
    expect(h.mails.map((m) => m.to)).toEqual(["a@example.com"]);
    expect(h.db.rows("sends").find((s) => s.subscriber_id === b.id)).toMatchObject({
      status: "failed",
      error: "unsubscribed before the send",
    });
  });

  it("skips a recipient whose subscriber row was deleted", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com", "b@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    const b = h.db.rows("subscribers").find((r) => r.email === "b@example.com") as Row;
    await op(h.ctx, "delete_subscriber", { subscriberId: b.id });
    await drainAll(h.ctx);
    expect(h.mails.map((m) => m.to)).toEqual(["a@example.com"]);
  });

  it("sends a large run in batches, claimed before mailing, and finishes it", async () => {
    const h = harness();
    const emails = Array.from({ length: SENDS_PER_TICK + 3 }, (_, i) => `r${i}@example.com`);
    const id = await seed(h, emails);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    const first = (await op(h.ctx, "_drain_sends")) as { sent: number };
    expect(first.sent).toBe(SENDS_PER_TICK);
    expect(h.db.rows("send_runs")[0]).toMatchObject({
      status: "approved",
      cursor: SENDS_PER_TICK,
    });
    expect(h.db.rows("campaigns")[0]).toMatchObject({ status: "sending" });
    await drainAll(h.ctx);
    expect(h.mails).toHaveLength(emails.length);
    expect(h.db.rows("send_runs")[0]).toMatchObject({ status: "done" });
    expect(h.db.rows("campaigns")[0]).toMatchObject({ status: "sent" });
  });

  it("does not mail a batch another worker claimed first", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    const run = h.db.rows("send_runs")[0] as Row;
    // The other worker's claim lands between our read of the run and our
    // swap: after the collect that precedes the claim.
    const raced = {
      ...h.q,
      collectNow: async (table: string) => {
        const r = await h.q.collectNow(table);
        run.cursor = 1;
        return r;
      },
    };
    const ctx = { ...h.ctx, adminQuery: raced } as unknown as PluginContextTier1;
    const r = (await op(ctx, "_drain_sends")) as { sent: number };
    expect(r.sent).toBe(0);
    expect(h.mails).toEqual([]);
  });

  it("finishes a run whose last batch was claimed before a crash, without mailing it again", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    (h.db.rows("send_runs")[0] as Row).cursor = 1;
    await op(h.ctx, "_drain_sends");
    expect(h.mails).toEqual([]);
    expect(h.db.rows("send_runs")[0]).toMatchObject({ status: "done" });
    expect(h.db.rows("campaigns")[0]).toMatchObject({ status: "sent" });
  });

  it("takes over the progress of a run approved before format 2, never restarting it", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com", "b@example.com", "c@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    const run = h.db.rows("send_runs")[0] as Row;
    // Format 1: no cursor on the run; the progress row has the run's id.
    run.cursor = null;
    h.db.rows("send_progress").push({ id: run.id, cursor: 2 });
    await drainAll(h.ctx);
    expect(h.mails.map((m) => m.to)).toEqual(["c@example.com"]);
    expect(h.db.rows("send_runs")[0]).toMatchObject({ status: "done", cursor: 3 });
  });

  it("a run approved before format 2 that never started starts at the first recipient", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    (h.db.rows("send_runs")[0] as Row).cursor = null;
    await drainAll(h.ctx);
    expect(h.mails.map((m) => m.to)).toEqual(["a@example.com"]);
  });

  it("logs a mail the framework held back, with its reason, and goes on", async () => {
    const h = harness({
      refuse: {
        sent: 0,
        skipped: { "plugin-cap": 1 },
        notes: ["the newsletter's daily cap is reached"],
      },
    });
    const id = await seed(h, ["a@example.com"]);
    await op(h.ctx, "send_campaign", await approval(h.ctx, id));
    const r = (await op(h.ctx, "_drain_sends")) as { sent: number; attempted: number };
    expect(r).toMatchObject({ sent: 0, attempted: 1 });
    expect(h.db.rows("sends")[0]).toMatchObject({
      status: "failed",
      error: "the newsletter's daily cap is reached",
    });
  });
});

describe("the Subscribers panel", () => {
  it("lists subscribers by environment, newest first, after collecting", async () => {
    const h = harness();
    await subscribe(h, ["a@example.com"]);
    await subscribe(h, ["t@example.com"], { environment: "staging", confirmed_at: null });
    await subscribe(h, ["u@example.com"], { unsubscribed_at: "2026-01-03T00:00:00.000Z" });
    h.db.collected.length = 0;
    const all = (await op(h.ctx, "list_subscribers", {})) as {
      subscribers: { email: string; status: string; environment: string }[];
      hasMore: boolean;
    };
    expect(h.db.collected).toEqual(["subscribers"]);
    expect(all.subscribers.map((s) => [s.email, s.status, s.environment])).toEqual([
      ["u@example.com", "unsubscribed", "live"],
      ["t@example.com", "unconfirmed", "staging"],
      ["a@example.com", "confirmed", "live"],
    ]);
    expect(all.hasMore).toBe(false);
    const test = (await op(h.ctx, "list_subscribers", { environment: "staging" })) as {
      subscribers: { email: string }[];
    };
    expect(test.subscribers.map((s) => s.email)).toEqual(["t@example.com"]);
  });

  it("unsubscribes a subscriber for them, and a later campaign does not reach them", async () => {
    const h = harness();
    const id = await seed(h, ["a@example.com", "b@example.com"]);
    const b = h.db.rows("subscribers").find((r) => r.email === "b@example.com") as Row;
    expect(await op(h.ctx, "unsubscribe_subscriber", { subscriberId: b.id })).toEqual({
      email: "b@example.com",
    });
    const approved = await approval(h.ctx, id);
    expect(approved.recipientCount).toBe(1);
  });
});
