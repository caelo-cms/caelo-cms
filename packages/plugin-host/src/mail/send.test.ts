// SPDX-License-Identifier: MPL-2.0

/** Epic #1893 part C — sending a planned mail against a ledger (fake transport and ledger). */

import { describe, expect, it } from "bun:test";
import { type PluginMailDecl, pluginMailDecl } from "@caelo-cms/plugin-sdk";
import type { EmailTransport } from "../dispatch.js";
import type { DeclaredMailPlan } from "./declared.js";
import { mailRecipientHash } from "./recipients.js";
import {
  deliverPlannedMail,
  type MailLedger,
  type MailLedgerEntry,
  type MailReservation,
  type MailSendDeps,
} from "./send.js";

const team = pluginMailDecl.parse({
  description: "Tells the team.",
  on: { operation: "submit" },
  to: { team: "notify" },
  template: { subject: "New on {{site.name}}", text: ["Something arrived."] },
}) as PluginMailDecl;
const receipt = pluginMailDecl.parse({
  description: "Thanks the visitor.",
  on: { operation: "submit" },
  to: { request: "email" },
  template: { subject: "Thanks", text: ["Thanks for writing to {{site.name}}."] },
}) as PluginMailDecl;

interface Recorded {
  entries: Array<{ entry: MailLedgerEntry; outcome: string; error?: string }>;
  sent: Array<{ to: string; subject: string; text?: string; replyTo?: string }>;
}

