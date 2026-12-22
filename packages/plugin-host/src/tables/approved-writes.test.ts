// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the rule of a table declared `writes: "approved"`
 * (approved-writes.ts): which calls may write it, and an error that names
 * the call and the next step a person or the AI can take. The storage
 * handle's use of it runs against real Postgres in
 * approved-writes.integration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import type { PluginInvocation } from "@caelo-cms/plugin-sdk";
import { type ApprovalPaths, approvedWriteRefusal } from "./approved-writes.js";

const forms: ApprovalPaths = {
  slug: "forms",
  definition: {
    tools: [
      { name: "list_form_notifications" },
      { name: "set_form_notifications", approvalMode: "user-approval" },
    ],
    adminPanels: [{ slug: "submissions", title: "Form submissions" }],
  },
};

const refusal = (
  invocation: Pick<PluginInvocation, "origin" | "importId">,
  plugin: ApprovalPaths = forms,
  writes: "approved" | null = "approved",
) =>
  approvedWriteRefusal({
    plugin,
    table: "form_notifications",
    decl: writes ? { writes } : {},
    invocation,
    call: "ctx.adminQuery.upsert",
  });

describe("approvedWriteRefusal", () => {
  it("lets a person's decision write: an approved call and the Owner panel", () => {
    expect(refusal({ origin: "approved" })).toBeNull();
    expect(refusal({ origin: "owner-panel" })).toBeNull();
  });

  it("refuses every other origin, naming it, the gated tool and the admin page", () => {
    const words = {
      chat: "a chat call, which no person approved, is none",
      worker: "a background job is none",
      batch: "a batch job is none",
      feed: "a content-feed call is none",
      render: "a page render is none",
      visitor: "a visitor's request is none",
      system: "a call the plugin makes on its own (its setup, a prompt or consent hook) is none",
    } as const;
    for (const [origin, said] of Object.entries(words)) {
      expect(refusal({ origin: origin as keyof typeof words })).toBe(
        `ctx.adminQuery.upsert: "form_notifications" of plugin "forms" changes only with a person's decision (tables.form_notifications.writes: "approved"), and ${said}. Call set_form_notifications: it shows a person the change on a card in the chat and stores it when they click Approve. A person can also make the change on the plugin's admin page "Form submissions" (/plugins/forms/submissions). Nothing was changed.`,
      );
    }
  });

  it("refuses a data import from every origin, the Owner panel's too", () => {
    for (const origin of ["owner-panel", "approved", "chat"] as const)
      expect(refusal({ origin, importId: "5e1d1893-0000-4000-8000-000000000001" })).toContain(
        "and a data import's rows are none.",
      );
  });

  it("names only the paths the plugin has", () => {
    const toolsOnly: ApprovalPaths = {
      slug: "p",
      definition: {
        tools: [
          { name: "a", approvalMode: "user-approval" },
          { name: "b", approvalMode: "user-approval" },
        ],
      },
    };
    expect(refusal({ origin: "worker" }, toolsOnly)).toContain(
      "Call the approval-gated tool that makes this change (a, b): it shows a person the change",
    );
    expect(refusal({ origin: "worker" }, toolsOnly)).not.toContain("admin page");
    const panelOnly: ApprovalPaths = {
      slug: "p",
      definition: { adminPanels: [{ slug: "mail", title: "Mail" }] },
    };
    expect(refusal({ origin: "worker" }, panelOnly)).toContain(
      `none. A person makes the change on the plugin's admin page "Mail" (/plugins/p/mail). Nothing was changed.`,
    );
  });

  it("leaves a table without the declaration alone", () => {
    expect(refusal({ origin: "worker" }, forms, null)).toBeNull();
    expect(
      refusal({ origin: "chat", importId: "5e1d1893-0000-4000-8000-000000000001" }, forms, null),
    ).toBeNull();
  });
});
