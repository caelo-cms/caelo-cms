// SPDX-License-Identifier: MPL-2.0

/**
 * The registered forms (`forms`, a publish-release table, `tables.ts`):
 * what each form accepts, read from the markup of the module that shows
 * it (`contract.ts`), and the core hooks that compare the two (write
 * hints after an AI module write, the Stage audit).
 *
 * A row is draft state like the module: `save_forms` in a chat writes the
 * chat's draft, the staging site accepts it after the next Stage, the live
 * site after Publish live.
 */

import type {
  PluginAdminQuery,
  PluginContextTier1,
  PluginWriteHintsArgs,
} from "@caelo-cms/plugin-sdk";
import { z } from "@caelo-cms/plugin-sdk";
import { type AuditDefinition, formFindings } from "./audit.js";
import {
  type ExtractedForm,
  extractForms,
  FORM_SLUG_RE,
  type FormFieldDef,
  MAX_SLUG_LENGTH,
  sameFields,
} from "./contract.js";
import { storageOf } from "./inbox.js";
import { formSlugsOf, type RegisteredForm, writeHints } from "./write-hints.js";

/** Most modules one `save_forms` reads. */
export const MAX_SAVE_MODULES = 20;
/** Most forms one `delete_forms` removes. */
export const MAX_DELETE_FORMS = 50;
/** Most forms a site registers (`list_forms` answers them all). */
const MAX_FORMS = 500;

const saveFormsArgs = z
  .object({ moduleIds: z.array(z.string().uuid()).min(1).max(MAX_SAVE_MODULES) })
  .strict();

const deleteFormsArgs = z
  .object({
    slugs: z
      .array(z.string().max(MAX_SLUG_LENGTH).regex(FORM_SLUG_RE, "a form slug"))
      .min(1)
      .max(MAX_DELETE_FORMS),
  })
  .strict();

/** A registered form as the table holds it. */
interface FormRow {
  readonly id: string;
  readonly slug: string;
  readonly schema_json: { fields: FormFieldDef[] } | null;
  readonly module_id: string;
  readonly mail_answers: boolean | null;
  readonly updated_at: string;
}

/** A module as `modules.list` returns it (the fields read here). */
interface ModuleRow {
  readonly id: string;
  readonly slug: string;
  readonly html: string;
}

interface Found {
  readonly module: ModuleRow;
  readonly form: ExtractedForm;
}

function cmsOf(ctx: PluginContextTier1): NonNullable<PluginContextTier1["cms"]> {
  if (!ctx.cms) throw new Error("forms: the cms_admin grant is missing, so modules cannot be read");
  return ctx.cms;
}

/** The given modules, in the caller's view (a chat sees its own changes). */
async function modulesById(
  ctx: PluginContextTier1,
  moduleIds: readonly string[],
): Promise<Map<string, ModuleRow>> {
  const { modules } = await cmsOf(ctx).call<{ moduleIds: string[] }, { modules: ModuleRow[] }>(
    "modules.list",
    { moduleIds: [...new Set(moduleIds)] },
  );
  return new Map(modules.map((m) => [m.id, m]));
}

async function registeredForms(q: PluginAdminQuery): Promise<FormRow[]> {
  return q.list<"forms", FormRow>("forms", { orderBy: "slug", orderDir: "asc", limit: MAX_FORMS });
}

function registeredOf(row: FormRow): RegisteredForm {
  return { fields: row.schema_json?.fields ?? [], mailAnswers: row.mail_answers === true };
}

/** What the AI reads of a field: compact, the choices only where there are any. */
function fieldSummary(f: FormFieldDef): string {
  const flags = `${f.type}${f.required ? ", required" : ""}`;
  return f.options ? `${f.name} (${flags}: ${f.options.join(" | ")})` : `${f.name} (${flags})`;
}

/**
 * The forms of `moduleIds`, by slug; throws with every problem when any
 * form cannot be sent as written, or one slug carries two field sets.
 */
async function formsOfModules(
  ctx: PluginContextTier1,
  moduleIds: readonly string[],
): Promise<Map<string, Found>> {
  const modules = await modulesById(ctx, moduleIds);
  const unknown = moduleIds.filter((id) => !modules.has(id));
  if (unknown.length > 0) {
    throw new Error(
      `save_forms: no module ${unknown.join(", ")} in this view — list_modules shows the modules (ids). Nothing was saved.`,
    );
  }
  const found: Found[] = [];
  for (const module of modules.values()) {
    for (const form of extractForms(module.html)) found.push({ module, form });
  }
  const empty = [...modules.values()].filter((m) => !found.some((f) => f.module.id === m.id));
  if (empty.length > 0) {
    throw new Error(
      `save_forms: the module(s) ${empty.map((m) => `"${m.slug}"`).join(", ")} carry no <form data-caelo-form="…">; write the form as the forms-setup skill shows, then save it. Nothing was saved.`,
    );
  }
  const problems = found.flatMap(({ module, form }) =>
    form.problems.map((p) => `Module "${module.slug}": ${p}`),
  );
  const bySlug = new Map<string, Found>();
  for (const f of found) {
    const other = bySlug.get(f.form.slug);
    if (
      other &&
      (!sameFields(other.form.fields, f.form.fields) ||
        other.form.mailAnswers !== f.form.mailAnswers)
    ) {
      problems.push(
        `The modules "${other.module.slug}" and "${f.module.slug}" both carry a form "${f.form.slug}" with different fields or mail settings: give one its own slug.`,
      );
    }
    bySlug.set(f.form.slug, f);
  }
  if (problems.length > 0) {
    throw new Error(
      `save_forms: fix the markup first (update_modules_many), nothing was saved. ${problems.slice(0, 8).join(" ")}`,
    );
  }
  return bySlug;
}

