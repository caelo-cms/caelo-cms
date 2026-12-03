// SPDX-License-Identifier: MPL-2.0

/**
 * #847 — `submit` judges the honeypot server-side under the kit's field
 * name: a bot that POSTs directly gets the same answer as a real visitor
 * and nothing reaches the moderation queue.
 *
 * #1511 — the visitor contract stores what it accepts: an over-long name or
 * comment, or a page that is no page id, is refused at the contract instead
 * of being cut. Moderation input is validated too, and a bulk decision says
 * which comments failed.
 *
 * #1529 — a comment names no parent: the contract refuses one.
 *
 * Epic #1893 — the visitor writes page, name and text only; the status is
 * the team's, written on the admin's storage handle.
 */

import { describe, expect, it } from "bun:test";
import { HONEYPOT_FIELD_NAME } from "@caelo-cms/plugin-component-kit";
import { runDeclaredPublicOperation } from "@caelo-cms/plugin-host";
import {
  checkManifestFormat,
  indexCheckedQuery,
  manifestFromDefinition,
  type PluginContextTier1,
  pluginManifest,
  publicOperationOf,
} from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";

const PAGE = "11111111-1111-4111-8111-111111111111";

function harness() {
  const state = { inserts: [] as Record<string, unknown>[], captchaCalls: 0 };
  const ctx = {
    invocation: { origin: "visitor", actorId: "v" },
    captcha: {
      requireProof: async () => {
        state.captchaCalls += 1;
        return true;
      },
    },
    // The gateway's handle on the outside twin of the collect table.
    query: {
      insert: async (_table: string, row: Record<string, unknown>) => {
        state.inserts.push(row);
        return { id: "c1" };
      },
    },
  } as unknown as PluginContextTier1;
  return { ctx, state };
}

const submit = (ctx: PluginContextTier1, args: unknown) => {
  // #1340 — the declared insert, as the host runs it for a visitor.
  const op = publicOperationOf(plugin.publicOperations, "submit");
  if (!op) throw new Error("submit missing");
  return runDeclaredPublicOperation(op, ctx, args, undefined, undefined, plugin.tables);
};

/** The declared visitor contract the host parses with before `submit` runs. */
const contract = () => {
  const input = plugin.publicOperations?.find((o) => o.name === "submit")?.input;
  if (!input) throw new Error("submit contract missing");
  return input;
};

const COMMENT = { pageId: PAGE, authorName: "Ann", content: "Nice post" };

describe("comments submit honeypot", () => {
  it("fakes success for a filled honeypot without inserting", async () => {
    const h = harness();
    const r = await submit(h.ctx, { ...COMMENT, [HONEYPOT_FIELD_NAME]: "bot was here" });
    expect(r).toEqual({ commentId: "00000000-0000-0000-0000-000000000000", status: "pending" });
    expect(h.state.inserts).toHaveLength(0);
  });

  it("accepts an empty honeypot and stores the comment without a status", async () => {
    const h = harness();
    const r = await submit(h.ctx, { ...COMMENT, [HONEYPOT_FIELD_NAME]: "" });
    expect(r).toEqual({ commentId: "c1", status: "pending" });
    expect(h.state.inserts).toEqual([{ page_id: PAGE, author_name: "Ann", content: "Nice post" }]);
    // #1332 — the captcha is the host's: dispatch refuses a visitor call
    // without a proof bound to comments.submit before this handler runs.
    expect(h.state.captchaCalls).toBe(0);
    expect(plugin.publicOperations?.find((o) => o.name === "submit")?.captcha).not.toBe("none");
  });
});

