// SPDX-License-Identifier: MPL-2.0

/**
 * #1332 (M3) — a submission is checked against the form's own fields,
 * #1336 (P6) — no refusal names the form's slug, so a visitor learns
 * nothing about which forms a site has, and #1829 — a choice field takes
 * only a choice the form offers, a number field a number, a checkbox
 * true or false. The definition is the released `forms` row the gateway
 * reads, and the host checks the `fields` column against it (epic #1893).
 */

import { describe, expect, it } from "bun:test";
import { HONEYPOT_FIELD_NAME } from "@caelo-cms/plugin-component-kit";
import { runDeclaredPublicOperation } from "@caelo-cms/plugin-host";
import {
  indexCheckedQuery,
  isPublicOperationError,
  type PluginContextTier1,
  publicOperationOf,
} from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";

/** The declared `submit`, as the host runs it for a visitor (#1340). */
function submit(ctx: PluginContextTier1, args: unknown): Promise<unknown> {
  const op = publicOperationOf(plugin.publicOperations, "submit");
  if (!op) throw new Error("submit missing");
  return runDeclaredPublicOperation(
    op,
    ctx,
    op.input.parse(args),
    undefined,
    undefined,
    plugin.tables,
  );
}

const SLUG = "secret-partner-intake";

const FORM = {
  slug: SLUG,
  schema_json: {
    fields: [
      { name: "name", label: "name", type: "text", required: true },
      { name: "email", label: "email", type: "email", required: true },
      { name: "message", label: "message", type: "textarea" },
      { name: "topic", label: "topic", type: "select", options: ["sales", "support"] },
      { name: "seats", label: "seats", type: "number" },
      { name: "privacy", label: "privacy", type: "checkbox", required: true },
    ],
  },
};

function harness(form: typeof FORM | null) {
  const inserted: unknown[] = [];
  const ctx = {
    invocation: { origin: "visitor", actorId: "v" },
    adminQuery: indexCheckedQuery(plugin, "tables", {
      list: async (_t: string, filter: { slug?: string }) =>
        form && filter.slug === form.slug ? [form] : [],
    }),
    query: indexCheckedQuery(plugin, "tables", {
      insert: async (_table: string, row: unknown) => {
        inserted.push(row);
        return { id: "44444444-4444-4444-8444-444444444444" };
      },
    }),
  } as unknown as PluginContextTier1;
  return { ctx, inserted };
}

const VALID = { name: "A", email: "a@x.io", privacy: true };
const PAGE_ID = "11111111-1111-4111-8111-111111111111";

async function refusal(form: typeof FORM | null, data: Record<string, unknown>): Promise<Error> {
  try {
    await submit(harness(form).ctx, { formSlug: SLUG, pageId: PAGE_ID, data });
  } catch (e) {
    return e as Error;
  }
  throw new Error("submit accepted what it should refuse");
}

describe("forms submit refusals", () => {
  const cases: [string, typeof FORM | null, Record<string, unknown>][] = [
    ["an unknown form", null, { name: "A" }],
    ["a field the form does not have", FORM, { ...VALID, phone: "1" }],
    ["a missing required field", FORM, { email: "a@x.io", privacy: true }],
    ["an invalid email", FORM, { ...VALID, email: "not-an-address" }],
    ["a choice the form does not offer", FORM, { ...VALID, topic: "press" }],
    ["text in a number field", FORM, { ...VALID, seats: "many" }],
    ["a boolean in a number field", FORM, { ...VALID, seats: true }],
    ["a number for a choice the markup spells as text", FORM, { ...VALID, topic: 1 }],
    ["an unticked required checkbox", FORM, { ...VALID, privacy: false }],
    ["text in a checkbox", FORM, { ...VALID, privacy: "yes" }],
  ];
  for (const [label, form, data] of cases) {
    it(`refuses ${label} in words for the visitor, without the slug`, async () => {
      const e = await refusal(form, data);
      expect(isPublicOperationError(e)).toBe(true);
      expect(e.message).not.toContain(SLUG);
    });
  }

  it("stores a submission that matches the form's fields, an empty optional choice included", async () => {
    const h = harness(FORM);
    const data = { ...VALID, topic: "", seats: "3" };
    const r = await submit(h.ctx, { formSlug: SLUG, pageId: PAGE_ID, data });
    expect(r).toEqual({ submissionId: "44444444-4444-4444-8444-444444444444" });
    // No status: the team's column is never written from outside.
    expect(h.inserted).toEqual([{ form_slug: SLUG, page_id: PAGE_ID, data }]);
  });

  it("answers a filled spam trap like success and stores nothing", async () => {
    const h = harness(FORM);
    const r = await submit(h.ctx, {
      formSlug: SLUG,
      pageId: PAGE_ID,
      data: VALID,
      [HONEYPOT_FIELD_NAME]: "bot",
    });
    expect(r).toEqual({ submissionId: "00000000-0000-0000-0000-000000000000" });
    expect(h.inserted).toEqual([]);
  });

  it("refuses a page id that is not one, and a submission without one", () => {
    const op = publicOperationOf(plugin.publicOperations, "submit");
    expect(op?.input.safeParse({ formSlug: SLUG, pageId: "/about", data: VALID }).success).toBe(
      false,
    );
    expect(op?.input.safeParse({ formSlug: SLUG, data: VALID }).success).toBe(false);
  });
});
