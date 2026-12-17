// SPDX-License-Identifier: MPL-2.0

import {
  assertModuleTemplates,
  type CostMeasurement,
  costMeasurement,
  describeCost,
  inactiveRequiredPlugins,
  inspectPluginDefinition,
  measureSubmittedFeedCost,
  requirementsMessage,
  storedManifestOf,
} from "@caelo-cms/plugin-host";
import {
  externalArtifactDigest,
  validateInstallationPolicy,
  validatePlugin,
  validateSelectedGrants,
} from "@caelo-cms/plugin-sandbox";
import { type PluginManifest, pluginCapability, pluginManifest } from "@caelo-cms/plugin-sdk";
import {
  defineOperation,
  defineStepwiseOperation,
  execute,
  type OperationRegistry,
  pluginOperationAllowlistRefusal,
  SYSTEM_ACTOR_ID,
} from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { jsonbParam } from "../../sql-helpers.js";
import { syncExternalCompanionSkills } from "./companion-skills.js";
import { afterPluginCommit } from "./host-sync.js";
import { unmetHostRequirement } from "./registry.js";

const stageInput = z
  .object({
    manifest: z.unknown(),
    source: z.string().min(1).max(4_000_000),
    origin: z.enum(["external-package", "runtime-authored"]).default("external-package"),
  })
  .strict();

const stagedVersion = z.object({
  installationId: z.string().uuid(),
  pluginId: z.string().uuid(),
  artifactDigest: z.string(),
  status: z.string(),
});

/** A measurement as `plugin_installation_versions.feed_cost` stores it. */
const storedMeasurement = costMeasurement.extend({ measuredAt: z.string() });

/** A stored measurement (`feed_cost`), or null when the artifact was not measured. */
function storedCost(raw: unknown): CostMeasurement | null {
  if (raw === null || raw === undefined) return null;
  const { measuredAt: _at, ...cost } = storedMeasurement.parse(raw);
  return cost;
}

/**
 * Load a submitted package in the sandbox and compare its definition with
 * its manifest (plugin-host definition-inspect.ts), after the static
 * validator and before anything is staged. Activation runs the same check
 * on the approved artifact; run here too, a mismatch reaches whoever
 * submitted the package, not the Owner after approving it.
 *
 * @returns null when the package passes or the static validator refuses it
 *   (staging then reports the validator's findings); otherwise why it fails
 */
async function definitionMismatch(manifest: unknown, source: string): Promise<string | null> {
  const validation = validatePlugin({ manifest, source, allowExternalCapabilities: true });
  if (!validation.ok || !validation.manifest || validation.manifest.tier !== 2) return null;
  try {
    await inspectPluginDefinition(validation.manifest, source);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `The plugin's code does not declare what its manifest says (${message}). Every operation in manifest.operations must be a function in operations, hasOnActivate must match onActivate, and the definition must name an operation (listSourcesOperation, contributionsOperation, …) for exactly the composition points the manifest announces: listSources entries with \`node\`, contributes, and the has… flags. List sources with \`from\` need no operation. Fix the source or the manifest and submit again; nothing was staged.`;
  }
}

/**
 * #1845 — submit a package for the Owner's installation review: compare its
 * definition with its manifest in the sandbox (`definitionMismatch`), validate
 * and stage it (`plugins.stage_installation_version`, one transaction),
 * then measure its content-feed handlers in the sandbox, outside any
 * transaction (cost-measure, decision 5), and store the result with the
 * artifact (`plugins.record_installation_cost`). The measurement is a check
 * before activation, as the validator is: approval refuses an artifact it
 * did not clear, and activation runs none of it again. The same artifact
 * submitted again is measured again when its last measurement did not
 * finish (a full sandbox pool, the time bound).
 */
