// SPDX-License-Identifier: MPL-2.0

/**
 * The shapes a mail carries (address, token, link path), the unsubscribe
 * link's manifest checks (#1432), and the refusal of the removed
 * `mailTemplates` (#1896).
 */

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { manifestFromDefinition, type PluginTables, pluginManifest } from "./index.js";
import {
  MAIL_RECIPIENT_RE,
  MAIL_TOKEN_RE,
  mailLinkPath,
  mailUnsubscribeRecipient,
} from "./mail-links.js";

const base = {
  slug: "mailer",
  version: "1.0.0",
  tier: 1 as const,
  manifestFormat: 2 as const,
  tables: {
    subs: {
      description: "Who receives the plugin's mails.",
      columns: { email: "email", unsub_at: "timestamp_nullable" },
      direction: { both: { within: "1h", checks: { unsub_at: "row" } } },
      visitors: { insert: ["email"], update: ["unsub_at"] },
      retention: { live: "forever" },
      dailyCap: 100,
    },
  } satisfies PluginTables,
  operations: { other: async () => ({}) },
};

/** A public write taking the token; #1340 — declared, run by core's block. */
const confirmOp = {
  name: "confirm",
  kind: "write" as const,
  input: z.object({ token: z.string().min(16).max(128) }).strict(),
  reads: ["subs"],
  writes: ["subs"],
  run: {
    action: "block" as const,
    block: "mail.unsubscribe" as const,
    options: { table: "subs", column: "unsub_at" },
  },
};

describe("mailTemplates is gone (#1896)", () => {
  it("is refused in any manifest, naming the next step", () => {
    const manifest = manifestFromDefinition({ ...base, operations: {} });
    const r = pluginManifest.safeParse({
      ...manifest,
      mailTemplates: { note: { subject: "S", body: ["B"] } },
    });
    expect(r.success).toBe(false);
    const messages = r.error?.issues.map((i) => i.message).join(" ") ?? "";
    expect(messages).toContain("mailTemplates was removed (#1896)");
    expect(messages).toContain("declare each mail in `mails`");
  });
});

describe("the shapes a mail carries", () => {
  it("a token cannot carry markup, a host or whitespace", () => {
    expect(MAIL_TOKEN_RE.test("0123456789abcdef0123")).toBe(true);
    expect(MAIL_TOKEN_RE.test("11111111-2222-3333-4444-555555555555")).toBe(true);
    for (const bad of [
      "short",
      "a".repeat(129),
      "abc def ghijklmnopq",
      "//evil.test/aaaaaaaa",
      "<b>aaaaaaaaaaaaaaa</b>",
    ]) {
      expect(MAIL_TOKEN_RE.test(bad)).toBe(false);
    }
  });

  it("a recipient is one address, no header injection", () => {
    expect(MAIL_RECIPIENT_RE.test("a.b+c@example.com")).toBe(true);
    for (const bad of [
      "a@b",
      "a b@c.d",
      "a@b.c\r\nBcc: x@y.z",
      "a@b.c, d@e.f",
      "<a@b.c>",
      "a@b.c;d@e.f",
    ]) {
      expect(MAIL_RECIPIENT_RE.test(bad)).toBe(false);
    }
  });

  it("links go to the gateway's confirmation page", () => {
    expect(mailLinkPath("newsletter", "confirm")).toBe("/api/_caelo/mail-link/newsletter/confirm");
  });
});

describe("the unsubscribe link in the manifest (#1432)", () => {
  const link = { operation: "confirm", label: "Unsubscribe", done: "Out." };
  const mailer = {
    ...base,
    requires: ["email" as const],
    requestedCapabilities: ["email" as const],
    publicOperations: [confirmOp],
    mailUnsubscribe: link,
  };

  it("keeps a link whose operation requires only the token", () => {
    expect(manifestFromDefinition(mailer).mailUnsubscribe).toEqual(link);
  });

  it("needs the mail transport", () => {
    expect(() => manifestFromDefinition({ ...mailer, requires: [] })).toThrow("requires");
    expect(() => manifestFromDefinition({ ...mailer, requestedCapabilities: [] })).toThrow(
      "capability",
    );
  });

  it("must target a public write operation", () => {
    expect(() =>
      manifestFromDefinition({ ...mailer, mailUnsubscribe: { ...link, operation: "other" } }),
    ).toThrow("public write operation");
  });

  it("refuses an operation one-click could not call: a second required field", () => {
    const op = {
      ...confirmOp,
      input: z.object({ token: z.string(), reason: z.string() }).strict(),
    };
    expect(() => manifestFromDefinition({ ...mailer, publicOperations: [op] })).toThrow(
      "nothing else",
    );
  });

  it("refuses an operation that does not require the token", () => {
    const op = { ...confirmOp, input: z.object({ token: z.string().optional() }).strict() };
    expect(() => manifestFromDefinition({ ...mailer, publicOperations: [op] })).toThrow(
      "nothing else",
    );
  });
});

describe("mailUnsubscribeRecipient (#1432)", () => {
  const uuid = "12345678-1234-4234-8234-123456789abc";

  it("reads the recipient of a token of the signed shape, which fits the mail link charset", () => {
    const token = `${uuid}_${"a".repeat(43)}`;
    expect(mailUnsubscribeRecipient(token)).toBe(uuid);
    expect(MAIL_TOKEN_RE.test(token)).toBe(true);
  });

  it("is null for anything else", () => {
    for (const bad of [uuid, `${uuid}_short`, `${uuid}_${"a".repeat(44)}`, ""]) {
      expect(mailUnsubscribeRecipient(bad)).toBeNull();
    }
  });
});
