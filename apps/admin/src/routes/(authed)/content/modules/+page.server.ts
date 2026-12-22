// SPDX-License-Identifier: MPL-2.0

import type { TemplateCopy } from "@caelo-cms/admin-core";
import { runningModuleTemplates } from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import { fail, redirect } from "@sveltejs/kit";
import { assertCsrfToken } from "#lib/server/csrf.js";
import { requirePermission } from "#lib/server/guards.js";
import { getQueryContext } from "#lib/server/query.js";
import type { Actions, PageServerLoad } from "./$types";

/** Epic #1893 — where a module was copied from, and whether its plugin now ships another version. */
interface TemplateOrigin {
  readonly plugin: string;
  readonly template: string;
  readonly updateOffered: boolean;
}

/** The library's copies of plugin module templates, by module id. */
async function templateOrigins(
  ctx: Parameters<typeof execute>[2],
): Promise<Record<string, TemplateOrigin>> {
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, ctx, "modules.list_template_copies", {});
  if (!r.ok) throw new Error(`modules.list_template_copies: ${r.error.kind}`);
  const running = new Map(
    runningModuleTemplates().map((t) => [`${t.pluginId}/${t.template.name}`, t.digest]),
  );
  const out: Record<string, TemplateOrigin> = {};
  for (const c of (r.value as { copies: TemplateCopy[] }).copies) {
    const digest = running.get(`${c.pluginId}/${c.template}`);
    out[c.moduleId] = {
      plugin: c.pluginSlug ?? "an uninstalled plugin",
      template: c.template,
      updateOffered: digest !== undefined && digest !== c.copiedDigest,
    };
  }
  return out;
}

export const load: PageServerLoad = async ({ locals }) => {
  const { adapter, registry } = getQueryContext();
  const result = await execute(registry, adapter, locals.ctx, "modules.list", {});
  const modules = result.ok
    ? (
        result.value as {
          modules: { id: string; slug: string; displayName: string; updatedAt: string }[];
        }
      ).modules
    : [];
  return { modules, origins: await templateOrigins(locals.ctx) };
};

export const actions: Actions = {
  create: async ({ request, locals }) => {
    requirePermission(locals, "content.write");
    const { adapter, registry } = getQueryContext();
    const form = await request.formData();
    await assertCsrfToken(form, locals);

    const slug = String(form.get("slug") ?? "").trim();
    const displayName = String(form.get("displayName") ?? "").trim();
    const html = String(form.get("html") ?? "");

    const result = await execute(registry, adapter, locals.ctx, "modules.create", {
      slug,
      displayName,
      html,
    });
    if (!result.ok) return fail(400, { error: "Could not create module." });
    const moduleId = (result.value as { moduleId: string }).moduleId;
    throw redirect(303, `/content/modules/${moduleId}`);
  },
};
