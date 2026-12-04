// SPDX-License-Identifier: MPL-2.0

/**
 * Approval state of an externally installed plugin (CMS_REQUIREMENTS
 * §14.5): the exact artifact an Owner approved and the capability
 * receipts issued for it. A manifest declaration grants nothing; only
 * active, unrevoked receipts for the running artifact's digest do.
 *
 * Reads go through the `plugin_external.*` operations (external-ops.ts).
 * The check that must serialise with revocation — "may this write
 * happen" — runs inside each private storage operation's own
 * transaction (private-storage.ts), not here.
 */

import { validateSelectedGrants } from "@caelo-cms/plugin-sandbox/installation-policy";
import {
  isRemovedDeclarationIssue,
  type PluginCapability,
  type PluginManifest,
  type PluginToolPermission,
  pluginManifest,
  z,
} from "@caelo-cms/plugin-sdk";
import { execute } from "@caelo-cms/query-api";
import type { LoadedPlugin, PluginHostInfra } from "./dispatch.js";
import { EXTERNAL_OPS, registerExternalPluginOps } from "./external-ops.js";
import { isPublicSideHost, readPublishedApprovalState } from "./published-state.js";
import { ExternalDeclarationUnavailableError } from "./runtime-health.js";

/**
 * Parse an approved artifact's stored manifest. #1895 — an artifact an
 * older release approved may be of manifest format 1, or name a field this
 * release removed (the static render): that is the artifact's state, not a
 * Caelo defect, so it is refused like a declaration no installed plugin can
 * make (recorded for the Owner, no bug-intake report, the message naming
 * the next step). Any other refusal stays the error it is.
 */
function parseApprovedManifest(manifest: unknown) {
  const parsed = pluginManifest.safeParse(manifest);
  if (parsed.success) return parsed.data;
  const messages = parsed.error.issues.map((i) => i.message);
  if (messages.every(isRemovedDeclarationIssue)) {
    throw new ExternalDeclarationUnavailableError(`${messages.join("; ")}.`);
  }
  throw parsed.error;
}

/**
 * A stored artifact's manifest, or why it cannot run on this release,
 * worded for the Owner and the AI with the next step (epic #1893: an
 * artifact an older release accepted may be of manifest format 1). For
 * the screens and operations that read stored installations, so such an
 * artifact shows as refused instead of failing the page.
 */
export function storedManifestOf(
  manifest: unknown,
):
  | { readonly ok: true; readonly manifest: PluginManifest }
  | { readonly ok: false; readonly refusal: string } {
  const parsed = pluginManifest.safeParse(manifest);
  if (parsed.success) return { ok: true, manifest: parsed.data };
  const messages = parsed.error.issues.map((i) => i.message);
  return {
    ok: false,
    refusal: messages.every(isRemovedDeclarationIssue)
      ? `This package was built for an earlier Caelo and cannot run on this release: ${messages.join("; ")}. Submit a version rebuilt against the current plugin SDK for approval (submit_plugin).`
      : `The stored package manifest is not valid: ${messages.join("; ")}. Submit a corrected version for approval (submit_plugin).`,
  };
}
import { withoutRemovedDeclarations } from "./removed-declarations.js";

export interface ExternalApproval {
  readonly artifactDigest: string;
  readonly grantIds: readonly string[];
  readonly capabilities: readonly PluginCapability[];
  readonly systemActorId: string;
  /**
   * #1729 — the operations the Owner approved for this artifact's
   * `cms_admin` receipt (its `constraints.operations`), read from the
   * receipt, never from the manifest at call time. Null without the grant,
   * and on the gateway, where no installed plugin's code calls core.
   */
  readonly cmsOperations: readonly string[] | null;
}

interface ApprovalState {
  readonly active: boolean;
  readonly artifactDigest: string | null;
  readonly manifest: unknown;
  readonly grants: readonly { id: string; capability: string; constraints?: unknown }[];
}

async function approvalState(
  infra: PluginHostInfra,
  systemActorId: string,
  pluginId: string,
): Promise<ApprovalState> {
  // #635 — the public gateway has no cms_admin login: it checks the
  // receipts the admin published, with the same digest rule.
  if (isPublicSideHost(infra)) return readPublishedApprovalState(infra, systemActorId, pluginId);
  registerExternalPluginOps(infra.registry);
  const r = await execute(
    infra.registry,
    infra.adapter,
    { actorId: systemActorId, actorKind: "system", requestId: "external-plugin-approval" },
    EXTERNAL_OPS.approval,
    { pluginId },
  );
  if (!r.ok) throw new Error("ExternalPluginAuthorizationUnavailable");
  return r.value as ApprovalState;
}