describe("the submit contract (#1511)", () => {
  it("refuses what it would otherwise have cut or could never show", () => {
    for (const bad of [
      { ...COMMENT, authorName: "x".repeat(81) },
      { ...COMMENT, content: "x".repeat(4001) },
      { ...COMMENT, pageId: "not-a-page" },
      { ...COMMENT, pageId: "../../etc" },
      // #1529 — no reply, however well-formed the parent.
      { ...COMMENT, parentId: "22222222-2222-4222-8222-222222222222" },
      { ...COMMENT, parentId: null },
      // Epic #1893 — the status is the team's.
      { ...COMMENT, status: "approved" },
      { ...COMMENT, captchaToken: "x" },
      { ...COMMENT, extra: true },
    ]) {
      expect(contract().safeParse(bad).success).toBe(false);
    }
    expect(contract().safeParse({ ...COMMENT, content: "x".repeat(4000) }).success).toBe(true);
  });

  it("stores the text as written, trimmed, never shortened", async () => {
    const h = harness();
    await submit(h.ctx, { ...COMMENT, authorName: "  Ann  ", content: ` ${"y".repeat(3998)} ` });
    expect(h.state.inserts[0]).toMatchObject({ author_name: "Ann", content: "y".repeat(3998) });
    expect(h.state.inserts[0]).not.toHaveProperty("parent_id");
  });

  it("refuses an empty name or comment as a visitor refusal", async () => {
    const h = harness();
    await expect(submit(h.ctx, { ...COMMENT, content: "   " })).rejects.toThrow(/content empty/);
    await expect(submit(h.ctx, { ...COMMENT, authorName: " " })).rejects.toThrow(/authorName/);
    expect(h.state.inserts).toHaveLength(0);
  });

  it("lets visitors write page, name and text only; the status stays the team's", () => {
    const table = plugin.tables?.comments;
    expect(table?.visitors?.insert).toEqual(["page_id", "author_name", "content"]);
    expect(table?.team?.update).toEqual(["status"]);
    expect(Object.keys(table?.direction ?? {})).toEqual(["collect"]);
  });
});

/** An admin storage handle over `rows`, with the host's read rule in front of `list`. */
function adminStore(rows: Record<string, unknown>[]) {
  const updates: { ids: string[]; patch: Record<string, unknown> }[] = [];
  const adminQuery = indexCheckedQuery(plugin, "tables", {
    readByKeys: async (_t: string, _c: string, ids: string[]) =>
      rows.filter((r) => ids.includes(String(r.id))),
    update: async (_t: string, id: string, patch: Record<string, unknown>) => {
      updates.push({ ids: [id], patch });
    },
    updateMany: async (_t: string, ids: string[], patch: Record<string, unknown>) => {
      updates.push({ ids, patch });
    },
  });
  return { adminQuery, updates };
}

describe("moderation input (#1511)", () => {
  it("refuses a decision that is not one of the three, and a malformed id", async () => {
    const moderate = plugin.operations.moderate;
    if (!moderate) throw new Error("moderate missing");
    const { adminQuery, updates } = adminStore([]);
    const ctx = { adminQuery } as unknown as PluginContextTier1;
    await expect(moderate(ctx, { commentId: PAGE, decision: "publish" })).rejects.toThrow();
    await expect(moderate(ctx, { commentId: "1; drop", decision: "spam" })).rejects.toThrow();
    await expect(moderate(ctx, { commentId: PAGE, decision: "spam" })).rejects.toThrow(
      /comment not found.*list_pending_comments/,
    );
    expect(updates).toEqual([]);
  });

  it("writes the decision on the comment's row", async () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const { adminQuery, updates } = adminStore([{ id, page_id: PAGE, status: null }]);
    const moderate = plugin.operations.moderate;
    if (!moderate) throw new Error("moderate missing");
    const r = await moderate({ adminQuery } as unknown as PluginContextTier1, {
      commentId: id,
      decision: "approved",
    });
    expect(r).toEqual({ commentId: id, status: "approved" });
    expect(updates).toEqual([{ ids: [id], patch: { status: "approved" } }]);
  });

  it("decides a batch in one write and names each comment that does not exist", async () => {
    const ok = "22222222-2222-4222-8222-222222222222";
    const missing = "33333333-3333-4333-8333-333333333333";
    const { adminQuery, updates } = adminStore([{ id: ok, page_id: PAGE, status: null }]);
    const ctx = { adminQuery } as unknown as PluginContextTier1;
    const bulk = plugin.operations.bulk_moderate;
    if (!bulk) throw new Error("bulk_moderate missing");
    const r = (await bulk(ctx, { commentIds: [ok, missing, ok], decision: "approved" })) as {
      updated: number;
      failed: { commentId: string; error: string }[];
    };
    expect(r.updated).toBe(1);
    expect(r.failed).toEqual([{ commentId: missing, error: expect.stringContaining("not found") }]);
    expect(updates).toEqual([{ ids: [ok], patch: { status: "approved" } }]);
    await expect(bulk(ctx, { commentIds: [], decision: "spam" })).rejects.toThrow();
  });

  it("lists the queue by its index: no status, newest first, optionally one environment", async () => {
    const filters: Record<string, unknown>[] = [];
    const adminQuery = indexCheckedQuery(plugin, "tables", {
      list: async (_t: string, f: Record<string, unknown>) => {
        filters.push(f);
        return [];
      },
    });
    const list = plugin.operations.list_pending;
    if (!list) throw new Error("list_pending missing");
    const ctx = { adminQuery } as unknown as PluginContextTier1;
    await list(ctx, {});
    await list(ctx, { environment: "staging" });
    await expect(list(ctx, { environment: "prod" })).rejects.toThrow();
    expect(filters).toEqual([
      { status: null, orderBy: "created_at", orderDir: "desc", limit: 200 },
      { status: null, environment: "staging", orderBy: "created_at", orderDir: "desc", limit: 200 },
    ]);
  });
});

