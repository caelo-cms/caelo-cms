// SPDX-License-Identifier: MPL-2.0

/**
 * #1829 — registering forms from their modules (`save_forms`), listing and
 * deleting them, the write hints after a module write, and the Stage
 * audit that blocks Publish live while a form's markup and its registered
 * fields differ. Modules and private storage are in-memory fakes with the
 * real index check, so a read no index can drive fails here as on a site.
 */

import { describe, expect, it } from "bun:test";
import {
  indexCheckedQuery,
  type PluginAuditFinding,
  type PluginContextTier1,
  pluginWriteHints,
} from "@caelo-cms/plugin-sdk";
import { extractForms } from "./contract.js";
import plugin from "./index.js";
import { skillMarkup } from "./test-dom.js";

const MODULE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MISSING = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

interface Row {
  id: string;
  slug: string;
  schema_json: unknown;
  module_id: string;
  mail_answers?: boolean | null;
  updated_at: string;
}

function site(modules: { id: string; slug: string; html: string }[], rows: Row[] = []) {
  const cmsCalls: unknown[] = [];
  let next = rows.length;
  const ctx = {
    invocation: { origin: "chat", actorId: "a" },
    cms: {
      call: async (op: string, input: { moduleIds?: string[] }) => {
        cmsCalls.push({ op, input });
        expect(op).toBe("modules.list");
        const wanted = input.moduleIds;
        return { modules: modules.filter((m) => !wanted || wanted.includes(m.id)) };
      },
    },
    adminQuery: indexCheckedQuery(plugin, "tables", {
      list: async (_t: string, filter: { slug?: string }) =>
        rows.filter((r) => filter.slug === undefined || r.slug === filter.slug),
      readByKeys: async (_t: string, column: "slug", values: string[]) =>
        rows.filter((r) => values.includes(r[column])),
      upsert: async (_t: string, key: { slug: string }, values: Omit<Row, "id" | "slug">) => {
        const known = rows.find((r) => r.slug === key.slug);
        if (known) {
          Object.assign(known, values);
          return { id: known.id, created: false };
        }
        next += 1;
        const id = `00000000-0000-4000-8000-${String(next).padStart(12, "0")}`;
        rows.push({ id, slug: key.slug, ...values });
        return { id, created: true };
      },
      delete: async (_t: string, id: string) => {
        rows.splice(
          rows.findIndex((r) => r.id === id),
          1,
        );
      },
      insert: async () => {
        throw new Error("forms are written with upsert only");
      },
      update: async () => {
        throw new Error("forms are written with upsert only");
      },
    }),
  } as unknown as PluginContextTier1;
  return { ctx, rows, cmsCalls };
}

function op(name: string) {
  const fn = plugin.operations[name];
  if (!fn) throw new Error(`${name} missing`);
  return (ctx: PluginContextTier1, args: unknown) => fn(ctx, args);
}

const form = { id: MODULE, slug: "enquiry-form", html: skillMarkup() };