export const stagePluginInstallationOp = defineStepwiseOperation({
  name: "plugins.stage_installation",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: stageInput,
  output: stagedVersion.extend({
    /** The measurement before activation in the Owner's words; empty without a content feed. */
    feedCost: z.array(z.string()),
    /** Why the Owner cannot approve it as it is (the measurement's verdict), or null. */
    refusal: z.string().nullable(),
    /** Why the measurement could not finish (submit it again), or null. */
    unfinished: z.string().nullable(),
  }),
  stepwise: async (ctx, input, steps) => {
    const mismatch = await definitionMismatch(input.manifest, input.source);
    if (mismatch !== null) {
      return err({
        kind: "HandlerError" as const,
        operation: "plugins.stage_installation",
        message: mismatch,
      });
    }
    const staged = await execute(
      steps.registry,
      steps.adapter,
      ctx,
      "plugins.stage_installation_version",
      input,
    );
    if (!staged.ok) return err(staged.error);
    const version = staged.value as z.infer<typeof stagedVersion> & {
      feedCost: unknown;
    };
    const { feedCost: stored, ...out } = version;
    const manifest = pluginManifest.parse(input.manifest);
    let cost = storedCost(stored);
    // Only an artifact that waits for review: an approved one was cleared.
    if (manifest.contentFeed && out.status === "pending" && (cost === null || cost.unfinished)) {
      cost = await measureSubmittedFeedCost(manifest, input.source);
      if (cost) {
        const recorded = await execute(
          steps.registry,
          steps.adapter,
          {
            actorId: SYSTEM_ACTOR_ID,
            actorKind: "system",
            requestId: `${ctx.requestId}-feed-cost`,
          },
          "plugins.record_installation_cost",
          { installationId: out.installationId, artifactDigest: out.artifactDigest, cost },
        );
        if (!recorded.ok) return err(recorded.error);
      }
    }
    return ok({
      ...out,
      feedCost: cost ? describeCost(cost) : [],
      refusal: cost?.refusal ?? null,
      unfinished: cost?.unfinished ?? null,
    });
  },
});

/**
 * #1845 — the transaction of {@link stagePluginInstallationOp}: validate
 * the package and stage its artifact (or find it staged), with what its
 * last measurement said.
 */
export function stagePluginInstallationVersionOp(registry: OperationRegistry) {
  return defineOperation({
    name: "plugins.stage_installation_version",
    readScope: "request",
    // The submitting actor stages (the row records who submitted it); a
    // caller that stages without the measurement step gets an artifact
    // approval refuses until it is submitted through plugins.stage_installation.
    actorScope: ["human", "ai", "system"],
    database: "cms_admin",
    input: stageInput,
    output: stagedVersion.extend({ feedCost: z.unknown() }),
    handler: async (ctx, input, tx) => {
      const validation = validatePlugin({
        manifest: input.manifest,
        source: input.source,
        allowExternalCapabilities: true,
      });
      const manifest = validation.manifest;
      if (!validation.ok || !manifest || manifest.tier !== 2)
        return err({
          kind: "HandlerError",
          operation: "plugins.stage_installation",
          message: `Invalid external artifact: ${validation.failures.map((f) => f.hint).join("; ")}`,
        });
      try {
        validateInstallationPolicy(manifest);
        // Epic #1893 — its module templates must pass as modules before
        // the Owner is asked (the loader checks them again on load).
        assertModuleTemplates(manifest);
        for (const tool of manifest.tools ?? []) z.fromJSONSchema(tool.inputJsonSchema);
        assertCallableAllowlist(registry, manifest);
      } catch (error) {
        return err({
          kind: "HandlerError",
          operation: "plugins.stage_installation",
          message: (error as Error).message,
        });
      }
      const digest = externalArtifactDigest(manifest, input.source);
      const plugins = (await tx.execute(sql`
        INSERT INTO plugins (slug, version, tier, status, manifest_json, source_code, submitted_by)
        VALUES (${manifest.slug}, ${manifest.version}, 2, 'awaiting_activation', ${jsonbParam(manifest)}, ${input.source}, ${ctx.actorId}::uuid)
        ON CONFLICT (slug) DO UPDATE SET updated_at = plugins.updated_at
          WHERE plugins.tier = 2
        RETURNING id::text AS id
      `)) as unknown as { id: string }[];
      const pluginId = plugins[0]?.id;
      if (!pluginId)
        return err({
          kind: "HandlerError",
          operation: "plugins.stage_installation",
          message: "An external package cannot replace a release-signed plugin",
        });
      const versions = (await tx.execute(sql`
        INSERT INTO plugin_installation_versions (plugin_id, artifact_digest, manifest_json, source_code, origin, submitted_by)
        VALUES (${pluginId}::uuid, ${digest}, ${jsonbParam(manifest)}, ${input.source}, ${ctx.actorKind === "ai" ? "runtime-authored" : input.origin}, ${ctx.actorId}::uuid)
        ON CONFLICT (plugin_id, artifact_digest) DO NOTHING
        RETURNING id::text AS id, status, feed_cost
      `)) as unknown as { id: string; status: string; feed_cost: unknown }[];
      const existing = versions[0]
        ? []
        : ((await tx.execute(
            sql`SELECT id::text AS id, status, feed_cost FROM plugin_installation_versions WHERE plugin_id = ${pluginId}::uuid AND artifact_digest = ${digest}`,
          )) as unknown as { id: string; status: string; feed_cost: unknown }[]);
      const version = versions[0] ?? existing[0];
      if (!version) throw new Error("Staging did not return an installation identity");
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: "plugins.stage_installation",
        input: { slug: manifest.slug, artifactDigest: digest },
        entityId: pluginId,
        succeeded: true,
        resultSummary: `staged ${manifest.version}; active source preserved`,
      });
      return ok({
        installationId: version.id,
        pluginId,
        artifactDigest: digest,
        status: version.status,
        feedCost: version.feed_cost ?? null,
      });
    },
  });
}

