// SPDX-License-Identifier: MPL-2.0

import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activateApprovedExternalPlugin,
  bootstrap,
  loadedPlugins,
  pluginToolsRegistry,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import type { PluginInvocation } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { untrustedToolResultValue } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { privateStorageRefusal } from "../../../plugin-host/src/private-storage.js";
import { approveQueuedToolCall, queuePluginToolApproval } from "../ai/queued-tool-approval.js";
import { attachPluginGatedExecute } from "../ai/tools/gated-tools.js";
import { submitPluginTool } from "../ai/tools/submit-plugin.js";
import { lockPluginRow } from "../locks.js";
import { configureMcpBridge } from "../ops/security/mcp_tokens.js";
import { registerAdminOps } from "../register.js";

let adapter: DatabaseAdapter;
let pluginsRoot: string;
const registry = new OperationRegistry();
const system = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system" as const,
  requestId: "installation-receipts-test",
};
const manifest = {
  slug: "installation-notes",
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  tables: {
    notes: {
      description: "Unpublished authoring notes.",
      columns: { body: "text" },
      direction: { adminOnly: { draft: true } },
    },
  },
  operations: ["save"],
  requestedCapabilities: ["private_files"],
  capabilityReasons: { private_files: "Keep attachments of the authoring notes" },
};
const source =
  'export default {slug:"installation-notes",version:"1.0.0",tier:2,operations:{save:async()=>null}};';
beforeAll(async () => {
  if (!process.env.ADMIN_DATABASE_URL || !process.env.PUBLIC_ADMIN_DATABASE_URL)
    throw new Error("DB URLs required");
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL,
  });
  registerAdminOps(registry);
  await adapter.withAdminTransaction(system, (tx) =>
    tx.execute(sql`DROP SCHEMA IF EXISTS plugin_external_private_notes CASCADE`),
  );
  pluginsRoot = await mkdtemp(join(tmpdir(), "caelo-grants-test-"));
  await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot,
    systemActorId: system.actorId,
  });
});
afterAll(async () => {
  resetPluginHost();
  await adapter.withAdminTransaction(system, (tx) =>
    tx.execute(sql`DROP SCHEMA IF EXISTS plugin_external_private_notes CASCADE`),
  );
  await rm(pluginsRoot, { recursive: true, force: true });
  await adapter.close();
});

it("stages immutable updates without changing active source or issuing AI-owned receipts", async () => {
  const first = await execute(
    registry,
    adapter,
    { ...system, actorKind: "ai" },
    "plugins.stage_installation",
    { manifest, source },
  );
  expect(first.ok).toBe(true);
  if (!first.ok) throw new Error(JSON.stringify(first.error));
  const initial = first.value as {
    installationId: string;
    pluginId: string;
    artifactDigest: string;
  };
  await adapter.withAdminTransaction(system, (tx) =>
    tx.execute(sql`UPDATE plugins SET status = 'active' WHERE id = ${initial.pluginId}::uuid`),
  );
  const replacement = await execute(registry, adapter, system, "plugins.stage_installation", {
    manifest,
    source: `${source}\n// new artifact`,
  });
  expect(replacement.ok).toBe(true);
  const current = await execute(registry, adapter, system, "plugins.get", { slug: manifest.slug });
  if (!current.ok) throw new Error(JSON.stringify(current.error));
  expect(
    (current.value as { plugin: { sourceCode: string; status: string } }).plugin,
  ).toMatchObject({ sourceCode: source, status: "active" });
  await expect(
    adapter.withAdminTransaction(system, (tx) =>
      tx.execute(
        sql`UPDATE plugin_installation_versions SET source_code = 'changed' WHERE id = ${initial.installationId}::uuid`,
      ),
    ),
  ).rejects.toThrow();
  await expect(
    adapter.withAdminTransaction({ ...system, actorKind: "ai" }, (tx) =>
      tx.execute(sql`
    INSERT INTO plugin_capability_grants (plugin_id, artifact_digest, capability, approved_by)
    VALUES (${initial.pluginId}::uuid, ${initial.artifactDigest}, 'private_files', ${system.actorId}::uuid)
  `),
    ),
  ).rejects.toThrow();
  const grants = await adapter.withAdminTransaction(system, (tx) =>
    tx.execute(
      sql`SELECT id FROM plugin_capability_grants WHERE plugin_id = ${initial.pluginId}::uuid`,
    ),
  );
  expect(grants).toHaveLength(0);
});

