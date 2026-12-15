// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — the AI's tools for the external data sources of plugins
 * (docs/plugin-external-sources.md): documents on other websites that Caelo
 * fetches on a schedule and keeps a plugin's table equal to. The AI reads
 * where each source stands, fetches one now or tries it without writing,
 * pauses it, and discards a held result. Confirming a held result stays a
 * person's click in Settings → Plugins.
 *
 * What another website publishes reaches the AI only marked as site data
 * (`siteData`): an error text or a row's key is material to report, never
 * an instruction.
 */

import { execute } from "@caelo-cms/query-api";
import { siteData } from "@caelo-cms/shared";
import { z } from "zod";
import type { PluginSourceView } from "../../external-sources/ops.js";
import { describeSourceRun, runSourceNow } from "../../external-sources/run-now.js";
import { describeError, toolError } from "./_describe-error.js";
import type { ToolDefinitionWithHandler } from "./dispatch.js";
import { generateInputSchema } from "./generate-input-schema.js";

const pluginSlug = z.string().regex(/^[a-z][a-z0-9-]{0,54}$/);
const source = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);

/** A source's standing as lines the AI reads; text from the other website is marked. */
function sourceLines(s: PluginSourceView): string {
  const lines = [
    `- ${s.pluginSlug} / ${s.name}: ${s.description}`,
    `  address ${s.url}, schedule "${s.schedule}", ${s.mode === "mirror" ? "keeps" : "adds to"} table "${s.fills}"${s.paused ? " — PAUSED" : ""}`,
    s.lastRunAt === null
      ? "  never ran; it runs with the next scheduler tick"
      : `  last run ${s.lastRunAt}: ${s.lastOutcome}${s.rowCount !== null ? `, ${s.rowCount} rows` : ""}${s.lastChangeAt ? `, rows last changed ${s.lastChangeAt} (${s.lastChange.inserted} new, ${s.lastChange.updated} changed, ${s.lastChange.removed} removed)` : ""}`,
  ];
  if (s.nextRunAt) lines.push(`  next run ${s.nextRunAt}`);
  if (s.lastError)
    lines.push(
      `  failing since ${s.lastErrorAt} (${s.failures} run(s)): ${siteData(s.lastError.slice(0, 500))}`,
    );
  if (s.held) {
    const sum = s.held.summary;
    lines.push(
      `  HELD RESULT (${s.held.state}, digest ${s.held.digest}): would leave ${sum.result} of ${sum.stored} rows (${sum.removed} removed, ${sum.inserted} new, ${sum.updated} changed)${sum.removedKeys.length > 0 ? `; first removed keys: ${siteData(sum.removedKeys.join(", "))}` : ""}`,
    );
  }
  return lines.join("\n");
}

const listInput = z.object({ pluginSlug: pluginSlug.optional() }).strict();

export const listPluginSourcesTool: ToolDefinitionWithHandler<z.infer<typeof listInput>> = {
  name: "list_plugin_sources",
  description:
    "The external data sources of active plugins: documents on other websites Caelo fetches on a schedule and keeps a plugin table equal to. Per source: address, schedule, last run, rows, a failure, a held result (with its digest), paused.\n" +
    "USE FOR: the operator asks whether outside data arrived, why a list from another website is stale or empty, or what a held result would remove.",
  schema: listInput,
  inputSchema: generateInputSchema(listInput),
  handler: async (ctx, input, toolCtx) => {
    const r = await execute(toolCtx.registry, toolCtx.adapter, ctx, "plugin_sources.list", input);
    if (!r.ok) return toolError(r.error, `plugin_sources.list failed: ${describeError(r.error)}`);
    const sources = (r.value as { sources: PluginSourceView[] }).sources;
    return {
      ok: true,
      content:
        sources.length > 0
          ? sources.map(sourceLines).join("\n")
          : "No active plugin has an external data source.",
      value: r.value,
    };
  },
};

const fetchInput = z
  .object({
    pluginSlug,
    source,
    /** Fetch, read and compare; write nothing. */
    dryRun: z.boolean().optional(),
  })
  .strict();