/** #1845 — stores a staged artifact's measurement before activation (see the stage op). */
export const recordInstallationCostOp = defineOperation({
  name: "plugins.record_installation_cost",
  readScope: "request",
  // Why system-only: the verdict is the host's measurement of the stored
  // artifact; a caller must never write the verdict its own package gets.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      installationId: z.string().uuid(),
      artifactDigest: z.string().regex(/^[a-f0-9]{64}$/),
      cost: costMeasurement,
    })
    .strict(),
  output: z.object({ recorded: z.boolean() }),
  handler: async (ctx, input, tx) => {
    // Bound to the artifact: the row of exactly this digest, and only
    // while it waits for review (an approved one was cleared already).
    const rows = (await tx.execute(sql`
      UPDATE plugin_installation_versions
      SET feed_cost = ${jsonbParam({ ...input.cost, measuredAt: new Date().toISOString() })}
      WHERE id = ${input.installationId}::uuid AND artifact_digest = ${input.artifactDigest}
        AND status = 'pending'
      RETURNING plugin_id::text AS plugin_id
    `)) as unknown as { plugin_id: string }[];
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "plugins.record_installation_cost",
      input: { installationId: input.installationId, artifactDigest: input.artifactDigest },
      entityId: rows[0]?.plugin_id ?? null,
      succeeded: rows.length === 1,
      resultSummary:
        input.cost.unfinished != null
          ? "measurement unfinished"
          : input.cost.refusal === null
            ? "measured: may run"
            : "measured: refused",
    });
    return ok({ recorded: rows.length === 1 });
  },
});

/**
 * #1845 — why the Owner cannot approve this artifact yet by its measurement
 * before activation, with the next step; null when it may run (or it has no
 * content feed to measure).
 */
function measurementRefusal(manifest: PluginManifest, raw: unknown): string | null {
  if (!manifest.contentFeed) return null;
  const cost = storedCost(raw);
  if (cost === null)
    return "Its content-feed handlers were never measured, so it cannot be approved yet: submit the package again (the AI's submit_plugin with the same package, or Upload here), which measures it before the review.";
  if (cost.unfinished)
    return `Its measurement could not finish (${cost.unfinished}); submit the package again to measure it, then approve.`;
  if (cost.refusal !== null) return `Refused by the measurement before activation: ${cost.refusal}`;
  return null;
}