describe("save_forms", () => {
  it("registers the fields the module's markup sends, and replaces them on the next save", async () => {
    const s = site([form]);
    const r = (await op("save_forms")(s.ctx, { moduleIds: [MODULE] })) as {
      saved: { slug: string; created: boolean; fields: string[] }[];
    };
    expect(r.saved).toEqual([
      {
        slug: "enquiry",
        moduleId: MODULE,
        created: true,
        fields: [
          "name (text, required)",
          "email (email, required)",
          "enquiry_type (select, required: sales | support)",
          "message (textarea, required)",
        ],
        mail: "answers",
      } as never,
    ]);
    expect(s.rows[0]?.mail_answers).toBe(true);
    expect(s.rows[0]?.schema_json).toEqual({ fields: extractForms(skillMarkup())[0]?.fields });

    form.html = skillMarkup().replace('name="message" required', 'name="message"');
    const again = (await op("save_forms")(s.ctx, { moduleIds: [MODULE] })) as {
      saved: { created: boolean }[];
    };
    expect(again.saved[0]?.created).toBe(false);
    expect(s.rows).toHaveLength(1);
    form.html = skillMarkup();
  });

  it("saves nothing when the markup cannot be sent, and names the fix", async () => {
    const s = site([
      {
        id: MODULE,
        slug: "bad",
        html: '<form data-caelo-form="a"><input type="file" name="cv"></form>',
      },
    ]);
    await expect(op("save_forms")(s.ctx, { moduleIds: [MODULE] })).rejects.toThrow(
      /nothing was saved.*cannot send files/i,
    );
    expect(s.rows).toEqual([]);
  });

  it("refuses an unknown module and a module without a form", async () => {
    const s = site([{ id: OTHER, slug: "hero", html: "<h1>Hi</h1>" }]);
    await expect(op("save_forms")(s.ctx, { moduleIds: [MISSING] })).rejects.toThrow(/list_modules/);
    await expect(op("save_forms")(s.ctx, { moduleIds: [OTHER] })).rejects.toThrow(
      /carry no <form data-caelo-form/,
    );
  });

  it("refuses a slug another module still carries with other fields", async () => {
    const otherForm = skillMarkup().replace('name="message" required', 'name="message"');
    const s = site(
      [form, { id: OTHER, slug: "footer-form", html: otherForm }],
      [
        {
          id: "r1",
          slug: "enquiry",
          schema_json: { fields: extractForms(otherForm)[0]?.fields },
          module_id: OTHER,
          updated_at: "x",
        },
      ],
    );
    await expect(op("save_forms")(s.ctx, { moduleIds: [MODULE] })).rejects.toThrow(
      /already the form of the module "footer-form"/,
    );
  });

  it("takes a slug over from a module that no longer carries it", async () => {
    const s = site(
      [form, { id: OTHER, slug: "old", html: "<p>gone</p>" }],
      [
        {
          id: "r1",
          slug: "enquiry",
          schema_json: { fields: [] },
          module_id: OTHER,
          updated_at: "x",
        },
      ],
    );
    await op("save_forms")(s.ctx, { moduleIds: [MODULE] });
    expect(s.rows[0]?.module_id).toBe(MODULE);
  });
});

describe("list_forms / delete_forms", () => {
  it("lists the registered forms and deletes by slug, all or nothing", async () => {
    const s = site([form]);
    await op("save_forms")(s.ctx, { moduleIds: [MODULE] });
    const listed = (await op("list_forms")(s.ctx, {})) as { forms: { slug: string }[] };
    expect(listed.forms.map((f) => f.slug)).toEqual(["enquiry"]);
    await expect(op("delete_forms")(s.ctx, { slugs: ["enquiry", "nope"] })).rejects.toThrow(
      /nothing was deleted/i,
    );
    expect(s.rows).toHaveLength(1);
    expect(await op("delete_forms")(s.ctx, { slugs: ["enquiry"] })).toEqual({
      deleted: ["enquiry"],
    });
    expect(s.rows).toEqual([]);
  });
});