/**
 * Fail unless the loaded approval still holds: the plugin is active, runs
 * the approved artifact, and exactly the receipts it was loaded with are
 * still unrevoked. Called before each sandbox step.
 */
export async function assertExternalApproval(
  plugin: Pick<LoadedPlugin, "pluginId" | "externalApproval">,
  infra: PluginHostInfra,
): Promise<void> {
  const approval = plugin.externalApproval;
  if (!approval) throw new Error("ExternalPluginApprovalMissing");
  const state = await approvalState(infra, approval.systemActorId, plugin.pluginId);
  if (!state.active || state.artifactDigest !== approval.artifactDigest) {
    throw new Error(
      "ExternalPluginApprovalChanged: activate the reviewed version before running it",
    );
  }
  const ids = state.grants.map((g) => g.id).sort();
  if (JSON.stringify(ids) !== JSON.stringify([...approval.grantIds].sort())) {
    throw new Error("ExternalPluginGrantChanged");
  }
}

/** Read the approval a plugin is loaded with. Declarations alone grant nothing. */
export async function readExternalApproval(opts: {
  pluginId: string;
  manifest: unknown;
  infra: PluginHostInfra;
  systemActorId: string;
}): Promise<ExternalApproval> {
  // #1845 — an approved release that still declares a field #1843 removed
  // runs without it (removed-declarations.ts).
  const manifest = parseApprovedManifest(withoutRemovedDeclarations(opts.manifest));
  const state = await approvalState(opts.infra, opts.systemActorId, opts.pluginId);
  if (!state.active || state.artifactDigest === null) {
    throw new Error(
      "ExternalPluginApprovalChanged: activate the reviewed version before running it",
    );
  }
  if (manifest.requestedCapabilities?.length) {
    validateSelectedGrants(
      manifest,
      state.grants.map((g) => g.capability as PluginCapability),
    );
  }
  return Object.freeze({
    artifactDigest: state.artifactDigest,
    grantIds: manifest.requestedCapabilities?.length ? state.grants.map((g) => g.id) : [],
    capabilities: manifest.requestedCapabilities ?? [],
    systemActorId: opts.systemActorId,
    // The gateway runs no installed plugin's code against core, and the
    // grants it reads (published_plugin_grants) carry no constraints.
    cmsOperations: isPublicSideHost(opts.infra)
      ? null
      : receiptOperations(state.grants.find((g) => g.capability === "cms_admin")),
  });
}

/** A receipt's approved operations (`constraints.operations`), or null without a list. */
const receiptOperationsSchema = z.object({
  operations: z.array(z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/)).max(100),
});

function receiptOperations(grant: { constraints?: unknown } | undefined): string[] | null {
  if (!grant) return null;
  const parsed = receiptOperationsSchema.safeParse(grant.constraints);
  if (!parsed.success) {
    // Approval refuses cms_admin without a list (installation-policy.ts),
    // so a receipt without one is corrupt: load nothing that could call core.
    throw new Error(
      "ExternalPluginGrantInvalid: the cms_admin receipt names no operations — approve the version again",
    );
  }
  return parsed.data.operations;
}

/**
 * Whether the human a call acts for holds `permission`.
 *
 * @throws when the check itself could not run (a busy pool, a database
 *   error): that is not a "no", and reporting it as one tells the operator
 *   to ask an Owner for a permission they already hold (#1267 scale gate).
 */
export async function operatorHasPermission(
  infra: PluginHostInfra,
  systemActorId: string,
  actorId: string,
  permission: PluginToolPermission,
): Promise<boolean> {
  registerExternalPluginOps(infra.registry);
  const r = await execute(
    infra.registry,
    infra.adapter,
    { actorId: systemActorId, actorKind: "system", requestId: "external-plugin-operator" },
    EXTERNAL_OPS.operatorHasPermission,
    { actorId, permission },
  );
  if (!r.ok) {
    throw new Error(
      `could not check the ${permission} permission of the person this call acts for: ${"message" in r.error ? r.error.message : r.error.kind}`,
    );
  }
  return (r.value as { allowed: boolean }).allowed;
}

/** Whether the human a call acts for may author content. */
export function operatorCanAuthor(
  infra: PluginHostInfra,
  systemActorId: string,
  actorId: string,
): Promise<boolean> {
  return operatorHasPermission(infra, systemActorId, actorId, "content.write");
}