export const listPluginInstallationsOp = defineOperation({
  name: "plugins.list_installations",
  readScope: "request",
  // Open to the AI so it can tell whether a package it submitted (or an
  // update to a running plugin) still waits for the Owner's review — the
  // plugins row alone does not show a staged update. Approval itself stays
  // the Owner's (plugins.approve_installation).
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({
    installations: z.array(
      z.object({
        id: z.string(),
        pluginId: z.string(),
        slug: z.string(),
        artifactDigest: z.string(),
        status: z.string(),
        origin: z.string(),
        manifest: z.unknown(),
        source: z.string(),
        currentManifest: z.unknown(),
        currentSource: z.string().nullable(),
        currentStatus: z.string(),
        currentStateDigest: z.string(),
        /** #1845 — the measurement before activation in the Owner's words; null: not measured. */
        feedCost: z.array(z.string()).nullable(),
        /**
         * #2047 — this version is the plugin's installed artifact (the
         * `plugins` row's manifest and source). True for the running
         * version, and for the version a revoke retired and switched off,
         * which the Owner approves again to start it.
         */
        installed: z.boolean(),
        /** #2047 — when the package was submitted, and by whom (the actor's display name). */
        submittedAt: z.string(),
        submittedBy: z.string().nullable(),
        /** #2047 — when and by whom it was approved; null while it was not. */
        approvedAt: z.string().nullable(),
        approvedBy: z.string().nullable(),
      }),
    ),
  }),
  handler: async (_ctx, _input, tx) => {
    // The installed artifact's digest, once per plugin (the revoke op tells
    // the installed version the same way).
    const digests = new Map<string, string | null>();
    const installedDigest = (pluginId: string, manifest: unknown, source: string | null) => {
      if (!digests.has(pluginId))
        digests.set(pluginId, source === null ? null : externalArtifactDigest(manifest, source));
      return digests.get(pluginId);
    };
    const rows = await tx.execute(sql`
      SELECT v.id::text AS id, v.plugin_id::text AS "pluginId", p.slug,
        v.artifact_digest AS "artifactDigest", v.status, v.origin,
        v.manifest_json AS manifest, v.source_code AS source, v.feed_cost AS "feedCost",
        p.manifest_json AS "currentManifest", p.source_code AS "currentSource", p.status AS "currentStatus", p.updated_at::text AS "currentUpdatedAt",
        -- Microseconds: the page orders versions by this, and two
        -- submissions can fall within one second (Codex, #2048).
        to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "submittedAt",
        submitter.display_name AS "submittedBy",
        to_char(v.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "approvedAt",
        approver.display_name AS "approvedBy"
      FROM plugin_installation_versions v JOIN plugins p ON p.id = v.plugin_id
      LEFT JOIN actors submitter ON submitter.id = v.submitted_by
      LEFT JOIN actors approver ON approver.id = v.approved_by
      -- Running and approved versions always appear (their revoke and
      -- retry controls live here); a flood of newer staged versions must
      -- not push them off the page.
      WHERE v.status IN ('active', 'approved')
        OR v.id IN (SELECT id FROM plugin_installation_versions WHERE status = 'pending'
                    ORDER BY created_at DESC LIMIT 100)
        OR v.id IN (SELECT id FROM plugin_installation_versions WHERE status = 'retired'
                    ORDER BY created_at DESC LIMIT 20)
      ORDER BY CASE v.status WHEN 'active' THEN 0 WHEN 'approved' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END,
               v.created_at DESC
    `);
    return ok({
      installations: (
        rows as unknown as {
          id: string;
          pluginId: string;
          slug: string;
          artifactDigest: string;
          status: string;
          origin: string;
          manifest: unknown;
          source: string;
          currentManifest: unknown;
          currentSource: string | null;
          currentStatus: string;
          currentUpdatedAt: Date;
          feedCost: unknown;
          submittedAt: string;
          submittedBy: string | null;
          approvedAt: string | null;
          approvedBy: string | null;
        }[]
      ).map(({ currentUpdatedAt, feedCost, ...row }) => ({
        ...row,
        installed:
          installedDigest(row.pluginId, row.currentManifest, row.currentSource) ===
          row.artifactDigest,
        feedCost: ((cost) => (cost ? describeCost(cost) : null))(storedCost(feedCost)),
        currentStateDigest: currentStateDigest(
          row.currentManifest,
          row.currentSource,
          row.currentStatus,
          currentUpdatedAt,
        ),
      })),
    });
  },
});

/**
 * #1729 — a `cms_admin` allowlist naming an operation no plugin can call
 * (unknown here, closed to plugins, or backing a handle) would be approved
 * and then refused at every call. Checked against the registry the admin
 * runs, at staging, approval and finalization, so the Owner never grants it.
 */
function callableAllowlistRefusal(
  registry: OperationRegistry,
  manifest: PluginManifest,
): string | null {
  if (!(manifest.requestedCapabilities ?? []).includes("cms_admin")) return null;
  return pluginOperationAllowlistRefusal(
    registry,
    manifest.capabilityConstraints?.cms_admin?.operations ?? [],
  );
}

/** {@link callableAllowlistRefusal} as a throw, for the policy checks' try blocks. */
function assertCallableAllowlist(registry: OperationRegistry, manifest: PluginManifest): void {
  const refusal = callableAllowlistRefusal(registry, manifest);
  if (refusal) throw new Error(refusal);
}

type InstallationTx = Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2];