describe("write_hints", () => {
  async function hints(html: string, rows: Row[] = []): Promise<string[]> {
    const s = site([], rows);
    const r = await op("write_hints")(s.ctx, {
      writes: [{ kind: "module", moduleId: MODULE, html, fields: [] }],
    });
    return pluginWriteHints.parse(r).hints;
  }

  it("asks to register an unregistered form, naming the module", async () => {
    const h = await hints(skillMarkup());
    expect(h).toHaveLength(1);
    expect(h[0]).toContain(`save_forms (moduleIds ["${MODULE}"])`);
  });

  it("is quiet for the skill's form once its fields and mail setting are registered", async () => {
    const fields = extractForms(skillMarkup())[0]?.fields;
    const row = { id: "r", slug: "enquiry", schema_json: { fields }, module_id: MODULE };
    expect(await hints(skillMarkup(), [{ ...row, mail_answers: true, updated_at: "x" }])).toEqual(
      [],
    );
    // The markup now mails the answers, the registration does not: save again.
    const h = await hints(skillMarkup(), [{ ...row, mail_answers: false, updated_at: "x" }]);
    expect(h).toHaveLength(1);
    expect(h[0]).toContain('data-form-mail="answers" is new');
  });

  it("asks for the sending text when a working form has none (#1864)", async () => {
    const h = await hints(skillMarkup().replace(/<span data-form-busy hidden>[^<]*<\/span>/, ""));
    expect(h.some((x) => x.includes("data-form-busy"))).toBe(true);
  });

  it("names what a module lacks: hidden, the page id, the messages, site texts", async () => {
    const h = (
      await hints(
        '<form data-caelo-form="contact"><label>Name <input name="name"></label><button type="submit">Send</button></form>',
      )
    ).join("\n");
    expect(h).toContain("Add hidden");
    expect(h).toContain('data-page-id="{{page.id}}"');
    expect(h).toContain("data-form-status");
    expect(h).toContain('"Name"');
  });

  it("says nothing about modules without a form", async () => {
    expect(await hints("<section><h2>{{title}}</h2></section>")).toEqual([]);
  });
});

describe("audit_findings", () => {
  async function findings(
    modules: { id: string; slug: string; html: string }[],
    rows: Row[],
  ): Promise<PluginAuditFinding[]> {
    const s = site(modules, rows);
    const r = (await op("audit_findings")(s.ctx, { pages: [] })) as {
      findings: PluginAuditFinding[];
    };
    return r.findings;
  }
  const registered = (html: string, slug = "enquiry"): Row => ({
    id: "r",
    slug,
    schema_json: { fields: extractForms(html)[0]?.fields },
    module_id: MODULE,
    mail_answers: extractForms(html)[0]?.mailAnswers ?? false,
    updated_at: "x",
  });

  it("passes a form registered as its markup sends it", async () => {
    expect(await findings([form], [registered(skillMarkup())])).toEqual([]);
  });

  it("blocks an unregistered form and a form whose markup changed since it was saved", async () => {
    const unregistered = await findings([form], []);
    expect(unregistered.map((f) => [f.rule, f.severity, f.fix?.tool])).toEqual([
      ["form-not-registered", "error", "save_forms"],
    ]);
    const changed = await findings(
      [
        {
          ...form,
          html: skillMarkup().replace('<option value="support">', '<option value="press">'),
        },
      ],
      [registered(skillMarkup())],
    );
    expect(changed[0]?.rule).toBe("form-fields-differ");
    expect(changed[0]?.severity).toBe("error");
    expect(changed[0]?.message).toContain("enquiry_type offers other choices");
  });

  it("blocks a form whose mail setting changed since it was saved", async () => {
    const changed = await findings(
      [
        {
          ...form,
          html: skillMarkup().replace('data-form-mail="answers"', 'data-form-mail="notice"'),
        },
      ],
      [registered(skillMarkup())],
    );
    expect(changed.map((f) => [f.rule, f.severity, f.fix?.tool])).toEqual([
      ["form-mail-differs", "error", "save_forms"],
    ]);
  });

  it("blocks markup that cannot be sent and two modules sending one form two ways", async () => {
    const bad = await findings(
      [{ id: OTHER, slug: "bad", html: '<form data-caelo-form="x"><input name="{{n}}"></form>' }],
      [],
    );
    expect(bad[0]?.rule).toBe("form-markup");
    const clash = await findings(
      [
        form,
        {
          id: OTHER,
          slug: "footer",
          html: skillMarkup().replace('name="message" required', 'name="message"'),
        },
      ],
      [registered(skillMarkup())],
    );
    expect(clash.map((f) => f.rule)).toEqual(["form-slug-clash"]);
  });

  it("warns about a registered form no module carries any more", async () => {
    const unused = await findings([], [registered(skillMarkup())]);
    expect(unused.map((f) => [f.rule, f.severity, f.fix?.tool])).toEqual([
      ["form-unused", "warning", "delete_forms"],
    ]);
  });
});