describe("what the Owner approves (#1511, epic #1893)", () => {
  it("is a valid format-2 manifest with nothing of format 1 left", () => {
    const manifest = manifestFromDefinition(plugin);
    expect(pluginManifest.safeParse(manifest).success).toBe(true);
    const issues: string[] = [];
    checkManifestFormat(manifest, (path, message) => issues.push(`${path.join(".")}: ${message}`));
    expect(issues).toEqual([]);
    expect(plugin.manifestFormat).toBe(2);
    expect(plugin.schema).toEqual({});
    expect(plugin.publicOperations?.map((o) => o.name)).toEqual(["submit"]);
    // Core content only for the Stage audit's two module reads and a team
    // post's page search (#1893, #1329).
    expect(plugin.capabilityConstraints?.cms_admin?.operations).toEqual([
      "modules.list",
      "modules.list_usage",
      "pages.search",
    ]);
  });

  it("declares the site-wide runtime, the page data, the mail and the skill it ships", () => {
    expect(plugin.requestedCapabilities).toEqual(
      expect.arrayContaining(["client_assets", "companion_skills", "list_sources", "email"]),
    );
    expect(plugin.requires).toEqual(["email"]);
    expect(plugin.capabilityConstraints?.email?.maxDailySends).toBeGreaterThan(0);
    expect(plugin.skills?.map((s) => s.slug)).toEqual(["comments-setup"]);
    expect(plugin.moduleTemplates?.map((t) => t.name)).toEqual(["comment-section"]);
  });

  it("asks the Owner before the new-comment addresses change", () => {
    const notify = plugin.config?.notify as { type: string; gate?: string; scope?: string };
    expect(notify).toMatchObject({ type: "emails", gate: "approval", scope: "release" });
  });

  it("lets a Reviewer moderate: the panel needs plugins.approve, not settings", () => {
    expect(plugin.adminPanels?.[0]?.permission).toBe("plugins.approve");
  });

  it("marks test comments in the panel: the queue has the Live/Test filter", () => {
    const section = plugin.adminPanels?.[0]?.sections[0] as { environments?: { arg: string } };
    expect(section.environments).toEqual({ arg: "environment" });
  });

  it("asks the same permission of the human a chat moderates for: the chat is no way around the panel", () => {
    for (const tool of plugin.tools ?? []) expect(tool.requiredPermission).toBe("plugins.approve");
  });

  it("offers a bulk moderation tool next to the single one, and the skill names only real tools", () => {
    const tools = plugin.tools?.map((t) => t.name) ?? [];
    expect(tools).toContain("bulk_moderate_comments");
    const single = plugin.tools?.find((t) => t.name === "moderate_comment");
    expect(single?.description).toContain("bulk_moderate_comments");
    const allowed = plugin.skills?.[0]?.allowlistedTools ?? [];
    for (const name of allowed) if (name.includes("comment")) expect(tools).toContain(name);
    expect(allowed).toContain("insert_module_template");
    expect(plugin.skills?.[0]?.body).not.toContain("site_text");
  });

  it("no longer declares the Web Component nothing mounted (#455)", () => {
    expect(plugin.component).toBeUndefined();
  });
});