function currentStateDigest(
  manifest: unknown,
  source: string | null,
  status: string,
  updatedAt: string | Date,
): string {
  return externalArtifactDigest(
    {
      manifest,
      status,
      updatedAt: typeof updatedAt === "string" ? updatedAt : updatedAt.toISOString(),
    },
    source ?? "",
  );
}
async function mayApprove(
  tx: InstallationTx,
  actorId: string,
  actorKind: string,
): Promise<boolean> {
  if (actorKind === "system") return true;
  if (actorKind !== "human") return false;
  const rows = (await tx.execute(sql`SELECT EXISTS (
    SELECT 1 FROM users u JOIN user_roles ur ON ur.user_id = u.id
    JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
    WHERE u.id = ${actorId}::uuid AND u.deleted_at IS NULL AND p.name = 'plugins.install'
  ) AS allowed`)) as unknown as { allowed: boolean }[];
  return rows[0]?.allowed === true;
}
const installationDecision = z
  .object({
    installationId: z.string().uuid(),
    artifactDigest: z.string().regex(/^[a-f0-9]{64}$/),
    expectedStateDigest: z.string().regex(/^[a-f0-9]{64}$/),
    capabilities: z.array(pluginCapability).max(32),
  })
  .strict();

/** Records the authenticated Owner decision. The host provisions and activates only afterwards. */
export function approvePluginInstallationOp(registry: OperationRegistry) {
  return defineOperation({
    name: "plugins.approve_installation",
    readScope: "request",
    // Why human-only: this IS the Owner's grant decision on an exact artifact
    // (CLAUDE.md §2 — every capability is an explicit Owner grant bound to the
    // digest; the op re-checks plugins.install). The AI's half is
    // submit_plugin, which stages the artifact for this review.
    actorScope: ["human", "system"],
    database: "cms_admin",
    input: installationDecision,
    output: z.object({
      installationId: z.string(),
      artifactDigest: z.string(),
      grantIds: z.array(z.string()),
    }),
    handler: async (ctx, input, tx) => {
      if (!(await mayApprove(tx, ctx.actorId, ctx.actorKind)))
        return err({
          kind: "HandlerError",
          operation: "plugins.approve_installation",
          message: "plugins.install permission required",
        });
      const rows = (await tx.execute(sql`
        SELECT v.plugin_id::text AS plugin_id, v.artifact_digest, v.manifest_json, v.source_code, v.status, v.feed_cost,
          p.manifest_json AS current_manifest, p.source_code AS current_source, p.status AS current_status, p.updated_at::text AS updated_at
        FROM plugin_installation_versions v JOIN plugins p ON p.id = v.plugin_id
        WHERE v.id = ${input.installationId}::uuid FOR UPDATE OF p, v
      `)) as unknown as {
        plugin_id: string;
        artifact_digest: string;
        manifest_json: unknown;
        source_code: string;
        status: string;
        feed_cost: unknown;
        current_manifest: unknown;
        current_source: string | null;
        current_status: string;
        updated_at: Date;
      }[];
      const version = rows[0];
      if (
        !version ||
        version.artifact_digest !== input.artifactDigest ||
        externalArtifactDigest(version.manifest_json, version.source_code) !== input.artifactDigest
      )
        return err({
          kind: "HandlerError",
          operation: "plugins.approve_installation",
          message: "Artifact missing or changed; review the current package",
        });
      if (
        currentStateDigest(
          version.current_manifest,
          version.current_source,
          version.current_status,
          version.updated_at,
        ) !== input.expectedStateDigest
      )
        return err({
          kind: "HandlerError",
          operation: "plugins.approve_installation",
          message: "Installation changed since review; refresh before approving",
        });
      if (version.status === "active" && version.current_status === "active")
        return err({
          kind: "HandlerError",
          operation: "plugins.approve_installation",
          message: "This artifact is already active",
        });
      // Epic #1893 — an artifact staged before this release may be of
      // manifest format 1: refused with the rebuild, never a failure.
      const stored = storedManifestOf(version.manifest_json);
      if (!stored.ok)
        return err({
          kind: "HandlerError",
          operation: "plugins.approve_installation",
          message: stored.refusal,
        });
      const manifest = stored.manifest;
      try {
        validateSelectedGrants(manifest, input.capabilities);
        assertCallableAllowlist(registry, manifest);
      } catch (error) {
        return err({
          kind: "HandlerError",
          operation: "plugins.approve_installation",
          message: (error as Error).message,
        });
      }
      // #1843 (decision 5), #1845 — the measurement before activation ran
      // when the package was submitted; an artifact it did not clear is
      // not approved, and activation measures nothing again.
      const measured = measurementRefusal(manifest, version.feed_cost);
      if (measured)
        return err({
          kind: "HandlerError",
          operation: "plugins.approve_installation",
          message: measured,
        });
      // #1729 — the activation gate a shipped plugin meets (`requires`: a
      // working mail transport, a visitor AI that can run): before any
      // receipt is written, so the Owner learns the setup step first.
      const unmet = await unmetHostRequirement(tx, manifest.slug, manifest);
      if (unmet)
        return err({
          kind: "HandlerError",
          operation: "plugins.approve_installation",
          message: unmet,
        });
      await tx.execute(
        sql`UPDATE plugin_capability_grants SET revoked_at = now(), revoked_by = ${ctx.actorId}::uuid WHERE plugin_id = ${version.plugin_id}::uuid AND artifact_digest = ${input.artifactDigest} AND revoked_at IS NULL`,
      );
      const grantIds: string[] = [];
      for (const capability of input.capabilities) {
        const inserted =
          (await tx.execute(sql`INSERT INTO plugin_capability_grants (plugin_id, artifact_digest, capability, constraints, approved_by)
          VALUES (${version.plugin_id}::uuid, ${input.artifactDigest}, ${capability}, ${jsonbParam(manifest.capabilityConstraints?.[capability] ?? {})}, ${ctx.actorId}::uuid) RETURNING id::text AS id`)) as unknown as {
            id: string;
          }[];
        if (!inserted[0]) throw new Error("Grant receipt was not recorded");
        grantIds.push(inserted[0].id);
      }
      await tx.execute(
        sql`UPDATE plugin_installation_versions SET status = 'approved', expected_state_digest = ${input.expectedStateDigest}, approved_by = ${ctx.actorId}::uuid, approved_at = now() WHERE id = ${input.installationId}::uuid`,
      );
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: "plugins.approve_installation",
        input,
        entityId: version.plugin_id,
        succeeded: true,
        resultSummary: `Owner approved ${input.artifactDigest}; activation pending`,
      });
      return ok({
        installationId: input.installationId,
        artifactDigest: input.artifactDigest,
        grantIds,
      });
    },
  });
}

