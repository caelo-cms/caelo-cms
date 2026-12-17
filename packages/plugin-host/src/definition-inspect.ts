// SPDX-License-Identifier: MPL-2.0

/**
 * The definition check of a runtime-installed plugin: its code, loaded in
 * the Deno sandbox, must declare what its manifest says. Every operation the
 * manifest lists is a function of the definition, `onActivate` is there
 * exactly when the manifest says so, and the definition names an operation
 * for exactly the composition points the manifest announces (#1729, Q3 A).
 *
 * Which points a manifest announces is decided here, on the host
 * ({@link announcedRenderPoints}), and handed to the child: it used to work
 * it out again with a rule of its own, and when declared list sources
 * arrived (#1893) only the host's rule learned that such a source is read
 * from data and needs no operation. A plugin whose list sources were all
 * declared then passed submission and failed at activation, after the
 * Owner had approved it.
 *
 * It runs twice: when the plugin is submitted, after the static validator
 * and before anything is staged, so the AI or developer who submitted it
 * gets the mismatch and the Owner is never asked to approve a package that
 * cannot start; and at activation, on the approved artifact.
 */

import type { PluginContext, PluginManifest } from "@caelo-cms/plugin-sdk";
import { announcedRenderPoints } from "./render-points.js";
import { runSandbox } from "./sandbox-runtime.js";

/**
 * A context with no handle behind anything: the check runs with
 * `denySdkCalls`, so the plugin's top level and `definePlugin` may not call
 * the SDK, and this context is never used for one.
 */
const INSPECTION_CONTEXT: PluginContext = {
  api: { list: async () => [], get: async () => null },
  theme: { tokens: {} },
  visitor: { id: "inspection", publicUserId: null, ipHash: "", sessionToken: null },
  captcha: { requireProof: async () => false },
  invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
};

/** The arguments `$inspect` takes: what the child compares the definition with. */
export function inspectionArgs(manifest: PluginManifest): Record<string, unknown> {
  return {
    // Reviewed markup and files are host data the child never needs, and
    // they would crowd the 1 MB message line.
    ...manifest,
    deferralPlaceholders: undefined,
    clientFiles: undefined,
    announcedPoints: announcedRenderPoints(manifest),
  };
}

/**
 * Load `source` in the sandbox and compare its definition with `manifest`.
 *
 * @param context - the activation passes the plugin's own context; the
 *   submission passes none (a context without handles is used)
 * @throws Error naming the mismatch (`SandboxOperationNotDeclared`,
 *   `SandboxOnActivateMismatch`, `SandboxRenderPointMismatch`,
 *   `SandboxRenderPointMissing`, `SandboxDefinitionMismatch`)
 */
export async function inspectPluginDefinition(
  manifest: PluginManifest,
  source: string,
  context: PluginContext = INSPECTION_CONTEXT,
): Promise<void> {
  await runSandbox({
    source,
    manifest,
    operation: "$inspect",
    args: inspectionArgs(manifest),
    context,
    authorize: async () => {},
    denySdkCalls: true,
  });
}