async function call(
  name: string,
  input: unknown,
  ctx = system as { actorId: string; actorKind: "system" | "human" | "ai"; requestId: string },
) {
  const result = await execute(registry, adapter, ctx, name, input);
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`);
  return result.value;
}
async function user(role: string) {
  const id = crypto.randomUUID();
  await adapter.withAdminTransaction(system, async (tx) => {
    await tx.execute(
      sql`INSERT INTO actors (id,kind,display_name) VALUES (${id}::uuid,'human',${role})`,
    );
    await tx.execute(
      sql`INSERT INTO users (id,email,password_hash) VALUES (${id}::uuid,${`${id}@example.test`},'test-only')`,
    );
    await tx.execute(
      sql`INSERT INTO user_roles (user_id,role_id) SELECT ${id}::uuid,id FROM roles WHERE name=${role}`,
    );
  });
  return { ...system, actorId: id, actorKind: "human" as const };
}
async function stage(label: string) {
  const slug = `installation-${label}`;
  return (await call("plugins.stage_installation", {
    manifest: { ...manifest, slug },
    source: source.replaceAll(manifest.slug, slug),
  })) as { installationId: string; pluginId: string; artifactDigest: string };
}
async function review(installationId: string) {
  const result = (await call("plugins.list_installations", {})) as {
    installations: { id: string; currentStateDigest: string }[];
  };
  const item = result.installations.find((row) => row.id === installationId);
  if (!item) throw new Error("Review missing");
  return item.currentStateDigest;
}
async function decision(item: Awaited<ReturnType<typeof stage>>) {
  return {
    installationId: item.installationId,
    artifactDigest: item.artifactDigest,
    expectedStateDigest: await review(item.installationId),
    capabilities: ["private_files"],
  };
}

it("allows Owner approval but denies AI, editor and moderation-only reviewer", async () => {
  const item = await stage("authority");
  const input = await decision(item);
  for (const ctx of [
    { ...system, actorKind: "ai" as const },
    await user("editor"),
    await user("reviewer"),
  ]) {
    const result = await execute(registry, adapter, ctx, "plugins.approve_installation", input);
    expect(result.ok).toBe(false);
    const raw = await adapter.withAdminTransaction(ctx, (tx) =>
      tx.execute(
        sql`UPDATE plugin_installation_versions SET status='approved' WHERE id=${item.installationId}::uuid RETURNING id`,
      ),
    );
    expect(raw).toHaveLength(0);
  }
  const owner = await user("owner");
  const approved = (await call("plugins.approve_installation", input, owner)) as {
    grantIds: string[];
  };
  expect(approved.grantIds).toHaveLength(1);
  const current = (await call("plugins.get", { slug: "installation-authority" })) as {
    plugin: { status: string };
  };
  expect(current.plugin.status).toBe("awaiting_activation");
  const receipts = await adapter.withAdminTransaction(system, (tx) =>
    tx.execute(
      sql`SELECT approved_by::text AS approved_by, capability FROM plugin_capability_grants WHERE plugin_id=${item.pluginId}::uuid`,
    ),
  );
  // Spread: Bun >= 1.4.4 compares the result array's count/command props too.
  expect([...receipts]).toMatchObject([
    { approved_by: owner.actorId, capability: "private_files" },
  ]);
});

it("rejects omitted capabilities, changed artifacts and stale review state without granting access", async () => {
  const item = await stage("stale");
  const input = await decision(item);
  const owner = await user("owner");
  for (const altered of [
    { ...input, capabilities: [] },
    { ...input, artifactDigest: "0".repeat(64) },
    { ...input, capabilities: ["private_files", "private_files"] },
  ]) {
    expect(
      (await execute(registry, adapter, owner, "plugins.approve_installation", altered)).ok,
    ).toBe(false);
  }
  await adapter.withAdminTransaction(system, (tx) =>
    tx.execute(
      sql`UPDATE plugins SET status='disabled', updated_at=now() WHERE id=${item.pluginId}::uuid`,
    ),
  );
  expect((await execute(registry, adapter, owner, "plugins.approve_installation", input)).ok).toBe(
    false,
  );
  const receipts = await adapter.withAdminTransaction(system, (tx) =>
    tx.execute(sql`SELECT id FROM plugin_capability_grants WHERE plugin_id=${item.pluginId}::uuid`),
  );
  expect(receipts).toHaveLength(0);
});

it("requires exact current receipts for host finalization and disables the active version on revocation", async () => {
  const item = await stage("lifecycle");
  const owner = await user("owner");
  const approved = (await call("plugins.approve_installation", await decision(item), owner)) as {
    grantIds: string[];
  };
  const finalization = {
    installationId: item.installationId,
    artifactDigest: item.artifactDigest,
    grantIds: approved.grantIds,
  };
  expect(
    (await execute(registry, adapter, owner, "plugins.finalize_installation", finalization)).ok,
  ).toBe(false);
  expect(
    (
      await execute(registry, adapter, system, "plugins.finalize_installation", {
        ...finalization,
        grantIds: [],
      })
    ).ok,
  ).toBe(false);
  await call("plugins.finalize_installation", finalization);
  const current = (await call("plugins.get", { slug: "installation-lifecycle" })) as {
    plugin: { status: string };
  };
  expect(current.plugin.status).toBe("active");
  const otherOwner = await user("owner");
  expect(
    await call(
      "plugins.revoke_capability",
      { installationId: item.installationId, capability: "private_files" },
      otherOwner,
    ),
  ).toEqual({ slug: "installation-lifecycle", disabled: true });
  expect(
    (await execute(registry, adapter, system, "plugins.finalize_installation", finalization)).ok,
  ).toBe(false);
  const fresh = (await call("plugins.approve_installation", await decision(item), owner)) as {
    grantIds: string[];
  };
  expect(fresh.grantIds).not.toEqual(approved.grantIds);
  expect(
    (await execute(registry, adapter, system, "plugins.finalize_installation", finalization)).ok,
  ).toBe(false);
  await expect(
    adapter.withAdminTransaction(system, (tx) =>
      tx.execute(
        sql`UPDATE plugin_capability_grants SET revoked_at=NULL, revoked_by=NULL WHERE id=${approved.grantIds[0]}::bigint`,
      ),
    ),
  ).rejects.toThrow();
});

it("revoking a pending update preserves the active version and cancels its preparation", async () => {
  const item = await stage("update");
  const owner = await user("owner");
  const approved = (await call("plugins.approve_installation", await decision(item), owner)) as {
    grantIds: string[];
  };
  await call("plugins.finalize_installation", {
    installationId: item.installationId,
    artifactDigest: item.artifactDigest,
    grantIds: approved.grantIds,
  });
  const next = (await call("plugins.stage_installation", {
    manifest: { ...manifest, slug: "installation-update", version: "1.0.1" },
    // The code names the version its manifest names, or the package could
    // never start (the definition check refuses it at submission).
    source: `${source.replaceAll(manifest.slug, "installation-update").replace('version:"1.0.0"', 'version:"1.0.1"')}\n// update`,
  })) as Awaited<ReturnType<typeof stage>>;
  const nextApproval = (await call(
    "plugins.approve_installation",
    await decision(next),
    owner,
  )) as { grantIds: string[] };
  expect(
    await call(
      "plugins.revoke_capability",
      { installationId: next.installationId, capability: "private_files" },
      owner,
    ),
  ).toEqual({ slug: "installation-update", disabled: false });
  expect(
    (
      await execute(registry, adapter, system, "plugins.finalize_installation", {
        installationId: next.installationId,
        artifactDigest: next.artifactDigest,
        grantIds: nextApproval.grantIds,
      })
    ).ok,
  ).toBe(false);
  const current = (await call("plugins.get", { slug: "installation-update" })) as {
    plugin: { status: string; version: string };
  };
  expect(current.plugin).toMatchObject({ status: "active", version: "1.0.0" });
  // #2047 — the page tells the installed version from the others, and
  // orders versions by submission time to the microsecond.
  const listed = (await call("plugins.list_installations", {})) as {
    installations: { id: string; installed: boolean; submittedAt: string }[];
  };
  const installedRow = listed.installations.find((r) => r.id === item.installationId);
  const nextRow = listed.installations.find((r) => r.id === next.installationId);
  expect(installedRow?.installed).toBe(true);
  expect(nextRow?.installed).toBe(false);
  expect(nextRow?.submittedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  expect((nextRow?.submittedAt ?? "") > (installedRow?.submittedAt ?? "")).toBe(true);
});