export const getApprovedPluginInstallationOp = defineOperation({
  name: "plugins.get_approved_installation",
  readScope: "request",
  // Why system-only: the plugin host's read of an approved artifact + its
  // grant receipts while it provisions and loads the plugin.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ installationId: z.string().uuid() }).strict(),
  output: z.object({
    status: z.enum(["approved", "active"]),
    pluginId: z.string(),
    artifactDigest: z.string(),
    manifest: z.unknown(),
    source: z.string(),
    previousManifest: z.unknown(),
    grantIds: z.array(z.string()),
  }),
  handler: async (_ctx, input, tx) => {
    const rows =
      (await tx.execute(sql`SELECT v.status, v.plugin_id::text AS plugin_id, v.artifact_digest, v.manifest_json, v.source_code, p.manifest_json AS previous_manifest
      FROM plugin_installation_versions v JOIN plugins p ON p.id = v.plugin_id
      WHERE v.id = ${input.installationId}::uuid AND (v.status = 'approved' OR (v.status = 'active' AND p.status = 'active' AND p.manifest_json = v.manifest_json AND p.source_code = v.source_code))`)) as unknown as {
        status: "approved" | "active";
        plugin_id: string;
        artifact_digest: string;
        manifest_json: unknown;
        source_code: string;
        previous_manifest: unknown;
      }[];
    const row = rows[0];
    if (!row)
      return err({
        kind: "HandlerError",
        operation: "plugins.get_approved_installation",
        message: "Installation is not approved",
      });
    const grants = (await tx.execute(
      sql`SELECT id::text AS id, capability FROM plugin_capability_grants WHERE plugin_id=${row.plugin_id}::uuid AND artifact_digest=${row.artifact_digest} AND revoked_at IS NULL ORDER BY id`,
    )) as unknown as { id: string; capability: z.infer<typeof pluginCapability> }[];
    const stored = storedManifestOf(row.manifest_json);
    if (!stored.ok)
      return err({
        kind: "HandlerError",
        operation: "plugins.get_approved_installation",
        message: stored.refusal,
      });
    validateSelectedGrants(
      stored.manifest,
      grants.map((g) => g.capability),
    );
    return ok({
      status: row.status,
      pluginId: row.plugin_id,
      artifactDigest: row.artifact_digest,
      manifest: row.manifest_json,
      source: row.source_code,
      previousManifest: row.previous_manifest,
      grantIds: grants.map((g) => g.id),
    });
  },
});