/**
 * The registered forms another module holds and still carries with other
 * fields: saving over them would break that module's form.
 */
async function clashesWithOtherModules(
  ctx: PluginContextTier1,
  existing: readonly FormRow[],
  bySlug: ReadonlyMap<string, Found>,
): Promise<string[]> {
  const held = existing.filter((r) => {
    const mine = bySlug.get(r.slug);
    return mine !== undefined && r.module_id !== mine.module.id;
  });
  if (held.length === 0) return [];
  const holders = await modulesById(
    ctx,
    held.map((r) => r.module_id),
  );
  const out: string[] = [];
  for (const r of held) {
    const holder = holders.get(r.module_id);
    const theirs = holder ? extractForms(holder.html).find((f) => f.slug === r.slug) : undefined;
    const mine = bySlug.get(r.slug)?.form;
    if (holder && theirs && mine && !sameFields(theirs.fields, mine.fields)) {
      out.push(`"${r.slug}" is already the form of the module "${holder.slug}" with other fields`);
    }
  }
  return out;
}

/**
 * `save_forms`: read the forms of the given modules and store each one's
 * fields and mail setting. Nothing is stored when any form has a problem,
 * or when a slug is the form of another module that still carries it with
 * other fields (two forms of one name: the site could accept only one).
 */
export async function saveForms(ctx: PluginContextTier1, args: unknown) {
  const input = saveFormsArgs.parse(args);
  const q = storageOf(ctx, "save_forms");
  const bySlug = await formsOfModules(ctx, input.moduleIds);
  const existing = await registeredForms(q);
  const clashes = await clashesWithOtherModules(ctx, existing, bySlug);
  if (clashes.length > 0) {
    throw new Error(
      `save_forms: ${clashes.join("; ")} — give this form its own slug (data-caelo-form), or make both send the same fields. Nothing was saved.`,
    );
  }
  const known = new Set(existing.map((r) => r.slug));
  const added = [...bySlug.keys()].filter((s) => !known.has(s)).length;
  if (existing.length + added > MAX_FORMS) {
    throw new Error(
      `save_forms: a site registers at most ${MAX_FORMS} forms; delete_forms removes unused ones. Nothing was saved.`,
    );
  }

  const saved = [];
  for (const { module, form } of bySlug.values()) {
    const r = await q.upsert(
      "forms",
      { slug: form.slug },
      {
        schema_json: { fields: form.fields },
        module_id: module.id,
        mail_answers: form.mailAnswers,
        updated_at: new Date().toISOString(),
      },
    );
    saved.push({
      slug: form.slug,
      moduleId: module.id,
      created: r.created,
      fields: form.fields.map(fieldSummary),
      mail: form.mailAnswers ? "answers" : "notice",
    });
  }
  return {
    saved,
    note: "The site accepts exactly these fields from the next Stage (staging site) and Publish live (live site). Call save_forms again after every change to a form's fields or its data-form-mail.",
  };
}

/** `list_forms`: every registered form with its fields. */
export async function listForms(ctx: PluginContextTier1) {
  const rows = await registeredForms(storageOf(ctx, "list_forms"));
  return {
    forms: rows.map((r) => ({
      slug: r.slug,
      moduleId: r.module_id,
      updatedAt: r.updated_at,
      mail: r.mail_answers === true ? "answers" : "notice",
      fields: (r.schema_json?.fields ?? []).map(fieldSummary),
    })),
  };
}

/** `delete_forms`: remove registered forms; an unknown slug refuses the call. */
export async function deleteForms(ctx: PluginContextTier1, args: unknown) {
  const input = deleteFormsArgs.parse(args);
  const q = storageOf(ctx, "delete_forms");
  const bySlug = new Map((await registeredForms(q)).map((r) => [r.slug, r]));
  const slugs = [...new Set(input.slugs)];
  const unknown = slugs.filter((s) => !bySlug.has(s));
  if (unknown.length > 0) {
    throw new Error(
      `delete_forms: no registered form ${unknown.join(", ")} — list_forms shows them. Nothing was deleted.`,
    );
  }
  for (const slug of slugs) await q.delete("forms", (bySlug.get(slug) as FormRow).id);
  return { deleted: slugs };
}

/**
 * Core's hook after a module write by the AI. It runs on the main line,
 * so a form saved in this chat and not staged yet reads as unregistered:
 * the hint says to save "unless you did after this change".
 */
export async function writeHintsOperation(ctx: PluginContextTier1, args: unknown) {
  const writes = (args as PluginWriteHintsArgs).writes ?? [];
  const registered = new Map<string, RegisteredForm>();
  const slugs = formSlugsOf(writes);
  if (slugs.length > 0) {
    const rows = await storageOf(ctx, "write_hints").readByKeys<"forms", FormRow>(
      "forms",
      "slug",
      slugs,
    );
    for (const row of rows) registered.set(row.slug, registeredOf(row));
  }
  return { hints: writeHints(writes, registered) };
}

/**
 * Core's hook in every Stage audit: the staged modules against the
 * registered forms (`audit.ts`). One call, no page facts: a form's markup
 * is in its module, wherever the module is placed.
 */
export async function auditFindings(ctx: PluginContextTier1) {
  const rows = await registeredForms(storageOf(ctx, "audit_findings"));
  const { modules } = await cmsOf(ctx).call<Record<string, never>, { modules: ModuleRow[] }>(
    "modules.list",
    {},
  );
  const definitions: AuditDefinition[] = rows.map((r) => ({ slug: r.slug, ...registeredOf(r) }));
  return { findings: formFindings(modules, definitions) };
}
