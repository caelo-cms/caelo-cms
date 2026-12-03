// SPDX-License-Identifier: MPL-2.0

/**
 * #847, epic #1893 — `subscribe` is a public write: it always demands a
 * captcha proof (#1340: the host refuses the call without one, from the
 * declaration) and judges the honeypot server-side, so a bot that POSTs
 * directly gets a fake success and nothing is stored or mailed. The work
 * is core's double opt-in block on the `subscribers` table's outside
 * twin, run from the declaration; its confirmation is the declared
 * `confirm_subscription` mail, sent by the mail hook after the write.
 */

import { describe, expect, it } from "bun:test";
import { HONEYPOT_FIELD_NAME } from "@caelo-cms/plugin-component-kit";
import {
  refusePublicCall,
  registerVisitorWriteHook,
  runDeclaredPublicOperation,
} from "@caelo-cms/plugin-host";
import {
  indexCheckedQuery,
  manifestFromDefinition,
  type PluginContextTier1,
  type PluginQueryFilter,
  publicOperationOf,
} from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";

type Row = Record<string, unknown> & { id: string };

const VISITOR_WRITE = {
  pluginId: "00000000-0000-4000-8000-00000000b001",
  pluginSlug: "newsletter",
};

/** The mails each harness's visitor calls named, by the call's context. */
const mailsOf = new WeakMap<object, string[]>();
registerVisitorWriteHook("newsletter-subscribe-test", async (event) => {
  mailsOf.get(event.ctx)?.push(...event.blockMails.map((m) => `${m.mail} -> ${m.to}`));
});

/** A visitor call over the outside twin of `subscribers`, as the gateway runs it. */
function harness() {
  const rows: Row[] = [];
  const mails: string[] = [];
  const query = indexCheckedQuery(manifestFromDefinition(plugin), "outside", {
    list: async (_table: string, filter: PluginQueryFilter = {}) => {
      const { limit = 100, ...equals } = filter;
      return rows
        .filter((r) => Object.entries(equals).every(([k, v]) => (r[k] ?? null) === v))
        .slice(0, limit);
    },
    insert: async (_table: string, data: Record<string, unknown>) => {
      const id = `00000000-0000-4000-8000-${String(rows.length + 1).padStart(12, "0")}`;
      rows.push({ id, ...data });
      return { id };
    },
    update: async (_table: string, id: string, patch: Record<string, unknown>) => {
      Object.assign(rows.find((r) => r.id === id) ?? {}, patch);
    },
    compareAndSwap: async () => true,
  });
  const ctx = {
    invocation: { origin: "visitor", actorId: "v" },
    captcha: { requireProof: async () => true },
    query,
  } as unknown as PluginContextTier1;
  mailsOf.set(ctx, mails);
  return { ctx, rows, mails };
}

function declared(name: string) {
  const op = publicOperationOf(plugin.publicOperations, name);
  if (!op) throw new Error(`${name} missing`);
  return op;
}

const call = (ctx: PluginContextTier1, name: string, args: unknown) =>
  runDeclaredPublicOperation(
    declared(name),
    ctx,
    args,
    VISITOR_WRITE.pluginId,
    VISITOR_WRITE,
    plugin.tables,
  );

describe("newsletter subscribe", () => {
  it("is refused by the host without a captcha proof, before anything runs", () => {
    const r = refusePublicCall(
      declared("subscribe"),
      { enforced: true, proofVerified: false },
      { email: "a@example.com" },
    );
    expect(r.ok).toBe(false);
    expect(r.ok ? null : r.error.kind).toBe("CaptchaRequired");
  });

  it("stores the address with its hash and names the confirmation mail", async () => {
    const h = harness();
    const r = await call(h.ctx, "subscribe", {
      email: "A@Example.com",
      [HONEYPOT_FIELD_NAME]: "",
    });
    expect(r).toEqual({ awaitingConfirm: true });
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({ email: "a@example.com" });
    expect(String(h.rows[0]?.email_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(String(h.rows[0]?.confirm_token_hash)).toMatch(/^[0-9a-f]{64}$/);
    // #1337 — the double opt-in mail leaves after the write, never inside it.
    expect(h.mails).toEqual(["confirm_subscription -> a@example.com"]);
  });

  it("fakes success for a filled honeypot without storing or mailing", async () => {
    const h = harness();
    const r = await call(h.ctx, "subscribe", {
      email: "bot@example.com",
      [HONEYPOT_FIELD_NAME]: "x",
    });
    expect(r).toEqual({ awaitingConfirm: true });
    expect(h.rows).toEqual([]);
    expect(h.mails).toEqual([]);
  });

  it("refuses a confirmation link it never mailed", async () => {
    const h = harness();
    await call(h.ctx, "subscribe", { email: "a@example.com" });
    await expect(
      call(h.ctx, "confirm", { token: "not-the-token-000000000000000" }),
    ).rejects.toThrow("invalid token");
  });
});

/**
 * P6 (#1336, M5) — subscribing tells nobody whether an address is already
 * on the list: a new, an unconfirmed and a confirmed address get the same
 * answer, with no subscriber id.
 */
describe("newsletter subscribe answers alike for every address", () => {
  async function withRow(row: Partial<Row> | null) {
    const h = harness();
    if (row) {
      await call(h.ctx, "subscribe", { email: "known@example.com" });
      Object.assign(h.rows[0] ?? {}, row);
    }
    return call(h.ctx, "subscribe", { email: "known@example.com" });
  }

  it("is identical for unknown, unconfirmed and confirmed addresses and carries no id", async () => {
    const unknown = await withRow(null);
    const unconfirmed = await withRow({ confirmed_at: null });
    const confirmed = await withRow({ confirmed_at: "2026-11-01T00:00:00.000Z" });
    expect(JSON.stringify(unconfirmed)).toBe(JSON.stringify(unknown));
    expect(JSON.stringify(confirmed)).toBe(JSON.stringify(unknown));
    expect(JSON.stringify(unknown)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });
});