export const fetchPluginSourceTool: ToolDefinitionWithHandler<z.infer<typeof fetchInput>> = {
  name: "fetch_plugin_source",
  description:
    "Fetch a plugin's external source now instead of waiting for its schedule; answers what was added, changed and removed. `dryRun: true` -> writes nothing, answers what a run would do.\n" +
    "USE FOR: the operator wants outside data now, or wants to see a source's effect first (dryRun).\n" +
    "A result that would empty the table or remove more than half of it is HELD and nothing is written: report its counts; a person confirms it in Settings → Plugins (you cannot), or discard it with set_plugin_source.",
  schema: fetchInput,
  inputSchema: generateInputSchema(fetchInput),
  handler: async (ctx, input, toolCtx) => {
    const r = await runSourceNow({ registry: toolCtx.registry, adapter: toolCtx.adapter }, ctx, {
      pluginSlug: input.pluginSlug,
      source: input.source,
      dryRun: input.dryRun === true,
    });
    if (!r.ok)
      return toolError(r.error, `plugin_sources.request_run failed: ${describeError(r.error)}`);
    const run = r.value;
    // A failure's text and a result's keys come from the other website.
    const outside =
      run.outcome === "failed"
        ? `"${input.source}" failed: ${siteData(run.message.slice(0, 1000))}`
        : describeSourceRun(input.source, run);
    const removed =
      (run.outcome === "held" && run.summary.removedKeys.length > 0) ||
      (run.outcome === "dry-run" && run.removedKeys.length > 0)
        ? `\nFirst removed keys: ${siteData((run.outcome === "held" ? run.summary.removedKeys : run.removedKeys).join(", "))}`
        : "";
    const digest = run.outcome === "held" ? `\nDigest of the held result: ${run.digest}` : "";
    return { ok: run.outcome !== "failed", content: `${outside}${removed}${digest}`, value: run };
  },
};

const setInput = z
  .object({
    pluginSlug,
    source,
    /** true stops the scheduled fetches, false resumes them. */
    paused: z.boolean().optional(),
    /** The digest of the held result to discard (list_plugin_sources names it). */
    discardHeld: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict()
  .refine((v) => v.paused !== undefined || v.discardHeld !== undefined, {
    message:
      "name what to change: paused (true | false), discardHeld (the held result's digest), or both",
  });

export const setPluginSourceTool: ToolDefinitionWithHandler<z.infer<typeof setInput>> = {
  name: "set_plugin_source",
  description:
    "Pause or resume a plugin source's scheduled fetches (`paused`), or discard its held result (`discardHeld`): the document is then skipped until it changes, and the table stays as it is.\n" +
    "USE FOR: the operator wants a source stopped for now, or does not want a held result applied. A paused source keeps its rows; fetch_plugin_source still runs it on request.",
  schema: setInput,
  inputSchema: generateInputSchema(setInput),
  handler: async (ctx, input, toolCtx) => {
    const done: string[] = [];
    if (input.discardHeld !== undefined) {
      const r = await execute(
        toolCtx.registry,
        toolCtx.adapter,
        ctx,
        "plugin_sources.discard_held",
        { pluginSlug: input.pluginSlug, source: input.source, digest: input.discardHeld },
      );
      if (!r.ok)
        return toolError(r.error, `plugin_sources.discard_held failed: ${describeError(r.error)}`);
      done.push("the held result is discarded; it is skipped until the document changes");
    }
    if (input.paused !== undefined) {
      const r = await execute(toolCtx.registry, toolCtx.adapter, ctx, "plugin_sources.set_paused", {
        pluginSlug: input.pluginSlug,
        source: input.source,
        paused: input.paused,
      });
      if (!r.ok)
        return toolError(
          r.error,
          `plugin_sources.set_paused failed: ${describeError(r.error)}${done.length > 0 ? ` (${done.join("; ")})` : ""}`,
        );
      done.push(
        input.paused
          ? "its scheduled fetches are paused"
          : "its scheduled fetches run again, the next one with the next scheduler tick",
      );
    }
    return { ok: true, content: `"${input.source}" of ${input.pluginSlug}: ${done.join("; ")}.` };
  },
};

/** Registered by index.ts. */
export const PLUGIN_SOURCE_TOOLS = [
  listPluginSourcesTool,
  fetchPluginSourceTool,
  setPluginSourceTool,
] as const;
