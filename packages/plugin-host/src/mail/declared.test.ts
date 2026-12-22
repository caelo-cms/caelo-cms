// SPDX-License-Identifier: MPL-2.0

/** Epic #1893 part C — which declared mails a write sends, and to whom. */

import { describe, expect, it } from "bun:test";
import { type PluginMails, pluginMails } from "@caelo-cms/plugin-sdk";
import {
  lookupKey,
  lookupKeyString,
  mailsOnInsert,
  mailsOnOperation,
  planBlockMail,
  planDeclaredMail,
  replyToAddress,
  rowFieldValue,
} from "./declared.js";

const mails = pluginMails.parse({
  team: {
    description: "Tells the team.",
    on: { insert: "submissions", unless: { status: "spam" } },
    to: { team: { table: "forms", match: { id: "form_id" }, column: "notify" } },
    replyTo: { field: "answers.email" },
    rowValues: { switch: { table: "forms", match: { id: "form_id" }, column: "include_values" } },
    template: { subject: "New", text: ["{{visitor_input}}"] },
  },
  receipt: {
    description: "Thanks the visitor.",
    on: { insert: "submissions" },
    to: { field: "answers.email" },
    template: { subject: "Thanks", text: ["Thanks."] },
  },
  welcome: {
    description: "Confirms a sign-up.",
    on: { operation: "subscribe" },
    to: { request: "email" },
    link: "confirm",
    template: { subject: "Confirm", text: ["{{link.url}}"] },
  },
  subscribed: {
    description: "Tells the team about a sign-up.",
    on: { operation: "subscribe" },
    to: { team: "notify" },
    template: { subject: "New subscriber", text: ["Someone subscribed."] },
  },
}) as PluginMails;

const row = {
  id: "r1",
  form_id: "f1",
  status: "new",
  answers: { email: " Eve@Example.COM ", name: "Eve" },
};

describe("which mails a write sends", () => {
  it("sends an insert's mails unless the row matches, and never a linking mail", () => {
    expect(mailsOnInsert(mails, "submissions", row).map((m) => m.name)).toEqual([
      "team",
      "receipt",
    ]);
    expect(
      mailsOnInsert(mails, "submissions", { ...row, status: "spam" }).map((m) => m.name),
    ).toEqual(["receipt"]);
    expect(mailsOnOperation(mails, "subscribe").map((m) => m.name)).toEqual(["subscribed"]);
  });

  it("plans a mail a core block named: its address, its token, counted per address", () => {
    const blockMails = pluginMails.parse({
      confirm_subscription: {
        description: "Asks the visitor to confirm.",
        on: { send: true },
        to: { recipient: true },
        link: "confirm",
        template: { subject: "Confirm", text: ["{{link.url}}"] },
      },
      existing: {
        description: "Says the address has an account.",
        on: { send: true },
        to: { recipient: true },
        template: { subject: "Known", text: ["You have an account."] },
      },
    }) as PluginMails;
    const plan = planBlockMail(blockMails, {
      mail: "confirm_subscription",
      to: " Ann@Example.COM ",
      token: "abcdefghijklmnop1234",
    });
    expect(plan.kind).toBe("request");
    expect(plan.recipients).toEqual([{ address: "ann@example.com", kind: "request" }]);
    expect(plan.token).toBe("abcdefghijklmnop1234");
    expect(plan.showRow).toBe(false);
    // A mail without a link carries no token, whatever the block passed.
    expect(
      planBlockMail(blockMails, { mail: "existing", to: "a@b.example", token: "x" }).token,
    ).toBe(null);
    expect(
      planBlockMail(blockMails, { mail: "existing", to: "not an address" }).recipients,
    ).toEqual([]);
  });

  it("refuses a block's mail the plugin does not declare as a block's", () => {
    expect(() => planBlockMail(mails, { mail: "missing", to: "a@b.example" })).toThrow(
      "does not declare",
    );
    expect(() => planBlockMail(mails, { mail: "constructor", to: "a@b.example" })).toThrow(
      "does not declare",
    );
    // Declared, but for a visitor's operation: the hook sends it, never a block.
    expect(() => planBlockMail(mails, { mail: "welcome", to: "a@b.example" })).toThrow(
      "on: { send: true } and to: { recipient: true }",
    );
  });

  it("reads fields, lookup keys and the Reply-To", () => {
    expect(rowFieldValue(row, "answers.name")).toBe("Eve");
    expect(rowFieldValue(row, "status")).toBe("new");
    expect(lookupKey({ id: "form_id" }, row)).toEqual({ id: "f1" });
    expect(lookupKey({ id: "missing" }, row)).toBeNull();
    expect(lookupKeyString({ b: "2", a: "1" })).toBe(lookupKeyString({ a: "1", b: "2" }));
    const team = mails.team;
    if (!team) throw new Error("fixture");
    expect(replyToAddress(team, row)).toBe("eve@example.com");
    expect(replyToAddress(team, { ...row, answers: { email: "a@b.c, d@e.f" } })).toBeNull();
  });
});

describe("planDeclaredMail", () => {
  const ctx = {
    teamAddresses: async () => [
      "Team@Acme.example",
      "team@acme.example",
      "bad",
      "ops@acme.example",
    ],
    rowSwitch: async () => true,
  };

  it("deduplicates team addresses and reads the switch", async () => {
    const team = mails.team;
    if (!team) throw new Error("fixture");
    const plan = await planDeclaredMail(
      { name: "team", decl: team },
      { row, args: null, to: null, token: null },
      ctx,
    );
    expect(plan.recipients.map((r) => r.address)).toEqual([
      "team@acme.example",
      "ops@acme.example",
    ]);
    expect(plan.showRow).toBe(true);
    expect(plan.replyTo).toBe("eve@example.com");
  });

  it("looks a team up by an operation's input when there is no row", async () => {
    const team = mails.team;
    if (!team) throw new Error("fixture");
    const seen: unknown[] = [];
    await planDeclaredMail(
      { name: "team", decl: team },
      { row: null, args: { form_id: "f2" }, to: null, token: null },
      {
        ...ctx,
        teamAddresses: async (_m, r) => {
          seen.push(r);
          return [];
        },
      },
    );
    expect(seen).toEqual([{ form_id: "f2" }]);
  });

  it("sends a field mail to the visitor's one address and a request mail to its input", async () => {
    const receipt = mails.receipt;
    const welcome = mails.welcome;
    if (!receipt || !welcome) throw new Error("fixture");
    const a = await planDeclaredMail(
      { name: "receipt", decl: receipt },
      { row, args: null, to: null, token: null },
      ctx,
    );
    expect(a.recipients).toEqual([{ address: "eve@example.com", kind: "field" }]);
    expect(a.showRow).toBe(false);
    const b = await planDeclaredMail(
      { name: "welcome", decl: welcome },
      { row: null, args: { email: "new@example.com" }, to: null, token: "tok" },
      ctx,
    );
    expect(b.recipients).toEqual([{ address: "new@example.com", kind: "request" }]);
    expect(b.token).toBe("tok");
    const none = await planDeclaredMail(
      { name: "welcome", decl: welcome },
      { row: null, args: { email: "not an address" }, to: null, token: "tok" },
      ctx,
    );
    expect(none.recipients).toEqual([]);
  });
});