/** Internal completion after the host's schema and registration preflight; never callable by plugin or AI. */
export function finalizePluginInstallationOp(registry: OperationRegistry) {
  return defineOperation({
    name: "plugins.finalize_installation",
    readScope: "request",
    // Why system-only: the host's commit after its schema and registration
    // preflight of an Owner-approved artifact; no actor decides anything here.
    actorScope: ["system"],
    database: "cms_admin",
    input: z
      .object({
        installationId: z.string().uuid(),
        artifactDigest: z.string(),
        grantIds: z.array(z.string()),
      })
      .strict(),
    output: z.object({ slug: z.string() }),
    handler: async (ctx, input, tx) => {
      const rows =
        (await tx.execute(sql`SELECT v.plugin_id::text AS plugin_id,v.artifact_digest,v.manifest_json,v.source_code,v.expected_state_digest,v.approved_by::text AS approved_by,
        p.manifest_json AS current_manifest,p.source_code AS current_source,p.status AS current_status,p.updated_at::text AS updated_at
        FROM plugin_installation_versions v JOIN plugins p ON p.id=v.plugin_id WHERE v.id=${input.installationId}::uuid AND v.status='approved' FOR UPDATE OF p,v`)) as unknown as {
          plugin_id: string;
          artifact_digest: string;
          manifest_json: unknown;
          source_code: string;
          expected_state_digest: string;
          approved_by: string;
          current_manifest: unknown;
          current_source: string | null;
          current_status: string;
          updated_at: Date;
        }[];
      const row = rows[0];
      if (
        !row ||
        row.artifact_digest !== input.artifactDigest ||
        externalArtifactDigest(row.manifest_json, row.source_code) !== input.artifactDigest ||
        row.expected_state_digest !==
          currentStateDigest(
            row.current_manifest,
            row.current_source,
            row.current_status,
            row.updated_at,
          )
      )
        return err({
          kind: "HandlerError",
          operation: "plugins.finalize_installation",
          message: "Installation changed or was revoked during preparation",
        });
      const grants = (await tx.execute(
        sql`SELECT id::text AS id,capability FROM plugin_capability_grants WHERE plugin_id=${row.plugin_id}::uuid AND artifact_digest=${row.artifact_digest} AND revoked_at IS NULL ORDER BY id`,
      )) as unknown as { id: string; capability: z.infer<typeof pluginCapability> }[];
      if (
        JSON.stringify(grants.map((g) => g.id).sort()) !==
        JSON.stringify([...input.grantIds].sort())
      )
        return err({
          kind: "HandlerError",
          operation: "plugins.finalize_installation",
          message: "Grant receipts changed during preparation",
        });
      const stored = storedManifestOf(row.manifest_json);
      if (!stored.ok)
        return err({
          kind: "HandlerError",
          operation: "plugins.finalize_installation",
          message: stored.refusal,
        });
      const manifest = stored.manifest;
      const missing = await inactiveRequiredPlugins(tx, manifest.requiresPlugins ?? []);
      if (missing.length > 0)
        return err({
          kind: "HandlerError",
          operation: "plugins.finalize_installation",
          message: requirementsMessage(manifest.slug, missing),
        });
      validateSelectedGrants(
        manifest,
        grants.map((g) => g.capability),
      );
      const allowlistRefusal = callableAllowlistRefusal(registry, manifest);
      if (allowlistRefusal)
        return err({
          kind: "HandlerError",
          operation: "plugins.finalize_installation",
          message: allowlistRefusal,
        });
      // #1729 — checked again at the commit: the transport may have gone
      // between the approval and the host's preparation.
      const unmet = await unmetHostRequirement(tx, manifest.slug, manifest);
      if (unmet)
        return err({
          kind: "HandlerError",
          operation: "plugins.finalize_installation",
          message: unmet,
        });
      await syncExternalCompanionSkills(tx, row.plugin_id, row.artifact_digest, manifest);
      // The previous active version and any competing approved one (e.g.
      // approved in another tab) retire: their receipts are revoked below,
      // so leaving them `approved` would offer a retry that can only fail.
      await tx.execute(
        sql`UPDATE plugin_installation_versions SET status='retired' WHERE plugin_id=${row.plugin_id}::uuid AND id<>${input.installationId}::uuid AND status IN ('active','approved')`,
      );
      await tx.execute(
        sql`UPDATE plugin_capability_grants SET revoked_at=now(),revoked_by=${row.approved_by}::uuid WHERE plugin_id=${row.plugin_id}::uuid AND artifact_digest<>${row.artifact_digest} AND revoked_at IS NULL`,
      );
      await tx.execute(
        sql`UPDATE plugins SET version=${manifest.version},manifest_json=${jsonbParam(manifest)},source_code=${row.source_code},status='active',activated_by=${row.approved_by}::uuid,activated_at=now(),disabled_by=NULL,disabled_at=NULL,updated_at=now() WHERE id=${row.plugin_id}::uuid AND tier=2`,
      );
      await tx.execute(
        sql`UPDATE plugin_installation_versions SET status='active' WHERE id=${input.installationId}::uuid`,
      );
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: "plugins.finalize_installation",
        input,
        entityId: row.plugin_id,
        succeeded: true,
        resultSummary: `activated approved artifact ${row.artifact_digest}`,
      });
      return ok({ slug: manifest.slug });
    },
  });
}

