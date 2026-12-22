// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — the plugin oracle's probe: one render point (a code list source,
 * `{{#render_probe}}`) that reads one table per render-read kind, so a proof
 * can change a table read in exactly one way and show which pages that way
 * reaches (`PRECISE_RENDER_READS`, incremental-stage-plugins.integration.test.ts):
 *
 * - `mine` by the page (`byItem`, no group): kind `page`; its `secret`
 *   column no point reads (`columns`), so the point never sees it;
 * - `grouped` by the page and its group (`byItem` with `group`): kind `group`
 *   for a row whose page no page shows;
 * - `labels` by a key the call finds itself (`byKey` on `code`): kind `key`;
 * - `fixed` by one fixed key (`byValue.equals`): kind `value`;
 * - `prefixed` by a key prefix (`byValue.prefix`): kind `prefix`;
 * - `whole` whole (`tables`): kind `table`.
 *
 * Every entry the source answers shows the text it read, so a change a Stage
 * does not follow leaves a page that differs from a build of every page.
 */

import {
  definePlugin,
  type PluginAdminQuery,
  type PluginTableDecl,
  renderOwnRowsArgs,
  renderRowsQuery,
  type TableColumnSpec,
} from "@caelo-cms/plugin-sdk";
import { z } from "zod";

/** The probe's slug and its list source's name. */
export const RENDER_PROBE_SLUG = "render-probe";
export const RENDER_PROBE_SOURCE = "render_probe";

const args = z.object({ pageIds: z.array(z.string()), ...renderOwnRowsArgs }).passthrough();

type Row = Record<string, unknown> & { id: string };

const table = (
  description: string,
  columns: Record<string, TableColumnSpec>,
  indexes: string[][],
): PluginTableDecl => ({
  description,
  columns,
  direction: { adminOnly: { draft: false } },
  indexes,
});

/** The probe plugin's definition (a shipped plugin in process, as the oracle's others). */
export const renderProbePlugin = definePlugin({
  slug: RENDER_PROBE_SLUG,
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  requestedCapabilities: ["list_sources"],
  tables: {
    mine: table("Each page's own text and the label it shows.", {
      page_id: "uuid",
      text: "text",
      label_code: "string",
      // No point reads it (`columns`): its change reaches no page.
      secret: "text",
    }, [["page_id"]]),
    grouped: table("Texts of groups of pages.", {
      page_id: "uuid",
      group_id: "uuid",
      text: "text",
    }, [["page_id"], ["group_id"]]),
    labels: table("Labels by code.", { code: "string", text: "text" }, [["code"]]),
    fixed: table("Texts by a fixed key.", { key: "string", text: "text" }, [["key"]]),
    prefixed: table("Texts by a key prefix.", { key: "string", text: "text" }, [["key"]]),
    whole: table("Texts every page shows.", { text: "text" }, [["created_at"]]),
  },
  listSources: [
    {
      name: RENDER_PROBE_SOURCE,
      label: "Render probe",
      description: "What the probe read for the page, one entry per read.",
      node: {
        label: "Read",
        fields: [{ name: "text", label: "Text", type: "text", required: true }],
      },
    },
  ],
  listSourcesOperation: "probe",
  renderOwnRows: {
    listSources: {
      byItem: [
        { table: "mine", key: "page_id" },
        { table: "grouped", key: "page_id", group: "group_id" },
      ],
      byKey: [{ table: "labels", column: "code" }],
      byValue: [
        { table: "fixed", column: "key", equals: ["banner"] },
        { table: "prefixed", column: "key", prefix: "tip:" },
      ],
      tables: ["whole"],
      columns: { mine: ["text", "label_code"] },
    },
  },
  operations: {
    probe: async (ctx, raw) => {
      const { pageIds } = args.parse(raw);
      const q = renderRowsQuery((ctx as unknown as { adminQuery: PluginAdminQuery }).adminQuery, raw);
      const all = { limit: 1000, orderBy: "id", orderDir: "asc" } as const;
      const mine = (await q.list("mine", { anyOf: { page_id: pageIds }, ...all })) as Row[];
      const own = (await q.list("grouped", { anyOf: { page_id: pageIds }, ...all })) as Row[];
      const groups = [...new Set(own.map((r) => String(r.group_id)))];
      const members = (
        groups.length > 0 ? await q.list("grouped", { anyOf: { group_id: groups }, ...all }) : []
      ) as Row[];
      const codes = [...new Set(mine.map((r) => String(r.label_code)))];
      const labels = (
        codes.length > 0 ? await q.list("labels", { anyOf: { code: codes }, ...all }) : []
      ) as Row[];
      const banner = (await q.list("fixed", { key: "banner", ...all })) as Row[];
      const tips = (await q.list("prefixed", { key: "tip:1", ...all })) as Row[];
      const whole = (await q.list("whole", all)) as Row[];
      const sources: Record<string, Record<string, unknown[]>> = {};
      for (const pageId of pageIds) {
        const texts: string[] = [];
        const m = mine.find((r) => r.page_id === pageId);
        if (m) {
          texts.push(`mine: ${String(m.text)}`);
          // What the point sees of its row: never the column it leaves out.
          texts.push(`columns: ${Object.keys(m).sort().join(",")}`);
          const l = labels.find((r) => r.code === m.label_code);
          if (l) texts.push(`label: ${String(l.text)}`);
        }
        const g = own.find((r) => r.page_id === pageId)?.group_id;
        for (const r of members.filter((x) => g !== undefined && x.group_id === g))
          texts.push(`group: ${String(r.text)}`);
        for (const r of banner) texts.push(`banner: ${String(r.text)}`);
        for (const r of tips) texts.push(`tip: ${String(r.text)}`);
        for (const r of whole) texts.push(`whole: ${String(r.text)}`);
        sources[pageId] = {
          [RENDER_PROBE_SOURCE]: texts.map((text, i) => ({ id: `r${i}`, values: { text } })),
        };
      }
      return { sources };
    },
  },
});