function world(opts: {
  reserve?: (e: MailLedgerEntry) => MailReservation;
  transport?: EmailTransport | null;
  mayMail?: (a: string) => boolean;
  signal?: AbortSignal;
}): { deps: MailSendDeps; rec: Recorded } {
  const rec: Recorded = { entries: [], sent: [] };
  let n = 0;
  const reserved = new Map<string, MailLedgerEntry>();
  const ledger: MailLedger = {
    reserve: async (entry) => {
      const r = opts.reserve?.(entry) ?? { ok: true, id: String(++n) };
      if (r.ok) reserved.set(r.id, entry);
      if (!r.ok && r.summaryDue) reserved.set(r.summaryDue.id, { ...entry, kind: "summary" });
      if (!r.ok) rec.entries.push({ entry, outcome: r.reason });
      return r;
    },
    finish: async (id, outcome, detail) => {
      const entry = reserved.get(id);
      if (!entry) throw new Error(`no reservation ${id}`);
      rec.entries.push({ entry, outcome, ...(detail.error ? { error: detail.error } : {}) });
    },
    record: async (entry, outcome, error) => {
      rec.entries.push({ entry, outcome, error });
    },
  };
  const transport: EmailTransport = {
    send: async (m) => {
      if (m.signal?.aborted) throw new Error("aborted");
      if (m.to.startsWith("fail")) throw new Error("provider said no");
      rec.sent.push({
        to: m.to,
        subject: m.subject,
        text: m.text,
        ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      });
      return { messageId: `m-${rec.sent.length}` };
    },
  };
  return {
    rec,
    deps: {
      environment: "live",
      transport: opts.transport === undefined ? transport : opts.transport,
      ledger,
      design: {
        frame: null,
        site: { name: "Acme", url: "https://acme.example", logoUrl: null },
        override: () => null,
      },
      linkUrl: () => "https://acme.example/l",
      mayMail: opts.mayMail ?? (() => true),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
  };
}

const plugin = { id: "00000000-0000-4000-8000-000000000001", slug: "forms" };

function plan(
  decl: PluginMailDecl,
  name: string,
  addresses: string[],
  over: Partial<DeclaredMailPlan> = {},
): DeclaredMailPlan {
  const kind = "team" in decl.to ? "team" : "request";
  return {
    mail: { name, decl },
    kind,
    recipients: addresses.map((address) => ({ address, kind })),
    showRow: false,
    replyTo: null,
    token: null,
    ...over,
  };
}

describe("deliverPlannedMail", () => {
  it("sends a team message to every address, counted once, with the Reply-To", async () => {
    const { deps, rec } = world({});
    const r = await deliverPlannedMail(
      deps,
      plugin,
      plan(team, "team", ["a@x.example", "b@x.example"], { replyTo: "v@y.example" }),
      { row: null },
    );
    expect(r).toEqual({ sent: 2, skipped: {} });
    expect(rec.sent.map((s) => s.to)).toEqual(["a@x.example", "b@x.example"]);
    expect(rec.sent[0]?.replyTo).toBe("v@y.example");
    expect(rec.sent[0]?.text).toContain("Something arrived.");
    expect(rec.entries).toEqual([
      {
        entry: { pluginId: plugin.id, mail: "team", kind: "team", recipientHash: null },
        outcome: "sent",
      },
    ]);
  });

  it("holds team messages past the budget and sends one summary instead", async () => {
    const { deps, rec } = world({
      reserve: () => ({ ok: false, reason: "held", summaryDue: { id: "s1", held: 7 } }),
    });
    const r = await deliverPlannedMail(deps, plugin, plan(team, "team", ["a@x.example"]), {
      row: null,
    });
    expect(r.sent).toBe(1);
    expect(rec.sent[0]?.subject).toContain("More messages than the hourly mail limit");
    expect(rec.sent[0]?.text).toContain("At least 7");
    const quiet = world({ reserve: () => ({ ok: false, reason: "held", summaryDue: null }) });
    const q = await deliverPlannedMail(quiet.deps, plugin, plan(team, "team", ["a@x.example"]), {
      row: null,
    });
    expect(q).toEqual({ sent: 0, skipped: { held: 1 } });
    expect(quiet.rec.sent).toEqual([]);
  });

  it("counts a visitor's address against its cap, by hash", async () => {
    const { deps, rec } = world({ reserve: () => ({ ok: false, reason: "recipient-cap" }) });
    const r = await deliverPlannedMail(
      deps,
      plugin,
      plan(receipt, "receipt", ["eve@example.com"]),
      { row: null },
    );
    expect(r).toEqual({ sent: 0, skipped: { "recipient-cap": 1 } });
    expect(rec.entries[0]?.entry.recipientHash).toBe(mailRecipientHash("eve@example.com"));
  });

  it("records a failed send and keeps going", async () => {
    const { deps, rec } = world({});
    const r = await deliverPlannedMail(
      deps,
      plugin,
      plan(team, "team", ["fail@x.example", "ok@x.example"]),
      { row: null },
    );
    expect(r).toEqual({ sent: 1, skipped: { failed: 1 } });
    expect(rec.entries[0]?.outcome).toBe("failed");
    expect(rec.entries[0]?.error).toContain("1 of 2 addresses failed");
  });

  it("mails only allowed recipients (staging) and records a missing key", async () => {
    const staging = world({ mayMail: (a) => a === "team@x.example" });
    const r = await deliverPlannedMail(
      staging.deps,
      plugin,
      plan(receipt, "receipt", ["stranger@y.example"]),
      { row: null },
    );
    expect(r).toEqual({ sent: 0, skipped: { "staging-not-team": 1 } });
    expect(staging.rec.sent).toEqual([]);
    const nokey = world({ transport: null });
    const n = await deliverPlannedMail(
      nokey.deps,
      plugin,
      plan(receipt, "receipt", ["eve@example.com"]),
      { row: null },
    );
    expect(n).toEqual({
      sent: 0,
      skipped: { "not-set-up": 1 },
      notes: [
        "no mail transport or key is set up for this environment: nothing was sent (Settings → Email)",
      ],
    });
    expect(nokey.rec.entries[0]?.outcome).toBe("not-set-up");
  });

  it("records a send cut off by the caller's signal as failed", async () => {
    const ac = new AbortController();
    ac.abort();
    const { deps, rec } = world({ signal: ac.signal });
    const r = await deliverPlannedMail(
      deps,
      plugin,
      plan(receipt, "receipt", ["eve@example.com"]),
      { row: null },
    );
    expect(r).toEqual({ sent: 0, skipped: { failed: 1 } });
    expect(rec.entries[0]?.error).toContain("cut off");
  });

  it("records a mail that cannot render and sends nothing", async () => {
    const { deps, rec } = world({});
    const broken = {
      ...receipt,
      template: { subject: "x", text: ["{{row.secret}}"] },
    } as PluginMailDecl;
    const r = await deliverPlannedMail(deps, plugin, plan(broken, "receipt", ["eve@example.com"]), {
      row: null,
    });
    // The plugin learns why, with the part that breaks the rule named.
    expect(r).toEqual({
      sent: 0,
      skipped: { render: 1 },
      notes: [expect.stringContaining("the mail does not render: {{row.secret}}")],
    });
    expect(rec.entries[0]?.error).toContain("render:");
  });
});