export const revokePluginCapabilityOp = defineOperation({
  name: "plugins.revoke_capability",
  readScope: "request",
  // Why human-only: the direct Owner action; the AI reaches it through the
  // §11.A-gated revoke proposal (plugin-lifecycle-tools.ts), applied on the
  // Owner's approval.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ installationId: z.string().uuid(), capability: pluginCapability }).strict(),
  output: z.object({ slug: z.string(), disabled: z.boolean() }),
  handler: async (ctx, input, tx) => {
    if (!(await mayApprove(tx, ctx.actorId, ctx.actorKind)))
      return err({
        kind: "HandlerError",
        operation: "plugins.revoke_capability",
        message: "plugins.install permission required",
      });
    const rows =
      (await tx.execute(sql`SELECT v.plugin_id::text AS plugin_id,v.artifact_digest,p.slug,p.manifest_json,p.source_code
      FROM plugin_installation_versions v JOIN plugins p ON p.id=v.plugin_id WHERE v.id=${input.installationId}::uuid FOR UPDATE OF p,v`)) as unknown as {
        plugin_id: string;
        artifact_digest: string;
        slug: string;
        manifest_json: unknown;
        source_code: string;
      }[];
    const row = rows[0];
    if (!row)
      return err({
        kind: "HandlerError",
        operation: "plugins.revoke_capability",
        message: "Installation not found",
      });
    const revoked = (await tx.execute(
      sql`UPDATE plugin_capability_grants SET revoked_at=now(),revoked_by=${ctx.actorId}::uuid WHERE plugin_id=${row.plugin_id}::uuid AND artifact_digest=${row.artifact_digest} AND capability=${input.capability} AND revoked_at IS NULL RETURNING id`,
    )) as unknown as { id: string }[];
    if (!revoked.length)
      return err({
        kind: "HandlerError",
        operation: "plugins.revoke_capability",
        message: "No active grant for that capability",
      });
    const disabled =
      externalArtifactDigest(row.manifest_json, row.source_code) === row.artifact_digest;
    if (disabled)
      await tx.execute(
        sql`UPDATE plugins SET status='disabled',disabled_by=${ctx.actorId}::uuid,disabled_at=now(),updated_at=now() WHERE id=${row.plugin_id}::uuid`,
      );
    await tx.execute(
      sql`UPDATE plugin_installation_versions SET status='retired' WHERE id=${input.installationId}::uuid`,
    );
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "plugins.revoke_capability",
      input,
      entityId: row.plugin_id,
      succeeded: true,
      resultSummary: `revoked ${input.capability}; active version disabled=${disabled}`,
    });
    // #585 — the running host follows the row only once it is committed:
    // tools leave the catalogue and workers stop then, not at the next
    // restart, and a rolled-back revoke leaves the plugin running. Every
    // caller (the Owner page, the approved revoke proposal) inherits this.
    if (disabled) afterPluginCommit(tx, row.slug, row.plugin_id, "disable");
    return ok({ slug: row.slug, disabled });
  },
});