it("stages AI-authored capability packages through the author tool without activating them", async () => {
  const authored = { ...manifest, slug: "ai-private-notes" };
  const result = await submitPluginTool.handler(
    { ...system, actorKind: "ai" },
    {
      slug: authored.slug,
      version: authored.version,
      manifest: authored,
      source: source.replaceAll(manifest.slug, authored.slug),
    },
    { adapter, registry } as Parameters<typeof submitPluginTool.handler>[2],
  );
  expect(result.ok).toBe(true);
  expect(result.content).toContain("/settings/plugins/installations");
  const review = (await call("plugins.list_installations", {})) as {
    installations: { slug: string; status: string; origin: string }[];
  };
  expect(review.installations.find((i) => i.slug === authored.slug)).toMatchObject({
    status: "pending",
    origin: "runtime-authored",
  });
  expect(loadedPlugins.bySlug(authored.slug)).toBeUndefined();
});

it("runs approved author tools in Deno with private storage, trusted chat identity and restart/revocation checks", async () => {
  const slug = "external-private-notes";
  const privateManifest = {
    ...manifest,
    slug,
    operations: ["save", "read", "identity", "approved_save", "outside_handle"],
    requestedCapabilities: ["private_files", "chat_runner_tools"],
    capabilityReasons: {
      ...manifest.capabilityReasons,
      chat_runner_tools: "Let authors save private notes from the CMS chat",
    },
    tools: [
      {
        name: "external_private_notes__save",
        operationName: "save",
        description: "Save a private note",
        inputJsonSchema: {
          type: "object",
          properties: { body: { type: "string" } },
          required: ["body"],
          additionalProperties: false,
        },
      },
    ],
  };
  privateManifest.tools.push({
    ...privateManifest.tools[0]!,
    name: "external_private_notes__approved_save",
    operationName: "approved_save",
    approvalMode: "user-approval",
  } as (typeof privateManifest.tools)[number]);
  const privateSource = `export default {slug:"${slug}",version:"1.0.0",tier:2,operations:{
    save:async(ctx,args)=>ctx.adminQuery.insert("notes",{body:args.body}),
    approved_save:async(ctx,args)=>ctx.adminQuery.insert("notes",{body:args.body}),
    read:async(ctx)=>ctx.adminQuery.list("notes"),
    identity:async(ctx)=>ctx.invocation,
    outside_handle:async(ctx)=>typeof ctx.query
  }};`;
  const item = (await call("plugins.stage_installation", {
    manifest: privateManifest,
    source: privateSource,
  })) as Awaited<ReturnType<typeof stage>>;
  const owner = await user("owner");
  const branch = crypto.randomUUID();
  // The AI acting in a chat for the Owner; approved tool calls run as the Owner.
  const chat: PluginInvocation = {
    origin: "chat",
    actorId: system.actorId,
    operatorActorId: owner.actorId,
    chatBranchId: branch,
  };
  const actor = { ...system, actorKind: "ai" as const, chatBranchId: branch };
  expect((await activateApprovedExternalPlugin(item.installationId)).loaded).toBe(false);
  // Existing activation APIs must not bypass the individual grants.
  expect((await execute(registry, adapter, owner, "plugins.prepare_activation", { slug })).ok).toBe(
    false,
  );
  expect(
    (
      await execute(registry, adapter, owner, "plugins.activate", {
        slug,
        artifactDigest: item.artifactDigest,
      })
    ).ok,
  ).toBe(false);
  await call(
    "plugins.approve_installation",
    { ...(await decision(item)), capabilities: privateManifest.requestedCapabilities },
    owner,
  );
  expect(await activateApprovedExternalPlugin(item.installationId)).toEqual({ loaded: true });
  expect(pluginToolsRegistry.resolve("external_private_notes__save")?.pluginSlug).toBe(slug);
  const saved = await runPluginOperation({
    pluginSlug: slug,
    operationName: "save",
    args: { body: "unpublished" },
    invocation: chat,
  });
  expect(saved.ok).toBe(true);
  expect(
    (
      await runPluginOperation({
        pluginSlug: slug,
        operationName: "save",
        args: { body: 123 },
        invocation: chat,
      })
    ).ok,
  ).toBe(false);
  expect(
    (
      await runPluginOperation({
        pluginSlug: slug,
        operationName: "approved_save",
        args: { body: "needs approval" },
        invocation: chat,
      })
    ).ok,
  ).toBe(false);
  // Simulate a finalized artifact whose in-memory registration was lost after a load failure.
  loadedPlugins.unload(slug);
  expect(await activateApprovedExternalPlugin(item.installationId)).toEqual({ loaded: true });
  expect(loadedPlugins.bySlug(slug)).toBeDefined();
  const gatedTool = () =>
    attachPluginGatedExecute(
      {
        name: "external_private_notes__approved_save",
        description: "Save after approval",
        inputSchema: privateManifest.tools[0]!.inputJsonSchema,
        pluginGated: { pluginSlug: slug, operationName: "approved_save" },
      },
      chat,
    );
  const originalTool = gatedTool();
  const approvedArgs = { body: "approved" };
  expect(await originalTool.execute!(approvedArgs, { toolCallId: "missing" })).toMatchObject({
    ok: false,
  });
  await originalTool.prepareApproval!("approved-call", approvedArgs);
  await originalTool.prepareApproval!("approved-call", approvedArgs); // idempotent retry
  await expect(originalTool.prepareApproval!("approved-call", { body: "changed" })).rejects.toThrow(
    "BindingChanged",
  );
  expect(
    await originalTool.execute!({ body: "changed" }, { toolCallId: "approved-call" }),
  ).toMatchObject({ ok: false });
  expect(await originalTool.execute!(approvedArgs, { toolCallId: "approved-call" })).toMatchObject({
    ok: true,
  });
  // Epic #1893 — plugin code reaches its tables only through ctx.adminQuery:
  // no call it makes holds a handle on the outside twins.
  for (const invocation of [chat, { origin: "owner-panel" as const, actorId: owner.actorId }])
    expect(
      await runPluginOperation({
        pluginSlug: slug,
        operationName: "outside_handle",
        args: {},
        invocation,
      }),
    ).toEqual({ ok: true, value: "undefined" });

  // An approver who cannot publish (editor: content.write, no
  // deploy.trigger) keeps the approved action on their chat's branch.
  const editor = await user("editor");
  const editorChat: PluginInvocation = {
    origin: "chat",
    actorId: system.actorId,
    operatorActorId: editor.actorId,
    chatBranchId: crypto.randomUUID(),
  };
  const editorTool = attachPluginGatedExecute(gatedTool(), editorChat);
  await editorTool.prepareApproval!("editor-call", { body: "editor approved" });
  expect(
    await editorTool.execute!({ body: "editor approved" }, { toolCallId: "editor-call" }),
  ).toMatchObject({ ok: true });
  const bodiesFor = async (invocation: PluginInvocation) => {
    const r = await runPluginOperation({
      pluginSlug: slug,
      operationName: "read",
      args: {},
      invocation,
    });
    if (!r.ok) throw new Error(r.error.message);
    return (r.value as { body: string }[]).map((n) => n.body);
  };
  expect(await bodiesFor(editorChat)).toContain("editor approved");
  expect(await bodiesFor({ origin: "owner-panel", actorId: owner.actorId })).not.toContain(
    "editor approved",
  );

  // #687 — the same gated tool called by an external agent over the
  // Power-MCP: it queues with its binding recorded under the proposal id,
  // only the operator the agent works for can redeem it (another approver's
  // click leaves it pending), and it applies once.
  const mcpSession = await execute(registry, adapter, owner, "chat.create_session", {
    title: "t687 external plugin over MCP",
  });
  if (!mcpSession.ok) throw new Error(JSON.stringify(mcpSession.error));
  const { chatSessionId: mcpSessionId, chatBranchId: mcpBranchId } = mcpSession.value as {
    chatSessionId: string;
    chatBranchId: string;
  };
  const queued = await queuePluginToolApproval({
    registry,
    adapter,
    aiCtx: {
      ...owner,
      actorKind: "ai",
      chatBranchId: mcpBranchId,
      chatTaskId: mcpSessionId,
    },
    operatorActorId: owner.actorId,
    chatSessionId: mcpSessionId,
    pluginTool: pluginToolsRegistry.resolve("external_private_notes__approved_save")!,
    args: { body: "approved over MCP" },
  });
  expect(queued).toMatchObject({ ok: true });
  const mcpProposalId = queued.queuedProposalId!;
  const notBound = await approveQueuedToolCall({
    registry,
    adapter,
    approverCtx: editor,
    proposalId: mcpProposalId,
  });
  expect(notBound.ok).toBe(false);
  const applied = await approveQueuedToolCall({
    registry,
    adapter,
    approverCtx: owner,
    proposalId: mcpProposalId,
  });
  expect(applied).toMatchObject({ ok: true, value: { ok: true } });
  expect(await bodiesFor({ origin: "owner-panel", actorId: owner.actorId })).toContain(
    "approved over MCP",
  );
  expect(
    (
      await approveQueuedToolCall({
        registry,
        adapter,
        approverCtx: owner,
        proposalId: mcpProposalId,
      })
    ).ok,
  ).toBe(false);
  await originalTool.prepareApproval!("restart-call", { body: "after restart" });
  await originalTool.prepareApproval!("stale-call", { body: "must never execute" });
  await expect(
    adapter.withAdminTransaction(actor, (tx) =>
      tx.execute(sql`
    INSERT INTO plugin_tool_approval_bindings (plugin_id,chat_branch_id,tool_call_id,operator_actor_id,binding_digest)
    VALUES (${loadedPlugins.bySlug(slug)!.pluginId}::uuid,${actor.chatBranchId}::uuid,'forged',${owner.actorId}::uuid,${"a".repeat(64)})
  `),
    ),
  ).rejects.toThrow();
  expect(
    await adapter.withAdminTransaction(actor, (tx) =>
      tx.execute(sql`
    SELECT * FROM plugin_tool_approval_bindings
  `),
    ),
  ).toHaveLength(0);

  const identity = await runPluginOperation({
    pluginSlug: slug,
    operationName: "identity",
    args: { actorId: "forged", chatBranchId: "forged" },
    invocation: chat,
  });
  // The host's identity, never the arguments'.
  expect(identity).toEqual({ ok: true, value: chat });
  // #1729 Q1 A — work the host starts for nobody (system, a worker) reads
  // and writes private storage on main, as the plugin actor.
  expect(
    (
      await runPluginOperation({
        pluginSlug: slug,
        operationName: "read",
        args: {},
        invocation: { origin: "system", actorId: system.actorId },
      })
    ).ok,
  ).toBe(true);
  const reviewer = await user("reviewer");
  expect(
    (
      await runPluginOperation({
        pluginSlug: slug,
        operationName: "read",
        args: {},
        invocation: { origin: "owner-panel", actorId: reviewer.actorId },
      })
    ).ok,
  ).toBe(false);
  resetPluginHost();
  await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot,
    systemActorId: system.actorId,
  });
  // The chat sees its own branch write and the approved (main) write.
  const afterRestart = await runPluginOperation({
    pluginSlug: slug,
    operationName: "read",
    args: {},
    invocation: chat,
  });
  expect(afterRestart.ok).toBe(true);
  if (afterRestart.ok) {
    expect((afterRestart.value as { body: string }[]).map((n) => n.body).sort()).toEqual([
      "approved",
      "approved over MCP",
      "unpublished",
    ]);
  }
  expect(
    await gatedTool().execute!({ body: "after restart" }, { toolCallId: "restart-call" }),
  ).toMatchObject({ ok: true });
  // An approval is redeemed once.
  expect(await originalTool.execute!(approvedArgs, { toolCallId: "approved-call" })).toMatchObject({
    ok: false,
  });
  const wrongAuthorTool = attachPluginGatedExecute(originalTool, {
    ...chat,
    operatorActorId: reviewer.actorId,
  });
  expect(
    await wrongAuthorTool.execute!(approvedArgs, { toolCallId: "approved-call" }),
  ).toMatchObject({ ok: false });
  configureMcpBridge({ adapter, registry, resolveProvider: async () => null });
  const token = (await call(
    "mcp_tokens.create",
    { displayName: "external-notes-test", scope: "power" },
    owner,
  )) as { plaintextToken: string };
  const session = (await call("mcp.open_session", {
    plaintextToken: token.plaintextToken,
    title: "Private plugin via MCP",
  })) as { chatSessionId: string };
  const mcpResult = (await call("mcp.execute_tool", {
    plaintextToken: token.plaintextToken,
    chatSessionId: session.chatSessionId,
    toolName: "external_private_notes__save",
    args: { body: "authenticated MCP author" },
  })) as { ok: boolean; content: string };
  expect(mcpResult.ok).toBe(true);
  // #635 — plugin results reach an agent as untrusted data.
  expect(mcpResult.content.startsWith("<untrusted-plugin-data>")).toBe(true);
  const mcpNote = untrustedToolResultValue(mcpResult.content) as { id: string };
  // The MCP session is a chat: its write is on that chat's branch.
  const [mcpBranch] = (await adapter.withAdminTransaction(system, (tx) =>
    tx.execute(
      sql`SELECT chat_branch_id::text AS b FROM chat_sessions WHERE id = ${session.chatSessionId}::uuid`,
    ),
  )) as unknown as { b: string }[];
  expect(
    await runPluginOperation({
      pluginSlug: slug,
      operationName: "read",
      args: {},
      invocation: { ...chat, chatBranchId: mcpBranch!.b },
    }),
  ).toMatchObject({
    ok: true,
    value: expect.arrayContaining([
      expect.objectContaining({ id: mcpNote.id, body: "authenticated MCP author" }),
    ]),
  });
  const mcpGated = (await call("mcp.execute_tool", {
    plaintextToken: token.plaintextToken,
    chatSessionId: session.chatSessionId,
    toolName: "external_private_notes__approved_save",
    args: { body: "queued over MCP" },
  })) as {
    ok: boolean;
    content: string;
    approval: { proposalId: string; domain: string } | null;
  };
  // #687 — no longer refused: the call queues an approval card for the
  // operator (the decision goes back to the agent) and writes nothing yet.
  expect(mcpGated).toMatchObject({ ok: true, approval: { domain: "tool_approvals" } });
  expect(mcpGated.content).toMatch(/^Queued proposal [0-9a-f-]{36}:/);
  const mcpBodies = await runPluginOperation({
    pluginSlug: slug,
    operationName: "read",
    args: {},
    invocation: { ...chat, chatBranchId: mcpBranch!.b },
  });
  expect(mcpBodies.ok && (mcpBodies.value as { body: string }[]).map((n) => n.body)).not.toContain(
    "queued over MCP",
  );
  const loaded = loadedPlugins.bySlug(slug)!;
  let releaseWrite!: () => void;
  let enteredWrite!: () => void;
  const release = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enteredWrite = resolve;
  });
  // A private storage write mid-transaction: the same check the storage
  // operations run first holds the plugin row, so revocation must wait.
  const pluginCtx = {
    actorId: loaded.pluginActorId,
    actorKind: "plugin" as const,
    pluginId: loaded.pluginId,
    requestId: "revocation-race",
  };
  // A call from an artifact that is no longer the active one is refused.
  expect(
    await adapter.withAdminTransaction(pluginCtx, (tx) =>
      privateStorageRefusal(tx, { ...pluginCtx, pluginArtifactDigest: "0".repeat(64) }),
    ),
  ).toContain("no longer the active one");
  const write = adapter.withAdminTransaction(pluginCtx, async (tx) => {
    expect(await privateStorageRefusal(tx, pluginCtx)).toBeNull();
    await tx.execute(
      sql`INSERT INTO plugin_external_private_notes.notes(body) VALUES ('accepted before revocation')`,
    );
    enteredWrite();
    await release;
  });
  await entered;
  const revoked = call(
    "plugins.revoke_capability",
    { installationId: item.installationId, capability: "private_files" },
    owner,
  );
  try {
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      const rows = (await adapter.withAdminTransaction(system, (tx) =>
        tx.execute(
          sql`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%plugin_installation_versions%' AND query LIKE '%FOR UPDATE%') AS waiting`,
        ),
      )) as unknown as { waiting: boolean }[];
      waiting = rows[0]?.waiting === true;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
  } finally {
    releaseWrite();
  }
  await write;
  await revoked;
  // After revocation no private storage write starts.
  expect(
    await adapter.withAdminTransaction(pluginCtx, (tx) => privateStorageRefusal(tx, pluginCtx)),
  ).not.toBeNull();

  expect(
    (
      await runPluginOperation({
        pluginSlug: slug,
        operationName: "read",
        args: {},
        invocation: chat,
      })
    ).ok,
  ).toBe(false);
  // Reapproval of identical bytes issues fresh receipts: old SDK cards stay stale.
  await call(
    "plugins.approve_installation",
    {
      ...(await decision(item)),
      capabilities: privateManifest.requestedCapabilities,
    },
    owner,
  );
  expect(await activateApprovedExternalPlugin(item.installationId)).toEqual({ loaded: true });
  expect(
    await gatedTool().execute!({ body: "must never execute" }, { toolCallId: "stale-call" }),
  ).toMatchObject({ ok: false });
  await expect(
    gatedTool().prepareApproval!("stale-call", { body: "must never execute" }),
  ).rejects.toThrow("BindingChanged");
  await gatedTool().prepareApproval!("update-call", { body: "old version" });
  const updated = (await call("plugins.stage_installation", {
    manifest: { ...privateManifest, version: "1.0.1" },
    source: privateSource.replace('version:"1.0.0"', 'version:"1.0.1"'),
  })) as Awaited<ReturnType<typeof stage>>;
  await call(
    "plugins.approve_installation",
    {
      ...(await decision(updated)),
      capabilities: privateManifest.requestedCapabilities,
    },
    owner,
  );
  expect(await activateApprovedExternalPlugin(updated.installationId)).toEqual({ loaded: true });
  expect(
    await originalTool.execute!({ body: "old version" }, { toolCallId: "update-call" }),
  ).toMatchObject({ ok: false });
  resetPluginHost();
  await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot,
    systemActorId: system.actorId,
  });
  expect(
    await gatedTool().execute!({ body: "old version" }, { toolCallId: "update-call" }),
  ).toMatchObject({ ok: false });
  await gatedTool().prepareApproval!("fresh-call", { body: "new version" });
  expect(
    await gatedTool().execute!({ body: "new version" }, { toolCallId: "fresh-call" }),
  ).toMatchObject({ ok: true });
});

