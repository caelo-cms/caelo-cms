// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — external data sources on the scheduler tick
 * (docs/dev/scheduler-tick.md, docs/plugin-external-sources.md).
 *
 * One task, `core:plugin-sources`, runs every source of an active plugin
 * whose schedule is due (plugin-host external-sources/tick.ts): the host
 * fetches the document, the plugin reads it into rows, the host writes the
 * difference into the plugin's table. It builds and publishes nothing
 * (CLAUDE.md §2, scripts/no-automatic-production-deploy.test.ts): the rows
 * reach visitors as every plugin row does, through the plugin-data build
 * for a table without a draft, or with the next Stage and Publish live.
 *
 * Free while no active plugin declares a source: the task is then not even
 * claimed.
 */

import {
  pluginHostBootstrapped,
  pluginSourcesIdle,
  runPluginSources,
} from "@caelo-cms/plugin-host";
import type { ScheduledTask } from "./task.js";

/** The due-table key of the sources' task. */
export const PLUGIN_SOURCES_TASK_KEY = "core:plugin-sources";

/** How long one tick starts new source runs. */
export const PLUGIN_SOURCES_SLICE_MS = 90_000;

/**
 * A run in progress when the slice ends finishes: the request (30 s), the
 * plugin's read (60 s) and the write. The lease covers the slice and that.
 */
export const PLUGIN_SOURCES_LEASE_SECONDS = 5 * 60;

/** The sources' task. Checked every five minutes; a source runs on its own schedule. */
export function pluginSourcesTask(): ScheduledTask {
  return {
    key: PLUGIN_SOURCES_TASK_KEY,
    cadence: { everySeconds: 5 * 60 },
    leaseSeconds: PLUGIN_SOURCES_LEASE_SECONDS,
    run: async ({ deadline }) => {
      const host = pluginHostBootstrapped();
      if (!host) return undefined;
      const r = await runPluginSources(host.infra, {
        deadline: Math.min(deadline, Date.now() + PLUGIN_SOURCES_SLICE_MS),
      });
      return r.lines.length > 0 ? r.lines.join("; ") : undefined;
    },
    idle: () => !pluginHostBootstrapped() || pluginSourcesIdle(),
  };
}