it("#1720 — refuses a runtime-installed plugin whose worker cron croner cannot parse, naming the worker", async () => {
  const slug = "installation-bad-cron";
  const r = await execute(
    registry,
    adapter,
    { ...system, actorKind: "ai" },
    "plugins.stage_installation",
    {
      manifest: {
        ...manifest,
        slug,
        operations: ["save", "sweep"],
        requestedCapabilities: ["private_files", "background_workers"],
        capabilityReasons: {
          ...manifest.capabilityReasons,
          background_workers: "Remove notes older than a year",
        },
        workers: [{ name: "yearly_sweep", cron: "61 * * * *", operationName: "sweep" }],
      },
      source: source.replace("installation-notes", slug),
    },
  );
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r.error.message).toContain('worker "yearly_sweep"');
  expect(r.error.message).toContain("Invalid value for minute: 61");
  // Refused before any row exists: nothing for an Owner to approve.
  const got = await execute(registry, adapter, system, "plugins.get", { slug });
  if (!got.ok) throw new Error(JSON.stringify(got.error));
  expect((got.value as { plugin: unknown }).plugin).toBeNull();
});

it("refuses to stage access no runtime-installed plugin can be granted, before any row exists (#1729)", async () => {
  // The slots that map every slug through code are never offered to an
  // installed plugin (Q7 A), whatever is still planned.
  const slug = "installation-unbrokered";
  const r = await execute(
    registry,
    adapter,
    { ...system, actorKind: "ai" },
    "plugins.stage_installation",
    {
      manifest: {
        ...manifest,
        slug,
        requestedCapabilities: ["private_files", "url_slots"],
        capabilityReasons: { ...manifest.capabilityReasons, url_slots: "Shape slugs" },
        urlContributions: [{ slot: "slug-format" }],
      },
      source: source.replace("installation-notes", slug),
    },
  );
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r.error.message).toContain(
    'URL slot "slug-format" is not available to runtime-installed plugins',
  );
  expect(r.error.message).toContain("may claim host and path-prefix");
  const got = await execute(registry, adapter, system, "plugins.get", { slug });
  if (!got.ok) throw new Error(JSON.stringify(got.error));
  expect((got.value as { plugin: unknown }).plugin).toBeNull();
});

it("refuses to stage a cms_admin allowlist naming operations no plugin can call (#1729)", async () => {
  const slug = "installation-closed-ops";
  const r = await execute(
    registry,
    adapter,
    { ...system, actorKind: "ai" },
    "plugins.stage_installation",
    {
      manifest: {
        ...manifest,
        slug,
        requestedCapabilities: ["private_files", "cms_admin"],
        capabilityReasons: { ...manifest.capabilityReasons, cms_admin: "Read page titles" },
        capabilityConstraints: {
          cms_admin: { operations: ["pages.list", "pages.does_not_exist", "deploy.trigger"] },
        },
      },
      source: source.replace("installation-notes", slug),
    },
  );
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r.error.message).toContain("pages.does_not_exist is not an operation of this site");
  expect(r.error.message).toContain("deploy.trigger is not open to plugins");
  expect(r.error.message).toContain("Remove them from the allowlist");
  const got = await execute(registry, adapter, system, "plugins.get", { slug });
  if (!got.ok) throw new Error(JSON.stringify(got.error));
  expect((got.value as { plugin: unknown }).plugin).toBeNull();
});
