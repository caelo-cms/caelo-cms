// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-sdk — Phase 11.
 *
 * The SDK is the contract between Caelo's plugin host and any plugin,
 * Tier 1 or Tier 2. Both tiers import from this single package; the
 * runtime decides which capability handles in `PluginContext` are
 * actually constructed for a given invocation.
 *
 * - Tier 1 (core)  — runs in-process in Bun. Receives `PluginContextTier1`
 *                    with the full set of handles (cms, ai, email,
 *                    tools, workers).
 * - Tier 2 (user)  — runs in a Deno subprocess with --no-read --no-write
 *                    --no-net. Receives `PluginContext` only — the locked
 *                    base shape limited to its own cms_public schema.
 *
 * The validator (in @caelo-cms/plugin-sandbox) walks plugin source and
 * rejects forbidden patterns BEFORE the runtime ever loads the plugin.
 * For Tier 2 the validator gates activation; for Tier 1 it runs at
 * startup as defense-in-depth (signed manifest + validator + Deno
 * flags are three independent safety layers per CMS_REQUIREMENTS §14.5).
 *
 * Zero runtime dependencies beyond Zod. Pure types + Zod schemas + tiny
 * pass-through factory functions. Plugin source MUST import from this
 * module and ONLY this module — the validator enforces it.
 */

import type {
  FontMetadata,
  FontRef,
  PageUrlStyle,
  RenderImportView,
  RobotsRules,
} from "@caelo-cms/shared";
// The list model only (Zod underneath): the SDK is bundled into the
// plugin sandbox with everything it imports at runtime.
import {
  fieldDefSchema,
  type ListTypeDef,
  listTypeDefSchema,
  nodeDefSchema,
} from "@caelo-cms/shared/lists-model";
import { z } from "zod";
import { checkAdminPanels, type PluginAdminPanel, pluginAdminPanel } from "./admin-panels.js";
import {
  type AiChatOperationInput,
  aiChatOperationManifest,
  checkAiChatOperations,
  MAX_AI_CHAT_OPERATIONS,
  type PluginChatTools,
} from "./ai-chat-operations.js";
import { pluginAuditFinding } from "./audit-finding.js";
import { MAX_BATCH_OPERATIONS, pluginBatchOperation } from "./batch.js";
import {
  clientOrigins,
  type DeferralPlaceholders,
  deferralPlaceholderRef,
  deferralPlaceholders,
  type PluginClientFiles,
  pluginClientFiles,
} from "./client-assets.js";
import {
  type CollectionOperationInput,
  checkCollectionOperations,
  collectionOperationManifest,
  MAX_COLLECTION_OPERATIONS,
} from "./collection-operations.js";
import {
  checkCollections,
  collectionName,
  type PluginCollectionManifest,
  type PluginCollections,
  pluginCollectionManifest,
} from "./collections.js";
import {
  type ConfigEntityKind,
  type ConfigFieldInput,
  checkConfig,
  pluginConfigSchema,
  pluginEntityConfigSchema,
} from "./config.js";
import {
  type ContentFeedManifest,
  contentFeedManifest,
  type PluginFeed,
  type RenderOwnRowsManifest,
  renderOwnRowsManifest,
  runInputTables,
} from "./content-feed.js";
import {
  checkEditorToolbar,
  type PluginEditorToolbarItem,
  pluginEditorToolbarItem,
} from "./editor-toolbar.js";
import {
  MAX_IMPORT_KINDS,
  type PluginImportKind,
  type PluginImports,
  pluginImportKind,
} from "./imports.js";
import { checkPluginIndexes, type PluginIndexes, pluginIndexes } from "./indexes.js";
import {
  checkMailTemplates,
  mailUnsubscribeLink,
  type PluginMailTemplates,
  type PluginMailUnsubscribe,
  pluginMailTemplates,
} from "./mail-templates.js";
import type { HeadingLevel } from "./page-output.js";
import {
  checkPublicSurface,
  type PluginRequirement,
  type PluginTableKinds,
  type PublicOperationDef,
  pluginRequirement,
  pluginTableKinds,
  publicOperationManifest,
  publicOperationManifestOf,
} from "./public-surface.js";

/**
 * Epic #1107 — the list model a plugin plans with (`docs/lists.md`): the
 * definitions it reads through the `lists` ops, the value addresses its
 * `list-resolve` overlays are keyed by, and the field check core applies
 * to every overlay value. Re-exported for the same reason as `z`.
 */
export type {
  FieldDef,
  ListItem,
  ListTypeDef,
  NodeDef,
  PageTypeDef,
  ValueAddress,
} from "@caelo-cms/shared/lists-model";
export {
  formatValueAddress,
  parseValueAddress,
  validateFieldValue,
} from "@caelo-cms/shared/lists-model";
/**
 * #1819 — a translation sees only the text of a rich text or an inline
 * graphic (its segments) and rebuilds the value on its own markup, so no
 * tag, attribute or SVG path goes through the model or can be broken by
 * it. The list resolver holds a `list-resolve` overlay to the same rule:
 * the core value's markup with other text passes as that value would.
 */
export type {
  MarkupSegment,
  SegmentedMarkup,
  SegmentedPart,
} from "@caelo-cms/shared/markup-segments";
export {
  carriesActiveMarkup,
  onSourceMarkup,
  rebuildMarkup,
  segmentAnswerProblem,
  segmentMarkup,
  translationMarkupProblem,
  translationOnSource,
} from "@caelo-cms/shared/markup-segments";
export * from "./admin-panels.js";
export * from "./audit-finding.js";
export * from "./client-assets.js";
export * from "./editor-toolbar.js";
export * from "./head-contributions.js";
export * from "./index-coverage.js";
export * from "./indexes.js";
export * from "./mail-templates.js";
export * from "./public-run.js";
export * from "./public-surface.js";
export * from "./sitemap-entries.js";
export * from "./structured-data.js";
export * from "./url-tables.js";
export * from "./visitor-auth.js";

/** Re-exported so plugins can validate at their boundaries (CLAUDE.md
 *  §4 "Zod at every boundary") without importing zod directly — the
 *  sandbox validator allowlists only the SDK + component-kit. */
import { type PluginUrlTables, pluginUrlTables, urlTableSlots } from "./url-tables.js";

export { z };

// ---------------------------------------------------------------------------
// Zod schemas — the wire format the validator + host both consume.
// ---------------------------------------------------------------------------

/** Per-column type. Matches the SQL emitter's vocabulary. */
export const pluginColumnType = z.enum([
  "uuid",
  "string",
  "text",
  "int",
  "bool",
  "timestamp",
  "timestamp_nullable",
  "jsonb",
]);

export type PluginColumnType = z.infer<typeof pluginColumnType>;

/**
 * Per-column declaration. A primitive type, an enum:value,value, or —
 * in `adminSchema` ONLY (#389) — a foreign key onto an allowlisted core
 * table: `ref:<table>` / `ref:<table>:cascade` (uuid REFERENCES
 * <table>(id), ON DELETE CASCADE with the suffix). The validator rejects
 * `ref:` columns in the cms_public `schema` (cross-database FKs are
 * impossible) and outside the allowlist.
 */
export const pluginColumnSpec = z
  .string()
  .refine(
    (v) => v.startsWith("enum:") || v.startsWith("ref:") || pluginColumnType.safeParse(v).success,
    {
      message:
        "must be one of uuid|string|text|int|bool|timestamp|jsonb, enum:a,b,c, or ref:<core-table>[:cascade]",
    },
  );

/** Per-table column map. */
export const pluginTableSchema = z.record(z.string(), pluginColumnSpec);

export type PluginTableSchema = z.infer<typeof pluginTableSchema>;

export const pluginSchemaMap = z.record(z.string(), pluginTableSchema);

export type PluginSchemaMap = z.infer<typeof pluginSchemaMap>;

/** Capability requests. Every capability is runtime-enforced; the release
 *  signature determines origin and execution path. External access requires
 *  individual installation receipts and a host broker: which capabilities
 *  have one is `EXTERNAL_CAPABILITY_STATUS` (#1729), and a runtime-installed
 *  plugin requesting any other is refused at staging and approval.
 *  Declarations never grant access. */
export const pluginCapability = z.enum([
  "cms_admin",
  "cms_admin_schema",
  "ai_provider",
  "chat_runner_tools",
  "background_workers",
  "change_journal",
  "email",
  "head_contributions",
  "url_slots",
  "client_assets",
  "list_sources",
  "list_types",
  "list_resolve",
  "companion_skills",
  "font_assets",
  "private_files",
  "image_generation",
  "site_media_read",
  "content_variants",
  "link_resolve",
  "consent_provider",
  "page_output",
  "collections",
  "batch_jobs",
  "visitor_ai",
  "structured_data",
  "sitemap_entries",
]);

export type PluginCapability = z.infer<typeof pluginCapability>;

export { PLUGIN_CAPABILITY_INFO, type PluginCapabilityInfo } from "./capability-info.js";
export {
  CAPABILITY_MANIFEST_FIELDS,
  EXTERNAL_CAPABILITY_STATUS,
  EXTERNAL_UNAVAILABLE_DECLARATIONS,
  type ExternalCapabilityStatus,
  externalCapabilityHint,
  externalCapabilityRefusal,
  externalDeclarationRefusals,
  externallyBrokeredCapabilities,
  externallyRequestable,
  externallyUnavailableDeclarations,
  isExternallyBrokered,
} from "./external-capabilities.js";

/**
 * Provenance is the trust axis (epic #380): who authored the plugin and
 * how it entered the system. `release-signed` = the manifest carries a
 * verified Ed25519 signature over the shipped artifact set (disk-loaded
 * core plugins). `runtime-authored` = submitted at runtime (AI or Owner
 * paste), gated by the validator + Owner activation, never signed.
 * Provenance sets the grantability ceiling; the legacy `tier` column
 * (1|2) is the persisted encoding of the same fact and is now derived
 * trust, not a parallel interface.
 */
export type PluginProvenance = "release-signed" | "runtime-authored";

/**
 * The permissions a plugin tool may require of the human a chat call acts
 * for (`PluginToolSpec.requiredPermission`): the ones a plugin's own owner
 * panel uses for its writes, so the chat is no way around the panel.
 * `plugins.approve` is "approve plugin items such as comments", the
 * Reviewer role's permission (CMS_REQUIREMENTS §9.1).
 */
export const PLUGIN_TOOL_PERMISSIONS = [
  "content.write",
  "settings.write",
  "deploy.trigger",
  "plugins.approve",
] as const;

/** One of {@link PLUGIN_TOOL_PERMISSIONS}. */
export type PluginToolPermission = (typeof PLUGIN_TOOL_PERMISSIONS)[number];

/** Tier 1 background worker spec (cron-style). */
export const pluginWorkerSpec = z.object({
  name: z.string().min(1).max(120),
  /**
   * Cron expression in croner's syntax: 5 fields (minute hour day month
   * weekday), 6 with seconds first, or a nickname such as `@hourly`. The
   * plugin validator parses it with croner in every review and refuses a
   * pattern croner cannot parse, naming the worker (#1720). This schema
   * checks only the string: stored manifests are parsed with it on every
   * load, and an approved artifact must not stop loading because a later
   * croner reads its pattern more strictly.
   */
  cron: z.string().min(1).max(120),
  /** Operation name to dispatch on tick. Must exist in `operations`. */
  operationName: z.string().min(1).max(120),
  /**
   * #1333 — which public databases the worker's `ctx.query` works on.
   * `"live"` (the default): cms_public only. `"each"`: the host runs the
   * worker once per public database, live first, then the staging site's
   * (cms_public_staging), each run's `ctx.query` bound to that one
   * database and nothing else attached. For derived published rows a
   * plugin recomputes from its own inbox (rating averages from votes):
   * each environment's result comes from its own visitors only, so
   * staging test data never reaches live, and nothing crosses into
   * cms_admin.
   */
  publicDatabases: z.enum(["live", "each"]).optional(),
});

export type PluginWorkerSpec = z.infer<typeof pluginWorkerSpec>;

/** AI tool declaration. External packages require the chat_runner_tools grant. */
export const pluginToolSpec = z.object({
  name: z.string().min(1).max(120),
  description: z.string().min(1).max(4000),
  /** Operation name in `operations` to dispatch when the AI calls this tool. */
  operationName: z.string().min(1).max(120),
  /** Zod-shaped JSON schema for the tool's input. Stored as a JSON object. */
  inputJsonSchema: z.record(z.string(), z.unknown()),
  /** §11.A human-confirmation gate. When set, the chat-runner ships the
   *  tool with the SDK's native approval: the turn PAUSES on a
   *  tool-approval-request, the Owner clicks Approve in-chat, and only
   *  then does the host dispatch `operationName`. Closes the historical
   *  bypass where plugin tools skipped the approvals surface entirely
   *  (#388). The tool's description must state the two-step contract. */
  approvalMode: z.literal("user-approval").optional(),
  /** #635 — arguments the approval card shows IN FULL instead of cut to
   *  one line, because the approver approves their exact text (e.g. the
   *  body of an email that is sent as approved). Only meaningful with
   *  `approvalMode`; bound each one in `inputJsonSchema` (`maxLength`). */
  approvalPreviewFullArgs: z.array(z.string().min(1).max(64)).max(8).optional(),
  /** An approved call normally applies live when the approver may
   *  publish. Set this when the decision is about the chat's draft (e.g.
   *  a module the chat created or edited): the approved call then runs
   *  on the chat's branch for every approver and goes live with it, so
   *  it judges exactly what the approver was shown. Only meaningful
   *  with `approvalMode`. Its writes go through the shared draft's
   *  conflict check, so before the card is shown the host refuses the
   *  call while another chat changed the plugin's rows about the ids
   *  the call names and this chat has not seen it (#1705). */
  approvedOnChatBranch: z.boolean().optional(),
  /** The permission the HUMAN a chat call acts for must hold — for the
   *  direct call, or for the approver of an approval-gated one. Use the
   *  permission the plugin's own owner panel requires, so the chat is not
   *  a way around it (e.g. sending a newsletter needs `settings.write`
   *  in the panel and therefore in the chat). Enforced by the host for
   *  `chat` and `approved` invocations, including the Power-MCP. */
  requiredPermission: z.enum(PLUGIN_TOOL_PERMISSIONS).optional(),
  /** #741 — the operation can call `ctx.ai` or generate images, i.e. spend
   *  the install's AI. Declared so the Power-MCP applies a token's cost cap
   *  to exactly these tools and tells the agent the AI part comes back to
   *  it as a work item. An operation that spends without declaring it is a
   *  bug the cap cannot see. */
  usesInstallAi: z.boolean().optional(),
});

export type PluginToolSpec = z.infer<typeof pluginToolSpec>;

/**
 * #393 — a skill SHIPPED with a plugin (release-signed only). On
 * activation the host registers it at `awaiting_activation`; the
 * existing two-level model is untouched — the Owner's site-wide click
 * and per-chat engagement work exactly like any other skill. Archived
 * when the plugin is uninstalled. Closes the "companion skill" gap
 * declaratively instead of via SQL seeds.
 */
export const pluginSkillSpec = z
  .object({
    slug: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[a-z][a-z0-9-]*$/, "must be lowercase, dash-separated"),
    displayName: z.string().min(1).max(200),
    description: z.string().min(1).max(2000),
    body: z.string().min(1).max(50_000),
    allowlistedTools: z.array(z.string().min(1).max(120)).optional(),
    autoEngagementHints: z
      .object({
        keywords: z.array(z.string().min(1).max(80)).optional(),
        chipTrigger: z.boolean().optional(),
        alwaysOn: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type PluginSkillSpec = z.infer<typeof pluginSkillSpec>;

/** Frontend Web Component spec. Same shape both tiers. Mounted in
 *  Shadow DOM by default (per §14.6 — mandatory). */
export const pluginComponent = z
  .object({
    tag: z
      .string()
      .min(3)
      .max(120)
      .regex(/^[a-z][a-z0-9-]*-[a-z0-9-]+$/, "must be a valid custom-element tag"),
    shadowMode: z.enum(["open", "closed"]).default("open"),
  })
  .strict();

export type PluginComponent = z.infer<typeof pluginComponent>;

/**
 * #390 — the slots of Caelo's fixed URL grammar (epic #380 decision 1):
 * `scheme+host · path-prefix · slug (filtered by slug-format)`, plus
 * `full-path` as the exclusive escape slot. Composition order comes
 * from the grammar, never from registration order; each slot has at
 * most one claimant across all active plugins.
 */
export const urlSlot = z.enum(["host", "path-prefix", "slug-format", "full-path"]);

export type UrlSlot = z.infer<typeof urlSlot>;

/** Manifest-side claim: slot names only, so conflicts are detectable
 *  from the signed manifest without loading code. */
export const urlContributionClaim = z.object({ slot: urlSlot }).strict();

// ---------------------------------------------------------------------------
// #391 — head + sitemap contribution points.
// ---------------------------------------------------------------------------

// The entries a contribution answers carry (`headEntry`,
// `sitemapContribution`, the vocabulary every plugin is held to) live in
// head-contributions.ts, re-exported above.

/** Manifest-side claim of contribution kinds (capability
 *  `head_contributions`). */
export const contributionKind = z.enum(["head", "sitemap"]);

export type ContributionKind = z.infer<typeof contributionKind>;

/** Plugin manifest (the structural part the host consumes). The actual
 *  operation bodies + frontend mount handler live in source — the
 *  manifest references them by name. */
/**
 * Epic #1107 — a list source a plugin offers to module templates
 * (`docs/lists.md` §6). It replaced the flat-string `dataLists`.
 *
 * `name` is what a list type's source node names (`source: { kind:
 * "plugin", name }`) and what a module may iterate directly as
 * `{{#name}}`; it is claimed site-wide so two plugins can never disagree
 * about what a name means. `node` declares the fields every generated
 * entry carries, in the same field system list types use, so the AI
 * authors the inner markup from the definition and the host validates
 * every value the plugin returns against it. A generated entry is data,
 * never structure: no stored children, no nested source, no embedded
 * module or term reference.
 */
export const pluginListSourceSpec = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z][a-z0-9_]*$/, "list source names are lowercase snake_case"),
    /** Operator-facing label ("Language versions of this page"). */
    label: z.string().min(1).max(128),
    /** One line for the AI: what the entries are and when the list is non-empty. */
    description: z.string().min(1).max(300),
    /**
     * A field's `ext.<pluginSlug>` offers it to that `list-resolve`
     * contributor (`docs/lists.md` §9.3, #1323); unmarked fields stay
     * structure. Marking one promises an entry id means one entry on
     * every page.
     */
    node: nodeDefSchema,
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.node.children || spec.node.source) {
      ctx.addIssue({
        code: "custom",
        path: ["node"],
        message: "a list source entry has no stored children and no nested source",
      });
    }
    for (const [i, f] of spec.node.fields.entries()) {
      if (f.type === "module" || f.type === "term" || f.type === "page") {
        ctx.addIssue({
          code: "custom",
          path: ["node", "fields", i],
          message: `a list source entry cannot carry a ${f.type} field: generated entries are data, not structure`,
        });
      }
    }
  });

export type PluginListSourceSpec = z.infer<typeof pluginListSourceSpec>;

/**
 * Epic #1107 — the JSON Schema subset a plugin declares for its
 * definition extensions (`listExt`). Kept to the keywords the host
 * compiles safely (the same subset external tool schemas use); the
 * object root must close `additionalProperties`.
 */
export const pluginExtJsonSchema = z.record(z.string(), z.unknown());

/**
 * Epic #1107 (`docs/lists.md` §9) — attributes a plugin adds to field
 * and node definitions of list types, stored under `ext.<pluginSlug>`.
 * Core validates them against the ACTIVE plugin's schema and never
 * reads them; the plugin interprets them (international-site:
 * `{ translate: boolean }` on fields).
 */
export const pluginListExt = z
  .object({
    field: pluginExtJsonSchema.optional(),
    node: pluginExtJsonSchema.optional(),
  })
  .strict();

export type PluginListExt = z.infer<typeof pluginListExt>;

/**
 * Epic #1107 — the `list-resolve` composition point's answer for one
 * output variant (`docs/lists.md` §9.3): values keyed by value address
 * (`list/<listId>/item/<itemId>/<field>`, `instance/…`, `page/…/props/…`)
 * and addresses of hidden entries. An overlay replaces values and hides
 * entries; it can never add, remove or reorder entries — core's resolver
 * drops anything else and reports it to the plugin's error channel.
 */
export const listResolveVariantOverlay = z
  .object({
    values: z.record(z.string().min(1).max(400), z.unknown()),
    hidden: z.array(z.string().min(1).max(400)).max(50_000),
  })
  .strict();

export type ListResolveVariantOverlay = z.infer<typeof listResolveVariantOverlay>;

/**
 * #1323 — one plugin list source as a `list-resolve` contributor sees it:
 * the fields that carry this contributor's own `ext` attribute (the
 * source's declaration says which ones) and only those fields' values. A
 * source's other fields are structure: an overlay cannot reach them.
 */
export const listResolveSource = z
  .object({
    name: z.string().min(1).max(64),
    label: z.string().min(1).max(128),
    fields: z.array(fieldDefSchema).max(32),
    entries: z
      .array(
        z
          .object({ id: z.string().min(1).max(128), values: z.record(z.string(), z.unknown()) })
          .strict(),
      )
      .max(10_000),
  })
  .strict();

export type ListResolveSource = z.infer<typeof listResolveSource>;

/**
 * #1223 — what one page's render can show from lists, so a `list-resolve`
 * answer can cost what the page costs instead of what the site costs:
 * the shared lists, the content instances whose local lists render, and
 * the pages whose `props` render. The editor preview sends it; a build
 * renders every page and sends none (absent = the whole site). An answer
 * to a scoped call needs to carry only these addresses; it may carry
 * more (the render uses only what the page shows).
 */
export const listResolveScope = z
  .object({
    listIds: z.array(z.string().min(1).max(64)).max(50_000),
    contentInstanceIds: z.array(z.string().uuid()).max(50_000),
    pageIds: z.array(z.string().uuid()).max(50_000),
    /**
     * #1323 — plugin list source entries this render shows, each source
     * with the fields carrying the asked plugin's `ext` attribute. Keyed
     * in the answer by `source/<name>/item/<entryId>/<field>`.
     */
    sources: z.array(listResolveSource).max(20).optional(),
  })
  .strict();

export type ListResolveScope = z.infer<typeof listResolveScope>;

/**
 * The arguments of a plugin's `listResolveOperation`: the output
 * variants of the render and, from a host rendering one page, the
 * optional {@link listResolveScope}. Parse them with this schema so a
 * call with a scope and one without both pass.
 */
export const listResolveArgs = z
  .object({
    variants: z.array(z.string().min(1).max(64)),
    scope: listResolveScope.optional(),
  })
  .strict();

export type ListResolveArgs = z.infer<typeof listResolveArgs>;

const deferralReasonKey = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_-]*$/, "reason is a lowercase key");

/**
 * A module withheld from the page until the withholding plugin says
 * otherwise.
 *
 * Core emits the module's real HTML inside an inert `<template>` plus a
 * visible placeholder module; nothing inside a `<template>` issues a
 * network request, so a third-party embed genuinely does not load. The
 * plugin's client runtime clones the content into place when its
 * condition is met.
 *
 * The `omit` form is for a module nothing on the visitor's side can
 * release (a consent vendor nobody has classified yet): a build emits
 * nothing in its place — no placeholder, no withheld content — and only
 * the editor preview shows `editorNotice`, so the operator learns why
 * the module is missing and can resolve it. A placeholder telling the
 * visitor to wait for a review nobody on their side can do is noise.
 *
 * Deliberately generic — core learns "withheld by plugin X for reason
 * Y", never "consent". A paywall or an auth gate uses the same shape.
 */
export const moduleDeferralSpec = z.union([
  z
    .object({
      /** The plugin's own vocabulary, surfaced as `data-reason`. */
      reason: deferralReasonKey,
      /** Slug of the module rendered in the withheld one's place. An
       *  ordinary module, so the AI authors and styles it. */
      placeholderModuleSlug: z.string().min(1).max(200),
      /** #1729 — one of the plugin's declared `deferralPlaceholders`,
       *  rendered while no module with `placeholderModuleSlug` exists yet,
       *  with text for its slots (core escapes it). Without it a site whose
       *  placeholder was never designed cannot render the page at all. */
      placeholder: deferralPlaceholderRef.optional(),
    })
    .strict(),
  z
    .object({
      reason: deferralReasonKey,
      omit: z.literal(true),
      /**
       * Shown in the editor preview only, in the module's place: what is
       * held back and why. One of the plugin's declared
       * `deferralPlaceholders` (#1729) with text for its slots. A
       * `<button data-caelo-ask-ai>` inside it adds the module to the
       * current chat as a reference chip.
       */
      editorNotice: deferralPlaceholderRef,
    })
    .strict(),
]);

export type ModuleDeferralSpec = z.infer<typeof moduleDeferralSpec>;

/**
 * One module of the render pass, as the deferrals operation receives it:
 * exactly the content about to be shipped. A gate must judge THIS, not a
 * verdict recorded earlier — a module edited (or created on a chat
 * branch) since the last background scan would otherwise ship ungated.
 */
export interface DeferralCandidate {
  readonly moduleId: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
  /** The module's field schema (defaults can carry vendor URLs). */
  readonly fields: unknown;
  /** Every content-values object the module renders with in this pass. */
  readonly contentValues: ReadonlyArray<unknown>;
}

/**
 * #592 — one placement of a page being rendered, as the content-variants
 * operation receives it: LAYOUT placements (site chrome — header, footer,
 * menus; content in the module's field defaults) and PAGE placements
 * (content in a content instance, `shared` when synced across pages).
 * `values` is exactly what core would render without a plugin.
 */
export interface ContentVariantPlacement {
  /** Stable within one page: `layout:<block>:<position>` / `page:<block>:<position>`. */
  readonly key: string;
  readonly scope: "layout" | "page";
  /** The page's layout (layout scope only). */
  readonly layoutId: string | null;
  readonly blockName: string;
  readonly position: number;
  readonly moduleId: string;
  /** Display name of the module, for messages an operator reads. */
  readonly moduleName: string;
  /** The bound content instance (page scope only). */
  readonly contentInstanceId: string | null;
  /** Layout placements are always shared; page placements when synced. */
  readonly shared: boolean;
  readonly fields: ReadonlyArray<{ readonly name: string; readonly kind: string }>;
  readonly values: Readonly<Record<string, unknown>>;
}

/** The pages of one render pass, as the content-variants operation gets them. */
export interface ContentVariantPage {
  readonly pageId: string;
  readonly placements: ReadonlyArray<ContentVariantPlacement>;
}

/**
 * #592 — what a plugin answers for one placement. Absent = render as core
 * would. `values` replaces the placement's content; `moduleId` swaps the
 * module itself (LAYOUT placements only — a different footer or menu
 * module in a locale's chrome). `problems` are loud: the preview lists
 * them on the missing-content surface and the build refuses to ship —
 * e.g. a missing locale variant, never a silent fallback to another
 * language (CLAUDE.md §2).
 */
export const contentVariantResolution = z
  .object({
    moduleId: z.string().uuid().optional(),
    values: z.record(z.string(), z.unknown()).optional(),
    problems: z.array(z.string().min(1).max(2000)).max(50).optional(),
  })
  .strict();

export type ContentVariantResolution = z.infer<typeof contentVariantResolution>;

/**
 * Epic #724 (rollout D) — one page's answer at the `link-resolve`
 * composition point: which VARIANT of the site the page belongs to
 * (international-site: its locale code) and which GROUP of pages are
 * versions of each other (its variant group; null = no other version).
 *
 * Core resolves every internal page reference (`caelo:page/<id>`) on a
 * page of variant V to the member of the target's group in V — the
 * same-language version of the linked page — wherever the link lives:
 * module HTML, rich text, link fields, link lists, nav-menu sets,
 * chrome. A target with no member in V is a loud failure, never a link
 * into another variant (CLAUDE.md §2). URLs stay core's: the plugin
 * names pages, core builds their URLs.
 *
 * `variant` is a plain token (letters, digits, `-`, `_`: BCP-47 codes
 * like `de`, `pt-BR`, `zh-Hant`): core interpolates it into missing-slot
 * markers (`link-variant-missing:page/<id>:<variant>`) and AI-facing
 * text, where a `:` or whitespace would corrupt the marker.
 */
export const linkResolvePageVariant = z
  .object({
    variant: z
      .string()
      .regex(
        /^[A-Za-z0-9_-]{1,64}$/,
        "variant must be 1-64 letters, digits, '-' or '_' (e.g. a locale code like pt-BR)",
      ),
    group: z.string().min(1).max(200).nullable(),
  })
  .strict();

export type LinkResolvePageVariant = z.infer<typeof linkResolvePageVariant>;

const storageIdentifier = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);

/**
 * #1269, #1729 — what a link-resolve answer is computed from, as manifest
 * data (see `PluginDefinition.linkResolveReads`). The validator checks that
 * every table is one of the plugin's `adminSchema` tables and every column
 * one of theirs; `tables` may be empty for an answer that depends on the
 * page ids alone.
 */
export const linkResolveReadsSchema = z
  .object({
    tables: z.array(storageIdentifier).max(20),
    columns: z.array(storageIdentifier).max(64).optional(),
    pageColumns: z.record(storageIdentifier, storageIdentifier).optional(),
  })
  .strict();

export type LinkResolveReads = z.infer<typeof linkResolveReadsSchema>;

/**
 * Epic #724 (rollout E) — one place in a plugin's private storage that
 * holds internal links: a column of one row. Core converts literal links
 * there (`/about`) into references (`caelo:page/<id>`) with the same
 * canonicaliser it uses for its own content, inside its own migration
 * transaction and snapshot, so a plugin never re-implements link
 * parsing and the conversion reverts with everything else.
 *
 * How the column's value is read:
 *   - `fields` (or `moduleId`, whose fields core loads): the value is a
 *     module content-values object; a `url` / `link` / `image` field's
 *     whole value is a link, every string is scanned for HTML links;
 *   - neither: the value is any JSON (or text) — keys named `href`,
 *     `url`, `link`, `*_href`, … carry links, strings carrying markup are
 *     scanned for `href` / `src`.
 */
export const pluginLinkLocation = z
  .object({
    /** A table declared in the plugin's `adminSchema`. */
    table: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
    rowId: z.string().uuid(),
    /** A `jsonb` or `text` column declared on that table. */
    column: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
    /** Operator-facing: what this is ("German footer — layout main"). */
    label: z.string().min(1).max(300),
    /**
     * #1240 — where the value shows, in an operator's words ("the header",
     * "the cookie banner"): what a link notice calls the place. Omitted:
     * the `label`.
     */
    area: z.string().min(1).max(120).optional(),
    /**
     * #1240 — the page variant this value renders in (a language's own
     * footer), in the `link-resolve` point's tokens. Core then checks its
     * links per rendering page of that variant, like a page's own content.
     * Omitted: the value belongs to no variant and its links resolve as
     * stored.
     */
    variant: linkResolvePageVariant.shape.variant.optional(),
    /**
     * #1240 — with `variant`: what this value replaces on that variant's
     * pages, when it does not show on all of them. A layout placement, or a
     * shared content instance (its synced placements). Core then checks the
     * value on exactly those pages, and the keys it carries no longer count
     * from the source there, so the check agrees with the build. With a
     * `moduleId`, a layout placement's whole module is replaced.
     */
    replaces: z
      .union([
        z
          .object({
            layoutId: z.string().uuid(),
            blockName: z.string().min(1),
            /** Index within the block. */
            position: z.number().int().nonnegative(),
          })
          .strict(),
        z.object({ contentInstanceId: z.string().uuid() }).strict(),
      ])
      .optional(),
    moduleId: z.string().uuid().optional(),
    fields: z
      .array(z.object({ name: z.string().min(1), kind: z.string().min(1) }).strict())
      .max(500)
      .optional(),
  })
  .strict();

export type PluginLinkLocation = z.infer<typeof pluginLinkLocation>;

/** What a `linkLocationsOperation` returns. */
export const pluginLinkLocations = z
  .object({ locations: z.array(pluginLinkLocation).max(10_000) })
  .strict();

/** Most page ids in one requested fact batch (see {@link pluginAuditFindings}). */
export const MAX_AUDIT_FACT_BATCH_PAGES = 200;

/**
 * What an `auditFindingsOperation` returns.
 *
 * `factBatches` (answer to the first call only): the pages whose
 * {@link PluginAuditPageFacts} the plugin wants to read, grouped as it
 * needs them side by side (a page and its language versions in one
 * batch). Core then calls the operation once per batch with `facts`, and
 * files the findings of every call. A plugin that needs no facts omits it.
 * A sandboxed (runtime-installed) plugin gets each call as one message of
 * at most 1 MB: a batch whose facts take more arrives as consecutive calls
 * of its pages in the order asked for (with `"own"`, each with its own
 * pages), and a page whose facts alone take more is cut like the caps cut
 * it (`truncatedFacts`). Keep batches that must be read side by side small.
 *
 * `batchPages` (answer to the first call only, #1721): what `pages` the
 * batch calls carry. `"all"` (the default): every page of the build, on
 * every batch call, as the first call had them. `"own"`: only the batch's
 * own pages, plus the `auditRunId` with which the plugin reads any other
 * page of the build it needs through the core operation
 * `quality_audits.staged_pages` (by id or by path). With `"own"` a batch
 * call costs the same on a site of 500 pages and one of 50,000.
 */
export const pluginAuditFindings = z
  .object({
    findings: z.array(pluginAuditFinding).max(499),
    factBatches: z
      .array(z.array(z.string().uuid()).min(1).max(MAX_AUDIT_FACT_BATCH_PAGES))
      .max(5_000)
      .optional(),
    batchPages: z.enum(["all", "own"]).optional(),
  })
  .strict();

/** A URL as a staged page carries it, resolved against the site. */
export interface PluginAuditUrl {
  /** The attribute value as the page carries it (entities decoded). */
  readonly href: string;
  /**
   * The site path it names (`/de/preise`, no query, no trailing slash
   * except the root) when it is a page URL on one of the site's own
   * hosts; null for external URLs, `mailto:`, fragments and the like.
   */
  readonly path: string | null;
}

/** Where a fact sits on the page: the module, list entry and baked plugin output around it. */
export interface PluginAuditPlace {
  /** The module root it sits in (`data-caelo-module-id`), if any. */
  readonly moduleId: string | null;
  /** The list entry it sits in (`data-caelo-list-item`), if any. */
  readonly listItem: string | null;
  /** Baked plugin output it sits in (`data-caelo-plugin`), if any. */
  readonly pluginSlug: string | null;
}

/** #1755 — one `h1`–`h6` of the body, in document order. */
export interface PluginAuditHeading extends PluginAuditPlace {
  readonly level: HeadingLevel;
  /**
   * Its visible text with the `alt` of images inside it, whitespace-collapsed
   * and cut at `AUDIT_FACT_LIMITS.textLength`; `""` for a heading that shows
   * nothing.
   */
  readonly text: string;
}

/** #1755 — one `<img>` of the body, in document order. */
export interface PluginAuditImage extends PluginAuditPlace {
  /**
   * Its `src`, resolved like a link (an `href` longer than
   * `AUDIT_FACT_LIMITS.urlLength`, an inline `data:` image, is cut); null
   * when it has none.
   */
  readonly src: PluginAuditUrl | null;
  /**
   * The media library image it shows, read from its published URL
   * (`/_assets/<slug>.<hash>.<ext>`, `/_assets/<slug>/<variant>.<hash>.<ext>`,
   * or a `/_caelo/media/…` URL the Stage could not publish): `ref` is the
   * asset's slug (its id in content from before slugs), `variant` the size
   * (`orig`, `webp-800`, …). `find_media` finds the asset by its slug. Null
   * for an image that is not from the library.
   */
  readonly media: { readonly ref: string; readonly variant: string } | null;
  /**
   * `alt`, whitespace-collapsed and cut at `AUDIT_FACT_LIMITS.textLength`;
   * null when the attribute is missing, `""` when it is empty.
   */
  readonly alt: string | null;
  /** The `width` attribute in CSS pixels as a browser reads it; null when absent or a percentage. */
  readonly width: number | null;
  /** The `height` attribute, read like `width`. */
  readonly height: number | null;
  /**
   * The markup says it is decorative: an empty or blank `alt`,
   * `role="presentation"` or `role="none"`, or `aria-hidden="true"` on it
   * or an element around it.
   * Assistive technology skips it, so it needs no alt text.
   */
  readonly decorative: boolean;
}

/**
 * #1755 — one `<script type="application/ld+json">` of the page (head or
 * body), in document order. A block that is not JSON is reported, never
 * thrown: `invalid`, with the parser's message. A block past
 * `AUDIT_FACT_LIMITS.jsonLdChars` (all blocks of the page together) is
 * `omitted` with its size, and `truncatedFacts` names `jsonLd`.
 */
export type PluginAuditJsonLd = PluginAuditPlace &
  (
    | {
        readonly kind: "parsed";
        /** The block as `JSON.parse` reads it: an object, an array of them, or one with `@graph`. */
        readonly data: unknown;
      }
    | { readonly kind: "invalid"; readonly error: string }
    | { readonly kind: "omitted"; readonly chars: number }
  );

/** #1755 — one Open Graph or Twitter `<meta>` of the page, in document order. */
export interface PluginAuditSocialMeta {
  /**
   * Its key, lower-case: `og:*`, the Open Graph object properties
   * (`article:*`, `book:*`, `profile:*`, `music:*`, `video:*`) and `twitter:*`.
   */
  readonly key: string;
  /** The attribute that holds the key: Open Graph defines `property`, Twitter `name`. */
  readonly attribute: "property" | "name";
  /** `content`, entities decoded, cut at `AUDIT_FACT_LIMITS.socialMetaLength`. */
  readonly content: string;
}

/** The facts of {@link PluginAuditPageFacts} that a cap can cut. */
export type PluginAuditFactName =
  | "links"
  | "texts"
  | "headings"
  | "images"
  | "jsonLd"
  | "socialMeta";

/**
 * The caps core reads a page's audit facts with ({@link PluginAuditPageFacts}).
 * Past a count cap the rest of that fact is left out and `truncatedFacts`
 * names it; a text past `textLength` is cut without a flag.
 */
export const AUDIT_FACT_LIMITS = {
  links: 1_000,
  texts: 2_000,
  /** Characters of one text run, link text, heading text or `alt`. */
  textLength: 300,
  headings: 500,
  images: 500,
  /** Characters of an image's `src.href` kept: an inline `data:` image is cut. */
  urlLength: 2_000,
  jsonLdBlocks: 20,
  /** Characters of JSON-LD read per page, all blocks together. */
  jsonLdChars: 64_000,
  socialMeta: 100,
  /** Characters of one social meta `content`; a longer one is cut and flagged. */
  socialMetaLength: 2_000,
} as const;

/**
 * What core read from one staged page — the rendered HTML as Publish
 * live ships it — for plugins that check the build. Core extracts it
 * (the plugin sandbox has no HTML parser), so every plugin reads the
 * same facts the same way. Long pages are cut at {@link AUDIT_FACT_LIMITS}:
 * `truncated` says so, `truncatedFacts` says which facts.
 */
export interface PluginAuditPageFacts {
  readonly pageId: string;
  readonly path: string;
  /** `<html lang>`, or null when absent. */
  readonly lang: string | null;
  readonly title: string | null;
  readonly metaDescription: string | null;
  /** `<link rel="canonical">`. */
  readonly canonical: PluginAuditUrl | null;
  /** `<meta name="robots">` content, lower-case. */
  readonly robots: string | null;
  /** `og:locale`, and every `og:locale:alternate`. */
  readonly ogLocale: string | null;
  readonly ogLocaleAlternates: readonly string[];
  /** `<link rel="alternate" hreflang>` in the head, in document order. */
  readonly alternates: readonly (PluginAuditUrl & { readonly hreflang: string })[];
  /**
   * The page's `<xhtml:link>` alternates in the staged `sitemap.xml`;
   * `null` when the sitemap has no `<url>` for the page, `"no-sitemap"`
   * when the build ships none.
   */
  readonly sitemapAlternates:
    | readonly (PluginAuditUrl & { readonly hreflang: string })[]
    | null
    | "no-sitemap";
  /** Every `<a href>` of the body. */
  readonly links: readonly (PluginAuditUrl & {
    readonly hreflang: string | null;
    /** The visible link text, else the `alt` of images in it (a linked logo), else its `aria-label` / `title`; whitespace-collapsed. */
    readonly text: string;
    /** The module root it sits in (`data-caelo-module-id`), if any. */
    readonly moduleId: string | null;
    /** The list entry it sits in (`data-caelo-list-item`), if any. */
    readonly listItem: string | null;
    /** Baked plugin output it sits in (`data-caelo-plugin`), if any. */
    readonly pluginSlug: string | null;
  })[];
  /**
   * The visible text of the body, one entry per text run (and per
   * visible attribute: `alt`, `placeholder`, `aria-label`, `title`, the
   * `value` of a button input), whitespace-collapsed, scripts and styles
   * left out.
   */
  readonly texts: readonly {
    readonly text: string;
    readonly moduleId: string | null;
    readonly listItem: string | null;
    readonly pluginSlug: string | null;
    /**
     * `text` for a text run, else the attribute (`alt`, `placeholder`, …);
     * `literal` for either inside `code`, `pre`, `kbd`, `samp`, `var` or
     * `translate="no"`: visible, but not language.
     */
    readonly source: string;
  }[];
  /** #1755 — every heading of the body, in document order. */
  readonly headings: readonly PluginAuditHeading[];
  /** #1755 — every image of the body, in document order. */
  readonly images: readonly PluginAuditImage[];
  /** #1755 — every JSON-LD block of the page, in document order. */
  readonly jsonLd: readonly PluginAuditJsonLd[];
  /** #1755 — every Open Graph and Twitter `<meta>`, in document order (`og:locale` included). */
  readonly socialMeta: readonly PluginAuditSocialMeta[];
  /** Some fact was cut at its cap; `truncatedFacts` says which. */
  readonly truncated: boolean;
  /** #1755 — the facts a cap cut, so a plugin can tell a whole heading list from part of one. */
  readonly truncatedFacts: readonly PluginAuditFactName[];
}

/** What an `auditFindingsOperation` is called with: the staged build's pages. */
export interface PluginAuditFindingsArgs {
  /**
   * The staged build's pages: every page on the first call, and on each
   * batch call unless the first answer said `batchPages: "own"`; then the
   * batch's own pages only (#1721, see {@link pluginAuditFindings}).
   */
  readonly pages: readonly { readonly pageId: string; readonly path: string }[];
  /** #1651 — the Stage's deploy run the audit checks (its collection releases, say). */
  readonly runId?: string;
  /**
   * Present on the calls that answer a `factBatches` request: the facts
   * of one batch's pages, in the order requested.
   */
  readonly facts?: readonly PluginAuditPageFacts[];
  /**
   * #1721 — `"own"` on the batch calls of a plugin whose first answer
   * said so: `pages` holds only the batch's pages. Absent otherwise.
   */
  readonly batchPages?: "own";
  /**
   * #1721 — with `batchPages: "own"`: the audit run whose staged pages
   * `quality_audits.staged_pages` answers (`{auditRunId, pageIds?,
   * paths?}`). Bound to the run: once the audit has ended, the operation
   * refuses it.
   */
  readonly auditRunId?: string;
}

/** #1843 — what a `siteAuditOperation` is called with, once per Stage audit. */
export interface PluginSiteAuditArgs {
  /** The staged build's published pages. */
  readonly pages: readonly { readonly pageId: string; readonly path: string }[];
  /** The Stage's deploy run the audit checks (its collection releases, say). */
  readonly runId: string;
  /** How the build serves page URLs: `/preise/` (directory) or `/preise` (no-extension). */
  readonly pageUrlStyle: "directory" | "no-extension";
}

/** #1843 — what a `siteAuditOperation` returns. */
export const pluginSiteAuditAnswer = z
  .object({ findings: z.array(pluginAuditFinding).max(499) })
  .strict();

/**
 * The kinds of write a `writeHintsOperation` can be shown
 * ({@link PluginWrite}). A plugin receives `module` and `values` unless it
 * names its kinds in `writeHintsKinds` (epic #1751), so a new kind never
 * reaches a plugin that does not read it.
 */
export const PLUGIN_WRITE_KINDS = [
  "module",
  "values",
  "page_seo",
  "media_alt",
  "robots_rules",
] as const;

/** One of {@link PLUGIN_WRITE_KINDS}. */
export type PluginWriteKind = (typeof PLUGIN_WRITE_KINDS)[number];

/** The kinds a plugin that names none in `writeHintsKinds` is shown. */
export const DEFAULT_PLUGIN_WRITE_KINDS: readonly PluginWriteKind[] = ["module", "values"];

/**
 * One write a plugin's `writeHintsOperation` is shown: module markup the
 * AI wrote (with the module's fields), content values it stored, and
 * (epic #1751, for plugins that name these kinds) a page's SEO texts, an
 * image's alt text, or the robots.txt rules it proposes.
 */
export type PluginWrite =
  | {
      readonly kind: "module";
      readonly moduleId: string | null;
      readonly html: string;
      /** The module's fields as stored (name, kind, default, …). */
      readonly fields: readonly Readonly<Record<string, unknown>>[];
    }
  | {
      readonly kind: "values";
      readonly moduleId: string | null;
      readonly values: Readonly<Record<string, unknown>>;
    }
  | {
      /** The SEO texts the AI set on a page, as stored; a text it left alone is absent. */
      readonly kind: "page_seo";
      readonly pageId: string;
      readonly seoTitle?: string;
      readonly metaDescription?: string;
      readonly ogTitle?: string;
      readonly ogDescription?: string;
    }
  | {
      /** The alt text the AI set on a library image. */
      readonly kind: "media_alt";
      readonly assetId: string;
      readonly alt: string;
    }
  | {
      /**
       * The robots.txt rules a proposal would put live, whole (they replace
       * the list): shown before the Owner approves, and the hints land on the
       * approval card next to the file the rules make.
       */
      readonly kind: "robots_rules";
      readonly rules: RobotsRules;
    };

/** What a `writeHintsOperation` is called with. */
export interface PluginWriteHintsArgs {
  readonly writes: readonly PluginWrite[];
}

/**
 * Issue #1267 — the core change-journal kinds a plugin may consume
 * (`PluginDefinition.changeConsumer`). Each needs the plugin's read grant
 * of core data (`cms_admin`); the plugin's own storage needs none.
 * `docs/dev/state-and-changes.md` lists what each kind covers.
 */
export const PLUGIN_CHANGE_KINDS = [
  "page",
  "page_terms",
  "page_seo",
  "page_layout",
  "page_module_content",
  "module",
  "template",
  "layout",
  "layout_module",
  "content_instance",
  "list",
  "list_type",
  "page_type",
  "theme",
  "media",
  "redirect",
  "site_defaults",
] as const;

/** One core kind a plugin consumes. */
export type PluginChangeKind = (typeof PLUGIN_CHANGE_KINDS)[number];

/**
 * Issue #1267 — what a plugin reacts to, from the change journal. The host
 * runs `operationName` with {@link PluginChangesArgs} whenever committed
 * writes changed a declared kind (woken by the journal, on one instance of
 * the site at a time), and `rebuildOperationName` when the plugin's cursor
 * fell behind the journal's retention (or on its first activation): the
 * full recompute from source. Needs the `change_journal` capability.
 */
export const pluginChangeConsumerSpec = z
  .object({
    /** Operation taking {@link PluginChangesArgs}. */
    operationName: z.string().min(1).max(120),
    /**
     * Operation that recomputes everything the plugin derives: called with
     * {@link PluginRebuildArgs}, answering {@link PluginRebuildResult}
     * (resumable chunks, #1729).
     */
    rebuildOperationName: z.string().min(1).max(120),
    /** Core kinds; each needs the `cms_admin` read grant. */
    kinds: z.array(z.enum(PLUGIN_CHANGE_KINDS)).max(PLUGIN_CHANGE_KINDS.length),
    /** The plugin's own storage tables (`adminSchema`) it reacts to. */
    ownTables: z
      .array(z.string().regex(/^[a-z_][a-z0-9_]*$/))
      .max(64)
      .optional(),
    /**
     * `main`: only live changes (a chat's change arrives when its Stage
     * lands it on main). `all`: changes on every branch too, each batch
     * dispatched in that branch's scope so the plugin's writes land on it.
     */
    lines: z.enum(["main", "all"]),
  })
  .strict();

export type PluginChangeConsumerSpec = z.infer<typeof pluginChangeConsumerSpec>;

/** One committed change, as a change consumer receives it. */
export interface PluginChange {
  readonly kind: PluginChangeKind | "own";
  readonly op: "insert" | "update" | "delete" | "truncate";
  /** The entity id (`*` for a truncate). */
  readonly rowId: string;
  /** The entity it belongs to, when the kind has one (a placement's page, an instance's module). */
  readonly parentId: string | null;
  /** For `own`: the plugin's table. */
  readonly table: string | null;
  /** Columns an update changed; null = every column. */
  readonly changedColumns: readonly string[] | null;
  /** The snapshot this state was recorded in, and the one it replaced (diff the two). */
  readonly siteSnapshotId: string | null;
  readonly prevSnapshotId: string | null;
}

/**
 * #1729 (decision Q11) — what a `changeConsumer.rebuildOperationName` is
 * called with: nothing at the start, then the `cursor` its previous chunk
 * answered.
 */
export interface PluginRebuildArgs {
  readonly cursor?: string;
}

/**
 * #1729 (Q11) — what a rebuild chunk answers. Anything but `done: false`
 * means the rebuild is done (so a rebuild that recomputes everything in
 * one call needs no change). With `done: false`, `cursor` says where the
 * next chunk starts: the host keeps it on the consumer and calls again
 * with it, at the next tick if not in this one. A chunk that answers the
 * cursor it was given makes no progress and is recorded as a failure.
 */
export interface PluginRebuildResult {
  readonly done?: boolean;
  readonly cursor?: string;
}

/** Longest cursor a rebuild chunk may answer. */
export const PLUGIN_REBUILD_CURSOR_MAX = 4096;

/** What a `changeConsumer.operationName` is called with. */
export interface PluginChangesArgs {
  /** The branch these changes are on; null = main. The call runs in that scope. */
  readonly chatBranchId: string | null;
  /** 1–500 changes, in commit-independent order; at least once. */
  readonly changes: readonly PluginChange[];
}

/** What a `writeHintsOperation` returns: sentences for the AI, at most five. */
export const pluginWriteHints = z
  .object({ hints: z.array(z.string().min(1).max(600)).max(5) })
  .strict();

/**
 * #1763 — what an `agentFilesOperation` returns: which files for agents
 * the build writes. Core builds each file; a plugin only switches it.
 */
export const pluginAgentFiles = z
  .object({
    /** Write `/llms.txt`: the indexable pages by page type, with title, URL and description. */
    llmsTxt: z.boolean(),
  })
  .strict();

/** What an `agentFilesOperation` returns ({@link pluginAgentFiles}). */
export type PluginAgentFiles = z.infer<typeof pluginAgentFiles>;

/** A plugin slug as a reference to another plugin (same shape as `pluginManifest.slug`). */
const pluginSlugRef = z
  .string()
  .min(1)
  .max(55)
  .regex(/^[a-z][a-z0-9-]*$/, "must be a plugin slug (lowercase, dash-separated)");

/**
 * The consent categories a declared purpose may sit under. They are the
 * consent provider's shipped categories (consent-manager seeds exactly
 * these keys). `necessary` is listed so the type names the whole set,
 * but a declaration may not use it — see {@link pluginConsentPurpose}.
 */
export const consentCategory = z.enum(["necessary", "functional", "analytics", "marketing"]);

export type ConsentCategory = z.infer<typeof consentCategory>;

/**
 * The cookie the API gateway keeps the `visitor_id` purpose's id in.
 * Host-owned. It is `__session`, the one cookie Firebase Hosting forwards
 * to the gateway, on every provider (#1343): a container of the gateway's
 * entries — the visitor id only with consent, the visitor's login session
 * once they log in (`@caelo-cms/shared` session-cookie.ts).
 */
export const VISITOR_ID_COOKIE = "__session";

/**
 * The request header that carries the visitor's consent decision to the
 * API gateway (#1343). The gateway reads no consent cookie: the consent
 * provider's own cookie never reaches it behind Firebase Hosting, which
 * forwards nothing but `__session`.
 *
 * The site's consent provider produces the value from the decision its
 * banner recorded (`window.caeloConsent.decisionHeader()`), and the
 * component kit's `postPluginJson` / `attachCaptchaProof` send it with
 * every gateway call. Format: `v=<policyVersion>; granted=<key>,<key>`,
 * e.g. `v=3; granted=necessary,functional`. A call without it counts as
 * "no decision": the visitor id is neither used nor kept.
 */
export const VISITOR_CONSENT_HEADER = "x-caelo-consent";

/** The purpose key that makes the gateway set {@link VISITOR_ID_COOKIE}. */
export const VISITOR_ID_PURPOSE_KEY = "visitor_id";

/** #1340 — see `PluginDefinition.consentProvider`. */
export const pluginConsentProvider = z
  .object({
    policyVersion: z
      .object({
        table: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
        column: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
      })
      .strict(),
    strictness: z
      .array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/))
      .min(1)
      .max(16),
  })
  .strict();
export type PluginConsentProvider = z.infer<typeof pluginConsentProvider>;

/** One cookie a declared purpose sets, worded for the banner and the privacy policy. */
export const pluginConsentCookie = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/, "a plain cookie name"),
    /** How long it lives, in words ("30 days", "session"). */
    lifetime: z.string().min(1).max(40),
    /** What it does, for the visitor. */
    purpose: z.string().min(1).max(500),
  })
  .strict();

/**
 * Something a plugin needs the visitor's consent for, and the cookies it
 * sets for it. The consent provider classifies the purpose under
 * `category`; the visitor's banner decision for that category decides
 * whether it happens.
 *
 * `necessary` is refused: a necessary cookie needs no consent at all, so
 * a plugin that could declare one would set it for every visitor,
 * unasked — the opposite of what declaring a purpose is for. Strictly
 * necessary cookies stay host-owned (the provider's own decision cookie).
 */
export const pluginConsentPurpose = z
  .object({
    /** Purpose key, e.g. `visitor_id`. The key core acts on is {@link VISITOR_ID_PURPOSE_KEY}. */
    key: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z][a-z0-9_]*$/, "a snake_case purpose key"),
    category: consentCategory.exclude(["necessary"], {
      message:
        "a declared purpose cannot be `necessary`: necessary cookies are set without consent, so declare the narrowest category the visitor can refuse (functional, analytics or marketing)",
    }),
    /** Why the plugin needs it, for the Owner and the banner copy. */
    purpose: z.string().min(1).max(500),
    cookies: z.array(pluginConsentCookie).max(10),
  })
  .strict();

export type PluginConsentPurpose = z.infer<typeof pluginConsentPurpose>;

/**
 * One purpose as `ctx.consentPurposes.list()` returns it: a declaration
 * of an active plugin, tagged by the host with the slug of the plugin
 * that declared it (never by the plugin itself).
 */
export interface DeclaredConsentPurpose {
  readonly pluginSlug: string;
  readonly key: string;
  readonly category: string;
  readonly purpose: string;
  readonly cookies: ReadonlyArray<{
    readonly name: string;
    readonly lifetime: string;
    readonly purpose: string;
  }>;
}

/**
 * #1155 — where a baked-data trigger finds the pages it changed: a key of
 * the operation's arguments or of its result, holding one page id or a
 * list of them.
 */
export const bakedDataPageIds = z
  .object({
    from: z.enum(["args", "result"]),
    key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
  })
  .strict();

/** One operation whose success changes what `staticRender` bakes. */
export const bakedDataTrigger = z
  .object({
    operation: z.string().min(1).max(120),
    pageIds: bakedDataPageIds,
  })
  .strict();

/**
 * #1155 — see `PluginDefinition.bakedData`. Data only, no capability: it
 * asks the host to refresh this plugin's own bakes, nothing else.
 */
export const pluginBakedData = z
  .object({
    /** What is baked, in a sentence the Owner and the AI read. */
    description: z.string().trim().min(1).max(300),
    triggers: z.array(bakedDataTrigger).min(1).max(20),
  })
  .strict();

/** A plugin's baked-data declaration (`PluginDefinition.bakedData`). */
export type PluginBakedData = z.infer<typeof pluginBakedData>;

export const pluginManifest = z
  .object({
    // ≤ 55: the plugin's schema is `plugin_<slug>`, and Postgres silently
    // truncates identifiers past 63 bytes — two long slugs sharing a
    // prefix would land in ONE schema, i.e. one plugin's data.
    slug: z
      .string()
      .min(1)
      .max(55)
      .regex(/^[a-z][a-z0-9-]*$/, "must be lowercase, dash-separated"),
    version: z
      .string()
      .min(1)
      .max(40)
      .regex(/^\d+\.\d+\.\d+(-[a-z0-9.]+)?$/, "must be semver"),
    tier: z.union([z.literal(1), z.literal(2)]),
    schema: pluginSchemaMap,
    /** The plugin's own authoring-DB schema,
     *  provisioned as `plugin_<slug>` in cms_admin (FORCE RLS, scoped to
     *  the plugin's id). Same declarative table spec as `schema`; `ref:`
     *  columns may FK onto allowlisted core tables. Requires the
     *  `cms_admin_schema` capability. */
    adminSchema: pluginSchemaMap.optional(),
    /** #1292 — see `PluginDefinition.indexes`. */
    indexes: pluginIndexes.optional(),
    /** #1387 — see `PluginDefinition.aiReadableTables`. */
    aiReadableTables: z
      .array(z.string().regex(/^[a-z_][a-z0-9_]*$/))
      .max(64)
      .optional(),
    /** Operation names. Bodies live in source — the manifest just lists names. */
    // #1340 — may be empty: a plugin whose visitor surface is all
    // declarations (`publicOperations[].run`) needs no code operation.
    operations: z.array(z.string().min(1).max(120)).max(200),
    component: pluginComponent.optional(),
    hasStaticRender: z.boolean().default(false),
    /**
     * #1729 — the plugin's definition has an `onActivate` (create-time
     * defaults, run on main whenever the host brings the plugin up). Only a
     * runtime-installed plugin declares it: the host builds that plugin's
     * definition from the manifest and runs `onActivate` in the sandbox. A
     * shipped plugin carries the function itself, so no shipped manifest
     * changes. Optional with no default for the same reason.
     */
    hasOnActivate: z.boolean().optional(),
    /** See `PluginDefinition.publicOperations` (#1332): each visitor
     *  operation with its input JSON Schema, captcha, rate limit and the
     *  tables it reads and writes. */
    publicOperations: z.array(publicOperationManifest).max(32).optional(),
    /** See `PluginDefinition.tableKinds` (#1332): one kind per `schema`
     *  table; the database grants visitors exactly what it allows. */
    tableKinds: pluginTableKinds.optional(),
    /** See `PluginDefinition.requires` (#1332). */
    requires: z.array(pluginRequirement).max(4).optional(),
    /** See `PluginDefinition.mailTemplates` (#1337). */
    mailTemplates: pluginMailTemplates.optional(),
    /** See `PluginDefinition.mailUnsubscribe` (#1432). */
    mailUnsubscribe: mailUnsubscribeLink.optional(),
    /** See `PluginDefinition.visitorProjection` (#635). Each table must be
     *  in `adminSchema` and each column declared on it. */
    visitorProjection: z
      .record(
        z.string().regex(/^[a-z_][a-z0-9_]*$/),
        z
          .array(
            z
              .string()
              .regex(/^[a-z_][a-z0-9_]*$/)
              .refine((c) => !c.startsWith("caelo_"), "caelo_ columns are host-owned"),
          )
          .max(64),
      )
      .optional(),
    /** See `PluginDefinition.clientFiles` (#1729): the JS and CSS the
     *  plugin puts on every page, reviewed byte for byte with the artifact.
     *  Requires the `client_assets` capability. */
    clientFiles: pluginClientFiles.optional(),
    /** See `PluginDefinition.buildDataOperation` (#1729). Requires the
     *  `client_assets` capability and `clientFiles` that read the data. */
    hasBuildData: z.boolean().default(false),
    /** See `PluginDefinition.deferralsOperation`. Requires the
     *  `client_assets` capability: withholding a module changes what
     *  visitors see. */
    hasDeferrals: z.boolean().default(false),
    /** See `PluginDefinition.deferralPlaceholders` (#1729): reviewed
     *  markup a deferral verdict names instead of returning its own. */
    deferralPlaceholders: deferralPlaceholders.optional(),
    /** See `PluginDefinition.contentVariantsOperation` (#592). Requires
     *  the `content_variants` capability: it changes what every page
     *  renders. */
    hasContentVariants: z.boolean().default(false),
    /** See `PluginDefinition.linkResolveOperation` (#724). Requires the
     *  `link_resolve` capability: it changes where every internal link
     *  on a page goes. */
    hasLinkResolve: z.boolean().default(false),
    /**
     * #1729 — see `PluginDefinition.linkResolveReads`: the private tables
     * (and columns) the link-resolve answer is computed from. Required for
     * every plugin with `hasLinkResolve`, so core keeps the answer per
     * render scope and asks only about what changed (O(request), #1269).
     * Optional in the schema: only a link resolver carries it.
     */
    linkResolveReads: linkResolveReadsSchema.optional(),
    /** See `PluginDefinition.shareImagesOperation` (#1452). Requires the
     *  `head_contributions` capability: it changes every affected page's
     *  head. */
    hasShareImages: z.boolean().default(false),
    /**
     * #1753 — see `PluginDefinition.structuredDataOperation`. Requires the
     * `structured_data` capability: it adds nodes to every affected page's
     * JSON-LD graph. Optional and set only when true, so the manifests of
     * plugins that do not contribute (and the digests their Owners
     * approved) stay as they were.
     */
    hasStructuredData: z.literal(true).optional(),
    /**
     * #1761 — see `PluginDefinition.sitemapEntriesOperation`. Requires the
     * `sitemap_entries` capability. Optional and set only when true, like
     * `hasStructuredData`.
     */
    hasSitemapEntries: z.literal(true).optional(),
    /** See `PluginDefinition.auditFindingsOperation` (epic #1107). Must
     *  name one of `operations`. Needs no capability: it reads like a
     *  render and only adds findings to the Stage audit. */
    auditFindingsOperation: z.string().min(1).max(120).optional(),
    /** See `PluginDefinition.siteAuditOperation` (#1843). Must name one of
     *  `operations`; not with `auditFindingsOperation`. Needs no
     *  capability: it reads like a render and only adds findings. */
    siteAuditOperation: z.string().min(1).max(120).optional(),
    /** See `PluginDefinition.writeHintsOperation`. Must name one of
     *  `operations`. Needs no capability: it reads like a render and only
     *  adds sentences to the AI's tool result. */
    writeHintsOperation: z.string().min(1).max(120).optional(),
    /** See `PluginDefinition.writeHintsKinds` (epic #1751). Only with
     *  `writeHintsOperation`; absent = `module` and `values`. */
    writeHintsKinds: z
      .array(z.enum(PLUGIN_WRITE_KINDS))
      .min(1)
      .max(PLUGIN_WRITE_KINDS.length)
      .optional(),
    /** See `PluginDefinition.agentFilesOperation` (#1763). Must name one of
     *  `operations`. Needs no capability: it only switches files core
     *  builds from what the sitemap already lists. */
    agentFilesOperation: z.string().min(1).max(120).optional(),
    /** See `PluginDefinition.changeConsumer` (#1267). Its operations must
     *  be in `operations`; it needs `change_journal`, and each core kind
     *  the `cms_admin` read grant. */
    changeConsumer: pluginChangeConsumerSpec.optional(),
    /** Grants this plugin asks for. A request grants nothing: the Owner
     *  approves each one for this exact artifact (CMS_REQUIREMENTS §14.5). */
    requestedCapabilities: z.array(pluginCapability).optional(),
    /** Untrusted author explanations, displayed beside each explicit Owner grant. */
    capabilityReasons: z.partialRecord(pluginCapability, z.string().min(1).max(500)).optional(),
    /** Requested scopes are part of the immutable reviewed artifact. */
    capabilityConstraints: z
      .partialRecord(
        pluginCapability,
        z
          .object({
            operations: z
              .array(z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/))
              .max(100)
              .optional(),
            maxDailyCostMicrocents: z.number().int().positive().optional(),
            /** #1729 — `client_assets`: the third-party origins the client
             *  files may reach, per CSP kind. Shown on the approval card;
             *  the site's CSP allows nothing else of the plugin. */
            origins: clientOrigins.optional(),
          })
          .strict(),
      )
      .optional(),
    /** Tier 1 only. */
    workers: z.array(pluginWorkerSpec).optional(),
    /** AI chat tools; needs the `chat_runner_tools` grant. */
    tools: z.array(pluginToolSpec).optional(),
    /** #390 — URL-slot claims (release-signed only). The definition
     *  supplies the matching pure encode/decode pairs. */
    urlContributions: z.array(urlContributionClaim).optional(),
    /** #1729 — see `PluginDefinition.urlTables`: the `host` and
     *  `path-prefix` slots as tables the host reads, which is how a
     *  runtime-installed plugin claims them. */
    urlTables: pluginUrlTables.optional(),
    /** #391 — head/sitemap contribution claims; requires the
     *  `head_contributions` capability. The entries come from
     *  `contributionsOperation` (`$contributions` for an installed plugin). */
    contributes: z.array(contributionKind).optional(),
    /** Plugin-shipped instructions; external packages require a companion_skills receipt. */
    skills: z.array(pluginSkillSpec).optional(),
    /**
     * Epic #1107 — list sources a module iterates (`{{#name}}…{{/name}}`
     * or a list type's `source: { kind: "plugin", name }`), resolved per
     * rendered page. The plugin supplies the DATA; the module (authored
     * by the AI) owns the markup — so a language switcher looks like the
     * site it lives on. Names are claimed site-wide, like URL slots.
     * Requires the `list_sources` capability.
     */
    listSources: z.array(pluginListSourceSpec).max(20).optional(),
    /**
     * Epic #1107 — list types this plugin ships. They become stored list
     * types owned by the plugin, available exactly while the plugin runs
     * (like its skills), and are refreshed from this manifest — bound to
     * the artifact like everything else here. Slugs start with
     * `<pluginSlug>-`. Requires the `list_types` capability.
     */
    listTypes: z.array(listTypeDefSchema).max(20).optional(),
    /** See {@link pluginListExt}. Data only — no capability: core never interprets it. */
    listExt: pluginListExt.optional(),
    /** See `PluginDefinition.listResolveOperation`. Requires the
     *  `list_resolve` capability: it changes what lists render as. */
    hasListResolve: z.boolean().default(false),
    /** See `PluginDefinition.adminPanels`. Data only: the admin renders
     *  them; part of the artifact the Owner approves. */
    adminPanels: z.array(pluginAdminPanel).max(8).optional(),
    /** See `PluginDefinition.editorToolbar`. Data only, like the panels. */
    editorToolbar: z.array(pluginEditorToolbarItem).max(2).optional(),
    /** See `PluginDefinition.requiresPlugins`. */
    requiresPlugins: z.array(pluginSlugRef).max(20).optional(),
    /** See `PluginDefinition.consentPurposes`. Data only — no capability:
     *  a declaration asks the visitor, it never grants anything. */
    consentPurposes: z.array(pluginConsentPurpose).max(20).optional(),
    /** See `PluginDefinition.consentProvider` (#1340). */
    consentProvider: pluginConsentProvider.optional(),
    /** See `PluginDefinition.bakedData` (#1155). */
    bakedData: pluginBakedData.optional(),
    /** See `PluginDefinition.config` (#1645). */
    config: pluginConfigSchema.optional(),
    /** See `PluginDefinition.entityConfig` (#1645). */
    entityConfig: pluginEntityConfigSchema.optional(),
    /** See `PluginDefinition.configPreviewOperation` (#1645). */
    configPreviewOperation: z.string().min(1).max(120).optional(),
    /** See `PluginDefinition.collections` (#1648). Needs the `collections` capability. */
    collections: z.record(collectionName, pluginCollectionManifest).optional(),
    /** See `PluginDefinition.collectionOperations` (#1649). */
    collectionOperations: z
      .array(collectionOperationManifest)
      .max(MAX_COLLECTION_OPERATIONS)
      .optional(),
    /** See `PluginDefinition.aiChatOperations` (#1654). Needs the `visitor_ai` capability. */
    aiChatOperations: z.array(aiChatOperationManifest).max(MAX_AI_CHAT_OPERATIONS).optional(),
    /** See `PluginDefinition.contentFeed` (#1843). Needs the `page_output` capability. */
    contentFeed: contentFeedManifest.optional(),
    /** See `PluginDefinition.renderOwnRows` (#1843). Needs `cms_admin_schema`. */
    renderOwnRows: renderOwnRowsManifest.optional(),
    /** See `PluginDefinition.batchOperations` (#1646). Needs the `batch_jobs` capability. */
    batchOperations: z.array(pluginBatchOperation).max(MAX_BATCH_OPERATIONS).optional(),
    /** See `PluginDefinition.imports` (docs/data-imports.md). Needs the `chat_runner_tools` capability. */
    imports: z.array(pluginImportKind).max(MAX_IMPORT_KINDS).optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    const issueAt = (path: readonly (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path: [...path], message });
    for (const [zone, map] of [
      ["schema", m.schema],
      ["adminSchema", m.adminSchema ?? {}],
    ] as const) {
      for (const table of Object.keys(map)) {
        if (table.startsWith("caelo_"))
          issueAt(
            [zone, table],
            `table names starting with "caelo_" are the host's (configuration tables): rename "${table}"`,
          );
      }
    }
    checkConfig(m.config, m.entityConfig, issueAt);
    checkCollections(m.collections, m.config, issueAt);
    checkCollectionOperations(
      m.collectionOperations,
      m.collections,
      [...m.operations, ...(m.publicOperations ?? []).map((o) => o.name)],
      issueAt,
    );
    checkAiChatOperations(
      m,
      [
        ...m.operations,
        ...(m.publicOperations ?? []).map((o) => o.name),
        ...(m.collectionOperations ?? []).map((o) => o.name),
      ],
      issueAt,
    );
    const named = (path: readonly (string | number)[], op: string | undefined, what: string) => {
      if (op !== undefined && !m.operations.includes(op))
        issueAt(path, `${what} "${op}" is not one of the plugin's operations`);
    };
    named(["configPreviewOperation"], m.configPreviewOperation, "configPreviewOperation");
    if (m.configPreviewOperation !== undefined && !m.config)
      issueAt(["configPreviewOperation"], "a config preview needs a `config` to preview");
    named(["contentFeed", "operation"], m.contentFeed?.operation, "the content-feed handler");
    // #1843 — own rows and run inputs name the plugin's own tables, and an
    // own-row key a declared column of it.
    for (const [i, sub] of (m.contentFeed?.subscriptions ?? []).entries()) {
      for (const [j, own] of (sub.ownRows ?? []).entries()) {
        const table = m.adminSchema?.[own.table];
        if (!table)
          issueAt(
            ["contentFeed", "subscriptions", i, "ownRows", j, "table"],
            `contentFeed ownRows names "${own.table}", which adminSchema does not declare`,
          );
        else if (!(own.key in table))
          issueAt(
            ["contentFeed", "subscriptions", i, "ownRows", j, "key"],
            `contentFeed ownRows keys "${own.table}" by "${own.key}", which adminSchema.${own.table} does not declare`,
          );
        else if (own.group !== undefined && !(own.group in table))
          issueAt(
            ["contentFeed", "subscriptions", i, "ownRows", j, "group"],
            `contentFeed ownRows groups "${own.table}" by "${own.group}", which adminSchema.${own.table} does not declare`,
          );
      }
    }
    for (const [i, sub] of (m.contentFeed?.subscriptions ?? []).entries()) {
      for (const [j, t] of (sub.tables ?? []).entries())
        if (!m.adminSchema?.[t])
          issueAt(
            ["contentFeed", "subscriptions", i, "tables", j],
            `contentFeed subscribes to rows of "${t}", which adminSchema does not declare`,
          );
    }
    for (const { table: t } of runInputTables(m.contentFeed)) {
      if (!m.adminSchema?.[t])
        issueAt(
          ["contentFeed", "runInputs", "ownTables"],
          `contentFeed runInputs.ownTables names "${t}", which adminSchema does not declare`,
        );
    }
    // A draft subscription reads core content from the change journal: the
    // grants a change consumer of those kinds needs.
    if ((m.contentFeed?.subscriptions ?? []).some((s) => s.feed === "draft")) {
      const caps = new Set(m.requestedCapabilities ?? []);
      if (!caps.has("change_journal"))
        issueAt(
          ["contentFeed", "subscriptions"],
          "a draft-feed subscription needs the change_journal capability",
        );
      if (!caps.has("cms_admin"))
        issueAt(
          ["contentFeed", "subscriptions"],
          "a draft-feed subscription needs the cms_admin read grant",
        );
    }
    // #1843 — render own rows name the plugin's own tables and columns, and a
    // point the plugin answers.
    for (const [point, spec] of Object.entries(m.renderOwnRows ?? {})) {
      const answers =
        point === "deferrals" ? m.hasDeferrals === true : (m.listSources ?? []).length > 0;
      if (!answers)
        issueAt(
          ["renderOwnRows", point],
          `renderOwnRows.${point} names a render point the plugin does not answer`,
        );
      const column = (table: string, col: string, path: (string | number)[]) => {
        const t = m.adminSchema?.[table];
        if (!t) issueAt(path, `renderOwnRows names "${table}", which adminSchema does not declare`);
        else if (col !== "id" && !(col in t))
          issueAt(
            path,
            `renderOwnRows names "${table}.${col}", which adminSchema.${table} does not declare`,
          );
      };
      for (const [j, b] of (spec?.byItem ?? []).entries())
        column(b.table, b.key, ["renderOwnRows", point, "byItem", j]);
      for (const [j, t] of (spec?.tables ?? []).entries())
        column(t, "id", ["renderOwnRows", point, "tables", j]);
      for (const [j, d] of (spec?.distinct ?? []).entries()) {
        column(d.table, d.column, ["renderOwnRows", point, "distinct", j]);
        for (const c of Object.keys(d.where ?? {}))
          column(d.table, c, ["renderOwnRows", point, "distinct", j, "where"]);
      }
    }
    for (const [i, b] of (m.batchOperations ?? []).entries()) {
      named(["batchOperations", i, "operation"], b.operation, "the batch operation");
      named(["batchOperations", i, "pieces", "plan"], b.pieces?.plan, "the batch's piece plan");
    }
    const batchNames = (m.batchOperations ?? []).map((b) => b.operation);
    if (new Set(batchNames).size !== batchNames.length)
      issueAt(["batchOperations"], "a batch operation is declared twice");
    for (const [i, k] of (m.imports ?? []).entries()) {
      named(["imports", i, "apply"], k.apply, "the import's apply operation");
      named(["imports", i, "remove"], k.remove, "the import's remove operation");
    }
    const importKinds = (m.imports ?? []).map((k) => k.kind);
    if (new Set(importKinds).size !== importKinds.length)
      issueAt(["imports"], "an import kind is declared twice");
    checkPluginIndexes(m, (path, message) =>
      ctx.addIssue({ code: "custom", path: ["indexes", ...path], message }),
    );
    for (const [i, table] of (m.aiReadableTables ?? []).entries()) {
      if (!m.adminSchema?.[table]) {
        ctx.addIssue({
          code: "custom",
          path: ["aiReadableTables", i],
          message: `aiReadableTables names "${table}", which adminSchema does not declare`,
        });
      }
    }
    checkPublicSurface(m, (path, message) => ctx.addIssue({ code: "custom", path, message }));
    checkMailTemplates(m, (path, message) => ctx.addIssue({ code: "custom", path, message }));
    checkAdminPanels(m.adminPanels ?? [], m.operations, (path, message) =>
      ctx.addIssue({ code: "custom", path: ["adminPanels", ...path], message }),
    );
    checkEditorToolbar(m.editorToolbar ?? [], m.operations, (path, message) =>
      ctx.addIssue({ code: "custom", path: ["editorToolbar", ...path], message }),
    );
    const required = new Set<string>();
    for (const [i, slug] of (m.requiresPlugins ?? []).entries()) {
      if (slug === m.slug) {
        ctx.addIssue({
          code: "custom",
          path: ["requiresPlugins", i],
          message: "a plugin cannot require itself",
        });
      }
      if (required.has(slug)) {
        ctx.addIssue({
          code: "custom",
          path: ["requiresPlugins", i],
          message: `"${slug}" is required twice`,
        });
      }
      required.add(slug);
    }
    const purposeKeys = new Set<string>();
    if (m.consentProvider) {
      const { table, column } = m.consentProvider.policyVersion;
      if (!(m.visitorProjection?.[table] ?? []).includes(column))
        ctx.addIssue({
          code: "custom",
          path: ["consentProvider", "policyVersion"],
          message: `the consent rule reads "${table}.${column}", which visitorProjection does not publish`,
        });
    }
    for (const [i, p] of (m.consentPurposes ?? []).entries()) {
      if (purposeKeys.has(p.key)) {
        ctx.addIssue({
          code: "custom",
          path: ["consentPurposes", i, "key"],
          message: `consent purpose "${p.key}" is declared twice`,
        });
      }
      purposeKeys.add(p.key);
      // `caelo_` cookies and `__session` are the host's: a plugin names one
      // only to say it relies on it, and the one it can rely on is the
      // visitor id.
      const names = p.cookies.map((c) => c.name);
      for (const [j, name] of names.entries()) {
        if (
          (name.startsWith("caelo_") || name === VISITOR_ID_COOKIE) &&
          !(name === VISITOR_ID_COOKIE && p.key === VISITOR_ID_PURPOSE_KEY)
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["consentPurposes", i, "cookies", j, "name"],
            message: `"caelo_" cookies and ${VISITOR_ID_COOKIE} are host-owned; only the "${VISITOR_ID_PURPOSE_KEY}" purpose may name ${VISITOR_ID_COOKIE}`,
          });
        }
      }
      if (p.key === VISITOR_ID_PURPOSE_KEY && !names.includes(VISITOR_ID_COOKIE)) {
        ctx.addIssue({
          code: "custom",
          path: ["consentPurposes", i, "cookies"],
          message: `the "${VISITOR_ID_PURPOSE_KEY}" purpose is the gateway's ${VISITOR_ID_COOKIE} cookie: list it`,
        });
      }
    }
    // Epic #1107 — a plugin's list types are its own: the slug prefix
    // keeps them from ever colliding with (or replacing) a site's type.
    for (const [i, t] of (m.listTypes ?? []).entries()) {
      if (!t.slug.startsWith(`${m.slug}-`)) {
        ctx.addIssue({
          code: "custom",
          path: ["listTypes", i, "slug"],
          message: `plugin list type slugs must start with "${m.slug}-"`,
        });
      }
    }
    const sourceNames = new Set<string>();
    for (const [i, src] of (m.listSources ?? []).entries()) {
      if (sourceNames.has(src.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["listSources", i, "name"],
          message: `list source "${src.name}" is declared twice`,
        });
      }
      sourceNames.add(src.name);
    }
    if (
      m.auditFindingsOperation !== undefined &&
      !m.operations.includes(m.auditFindingsOperation)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["auditFindingsOperation"],
        message: `auditFindingsOperation "${m.auditFindingsOperation}" is not one of the plugin's operations`,
      });
    }
    if (m.siteAuditOperation !== undefined && !m.operations.includes(m.siteAuditOperation)) {
      ctx.addIssue({
        code: "custom",
        path: ["siteAuditOperation"],
        message: `siteAuditOperation "${m.siteAuditOperation}" is not one of the plugin's operations`,
      });
    }
    if (m.siteAuditOperation !== undefined && m.auditFindingsOperation !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["siteAuditOperation"],
        message:
          "declare siteAuditOperation or auditFindingsOperation, not both: page findings come from the content feed (contentFeed answers' findings), and siteAuditOperation is the one whole-site call per Stage audit",
      });
    }
    // #1155 — a plugin-data build refreshes `staticRender` output, so a
    // declaration without one bakes nothing, and a trigger must be an
    // operation the plugin has.
    if (m.bakedData) {
      if (!m.hasStaticRender) {
        ctx.addIssue({
          code: "custom",
          path: ["bakedData"],
          message: "bakedData needs a staticRender: it declares when that output goes stale",
        });
      }
      // #1340 — a trigger may be a public operation too (a visitor's vote).
      const triggerable = [...m.operations, ...(m.publicOperations ?? []).map((o) => o.name)];
      for (const [i, t] of m.bakedData.triggers.entries()) {
        if (!triggerable.includes(t.operation)) {
          ctx.addIssue({
            code: "custom",
            path: ["bakedData", "triggers", i, "operation"],
            message: `bakedData trigger "${t.operation}" is not one of the plugin's operations`,
          });
        }
      }
    }
    if (m.changeConsumer !== undefined) {
      const caps = new Set(m.requestedCapabilities ?? []);
      for (const key of ["operationName", "rebuildOperationName"] as const) {
        if (!m.operations.includes(m.changeConsumer[key])) {
          ctx.addIssue({
            code: "custom",
            path: ["changeConsumer", key],
            message: `changeConsumer.${key} "${m.changeConsumer[key]}" is not one of the plugin's operations`,
          });
        }
      }
      if (!caps.has("change_journal")) {
        ctx.addIssue({
          code: "custom",
          path: ["changeConsumer"],
          message: "changeConsumer needs the change_journal capability",
        });
      }
      if (m.changeConsumer.kinds.length > 0 && !caps.has("cms_admin")) {
        ctx.addIssue({
          code: "custom",
          path: ["changeConsumer", "kinds"],
          message: "consuming core kinds needs the cms_admin read grant",
        });
      }
      for (const t of m.changeConsumer.ownTables ?? []) {
        if (!m.adminSchema || !(t in m.adminSchema)) {
          ctx.addIssue({
            code: "custom",
            path: ["changeConsumer", "ownTables"],
            message: `changeConsumer.ownTables "${t}" is not a table of the plugin's adminSchema`,
          });
        }
      }
    }
    if (m.writeHintsOperation !== undefined && !m.operations.includes(m.writeHintsOperation)) {
      ctx.addIssue({
        code: "custom",
        path: ["writeHintsOperation"],
        message: `writeHintsOperation "${m.writeHintsOperation}" is not one of the plugin's operations`,
      });
    }
    if (m.agentFilesOperation !== undefined && !m.operations.includes(m.agentFilesOperation)) {
      ctx.addIssue({
        code: "custom",
        path: ["agentFilesOperation"],
        message: `agentFilesOperation "${m.agentFilesOperation}" is not one of the plugin's operations`,
      });
    }
    if (m.writeHintsKinds !== undefined && m.writeHintsOperation === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["writeHintsKinds"],
        message:
          "writeHintsKinds names the writes a writeHintsOperation is shown; set the operation too",
      });
    }
    if (
      m.writeHintsKinds !== undefined &&
      new Set(m.writeHintsKinds).size !== m.writeHintsKinds.length
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["writeHintsKinds"],
        message: "writeHintsKinds names a kind twice",
      });
    }
    // #635 — the projection can only name what private storage declares.
    for (const [table, columns] of Object.entries(m.visitorProjection ?? {})) {
      const declared = m.adminSchema?.[table];
      if (!declared) {
        ctx.addIssue({
          code: "custom",
          path: ["visitorProjection", table],
          message: `visitorProjection names table "${table}", which is not in adminSchema`,
        });
        continue;
      }
      for (const c of columns) {
        if (c !== "id" && !(c in declared)) {
          ctx.addIssue({
            code: "custom",
            path: ["visitorProjection", table],
            message: `visitorProjection names column "${c}", which adminSchema.${table} does not declare`,
          });
        }
      }
    }
  });

export type PluginManifest = z.infer<typeof pluginManifest>;

// ---------------------------------------------------------------------------
// Capability handles — the runtime injects these into the plugin's ctx.
// Tier 2 receives the base PluginContext only; Tier 1 receives PluginContextTier1.
// ---------------------------------------------------------------------------

/**
 * Locked query handle — both tiers. Limited to ops over the plugin's
 * declared cms_public.<slug>.<table> schema. The host enforces that
 * `table` is declared in the plugin's manifest before dispatching.
 *
 * Filter shape (P12):
 *   `{column: value}` AND-combined → parameterised WHERE.
 *   Reserved keys: `since` (timestamptz cutoff on `created_at`),
 *   `limit` (int, default 100, max 1000), `orderBy` (column name,
 *   must be in the declared schema, or `"id"`), `orderDir` ("asc" |
 *   "desc"), `anyOf` (column → list of values, a parameterised IN),
 *   `afterId` (keyset cursor over `id`, see below).
 *   No raw SQL crosses the boundary — all values are parameterised.
 *
 * Indexes (#1292): a read that filters, orders or takes `since`/`before`
 * is refused unless one of the columns it uses leads an index — declared
 * in the manifest's `indexes` (see `PluginDefinition.indexes`), or
 * automatic (`id`; `ref:` columns in private storage). `since`/`before`
 * use `created_at`, so a table paged by time declares
 * `[["created_at"]]` (or `[filter column, "created_at"]`). A read with
 * only a `limit` needs no index.
 *
 * Reading a whole table past one read's 1000 rows (#1213): page by id.
 *
 * @example
 * ```ts
 * const all = [];
 * let afterId: string | undefined;
 * for (;;) {
 *   const page = await ctx.adminQuery.list("page_variants", {
 *     orderBy: "id", orderDir: "asc", limit: 1000, ...(afterId ? { afterId } : {}),
 *   });
 *   all.push(...page);
 *   if (page.length < 1000) break;
 *   afterId = String(page[page.length - 1]?.id);
 * }
 * ```
 */
export interface PluginQueryFilter {
  /** Rows created strictly after this ISO timestamp. */
  readonly since?: string;
  /** Rows created strictly before this ISO timestamp — the cursor for
   *  paging a newest-first list (`orderBy: "created_at", orderDir: "desc"`). */
  readonly before?: string;
  readonly limit?: number;
  readonly orderBy?: string;
  readonly orderDir?: "asc" | "desc";
  /**
   * #1213 — rows whose column holds one of the listed values, per column
   * (AND-combined with every other filter). 1–1000 non-null scalar values
   * per column; jsonb columns are refused. One read instead of one read
   * per value. `id` may be listed too (#1269): the rows a change of the
   * plugin's own tables names (`PluginChange.rowId`).
   */
  readonly anyOf?: Readonly<Record<string, ReadonlyArray<string | number | boolean>>>;
  /**
   * #1213 — keyset cursor: only rows whose `id` sorts after this one.
   * Requires `orderBy: "id"` with `orderDir: "asc"`; pass the last id of
   * the previous page to read the next one. Unlike an offset it stays
   * exact while rows are inserted or deleted between the reads.
   */
  readonly afterId?: string;
  readonly [column: string]: unknown;
}

export interface PluginQuery {
  insert<TableName extends string>(
    table: TableName,
    data: Record<string, unknown>,
  ): Promise<{ id: string }>;
  list<TableName extends string, T = Record<string, unknown>>(
    table: TableName,
    filter?: PluginQueryFilter,
  ): Promise<T[]>;
  update<TableName extends string>(
    table: TableName,
    id: string,
    patch: Record<string, unknown>,
  ): Promise<void>;
  /**
   * One patch on many rows (#1391): every listed row gets the same
   * columns, in one call and one statement. Every row or none: a missing
   * or deleted id refuses the whole call and names the ids. Up to 1000
   * ids per call (split a longer list); an empty list does nothing.
   * Prefer it to a loop of `update` whenever a pass sets the same value
   * on several rows: 10,000 single updates cost minutes of database time,
   * the same rows in ten calls seconds.
   *
   * On `ctx.adminQuery` (private rows) the call is one change: one
   * snapshot for all rows, one undo step, and from a chat it lands on the
   * chat's branch like `update`. On `ctx.query` (public, visitor data) it
   * writes the live rows directly, with no snapshot or undo, like `update`
   * there.
   *
   * @example
   * ```ts
   * await ctx.adminQuery.updateMany("page_variants", staleIds, {
   *   translation_status: "needs_update",
   * });
   * ```
   */
  updateMany<TableName extends string>(
    table: TableName,
    ids: readonly string[],
    patch: Record<string, unknown>,
  ): Promise<void>;
  delete<TableName extends string>(table: TableName, id: string): Promise<void>;
  /**
   * Atomically update one row only while every expected value still
   * matches. Returns false for a stale, missing or inaccessible row.
   * `null` matches `null`; JSON values compare by JSON equality. Both
   * `expected` and `patch` take 1–64 declared columns; `id` cannot be
   * patched. Write a fresh revision token on every successful swap so a
   * value that returns to an earlier state cannot revive a stale write
   * (ABA). From a chat the swap runs against the chat's view of the row,
   * like every other private-storage write.
   */
  compareAndSwap<TableName extends string>(
    table: TableName,
    id: string,
    expected: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Promise<boolean>;
}

/**
 * #389 — typed access to the plugin's OWN cms_admin schema
 * (`plugin_<slug>`), masked by the `cms_admin_schema` capability.
 * Identical surface to `PluginQuery`; the host routes it through the
 * admin pool with the plugin's actor + plugin id session vars so the
 * per-plugin RLS policy scopes every row. Direct writes to core tables
 * stay impossible — this handle only reaches tables the plugin declared
 * in `adminSchema` (FKs to core tables are declared as `ref:` columns,
 * enforced by Postgres, never written through this handle).
 */
export interface PluginAdminQuery extends PluginQuery {
  /**
   * #1659 — write THE row of `table` whose `key` columns hold these
   * values: insert it when the key has none, else update it with
   * `values`. Use it for every row that exists once per key (a translation
   * per language and address, a setting per name). A `list` followed by an
   * `insert` cannot promise that: two writers each find no row and each
   * insert one, and a chat's row is invisible to the main line and to
   * other branches until it is staged.
   *
   * Every write of a key through `upsert` keeps it at one row, on main and
   * on every chat branch:
   * - writes of one key run one after the other, so the later one finds
   *   the earlier one's row;
   * - in the shared draft the key's row is one row for every chat; a write
   *   over another chat's change this chat has not seen is a conflict, as
   *   for `update` — the error names `get_plugin_draft_rows`, and the write
   *   repeated after that read goes through (the later write wins);
   * - a row a branch creates is invisible to the main line and to other
   *   branches until its Stage, so two lines can each hold a row of the
   *   key; the Stage lands the branch's row on the key's main row (the
   *   branch's state wins, as at every merge) and drops its own;
   * - rows that already share the key in the caller's view (written by
   *   `insert`) are folded: one of them is updated, the others are
   *   deleted. With `ifExists: "keep"` nothing changes once the caller
   *   sees a row.
   *
   * `key`: 1–4 declared columns, each value of its column's type (a
   * string for string, text and enum columns, an integer for int, a
   * boolean for bool, a uuid string for uuid and ref: columns; a timestamp
   * or jsonb column cannot be part of a key), one of which leads a
   * declared index (the read rule of `list`, docs/plugin-indexes.md).
   * `values`: other declared columns, written on insert and on update;
   * columns in neither get their default on insert. `id` is in neither:
   * the key names the row. A plugin that writes a key with `upsert`
   * writes it with `upsert` only, and a table has one key (the latest
   * upsert's counts at the Stage).
   *
   * @returns the key's row and whether it was created.
   *
   * @example
   * ```ts
   * await ctx.adminQuery.upsert(
   *   "translations",
   *   { locale_code: "de", address: "list/…/item/…/label" },
   *   { value: "Preise", status: "translated" },
   * );
   * ```
   */
  upsert<TableName extends string>(
    table: TableName,
    key: Record<string, string | number | boolean>,
    values: Record<string, unknown>,
    options?: PluginUpsertOptions,
  ): Promise<PluginUpsertResult>;
  /**
   * #1843 — every row of `table` that matches `filter`, read by the host in
   * pages inside one call: no paging loop in plugin code. At most
   * {@link BULK_READ_MAX_ROWS} rows; past that the call fails and names
   * the next step (read by keys, or narrow the filter). A filter column
   * needs an index that leads with it, as for `list`.
   *
   * @example
   * ```ts
   * const glossary = await ctx.adminQuery.readAll("glossary");
   * const approved = await ctx.adminQuery.readAll("terms", { status: "approved" });
   * ```
   */
  readAll<TableName extends string, T = Record<string, unknown>>(
    table: TableName,
    filter?: PluginBulkFilter,
  ): Promise<T[]>;
  /**
   * #1843 — every row whose `column` holds one of `values` (up to
   * {@link BULK_KEYS_MAX}), in one call. The column needs an index that
   * leads with it.
   *
   * @example
   * ```ts
   * const rows = await ctx.adminQuery.readByKeys("page_index", "page_id", pageIds);
   * ```
   */
  readByKeys<TableName extends string, T = Record<string, unknown>>(
    table: TableName,
    column: string,
    values: readonly (string | number | boolean)[],
  ): Promise<T[]>;
  /**
   * #1843 — the distinct values of `column` among the rows that match
   * `filter` (up to {@link BULK_READ_MAX_ROWS} values), in one call: the
   * categories in use, without reading every row.
   */
  distinct<TableName extends string>(
    table: TableName,
    column: string,
    filter?: PluginBulkFilter,
  ): Promise<Array<string | number | boolean | null>>;
  /**
   * #1843 — insert up to {@link BULK_WRITE_MAX} rows in one call. On main
   * it is one statement and one change (one snapshot header, one undo
   * step); from a chat each row lands on the chat's branch as `insert`
   * does. Returns the new ids in the order of `rows`.
   */
  insertMany<TableName extends string>(
    table: TableName,
    rows: readonly Record<string, unknown>[],
  ): Promise<{ ids: string[] }>;
  /**
   * #1843 — {@link upsert} for up to {@link BULK_WRITE_MAX} keys of one
   * table in one call. Every entry names the same key columns. On main the
   * keys are read, updated and inserted in a few statements however many
   * there are; from a chat each key is upserted as `upsert` does. Returns
   * the key rows in the order of `rows` (a key named twice: its last
   * values win).
   */
  upsertMany<TableName extends string>(
    table: TableName,
    rows: readonly {
      readonly key: Record<string, string | number | boolean>;
      readonly values: Record<string, unknown>;
    }[],
    options?: PluginUpsertOptions,
  ): Promise<PluginUpsertResult[]>;
  /**
   * #1843 — delete up to {@link BULK_WRITE_MAX} rows by id in one call:
   * every row or none (a missing id refuses the call and names it). On
   * main one statement and one change; from a chat each row as `delete`.
   */
  deleteMany<TableName extends string>(table: TableName, ids: readonly string[]): Promise<void>;
}

/** #1843 — most rows (or distinct values) one bulk read returns. */
export const BULK_READ_MAX_ROWS = 100_000;
/** #1843 — most values one `readByKeys` takes. */
export const BULK_KEYS_MAX = 10_000;
/** #1843 — most rows one bulk write takes. */
export const BULK_WRITE_MAX = 1000;

/**
 * #1843 — the filter of a bulk read: equality on declared columns (`null`
 * matches NULL), `anyOf` per column, and `since` / `before` on
 * `created_at`. No limit, order or cursor: the host pages.
 */
export interface PluginBulkFilter {
  readonly since?: string;
  readonly before?: string;
  readonly anyOf?: Readonly<Record<string, ReadonlyArray<string | number | boolean>>>;
  readonly [column: string]: unknown;
}

/** #1659 — how {@link PluginAdminQuery.upsert} treats a key that has a row. */
export interface PluginUpsertOptions {
  /**
   * `"update"` (the default) writes `values` over the key's row. `"keep"`
   * leaves an existing row as it is and only creates the row when the key
   * has none: a placeholder that must never replace a stored value.
   */
  readonly ifExists?: "update" | "keep";
}

/** The key's row after {@link PluginAdminQuery.upsert}. */
export interface PluginUpsertResult {
  readonly id: string;
  /** True when the caller saw no row for the key, so the call wrote one. */
  readonly created: boolean;
}

// ---------------------------------------------------------------------------
// #390 — URL composition point.
// ---------------------------------------------------------------------------

/**
 * The page as the URL resolver sees it. `annotations` is the plugin's
 * own per-page data (e.g. `{ locale: "de", isDefaultLocale: false }`),
 * collected BEFORE resolution via the plugin's `urlAnnotations`
 * operation — encode/decode themselves are pure and perform no I/O.
 */
export interface UrlComposePage {
  readonly pageId: string;
  /** The page's OWN slug — one path segment. */
  readonly slug: string;
  /**
   * Slugs of the page's ancestors, root first (`["seo-monitoring"]` for
   * `/seo-monitoring/alerts`); empty for a top-level page. Core places
   * them between the path prefix and the page's own (slug-formatted)
   * slug; a `full-path` contribution composes them itself. Not available
   * to the `host` slot (always empty there): a host is chosen per page
   * from its annotations, never from its position in the tree — the
   * host is resolved at render time where only the materialized path
   * exists.
   */
  readonly ancestorSlugs: ReadonlyArray<string>;
  /** True when this page is the designated site root (site_defaults). */
  readonly isHomePage: boolean;
  readonly annotations: Readonly<Record<string, unknown>>;
}

/** Decode result for prefix/host/full-path: the annotations the path
 *  implies (e.g. `{ locale: "de" }`), consumed by page lookup. */
export interface UrlDecodeMatch {
  readonly annotations: Readonly<Record<string, unknown>>;
}

/**
 * Definition-side contribution: pure encode + decode per slot. Decode
 * is MANDATORY — preview-by-path, link integrity, and the URL-diff
 * engine all need inversion; a contribution that cannot invert its own
 * encoding is rejected at registration.
 */
export type UrlContributionDef =
  | {
      readonly slot: "host";
      /** Host for this page (e.g. "de.example.com") or null for the site default. */
      readonly encode: (page: UrlComposePage) => string | null;
      /** Inverse: what does an inbound host imply? null = not one of ours (default host). */
      readonly decode: (host: string) => UrlDecodeMatch | null;
    }
  | {
      readonly slot: "path-prefix";
      /** Leading path segments for this page ([] = none / default variant). */
      readonly encode: (page: UrlComposePage) => ReadonlyArray<string>;
      /** Inverse: given the path's leading segments, how many belong to
       *  this contribution and what do they imply? null = no prefix
       *  (default). MUST be unambiguous; throw on ambiguity. */
      readonly decode: (
        segments: ReadonlyArray<string>,
      ) => (UrlDecodeMatch & { readonly consumed: number }) | null;
    }
  | {
      readonly slot: "slug-format";
      /** Transform the stored slug into its URL form — ONE path segment
       *  (no "/"): nesting comes from the parent-page chain. */
      readonly encode: (page: UrlComposePage) => string;
      /** Inverse: URL slug segment back to the stored slug. */
      readonly decode: (urlSlug: string) => string;
    }
  | {
      readonly slot: "full-path";
      /** The complete path (leading slash) — owns the whole grammar. */
      readonly encode: (page: UrlComposePage) => string;
      /** Inverse: path back to {slug, ancestorSlugs?, annotations}; null =
       *  unknown path. `ancestorSlugs` (root first) names the parent chain
       *  the path implies; omit it when the grammar has no nesting. */
      readonly decode: (path: string) =>
        | (UrlDecodeMatch & {
            readonly slug: string;
            readonly ancestorSlugs?: ReadonlyArray<string>;
          })
        | null;
    };

/** Public-facing API client (cms_public role; rate-limited at the gateway). */
export interface PluginApi {
  list<T = unknown>(args: object): Promise<T[]>;
  get<T = unknown>(args: object): Promise<T | null>;
}

/** Site theme tokens. Read-only. Same both tiers. */
export interface PluginTheme {
  readonly tokens: Readonly<Record<string, string>>;
}

/**
 * Visitor-side identity. Both tiers. Set by the gateway from its HttpOnly
 * `__session` cookie ({@link VISITOR_ID_COOKIE}) + (when authenticated by
 * the auth plugin) the resolved public_user_id. Operations dispatched
 * outside the gateway (e.g. internal Tier-1 calls) get a system visitor id.
 */
export interface PluginVisitor {
  /** Opaque identifier, stable across requests from one browser for 30
   *  days from when the gateway first set it.
   *
   *  NULL unless some active plugin declares the `visitor_id` consent
   *  purpose (`PluginDefinition.consentPurposes`) AND the visitor granted
   *  the category it sits under — no decision yet, "reject all", no
   *  consent provider on the site or no declaring plugin all mean null
   *  (#677). The decision reaches the gateway in the
   *  {@link VISITOR_CONSENT_HEADER} the component kit sends, so a component
   *  that calls the gateway with its own `fetch` instead of `postPluginJson`
   *  always sees null. Many visitors will arrive without one. An operation must work without it:
   *  store null, and skip whatever only makes sense for a recognised
   *  visitor (e.g. updating their earlier vote instead of adding one).
   *  Never substitute a value of your own — that would recreate the
   *  identifier the visitor declined. */
  readonly id: string | null;
  /** Authenticated visitor's public_user_id, or null if anonymous. */
  readonly publicUserId: string | null;
  /** Bcrypt-hashed IP for analytics + rate-limiting without storing PII. */
  readonly ipHash: string;
  /** P12 review-pass #2 — opaque session token, set on signup/login by
   *  the auth plugin via `setSession()` and surfaced back to the
   *  gateway through the response envelope. NULL when the visitor is
   *  anonymous. Plugins read this for "is this visitor logged in?"
   *  decisions; the auth plugin is the only legitimate writer.
   *  Reading is safe — even Tier 2 plugins may need to know "is the
   *  visitor authenticated?" — but writing is restricted by the
   *  gateway: only the response envelope from the auth plugin's
   *  signup/login/logout ops triggers a Set-Cookie. */
  readonly sessionToken: string | null;
  /** Auth plugin uses this to mark the response so the gateway sets
   *  the HttpOnly cookie. Returns immediately; the actual `Set-Cookie`
   *  lands in the gateway's response. Other plugins MUST NOT call it
   *  — operations dispatched outside the gateway no-op silently. */
  setSession?(args: { sessionToken: string; expiresAt: string } | null): void;
}

/**
 * Proof-of-work / CAPTCHA validation. Both tiers. Plugins call this on
 * visitor-write ops (comment submit, form submit, signup). The API gateway
 * verifies the visitor's proof (`_caelo_captcha` in the request body)
 * before dispatch; this resolves true when that proof was verified for
 * this request or the Owner turned the captcha off, and false otherwise.
 * The `token` argument is ignored — no value a plugin passes can stand in
 * for a verified proof. Calls that did not come from a visitor resolve
 * true (there is no visitor to challenge).
 *
 * Since #1332 the host refuses a visitor call of an operation whose
 * declared `captcha` is `"required"` (the default) before the handler runs,
 * so an operation needs this only to re-check what dispatch already did.
 */
export interface PluginCaptcha {
  requireProof(token: string | null): Promise<boolean>;
}

/**
 * Outbound email, for a plugin granted `email`. Configurable transport
 * (SMTP or Resend, or none); the host's /settings/email page
 * configures which transport is live.
 *
 * #1729 — a mail goes out only from a call someone decided on: a worker or
 * system call, the Owner panel, an approved tool call, or a visitor's own
 * request. `queue` and `send` throw on a render, a content-feed call, a
 * batch job and a chat call. A runtime-installed plugin's handle has `queue`
 * and `unsubscribeLink` only: in its sandbox `ctx.email.send` is undefined.
 */
export interface PluginEmail {
  /**
   * Send a mail now. Admin side only (a campaign the Owner approved, sent
   * by a worker); a visitor call has no transport and throws: it queues.
   * Not available to runtime-installed plugins yet (#1735, a capped send
   * for every plugin): they queue their `mailTemplates`.
   */
  send(args: {
    to: string;
    subject: string;
    html: string;
    replyTo?: string;
    /**
     * #1432 — this recipient's `unsubscribeLink`. The host sends it as the
     * mail's `List-Unsubscribe` and `List-Unsubscribe-Post` headers
     * (RFC 8058); the footer link in `html` stays the plugin's.
     */
    unsubscribeUrl?: string;
  }): Promise<{ messageId: string }>;
  /**
   * #1432 — the absolute unsubscribe link of one recipient of a mail sent
   * with `send`: the live site's host, the gateway's mail-link page and a
   * token the host signs for this plugin, its `mailUnsubscribe` operation
   * and `recipientId` (a UUID the operation can find the recipient by,
   * returned by `mailUnsubscribeRecipient`). The token does not expire.
   * Admin side only. Throws when the site has no base URL, so ask for the
   * links before claiming a batch: a mail without one must not go out.
   */
  unsubscribeLink(args: { recipientId: string }): Promise<string>;
  /**
   * #1337 — queue one of the plugin's `mailTemplates` for `to`, with an
   * optional token for its link. Works on both sides: the row lands in the
   * outbox of the public database the call runs against, and the admin
   * delivers it on its next scheduler tick, within its per-recipient and
   * site-wide caps. Resolves once the row is stored, not when the mail is
   * sent; the caller learns nothing about delivery (so a visitor learns
   * nothing about an address either).
   */
  queue(args: { template: string; to: string; token?: string }): Promise<void>;
}

/**
 * What the site's running plugins ask visitors to consent to — the
 * `consentPurposes` of every ACTIVE (loaded) plugin, each tagged with the
 * slug of the plugin that declared it. Granted by `consent_provider`: the
 * plugin holding it decides how the site asks for consent, so it needs to
 * know everything that has to be asked about. Read-only manifest data; a
 * caller cannot add to, filter or rewrite it.
 */
export interface PluginConsentPurposes {
  list(): Promise<ReadonlyArray<DeclaredConsentPurpose>>;
}

/** Tier 1 only — typed Query API call into cms_admin. The host gates
 *  ops by the plugin's actor scope; calls outside the plugin's
 *  requestedCapabilities throw at dispatch. */
export interface PluginCms {
  call<Input, Output>(opName: string, input: Input): Promise<Output>;
}

/**
 * What a `ctx.ai.complete` call is for. The host maps a purpose to the
 * model the Owner chose for it at /settings/ai (e.g. a cheaper translation
 * model); with no choice stored, or no purpose given, the call runs on the
 * chat model. Plugins never name a model or hold a key.
 */
export type PluginAiPurpose = "translation";

/** Tier 1 only — single-shot generation (text or structured) against the configured provider. */
export interface PluginAi {
  complete(opts: {
    system: string;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
    maxTokens?: number;
    temperature?: number;
    /** Declared use of the call; selects the Owner's per-purpose model. */
    purpose?: PluginAiPurpose;
  }): Promise<{ text: string; inputTokens: number; outputTokens: number }>;
  /**
   * Structured output: the model answers with ONE object constrained to
   * `jsonSchema` (the AI SDK's `generateObject`, CLAUDE.md §12) instead of
   * prose a plugin parses. Use it whenever the plugin needs JSON back —
   * the schema, not a prompt paragraph, is then the contract, so a field
   * the plugin must not receive is simply absent from it.
   *
   * `object` is `undefined` when the model produced nothing that parses
   * to the schema (repairable: re-prompt or fail loudly); provider/API
   * errors throw. Re-validate `object` with Zod at the boundary — the
   * provider may relax keywords (e.g. string lengths) it cannot enforce.
   *
   * @example
   * const r = await ctx.ai.generateObject({
   *   system: "Classify the comment.",
   *   messages: [{ role: "user", content: text }],
   *   jsonSchema: {
   *     type: "object",
   *     additionalProperties: false,
   *     required: ["verdict"],
   *     properties: { verdict: { type: "string", enum: ["ok", "spam"] } },
   *   },
   * });
   */
  generateObject(opts: {
    system: string;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
    /** JSON Schema (draft-07 object) the answer must satisfy. */
    jsonSchema: Record<string, unknown>;
    maxTokens?: number;
    temperature?: number;
    /** Declared use of the call; selects the Owner's per-purpose model. */
    purpose?: PluginAiPurpose;
  }): Promise<{ object: unknown | undefined; inputTokens: number; outputTokens: number }>;
}

/** Where a plugin call came from (CMS_REQUIREMENTS §14.7). */
export type PluginInvocationOrigin =
  | "chat"
  | "owner-panel"
  /** An action the Owner approved in the chat (§11.A gate): it applies
   *  on main, as the approving Owner, never on the chat's branch. */
  | "approved"
  | "worker"
  | "render"
  | "visitor"
  | "system"
  /** #1843 — core calls the plugin's content-feed handler (at a Stage or
   *  in a full pass): it may write its collections and private storage
   *  (main), never a public table, which visitors would see before Publish
   *  live, and it reads no core content itself. */
  | "feed"
  /** #1646 — a batch operation in a job container; the same write rules as `feed`. */
  | "batch";

/**
 * Who a plugin call acts for and on which chat branch. Every dispatch
 * site supplies it; the host uses it to decide whether an authoring
 * write lands on a chat branch or on main (CMS_REQUIREMENTS §14.7).
 */
export interface PluginInvocation {
  readonly origin: PluginInvocationOrigin;
  /** The acting actor: the AI actor in a chat, the Owner in the panel,
   *  the system actor for workers/render, the visitor id for visitors —
   *  or `"anonymous-visitor"` for a visitor who has not consented to
   *  being recognised (#677). */
  readonly actorId: string;
  /** The human a chat belongs to. */
  readonly operatorActorId?: string;
  /** Set for origin `chat`: the chat's branch. */
  readonly chatBranchId?: string;
  readonly chatTaskId?: string;
  /**
   * Issue #741 — true when the caller is an external agent on the
   * Power-MCP that does the AI work itself, on its own subscription. The
   * install's AI is then unavailable to this call: `ctx.ai.complete` and
   * `ctx.images.generate`/`edit` throw an `AiDelegated:` error. An
   * operation that would call `ctx.ai` returns an {@link AiWorkItem}
   * instead, naming the tool that takes the agent's answer.
   */
  readonly aiDelegated?: boolean;
  /**
   * #1213 — set for origin `render` when the caller renders ONE pass (an
   * editor preview): the same id on every plugin call of that pass, a new
   * one for the next. A plugin may reuse what it read for one call of the
   * pass in the next call of the same pass (the preview asks for hreflang,
   * the language switcher and the URL annotations of the same page) —
   * never across passes, because nothing tells it when its data changed
   * in between. Absent outside a render pass.
   */
  readonly renderId?: string;
  /**
   * #1843 — set for origin `render` on every plugin call of ONE build (a
   * Stage, a production build): the same id on all of them, a new one for
   * the next build. A plugin may reuse what it read for one call of the
   * build in the others, across its render points and page batches: the
   * locale registry once per build, a page's rows once for every point
   * that asks about it. It is not a `renderId`: a build's call keeps the
   * build's time budget, an editor preview's the preview's.
   */
  readonly buildPassId?: string;
  /**
   * #650 — set for origin `render` by a static build: the public origin
   * the build renders for (`https://staging.<domain>` on a Stage with its
   * own staging host, else the site base URL). Core operations the plugin
   * calls during the render build page URLs on this origin, so hreflang,
   * sitemap alternates and switcher links match the build's canonical.
   * Set by the host only; a plugin reads it, never chooses it.
   */
  readonly siteBaseUrl?: string;
  /**
   * Set for origin `render` by a build: which imported rows the render may
   * show (docs/data-imports.md). `build`: what that run's build carries (a
   * Stage, an Owner's production build), bound to the run so a later
   * Stage's imports never reach an earlier build; `live`: what the live
   * release shows (a plugin-data build). Core operations the plugin calls
   * read it from the call; a plugin never chooses it.
   */
  readonly importView?: RenderImportView;
  /**
   * #1647 / #1648 — set for origin `feed` when a Stage's build delivers
   * the call: the Stage's deploy run whose output the call reads.
   * Collection writes of the call belong to that run's index. A full pass
   * has none: its writes go to the next Stage's index, as a batch's do (a
   * `stage` batch finds its Stage in `PluginBatchArgs.stageRunId`).
   */
  readonly stageRunId?: string;
  /** #1646 — set for origin `batch`: the run the call belongs to. */
  readonly batchRunId?: string;
}

/** Prefix of the error the host throws when a plugin calls `ctx.ai` or
 *  generates an image on an {@link PluginInvocation.aiDelegated} call. */
export const AI_DELEGATED_ERROR_PREFIX = "AiDelegated:";

/**
 * Issue #741 — the AI part of an operation, handed to the calling agent
 * instead of run on the install's AI. The agent answers `instructions`
 * with its own model and calls `apply.tool` with `apply.args` plus its
 * answer under `apply.resultArg`. The instructions are the exact prompt
 * the operation would have sent, so the answer meets the same contract,
 * and `apply.tool` validates it the same way the install-side path does.
 */
export interface AiWorkItem {
  readonly kind: "ai_work_item";
  /** One line: what this item asks for, e.g. "Translate /pricing into German". */
  readonly task: string;
  readonly instructions: { readonly system: string; readonly user: string };
  /** `json`: the answer is the bare JSON the instructions describe. */
  readonly responseFormat: "json" | "text";
  /**
   * Where the answer goes. Absent when the answer is for the agent and its
   * operator only (a summary): nothing in Caelo changes.
   */
  readonly apply?: {
    readonly tool: string;
    readonly args: Readonly<Record<string, unknown>>;
    /**
     * Where in the arguments of `apply.tool` the agent's answer goes: a
     * top-level name (`verdict`) or, for a bulk tool, a path into
     * `apply.args` (`items[0].result`). `apply.args` with the answer set
     * there is a complete call; several items of one bulk tool batch by
     * concatenating their `items` arrays.
     */
    readonly resultArg: string;
  };
}

/** Whether the AI part of this call belongs to the calling agent (#741). */
export function isAiDelegated(ctx: { readonly invocation: PluginInvocation }): boolean {
  return ctx.invocation.aiDelegated === true;
}

/** What every plugin receives. Granted handles extend it (PluginContextTier1). */
export interface PluginContext {
  readonly query: PluginQuery;
  readonly api: PluginApi;
  readonly theme: PluginTheme;
  readonly visitor: PluginVisitor;
  readonly captcha: PluginCaptcha;
  /** Who this call acts for, and on which branch. */
  readonly invocation: PluginInvocation;
  /**
   * #1645 — the plugin's configuration as this call sees it: a chat's
   * branch values in a chat, the staged values at a Stage and in jobs.
   * Present when the plugin declares `config` or `entityConfig`; absent in
   * the gateway.
   */
  readonly config?: PluginConfigReader;
  /** #1648 — write handles of the plugin's collections; present in admin and batch calls of a plugin with the grant. */
  readonly collections?: PluginCollections;
  /**
   * #1655 — the declared tools of the plugin's `ai-chat` operations, run as
   * the gateway runs them (Stage audit, previews). Present on the admin side
   * for a plugin with the `visitor_ai` grant that declares a conversation.
   */
  readonly chatTools?: PluginChatTools;
  /**
   * #1729 — the plugin's own change consumer. Present on the admin side
   * for a plugin with the `change_journal` grant that declares a
   * `changeConsumer`; it needs no `cms_admin` grant.
   */
  readonly changes?: PluginChanges;
  /**
   * #1843 — the plugin's own place in the content feed (ask for a full
   * pass). Present on the admin side for a plugin with the `page_output`
   * grant that declares `contentFeed`, outside renders and feed calls.
   */
  readonly feed?: PluginFeed;
  /**
   * The rows of the plugin's import kinds that keep their rows in core (no
   * `apply`), as this call's environment shows them (docs/data-imports.md).
   * Present on the admin side for a plugin that declares such a kind.
   */
  readonly imports?: PluginImports;
}

/** #1729 — what a plugin may ask about its own change consumer (`ctx.changes`). */
export interface PluginChanges {
  /**
   * Whether the consumer's cursor is continuous — its declared change
   * consumer's, or else its draft feed's (#1843, a draft subscription's full
   * pass is that consumer's rebuild): it exists, no rebuild is
   * pending, and the journal's retention has not passed it. Only then has
   * every change since the plugin's derived state was last correct been
   * (or is about to be) delivered, so only then may a plugin adopt the
   * current content as its baseline instead of waiting for its rebuild.
   */
  cursorState(): Promise<{ readonly continuous: boolean }>;
}

/** Reads a plugin's configuration (#1645). Missing stored configuration is an error, never a silent default. */
export interface PluginConfigReader {
  /** The whole configuration value. */
  get(): Promise<Readonly<Record<string, unknown>>>;
  /** One entity's fields, unset ones as their declared defaults. */
  entity(kind: ConfigEntityKind, id: string): Promise<Readonly<Record<string, unknown>>>;
  /** Many entities' fields at once; every id gets an entry. */
  entities(
    kind: ConfigEntityKind,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, Readonly<Record<string, unknown>>>>;
  /** The ids of every entity of a kind that has at least one stored field. */
  configured(kind: ConfigEntityKind): Promise<readonly string[]>;
}

/** Private immutable files, scoped to this installation and an authenticated author.
 * Fixed-size base64 chunks keep binary data below the isolated RPC message limit.
 * A ready file cannot be overwritten. Its SHA-256 is its immutable revision.
 */
export interface PluginPrivateFile {
  readonly id: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly status: "pending" | "ready" | "deleted";
}
export interface PluginPrivateFiles {
  /** Idempotent for the exact same id and metadata; conflicting reuse is rejected. */
  begin(input: Omit<PluginPrivateFile, "status">): Promise<PluginPrivateFile>;
  /** Offset is a multiple of 262144; only the final chunk may be shorter. */
  writeChunk(input: { id: string; offset: number; base64: string }): Promise<void>;
  /** Requires all bytes and verifies SHA-256 before marking the file ready. */
  commit(input: { id: string }): Promise<PluginPrivateFile>;
  stat(input: { id: string }): Promise<PluginPrivateFile>;
  /** Permanently remove bytes. The identity is retired and cannot be reused. */
  remove(input: { id: string; sha256: string }): Promise<void>;
  /** Only ready files; returns one stored chunk, never a provider URL. */
  readChunk(input: { id: string; offset: number }): Promise<{ base64: string }>;
}

/** #530 — a site media-library image, as a plugin granted `site_media_read` sees it. */
export interface PluginSiteMediaAsset {
  readonly id: string;
  readonly slug: string;
  readonly mime: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly alt: string;
  /** `reference` images guide generation and are never published. */
  readonly visibility: "library" | "reference";
  /** Set when the image was made from another (an edit). */
  readonly derivedFromId: string | null;
}
/**
 * #530 — read access to the site's media library (`site_media_read`).
 * Every call rechecks that the human the plugin acts for may author
 * content; the grant is checked for the running artifact on each call.
 */
export interface PluginSiteMedia {
  /** Search by alt text or filename; images only. */
  find(input: {
    query?: string;
    visibility?: "library" | "reference" | "all";
    limit?: number;
  }): Promise<PluginSiteMediaAsset[]>;
  /** Metadata for specific assets (id or slug); unknown ids are omitted. */
  inspect(input: { ids: readonly string[] }): Promise<PluginSiteMediaAsset[]>;
  /** One 262144-byte chunk of the original, verified against `sha256`. */
  readChunk(input: { id: string; sha256: string; offset: number }): Promise<{ base64: string }>;
}

/** Private image generation. Request IDs are immutable, installation-scoped and
 * never automatically replay a paid call after an uncertain outcome. */
export interface PluginImageResult {
  readonly requestId: string;
  readonly status: "running" | "ready" | "uncertain";
  readonly file?: PluginPrivateFile;
  readonly width?: number;
  readonly height?: number;
  readonly model: string;
  /** Conservative estimate, not a provider invoice. Uncertain calls retain the reservation. */
  readonly costMicrocents: number;
  /** #532 — how the image was requested; returned by `get`. */
  readonly provenance?: {
    readonly prompt: string | null;
    readonly references: readonly { readonly id: string; readonly sha256: string }[];
  };
}
/** Bounded local derivative; originals remain immutable and no AI call is made. */
export interface PluginImageTransform {
  source: { id: string; sha256: string };
  width: number;
  height: number;
  quality: number;
}
/** What the configured image model accepts (#529) — check before a paid call. */
export interface PluginImageCapabilities {
  readonly provider: string;
  readonly model: string;
  readonly operations: readonly ("generate" | "edit")[];
  readonly references: {
    readonly max: number;
    readonly maxBytesEach: number;
    readonly maxBytesTotal: number;
    readonly mediaTypes: readonly string[];
  };
  readonly mask: boolean;
  readonly sizes: readonly string[];
  readonly imageSizes: readonly string[];
}
/** An image a request reads: a private file (default) or site media (#530). */
export interface PluginImageSourceRef {
  readonly id: string;
  readonly sha256: string;
  readonly source?: "private-file" | "site-media";
}
export interface PluginImages {
  transform(
    input: PluginImageTransform,
  ): Promise<{ file: PluginPrivateFile; width: number; height: number }>;
  /** The configured model, its in-flight reservation and what it can do (#529). */
  describe(): Promise<{
    model: string;
    maxCostMicrocents: number;
    imageSizes: readonly string[];
    capabilities: PluginImageCapabilities;
  }>;
  get(input: { requestId: string }): Promise<PluginImageResult | null>;
  /** References are private files, or site media (`source: "site-media"`, #530). */
  generate(input: {
    requestId: string;
    prompt: string;
    imageSize: "1K" | "2K" | "4K";
    references: readonly PluginImageSourceRef[];
    maxCostMicrocents: number;
  }): Promise<PluginImageResult>;
  /**
   * #528 — change a private image (`source`) from a prompt into a NEW private
   * file; `mask` (a PNG) limits where, on models whose capabilities allow it.
   * Same ledger, budget and idempotency rules as `generate`.
   */
  edit(input: {
    requestId: string;
    source: PluginImageSourceRef;
    mask?: PluginImageSourceRef;
    prompt: string;
    imageSize: "1K" | "2K" | "4K";
    references: readonly PluginImageSourceRef[];
    maxCostMicrocents: number;
  }): Promise<PluginImageResult>;
  /**
   * #528 — change a private image (`source`) from a prompt into a NEW private
   * file; `mask` (a PNG) limits where, on models whose capabilities allow it.
   * Same ledger, budget and idempotency rules as `generate`.
   */
  edit(input: {
    requestId: string;
    source: { id: string; sha256: string };
    mask?: { id: string; sha256: string };
    prompt: string;
    imageSize: "1K" | "2K" | "4K";
    references: readonly { id: string; sha256: string }[];
    maxCostMicrocents: number;
  }): Promise<PluginImageResult>;
}

/** Extended SDK context (legacy name). The host attaches only authorized handles;
 * external plugins additionally require exact receipts and a supported broker. */
/** Read access to Caelo's immutable core font registry; author invocations only. */
export interface PluginFonts {
  find(input: {
    query?: string;
    limit?: number;
  }): Promise<{ fonts: FontMetadata[]; hasMore: boolean }>;
  inspect(input: FontRef): Promise<FontMetadata>;
  resolve(
    input: FontRef & {
      use: "web" | "document";
      text?: string;
      formats: ("ttf" | "otf" | "woff" | "woff2")[];
    },
  ): Promise<FontMetadata>;
  readChunk(
    input: FontRef & { offset: number; length: number },
  ): Promise<{ dataBase64: string; sizeBytes: number; eof: boolean }>;
}
export type { FontMetadata, FontRef, PageUrlStyle, RobotsRules } from "@caelo-cms/shared";

export interface PluginContextTier1 extends PluginContext {
  readonly fonts?: PluginFonts;
  /** #389 — attached when the manifest holds `cms_admin_schema`. */
  readonly adminQuery?: PluginAdminQuery;
  readonly privateFiles?: PluginPrivateFiles;
  readonly images?: PluginImages;
  /** #530 — attached when the manifest holds (and the Owner granted) `site_media_read`. */
  readonly siteMedia?: PluginSiteMedia;
  readonly cms?: PluginCms;
  readonly ai?: PluginAi;
  readonly email?: PluginEmail;
  /** Attached when the manifest holds (and the Owner granted) `consent_provider`. */
  readonly consentPurposes?: PluginConsentPurposes;
}

/** Tier 1 only — declarative prompt-context renderer. Each entry on
 *  `PluginDefinition.promptContext[]` is invoked by the chat-runner
 *  every turn; non-empty output is folded into the system-prompt
 *  volatile chunks. Failure of one renderer doesn't affect others. */
export interface PluginPromptContextSpec<C extends PluginContext = PluginContext> {
  /** Stable label per (plugin, renderer). Used for ordering + audit logs. */
  readonly label: string;
  readonly render: (ctx: C) => Promise<string> | string;
}

/** Frontend mount context — same shape both tiers. */
export interface PluginFrontendContext {
  readonly theme: PluginTheme;
  readonly api: PluginApi;
}

// ---------------------------------------------------------------------------
// Plugin definition — what `definePlugin(...)` returns.
// ---------------------------------------------------------------------------

export type PluginOperation<C extends PluginContext = PluginContext> = (
  ctx: C,
  args: unknown,
) => Promise<unknown>;

export interface PluginDefinition<C extends PluginContext = PluginContext> {
  readonly slug: string;
  readonly version: string;
  readonly tier: 1 | 2;
  readonly schema: PluginSchemaMap;
  /** #389 — see `pluginManifest.adminSchema`. */
  readonly adminSchema?: PluginSchemaMap;
  /**
   * #1387 — the `adminSchema` tables whose values the host may show the AI
   * when a chat re-reads a row another chat changed (`get_plugin_draft_rows`).
   * List a table only when every column is fine for the AI to read: a table
   * left out stays hidden, and the AI sees only who changed which row and
   * when. Part of the manifest, so the Owner reviews it at approval. Leave
   * out anything like recipient lists or tokens.
   *
   * @example
   * aiReadableTables: ["glossary", "style_guides"],
   */
  readonly aiReadableTables?: ReadonlyArray<string>;
  /**
   * #1292 — the indexes the plugin's reads need, per zone and table
   * (`indexes.schema` for `schema`, `indexes.adminSchema` for
   * `adminSchema`). `id`, `ref:` columns and the host's branch column are
   * indexed automatically; a `list()` that filters, orders or ranges by
   * columns none of which leads an index is refused. Emitted on every
   * load; an index a new version drops is dropped. See `./indexes.ts`.
   *
   * @example
   * ```ts
   * indexes: {
   *   adminSchema: { page_variants: [["group_id", "translation_status"]] },
   *   schema: { subscribers: [{ columns: ["email_hash"], unique: true }] },
   * }
   * ```
   */
  readonly indexes?: PluginIndexes;
  readonly operations: Readonly<Record<string, PluginOperation<C>>>;
  readonly component?: PluginComponent & {
    readonly mounted?: (host: HTMLElement, ctx: PluginFrontendContext) => Promise<void> | void;
  };
  /**
   * Build-time HTML for a `<div data-caelo-plugin>` placeholder.
   * `pageUrlStyle` is the serving target's page URL style; a plugin that
   * links to pages gets their URLs from core (`pages.resolve_public_urls`
   * with this style) instead of building them (#590).
   *
   * `lang` is the page's document language (`<html lang>`, BCP 47: the
   * site language, or the page's locale where a plugin such as
   * international-site assigns one). Format what the output shows for
   * the page's readers with it — dates through `Intl.DateTimeFormat(lang,
   * …)` — so crawlers read the same text visitors do (#1511). Interface
   * copy (labels, buttons) belongs in the module around the placeholder,
   * as `{{site_text.<key>}}`, not in this output: the output is plugin
   * data, re-rendered by plugin-data builds (#1155) that never touch the
   * page's modules.
   *
   * @example
   * ```ts
   * staticRender: async (ctx, { pageId, lang }) => {
   *   const day = new Intl.DateTimeFormat(lang, { dateStyle: "long", timeZone: "UTC" });
   *   const rows = await ctx.query.list<"entries", { text: string; at: string }>("entries", {
   *     page_id: pageId,
   *     limit: 50,
   *   });
   *   return rows
   *     .map((r) => `<p><time datetime="${r.at}">${day.format(new Date(r.at))}</time></p>`)
   *     .join("");
   * },
   * ```
   */
  readonly staticRender?: (
    ctx: C,
    args: { pageId: string; pageUrlStyle: PageUrlStyle; lang: string },
  ) => Promise<string> | string;
  /**
   * #1729 — the plugin's channel to the browser: JS and CSS files on every
   * page, reviewed with the artifact (decision Q4 B, one plugin model).
   *
   * `{ "runtime.js": "…", "runtime.css": "…" }`. The bytes are part of the
   * manifest, so the Owner approves them and the artifact's digest binds
   * them: a changed file is a new version and a new approval. `.js` files
   * are linked (deferred) before `</body>`, `.css` files go before
   * `</head>` (a stylesheet up to 2 KB is inlined as `<style>` so it does
   * not block first paint, #1124). Files run in plugin-slug order, so a
   * runtime that reads what another plugin's runtime sets on `window` (the
   * consent decision) starts at DOMContentLoaded. The host hashes each
   * file's content into its name so a CDN can cache it forever.
   *
   * Reviewed for every plugin (plugin-sandbox `client-assets.ts`): no
   * `eval`, `Function`, string timers, `import`, `document.write`, no URL
   * of another site except an origin the grant names
   * (`capabilityConstraints.client_assets.origins`), CSS without `@import`
   * or `url()` to another site. A file shows, hides and toggles markup the
   * page already has; it never builds content (CLAUDE.md §1A).
   *
   * A plugin whose `consentPurposes` name a category other than
   * `necessary` has its scripts started by the consent provider only once
   * the visitor granted every such category.
   */
  readonly clientFiles?: PluginClientFiles;
  /**
   * #1729 — the one part of the client side a build may change: an
   * operation in `operations` taking `{}` and returning `{ data }`, a JSON
   * object of at most 64 KB (BUILD_DATA_MAX_BYTES). Core embeds it in every
   * page as `<script type="application/json" data-caelo-plugin-data="<slug>">`
   * with `<` escaped, where the client files read it
   * (`JSON.parse(el.textContent)`); it never becomes code. Keys
   * `__proto__`, `constructor` and `prototype` are refused anywhere in it.
   *
   * The site's consent provider may add `csp` (`pluginCspSourcesSchema`):
   * what its tags reach, each tag an Owner approval of its own
   * (`add_tracking_tag`). Any other plugin names its origins in its grant.
   */
  readonly buildDataOperation?: string;
  /**
   * P13 audit fix #4 — optional cheap signature of the plugin's data
   * for this page. Folded into the static_bakes
   * cache key so the bake refreshes when plugin data changes even
   * though the page itself didn't change. Recommended shape:
   *   `${count}:${max(updated_at).toISOString()}` — one COUNT/MAX query.
   * Plugins that omit this miss the data-change cache bust (the bake
   * stays valid until plugin.version bumps or the page changes).
   *
   * Prefer `metaSignatureBatch` when shipping a plugin that runs on
   * sites with many pages — that variant lets the static-generator
   * fold N per-page lookups into one query.
   */
  readonly metaSignature?: (ctx: C, args: { pageId: string }) => Promise<string> | string;
  /**
   * P13 perf-pass — batch variant of `metaSignature`. Called once per
   * build with the full pageId list; returns a Map keyed by pageId.
   * The plugin-pass prefers this when present so a 1000-page site does
   * ONE SQL roundtrip instead of 1000.
   */
  readonly metaSignatureBatch?: (
    ctx: C,
    args: { pageIds: ReadonlyArray<string> },
  ) => Promise<ReadonlyMap<string, string>> | ReadonlyMap<string, string>;
  /** Grants this plugin asks for; each is approved by the Owner (§14.5). */
  readonly requestedCapabilities?: ReadonlyArray<PluginCapability>;
  /**
   * Slugs of plugins that must be active for this one to run. Activation
   * is refused until each is active (the error names the one to activate
   * first), and a required plugin cannot be disabled or uninstalled while
   * this one is active. A dependency is a promise about the running site,
   * not a grant: requiring a plugin gives no access to its data or tools.
   *
   * @example
   *   requiresPlugins: ["consent-manager"]
   */
  readonly requiresPlugins?: ReadonlyArray<string>;
  /**
   * What this plugin needs the visitor's consent for, and the cookies it
   * sets for it (see {@link pluginConsentPurpose}). The site's consent
   * provider lists the declarations of every active plugin
   * (`ctx.consentPurposes`), classifies each under its category and names
   * the cookies on the banner and in the privacy policy. Declaring the
   * `visitor_id` purpose is what makes the API gateway store a visitor id
   * in its `__session` cookie ({@link VISITOR_ID_COOKIE}) at all — and only
   * for visitors who granted its category.
   *
   * @example
   *   consentPurposes: [{
   *     key: "visitor_id",
   *     category: "functional",
   *     purpose: "Keeps one rating per visitor and page.",
   *     cookies: [{ name: "__session", lifetime: "30 days", purpose: "…" }],
   *   }]
   */
  readonly consentPurposes?: ReadonlyArray<PluginConsentPurpose>;
  /**
   * #1340 — the consent provider's rule as data, so core computes it in
   * the gateway without plugin code: where the current policy version is
   * (a column of a published admin table, `visitorProjection`), and the
   * order of its categories from loosest to strictest (a purpose several
   * plugins declare under different categories takes the strictest). Only
   * the consent provider (`consent-manager`) declares it.
   */
  readonly consentProvider?: PluginConsentProvider;
  /**
   * Runs each time the host brings the plugin up — at boot and when an
   * Owner activates it — on main, with `invocation.origin` `"system"`.
   * The place for create-time defaults (a settings row, seed
   * categories): render and visitor calls cannot write private storage,
   * so a read path must never seed. Must be idempotent; a throw fails
   * the plugin's load loudly.
   */
  readonly onActivate?: (ctx: C) => Promise<void> | void;
  readonly capabilityReasons?: PluginManifest["capabilityReasons"];
  readonly capabilityConstraints?: PluginManifest["capabilityConstraints"];
  /** Tier 1 only. Cron-style background workers; the host's scheduler
   *  dispatches `operationName` on each tick. */
  readonly workers?: ReadonlyArray<PluginWorkerSpec>;
  /** AI tools registered into the chat-runner catalogue at activation
   *  (needs the `chat_runner_tools` grant). Each dispatches to the named
   *  operation. */
  readonly tools?: ReadonlyArray<PluginToolSpec>;
  /** Tier 1 only. Plugin-emitted system-prompt blocks rendered every
   *  turn. */
  readonly promptContext?: ReadonlyArray<PluginPromptContextSpec<C>>;
  /** #390 — pure URL-slot contributions (release-signed only). Each
   *  entry's slot must also be claimed in the manifest. */
  readonly urlContributions?: ReadonlyArray<UrlContributionDef>;
  /**
   * #1729 (decision Q7 A) — the `host` and `path-prefix` slots as data
   * instead of code: a `pages` table naming each shaped page's value and a
   * `values` table naming each value's segment or host, both in
   * `adminSchema` (url-tables.ts). The host reads them itself while it
   * composes addresses, on the composing writer's branch, and builds the
   * encode/decode pair; the plugin's code never runs on the URL path.
   * Writes to them are refused except from an Owner-approved call.
   * Declare this OR code `urlContributions`, never both; a runtime-installed
   * plugin can only declare this.
   */
  readonly urlTables?: PluginUrlTables;
  /**
   * #390 — the I/O half of URL resolution: given page ids, return each
   * page's URL annotations from the plugin's own data (e.g. its locale
   * from the variant table). Called by core BEFORE composing; the
   * contributions themselves stay pure. Name of an operation in
   * `operations` taking `{pageIds: string[]}` and returning
   * `{annotations: Record<pageId, Record<string, unknown>>}`.
   *
   * #1411 — a row that gives one page its URL names it in a `page_id`
   * column: a chat's pending row is how core knows that page's URL may
   * differ on the chat's branch before anything is published. The URL of
   * a page depends on its own rows; a change that moves pages without
   * naming them is a site-wide URL setting and goes through
   * `propose_url_migration`.
   */
  readonly urlAnnotationsOperation?: string;
  /** #391 — see `pluginManifest.contributes`. */
  readonly contributes?: ReadonlyArray<ContributionKind>;
  /** #393 — see `pluginManifest.skills`. */
  readonly skills?: ReadonlyArray<PluginSkillSpec>;
  /**
   * #391 — the I/O half of head/sitemap contributions: an operation in
   * `operations` taking `{pageIds: string[]}` (the pages of the render, at
   * most a few hundred per call) and returning `{head?: Record<pageId,
   * HeadEntry[]>, sitemap?: Record<pageId, SitemapContribution>, lang?:
   * Record<pageId, string>}`, at most `HEAD_ANSWER_MAX_BYTES`.
   *
   * The vocabulary is closed (`head-contributions.ts`, #1729): `link` only
   * as `rel: "alternate"` with an `hreflang` and the `pageId` of the other
   * version, `meta` only `property` `og:locale` / `og:locale:alternate`,
   * sitemap `exclude` and `alternates` by `pageId`, at most
   * `HEAD_ENTRIES_PER_PAGE` of each per page. A plugin never writes a URL:
   * core builds every alternate's with the builder that makes the target's
   * canonical, on the render's branch, so they agree byte for byte (#590).
   * `lang` is the page's document language (BCP 47, set as `<html
   * lang>`; e.g. the page's locale) and overrides the site's stored
   * language for that page. Anything outside the vocabulary is refused and
   * reported as a render failure: the preview lists it, a Stage records it
   * and Publish live refuses the build.
   *
   * @example
   *   head: async (_ctx, { pageIds }) => ({
   *     head: { [pageIds[0]]: [
   *       { kind: "link", rel: "alternate", hreflang: "de", pageId: GERMAN_PAGE_ID },
   *       { kind: "meta", property: "og:locale", content: "en_GB" },
   *     ] },
   *     sitemap: { [pageIds[0]]: { alternates: [{ hreflang: "de", pageId: GERMAN_PAGE_ID }] } },
   *     lang: { [pageIds[0]]: "en-GB" },
   *   }),
   */
  readonly contributionsOperation?: string;
  /** See `pluginManifest.listSources`; resolved by `listSourcesOperation`. */
  readonly listSources?: ReadonlyArray<PluginListSourceSpec>;
  /** See `pluginManifest.listTypes`. */
  readonly listTypes?: ReadonlyArray<ListTypeDef>;
  /** See `pluginManifest.listExt`. */
  readonly listExt?: PluginListExt;
  /**
   * Operations reachable by an unauthenticated visitor through the API
   * gateway (`POST /api/plugin/<slug>/<operation>`).
   *
   * DEFAULT DENY. An operation not listed here cannot be dispatched
   * with a visitor context, no matter what route reaches for it.
   *
   * Declaring the visitor surface explicitly is the only workable
   * shape: a plugin's operation list mixes the two audiences freely —
   * `submit` next to `moderate`, `subscribe` next to `send_campaign`,
   * `me` next to `apply_auth_config` — and the difference is not
   * derivable from a name. An allowlist is also the half that a
   * reviewer can check at a glance, which a deny-list is not.
   *
   * Keep it minimal. Everything here runs for anyone on the internet,
   * with whatever capabilities the plugin was granted; the gateway
   * adds a body cap, a rate limit, a honeypot and CAPTCHA, but it
   * cannot know that an operation was meant for the Owner.
   *
   * Each entry is a declared contract (#1332, `./public-surface.ts`):
   * the host validates the body against `input` before the handler
   * runs, refuses a write without a proof-of-work bound to
   * `<slug>.<name>` unless the entry says `captcha: "none"`, applies
   * `rateLimit`, and lets `ctx.query` touch only the `reads` / `writes`
   * tables. A handler that refuses the visitor throws a
   * `PublicOperationError` (answered `Rejected`); any other error is a
   * failure. Visitors get only the error kind and a request id.
   *
   * @example
   *   publicOperations: [{
   *     name: "submit", kind: "write", writes: ["comments"],
   *     input: z.object({ pageId: z.string().uuid(), content: z.string().min(1).max(4000) }).strict(),
   *     rateLimit: { max: 10, windowSeconds: 60 },
   *   }]
   */
  readonly publicOperations?: ReadonlyArray<PublicOperationDef>;
  /**
   * #1332 — the kind of each `schema` table (published, inbox,
   * visitor-state, private); required for every table. The visitor role's
   * database grants are generated from it, so a compromised gateway can
   * do no more than the kind allows. See `./public-surface.ts`.
   *
   * @example
   *   tableKinds: { comments: "inbox", comment_settings: "published" }
   */
  readonly tableKinds?: PluginTableKinds;
  /**
   * #1332 — host services the plugin cannot work without. `"email"`: the
   * plugin sends mail, so activating it without a configured mail
   * transport fails with the setup step (CLAUDE.md §2, no fallbacks).
   */
  readonly requires?: ReadonlyArray<PluginRequirement>;
  /**
   * #1337 — the mails the plugin may queue with `ctx.email.queue`: subject,
   * paragraphs and an optional confirmation link, all plain text. An
   * outbox row names a template, a recipient and a token, nothing else;
   * the admin renders and sends it. Needs `requires: ["email"]` and the
   * `email` capability. See `./mail-templates.ts`.
   */
  readonly mailTemplates?: PluginMailTemplates;
  /**
   * #1432 — the unsubscribe link of the mail this plugin sends itself with
   * `ctx.email.send`: a public write operation whose only required input
   * is `token`. The host signs the token per recipient
   * (`ctx.email.unsubscribeLink`) and accepts the operation only with a
   * token it signed; a mail client's one-click POST (RFC 8058) reaches it
   * without a proof-of-work, on that signature. See `./mail-templates.ts`.
   */
  readonly mailUnsubscribe?: PluginMailUnsubscribe;
  /**
   * The visitor-readable projection of this plugin's private storage
   * (`adminSchema`): table → the columns the API gateway may read (`id`
   * is always included). Issue #635 — the gateway has no cms_admin login,
   * so the admin PUBLISHES exactly these columns of the main-line rows
   * into cms_public, and in the gateway `ctx.adminQuery` is a read-only
   * handle over that projection. Anything not declared here is
   * unreachable from a visitor request.
   *
   * Keep it minimal: every declared column is readable by the public
   * side. Release-signed only (it projects `adminSchema`).
   *
   * @example
   *   visitorProjection: { settings: ["policy_version"], categories: ["key", "position"] }
   */
  readonly visitorProjection?: Readonly<Record<string, ReadonlyArray<string>>>;
  /**
   * The I/O half of module deferrals: an operation in `operations`
   * taking `{moduleIds: string[], modules: DeferralCandidate[]}` (every
   * module in the current render pass, with the content about to ship)
   * and returning `{deferrals: Record<moduleId, ModuleDeferralSpec>}`.
   *
   * Withholding is per MODULE, not per placement: a video module
   * classified once is withheld everywhere it appears, including from
   * a layout. Return only the modules actually withheld — an absent id
   * renders normally. Called once per render pass for the whole site; the
   * host splits the modules into calls of about 512 KB.
   */
  readonly deferralsOperation?: string;
  /**
   * #1729 — the markup a verdict of `deferralsOperation` may name, by name:
   * a withheld module's built-in placeholder and an omitted one's editor
   * notice. Part of the reviewed artifact (the manifest), checked at review
   * like module HTML: no script, no element or attribute that loads
   * anything, no CSS `url()` or `@import`. `{{name}}` slots take the text a
   * verdict hands over, which core escapes, so a verdict carries data and
   * never markup.
   *
   * @example
   *   deferralPlaceholders: {
   *     consent: { html: '<div><p>Loads with your consent to {{label}}.</p><button data-consent-grant="{{key}}">Allow</button></div>', css: "" },
   *   }
   */
  readonly deferralPlaceholders?: DeferralPlaceholders;
  /**
   * #592 — the content-variants composition point: which content a
   * placement shows on THIS page. An operation in `operations` taking
   * `{pages: ContentVariantPage[]}` (every page of the render pass with
   * its layout and page placements) and returning `{resolutions:
   * Record<pageId, Record<placementKey, ContentVariantResolution>>}`.
   * Without a plugin every placement renders as stored. The preview and
   * the static build both call it, so they cannot disagree. Internal
   * links inside the values need no rewriting here: core resolves them
   * per page through the `link-resolve` point. Requires the
   * `content_variants` capability.
   */
  readonly contentVariantsOperation?: string;
  /**
   * Epic #724 (rollout D) — the link-resolve composition point: where an
   * internal page link goes on THIS page. An operation in `operations`
   * taking `{pageIds: string[]}` (every page a render can link to — the
   * whole site in the render's scope) and returning `{pages:
   * Record<pageId, LinkResolvePageVariant>}`. Core maps each page
   * reference to the target's sibling in the rendering page's variant
   * (see {@link linkResolvePageVariant}); a page absent from the answer
   * is one the plugin has no opinion about. Called once per preview and
   * once per build, so preview, live-edit and the static build resolve
   * identically. Requires the `link_resolve` capability.
   *
   * @example
   *   link_resolve: async (_ctx, { pageIds }) => ({
   *     pages: { [pageIds[0]]: { variant: "de", group: "pricing" } },
   *   }),
   */
  readonly linkResolveOperation?: string;
  /**
   * #1452 — the default social-share image of pages this plugin knows
   * something about (international-site: their language). An operation in
   * `operations` taking `{pageIds: string[]}` — pages without an image of
   * their own — and returning `{images: Record<pageId, mediaAssetUuid>}`.
   * A page absent from the answer has no plugin default and takes the site
   * default (the active theme's `socialShare` slot). A page's own image
   * always wins; nothing is written onto the page. Separate from
   * `contributionsOperation` because the editor and `get_page_seo` ask for
   * it without a base URL and without the rest of a head. Requires the
   * `head_contributions` capability.
   *
   * #1729 — each image must exist and be a library image (not a reference
   * image, not a file of another kind). Core refuses any other: the page
   * then ships without `og:image` (never with the site default instead) and
   * the refusal is a render failure that Publish live refuses.
   *
   * @example
   *   share_images: async (_ctx, { pageIds }) => ({
   *     images: { [pageIds[0]]: "6f1c2c1e-3f43-4a55-9b0f-0a6a2f6f8e11" },
   *   }),
   */
  readonly shareImagesOperation?: string;
  /**
   * #1753 — the structured-data composition point: nodes of a page's
   * JSON-LD graph. An operation in `operations` taking
   * {@link StructuredDataArgs} (`{pages, related, pageTypes}`: what core
   * knows of each page, at most `STRUCTURED_DATA_PAGES_PER_CALL` per call)
   * and returning {@link StructuredDataAnswer} (`{pages: Record<pageId,
   * {webPage?, nodes?}>}`), at most `STRUCTURED_DATA_ANSWER_MAX_BYTES`.
   *
   * Core writes one `@graph` per page with fixed `@id`s (Organization,
   * WebSite, WebPage, BreadcrumbList) and adds the plugin's typed nodes:
   * text, numbers, dates, page and media ids (core builds their URLs),
   * addresses of other sites, schema.org terms, `@id` references and nested
   * nodes (`./structured-data.ts`). A WebPage subtype (`ProfilePage`,
   * `CollectionPage`) and a few WebPage properties (`reviewedBy`,
   * `lastReviewed`, `mainEntity`, …) go on core's WebPage node. Anything
   * outside the vocabulary is refused and reported as a render failure:
   * the preview lists it, a Stage records it and Publish live refuses the
   * build. Requires the `structured_data` capability.
   *
   * @example
   *   structured_data: async (_ctx, { pages }) => ({
   *     pages: Object.fromEntries(pages.map((p) => [p.pageId, {
   *       nodes: [{
   *         type: "BlogPosting", id: { fragment: "article" },
   *         properties: {
   *           headline: p.title,
   *           datePublished: { live: "published" },
   *           author: [{ ref: { page: AUTHOR_ID, fragment: "person" } }],
   *           mainEntityOfPage: { ref: "webpage" },
   *           publisher: { ref: "organization" },
   *         },
   *       }, {
   *         type: "Person", id: { page: AUTHOR_ID, fragment: "person" },
   *         properties: { name: "Anna Berg", url: { page: AUTHOR_ID } },
   *       }],
   *     }])),
   *   }),
   */
  readonly structuredDataOperation?: string;
  /**
   * #1761 — the sitemap-entries composition point: entries of the news and
   * video sitemaps core writes next to `sitemap.xml`. An operation in
   * `operations` taking {@link StructuredDataArgs} (the same page records as
   * the structured-data point) and returning {@link SitemapEntriesAnswer}
   * (`{pages: Record<pageId, {news?: {title}, videos?: […]}>}`), at most
   * `SITEMAP_ANSWER_MAX_BYTES`. Core writes `sitemap-news.xml` and
   * `sitemap-video.xml` from the entries of indexable pages and lists them
   * in robots.txt (`./sitemap-entries.ts`). Requires the `sitemap_entries`
   * capability.
   */
  readonly sitemapEntriesOperation?: string;
  /**
   * #1269 — what the `linkResolveOperation` answer is computed from: the
   * plugin's own private tables (`adminSchema`) and, optionally, the
   * columns of them that matter. When declared, core keeps the answer per
   * render scope and asks again only for pages it has not asked about, or
   * after a journaled change to these tables (an update counts only when
   * it changed one of `columns`; inserts and deletes always count).
   * Required with `linkResolveOperation` (#1729): without it every preview
   * would ask about every page of the site. Declare exactly what the
   * operation reads: an answer that also depends on something else would
   * be served stale. An answer computed from the page ids alone declares
   * `tables: []`.
   *
   * `pageColumns` names, per table, the column of the page a row answers
   * for, when a row of that table changes the answer of that page and of
   * no other. A change to such a row then asks again only about the pages
   * the row names now and named before, instead of every page; a change
   * to a table not listed here (a registry every answer depends on) still
   * asks about every page.
   *
   * @example
   *   linkResolveReads: {
   *     tables: ["page_variants", "locales"],
   *     columns: ["page_id", "group_id", "locale_code", "code", "is_default"],
   *     pageColumns: { page_variants: "page_id" },
   *   },
   */
  readonly linkResolveReads?: {
    readonly tables: ReadonlyArray<string>;
    readonly columns?: ReadonlyArray<string>;
    readonly pageColumns?: Readonly<Record<string, string>>;
  };
  /**
   * Epic #724 (rollout E) — where this plugin's private storage holds
   * internal links, so core's link migration converts them to
   * references together with core content. An operation in `operations`
   * taking `{}` and returning `{locations: PluginLinkLocation[]}` (see
   * {@link pluginLinkLocation}). Core calls it as a render (read-only)
   * invocation: once on main and once per chat branch with pending work,
   * so the plugin's normal branch-aware reads return what each scope
   * sees. Core then reads, converts and writes the named columns itself,
   * snapshotted with the migration and reverted with it. Return every
   * row that MAY carry a link; rows without one cost nothing.
   */
  readonly linkLocationsOperation?: string;
  /**
   * Epic #1107 — Stage-audit contributions: an operation in `operations`
   * taking {@link PluginAuditFindingsArgs} (`{pages: [{pageId, path}]}`,
   * the published pages of the staged build) and returning
   * `{findings: PluginAuditFinding[]}` (see {@link pluginAuditFinding}).
   * Core calls it once per Stage audit as a render (read-only) invocation
   * on the main line — what the staged build was rendered from — and
   * files each finding under `plugin.<slug>/<rule>` in the same report
   * as core's checks. A finding may name only a page passed in. A
   * failing call or a malformed answer fails the audit loudly (no
   * silent "no findings").
   *
   * A plugin that checks the rendered pages asks for their facts: the
   * first call's answer names `factBatches` (page ids, grouped), and core
   * calls the operation again once per batch with `facts`
   * ({@link PluginAuditPageFacts}). Findings of every call land in the
   * report; an identical finding from two calls is filed once.
   *
   * Each call has its own time budget (60 s, #1632), and the check as a
   * whole has the audit's ceiling for one check (5 minutes); core makes
   * up to 4 batch calls at once (#1721), so a batch call must not depend
   * on another's. Read site-wide data in the first call, and in a batch
   * call only what its pages show: a batch then costs the same on a small
   * and a large site, and the batches add up to the site's size, not
   * batches × site. A plugin whose batch calls need only some pages of
   * the build answers `batchPages: "own"` (see {@link pluginAuditFindings})
   * and reads them through `quality_audits.staged_pages`: the page list
   * then crosses once per audit, not with every batch.
   *
   * @example
   *   audit_findings: async (_ctx, { pages }) => ({
   *     findings: [{
   *       rule: "translation-missing", severity: "error", pageId: pages[0].pageId,
   *       message: "Translation missing: the German version of the menu entry \"Docs\" is empty.",
   *       fix: { tool: "translate_variant", hint: "translate the entry, then Stage again" },
   *     }],
   *   }),
   */
  readonly auditFindingsOperation?: string;
  /**
   * #1843 — the plugin's whole-site Stage-audit call: an operation in
   * `operations` taking {@link PluginSiteAuditArgs} (`{runId, pages}`, the
   * Stage's deploy run and its published pages) and returning
   * `{findings: PluginAuditFinding[]}` (no `factBatches`). Core calls it
   * ONCE per Stage audit, as a render (read-only) invocation, after every
   * plugin of the content feed has caught up: for checks that span pages
   * or read the Stage's own index (test queries against a search index,
   * titles shared by two pages, robots.txt against noindex pages). Checks
   * of one page belong in the content feed's answers (`findings`), which
   * the audit reads without calling the plugin. A finding may name any
   * page of the build, or none (site-wide). A failing call or a malformed
   * answer fails the plugin's check loudly.
   *
   * @example
   *   site_audit: async (ctx, { runId }) => ({
   *     findings: (await testQueriesMissed(ctx, runId)).map((q) => ({
   *       rule: "test-query-missed", severity: "warning", pageId: q.expect,
   *       message: `Test query missed: "${q.query}" does not find its page.`,
   *     })),
   *   }),
   */
  readonly siteAuditOperation?: string;
  /**
   * Hints on the AI's writes: an operation in `operations` taking
   * {@link PluginWriteHintsArgs} (the module markup or content values
   * the AI just wrote) and returning `{hints: string[]}` (see
   * {@link pluginWriteHints}). Core calls it after a successful module or
   * content write by the AI, as a render (read-only) invocation on the
   * main line, and appends the hints to the tool result — so a mistake
   * the plugin knows about is fixed in the same turn, before a Stage
   * audit has to find it. A failing call fails loudly in the tool result;
   * the write itself already happened.
   *
   * @example
   *   write_hints: async (_ctx, { writes }) => ({
   *     hints: writes.some((w) => w.kind === "module" && w.html.includes('href="/en/'))
   *       ? ["The link to /en/ is fixed: use the language_links list source instead."]
   *       : [],
   *   }),
   */
  readonly writeHintsOperation?: string;
  /**
   * Epic #1751 — the kinds of write the `writeHintsOperation` is shown
   * ({@link PLUGIN_WRITE_KINDS}); absent = `module` and `values`. Name a
   * kind only when the operation reads it: `page_seo` (after the AI set a
   * page's SEO texts), `media_alt` (an image's alt text), `robots_rules`
   * (a robots.txt proposal: the hints are also shown on its approval card).
   *
   * @example
   *   writeHintsKinds: ["module", "values", "page_seo"],
   */
  readonly writeHintsKinds?: ReadonlyArray<PluginWriteKind>;
  /**
   * #1763 — the files for agents a build writes: an operation in
   * `operations` taking `{}` and returning {@link PluginAgentFiles}. Core
   * calls it at every build, as a render (read-only) invocation on the main
   * line, and writes `/llms.txt` when any active plugin answers
   * `llmsTxt: true`. Core builds the file itself, from the pages the
   * sitemap lists (published, indexable, canonical to themselves); the
   * plugin only switches it, so it reaches staging with the Stage and the
   * live site with Publish live like every other file.
   *
   * @example
   *   agent_files: async (ctx) => ({ llmsTxt: (await ctx.config.get()).llms_txt === true }),
   */
  readonly agentFilesOperation?: string;
  /**
   * Issue #1267 — what this plugin reacts to from the change journal
   * ({@link PluginChangeConsumerSpec}). Replaces the domain-event outbox
   * (`ctx.events`) and the module-change push: one mechanism, gated per
   * kind by the plugin's read grants.
   *
   * @example
   *   changeConsumer: {
   *     operationName: "on_changes",
   *     rebuildOperationName: "rescan_all",
   *     kinds: ["module", "content_instance"],
   *     lines: "all",
   *   },
   *   operations: {
   *     on_changes: async (ctx, { changes }) => {
   *       const moduleIds = changes.filter((c) => c.kind === "module").map((c) => c.rowId);
   *       // … re-judge just these, in the batch's branch scope …
   *     },
   *     rescan_all: async (ctx) => {  … },
   *   },
   */
  readonly changeConsumer?: PluginChangeConsumerSpec;
  /**
   * Epic #1107 — the I/O half of `listSources`: an operation in
   * `operations` taking `{pageIds: string[], pageUrlStyle: PageUrlStyle}`
   * (page links come from `pages.resolve_public_urls`, as for head
   * contributions) and returning `{sources: Record<pageId,
   * Record<sourceName, Array<{id: string, values: Record<string,
   * unknown>}>>>}`. Ids are stable per entry (an entry that means the
   * same thing on the next render keeps its id); values follow the
   * source's `node` fields and are validated by the host. Called once
   * per render pass, batched over the pages being rendered.
   *
   * @example
   *   language_links: async (_ctx, { pageIds }) => ({
   *     sources: { [pageIds[0]]: { language_links: [
   *       { id: "de", values: { label: "Deutsch", href: "https://x.de/", locale: "de", is_current: true } },
   *     ] } },
   *   }),
   */
  readonly listSourcesOperation?: string;
  /**
   * Epic #1107 — the `list-resolve` composition point (`docs/lists.md`
   * §9.3): an operation in `operations` taking {@link ListResolveArgs}
   * (`variants`: the output variants of this render, from the
   * `link-resolve` partition; `scope`, optional: what the one page an
   * editor preview renders can show from lists, #1223) and returning
   * `{overlays: Record<variant, ListResolveVariantOverlay>}`. Called once
   * per build for every variant without a scope, and once per preview
   * for the page's variant with its scope, as a read-only render
   * invocation (so a chat's preview sees the chat's private storage).
   * Requires the `list_resolve` capability.
   *
   * @example
   *   list_resolve: async () => ({
   *     overlays: { de: { values: { "list/<listId>/item/<itemId>/label": "Preise" }, hidden: [] } },
   *   }),
   */
  readonly listResolveOperation?: string;
  /**
   * The plugin's pages in the admin (see `./admin-panels.ts`). Declared as
   * data and rendered by the admin's one generic renderer at
   * `/plugins/<slug>/<panel>`, listed under "Plugins" in the side nav — only
   * while the plugin is active, and only for people holding the panel's
   * `permission`, which also gates every action on it. Every operation a
   * panel names must be in `operations`; they run as `owner-panel`
   * invocations by the signed-in person. The same for shipped and
   * runtime-installed plugins: no plugin ships admin UI code.
   */
  readonly adminPanels?: ReadonlyArray<PluginAdminPanel>;
  /**
   * The plugin's place in the live editor's top bar (see
   * `./editor-toolbar.ts`): an icon next to the page address that shows
   * the plugin's state for the shown page and opens a popover with its
   * details and "ask the AI" prompts. At most two per plugin. Declared as
   * data and rendered by the admin's one generic toolbar item, only while
   * the plugin is active and for people holding the item's `permission`.
   * Each `operation` must be in `operations`; it runs read-only on the
   * editor's chat branch.
   */
  readonly editorToolbar?: ReadonlyArray<PluginEditorToolbarItem>;
  /**
   * #1155 — this plugin's `staticRender` bakes visitor data (comments,
   * ratings, …) into pages, and these operations change it. CMS_REQUIREMENTS
   * §6.1: an approved item is served at once by the Web Component's delta
   * fetch; the host then batches the pages the triggers name and runs ONE
   * plugin-data build per tick, which re-renders only this plugin's bake
   * regions in the files of the build that is live, so the HTML carries the
   * item and the delta feed's `since` moves past it. Nothing but those
   * regions changes: no draft, staged or unpublished edit goes live.
   *
   * A trigger is an operation in `operations`. After it succeeds, the host
   * reads the page id(s) from `pageIds` — a key of the arguments (`args`) or
   * of the result (`result`) holding a page id or a list of them. For an
   * operation in `publicOperations` (a visitor call), the gateway records
   * the one page id with its op event and the admin treats it as an
   * untrusted hint: it counts only for a declared trigger of an active
   * plugin and a page that exists. A region is refreshed only while the
   * running plugin version is the one that rendered it.
   *
   * @example
   *   bakedData: {
   *     description: "Approved comments, baked into the page they belong to.",
   *     triggers: [
   *       { operation: "moderate", pageIds: { from: "result", key: "pageId" } },
   *       { operation: "bulk_moderate", pageIds: { from: "result", key: "pageIds" } },
   *     ],
   *   },
   */
  readonly bakedData?: PluginBakedData;
  /**
   * #1645 — what can be configured, as a schema: the host stores it on the
   * branch-aware plugin storage, seeds the defaults at activation, validates
   * every write, freezes it with the Stage and generates the settings form
   * and the AI tools (`get_plugin_config`, `update_plugin_config`). Every
   * leaf says what a change touches (`effect`), whether it needs the
   * operator's click (`gate`) and when it applies (`scope`). Read it with
   * `ctx.config.get()`.
   */
  readonly config?: Readonly<Record<string, ConfigFieldInput>>;
  /** #1645 — fields kept per page, module, content instance or page type; read with `ctx.config.entity(…)`. */
  readonly entityConfig?: Partial<
    Record<ConfigEntityKind, Readonly<Record<string, ConfigFieldInput>>>
  >;
  /**
   * #1645 — an operation that previews a config change before it applies
   * (`{ patch }` → a short report, e.g. how the test queries' results move).
   * Shown on the approval card and returned by the AI's dry run.
   */
  readonly configPreviewOperation?: string;
  /**
   * #1648 — collections: documents in private object storage, indexed for
   * full-text, prefix and vector search, frozen with the Stage and live with
   * Publish live. Written through `ctx.collections.<name>`; visitors reach
   * them only through `collectionOperations`. Needs the `collections` grant.
   */
  readonly collections?: Readonly<Record<string, PluginCollectionManifest>>;
  /** #1649 — declarative visitor operations over the collections (`search`, `suggest`, `read`); core runs them in the gateway. */
  readonly collectionOperations?: ReadonlyArray<CollectionOperationInput>;
  /**
   * #1654 — declarative visitor conversations (`ai-chat`): core runs them in
   * the gateway with the Owner's visitor-AI key and budgets, the prompt from
   * visitor-visible config, and only the declared search and read operations
   * as tools. Needs the `visitor_ai` grant and `requires: ["visitor-ai"]`.
   */
  readonly aiChatOperations?: ReadonlyArray<AiChatOperationInput>;
  /**
   * #1843 — the content feed: the plugin's subscriptions and the handler
   * core calls with what they name (`ContentFeedArgs`), at every Stage for
   * the pages that changed and in a full pass for every page. Needs the
   * `page_output` grant. In a feed call the plugin may write only its
   * collections and its private storage, and reads no core content itself
   * (docs/plugin-page-output.md "Content feed").
   */
  readonly contentFeed?: ContentFeedManifest;
  /**
   * #1843 — the plugin's own rows that come with each render chunk, per
   * render point (`deferrals`, `listSources`): rows keyed to the chunk's
   * items, whole small tables, distinct values. Caelo reads them once per
   * chunk on the render's branch and passes them as `args.ownRows` and
   * `args.distinct` ({@link RenderOwnRows}), so a render hook reads none
   * of its tables itself. Needs the `cms_admin_schema` grant.
   */
  readonly renderOwnRows?: RenderOwnRowsManifest;
  /** #1646 — operations that run in a job container, in the sandbox, with the plugin's grants. Needs the `batch_jobs` grant. */
  readonly batchOperations?: ReadonlyArray<z.input<typeof pluginBatchOperation>>;
  /**
   * Data the plugin can take over from another system, one entry per kind
   * (docs/data-imports.md, `imports.ts`). Each kind becomes the AI tool
   * `import_<kind>`. Needs the `chat_runner_tools` grant.
   */
  readonly imports?: ReadonlyArray<PluginImportKind>;
}

/**
 * Define a plugin. Default-export factory — the host calls this at
 * load time. Returns the spec frozen to discourage mutation
 * post-registration.
 */
export function definePlugin<C extends PluginContext = PluginContext>(
  spec: PluginDefinition<C>,
): PluginDefinition<C> {
  return Object.freeze({ ...spec });
}

/**
 * Project a plugin definition onto its signable/persistable manifest.
 * ONE projection for every consumer — the host loader's `plugins` row,
 * the release/dev signing tooling, and the boot-time dev auto-signer all
 * derive the manifest from the built definition through this function,
 * so what gets signed is exactly what gets verified and persisted
 * (issue #387: three hand-kept copies had already drifted on optional
 * fields). Function bodies (operations, staticRender, …) never enter
 * the manifest — only their names/flags do.
 */
export function manifestFromDefinition(def: {
  readonly slug: string;
  readonly version: string;
  readonly tier: 1 | 2;
  readonly schema: PluginSchemaMap;
  readonly adminSchema?: PluginSchemaMap;
  readonly aiReadableTables?: ReadonlyArray<string>;
  readonly indexes?: PluginIndexes;
  readonly urlContributions?: ReadonlyArray<{ readonly slot: UrlSlot }>;
  readonly urlTables?: PluginUrlTables;
  readonly contributes?: ReadonlyArray<ContributionKind>;
  readonly listSources?: ReadonlyArray<PluginListSourceSpec>;
  readonly listTypes?: ReadonlyArray<ListTypeDef>;
  readonly listExt?: PluginListExt;
  readonly listResolveOperation?: string;
  readonly skills?: ReadonlyArray<PluginSkillSpec>;
  readonly operations: Readonly<Record<string, unknown>>;
  readonly component?: PluginComponent;
  readonly staticRender?: unknown;
  readonly clientFiles?: PluginClientFiles;
  readonly buildDataOperation?: string;
  readonly deferralsOperation?: string;
  readonly deferralPlaceholders?: DeferralPlaceholders;
  readonly contentVariantsOperation?: string;
  readonly linkResolveOperation?: string;
  readonly linkResolveReads?: {
    readonly tables: ReadonlyArray<string>;
    readonly columns?: ReadonlyArray<string>;
    readonly pageColumns?: Readonly<Record<string, string>>;
  };
  readonly shareImagesOperation?: string;
  readonly structuredDataOperation?: string;
  readonly sitemapEntriesOperation?: string;
  readonly auditFindingsOperation?: string;
  readonly siteAuditOperation?: string;
  readonly writeHintsOperation?: string;
  readonly writeHintsKinds?: ReadonlyArray<PluginWriteKind>;
  readonly agentFilesOperation?: string;
  readonly changeConsumer?: PluginChangeConsumerSpec;
  readonly requestedCapabilities?: ReadonlyArray<PluginCapability>;
  readonly capabilityReasons?: PluginManifest["capabilityReasons"];
  readonly capabilityConstraints?: PluginManifest["capabilityConstraints"];
  readonly workers?: ReadonlyArray<PluginWorkerSpec>;
  readonly tools?: ReadonlyArray<PluginToolSpec>;
  readonly publicOperations?: ReadonlyArray<PublicOperationDef>;
  readonly tableKinds?: PluginTableKinds;
  readonly requires?: ReadonlyArray<PluginRequirement>;
  readonly mailTemplates?: PluginMailTemplates;
  readonly mailUnsubscribe?: PluginMailUnsubscribe;
  readonly visitorProjection?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly adminPanels?: ReadonlyArray<PluginAdminPanel>;
  readonly editorToolbar?: ReadonlyArray<PluginEditorToolbarItem>;
  readonly requiresPlugins?: ReadonlyArray<string>;
  readonly consentPurposes?: ReadonlyArray<PluginConsentPurpose>;
  readonly consentProvider?: PluginConsentProvider;
  readonly bakedData?: PluginBakedData;
  readonly config?: Readonly<Record<string, ConfigFieldInput>>;
  readonly entityConfig?: Partial<
    Record<ConfigEntityKind, Readonly<Record<string, ConfigFieldInput>>>
  >;
  readonly configPreviewOperation?: string;
  readonly collections?: Readonly<Record<string, PluginCollectionManifest>>;
  readonly collectionOperations?: ReadonlyArray<CollectionOperationInput>;
  readonly aiChatOperations?: ReadonlyArray<AiChatOperationInput>;
  readonly contentFeed?: ContentFeedManifest;
  readonly renderOwnRows?: RenderOwnRowsManifest;
  readonly batchOperations?: ReadonlyArray<z.input<typeof pluginBatchOperation>>;
  readonly imports?: ReadonlyArray<PluginImportKind>;
}): PluginManifest {
  return pluginManifest.parse({
    slug: def.slug,
    version: def.version,
    tier: def.tier,
    schema: def.schema,
    ...(def.adminSchema ? { adminSchema: def.adminSchema } : {}),
    ...(def.aiReadableTables && def.aiReadableTables.length > 0
      ? { aiReadableTables: [...def.aiReadableTables] }
      : {}),
    ...(def.indexes && (def.indexes.schema || def.indexes.adminSchema)
      ? { indexes: def.indexes }
      : {}),
    operations: Object.keys(def.operations),
    component: def.component
      ? { tag: def.component.tag, shadowMode: def.component.shadowMode ?? "open" }
      : undefined,
    hasStaticRender: Boolean(def.staticRender),
    ...(def.publicOperations && def.publicOperations.length > 0
      ? { publicOperations: def.publicOperations.map(publicOperationManifestOf) }
      : {}),
    ...(def.tableKinds && Object.keys(def.tableKinds).length > 0
      ? { tableKinds: { ...def.tableKinds } }
      : {}),
    ...(def.requires && def.requires.length > 0 ? { requires: [...def.requires] } : {}),
    ...(def.mailTemplates && Object.keys(def.mailTemplates).length > 0
      ? { mailTemplates: structuredClone(def.mailTemplates) }
      : {}),
    ...(def.mailUnsubscribe ? { mailUnsubscribe: { ...def.mailUnsubscribe } } : {}),
    ...(def.visitorProjection && Object.keys(def.visitorProjection).length > 0
      ? {
          visitorProjection: Object.fromEntries(
            Object.entries(def.visitorProjection).map(([t, cols]) => [t, [...cols]]),
          ),
        }
      : {}),
    ...(def.clientFiles && Object.keys(def.clientFiles).length > 0
      ? { clientFiles: { ...def.clientFiles } }
      : {}),
    hasBuildData: Boolean(def.buildDataOperation),
    hasDeferrals: Boolean(def.deferralsOperation),
    ...(def.deferralPlaceholders && Object.keys(def.deferralPlaceholders).length > 0
      ? { deferralPlaceholders: structuredClone(def.deferralPlaceholders) }
      : {}),
    hasContentVariants: Boolean(def.contentVariantsOperation),
    hasLinkResolve: Boolean(def.linkResolveOperation),
    ...(def.linkResolveReads
      ? {
          linkResolveReads: {
            tables: [...def.linkResolveReads.tables],
            ...(def.linkResolveReads.columns ? { columns: [...def.linkResolveReads.columns] } : {}),
            ...(def.linkResolveReads.pageColumns
              ? { pageColumns: { ...def.linkResolveReads.pageColumns } }
              : {}),
          },
        }
      : {}),
    hasShareImages: Boolean(def.shareImagesOperation),
    ...(def.structuredDataOperation ? { hasStructuredData: true as const } : {}),
    ...(def.sitemapEntriesOperation ? { hasSitemapEntries: true as const } : {}),
    hasListResolve: Boolean(def.listResolveOperation),
    ...(def.auditFindingsOperation ? { auditFindingsOperation: def.auditFindingsOperation } : {}),
    ...(def.siteAuditOperation ? { siteAuditOperation: def.siteAuditOperation } : {}),
    ...(def.writeHintsOperation ? { writeHintsOperation: def.writeHintsOperation } : {}),
    ...(def.writeHintsKinds ? { writeHintsKinds: [...def.writeHintsKinds] } : {}),
    ...(def.agentFilesOperation ? { agentFilesOperation: def.agentFilesOperation } : {}),
    ...(def.changeConsumer ? { changeConsumer: def.changeConsumer } : {}),
    ...(def.requestedCapabilities ? { requestedCapabilities: [...def.requestedCapabilities] } : {}),
    ...(def.capabilityReasons ? { capabilityReasons: def.capabilityReasons } : {}),
    ...(def.capabilityConstraints ? { capabilityConstraints: def.capabilityConstraints } : {}),
    ...(def.workers ? { workers: [...def.workers] } : {}),
    ...(def.tools ? { tools: [...def.tools] } : {}),
    ...(def.skills ? { skills: [...def.skills] } : {}),
    ...(def.urlContributions && def.urlContributions.length > 0
      ? { urlContributions: def.urlContributions.map((c) => ({ slot: c.slot })) }
      : {}),
    // #1729 — declared tables claim the slots they fill, so a plugin that
    // shapes addresses as data has the same manifest claim as one with code.
    ...(def.urlTables
      ? {
          urlTables: structuredClone(def.urlTables),
          ...(def.urlContributions && def.urlContributions.length > 0
            ? {}
            : { urlContributions: urlTableSlots(def.urlTables).map((slot) => ({ slot })) }),
        }
      : {}),
    ...(def.contributes && def.contributes.length > 0 ? { contributes: [...def.contributes] } : {}),
    ...(def.listSources && def.listSources.length > 0 ? { listSources: [...def.listSources] } : {}),
    ...(def.listTypes && def.listTypes.length > 0 ? { listTypes: [...def.listTypes] } : {}),
    ...(def.listExt ? { listExt: def.listExt } : {}),
    ...(def.adminPanels && def.adminPanels.length > 0 ? { adminPanels: [...def.adminPanels] } : {}),
    ...(def.editorToolbar && def.editorToolbar.length > 0
      ? { editorToolbar: [...def.editorToolbar] }
      : {}),
    ...(def.requiresPlugins && def.requiresPlugins.length > 0
      ? { requiresPlugins: [...def.requiresPlugins] }
      : {}),
    ...(def.consentPurposes && def.consentPurposes.length > 0
      ? {
          consentPurposes: def.consentPurposes.map((p) => ({
            ...p,
            cookies: p.cookies.map((c) => ({ ...c })),
          })),
        }
      : {}),
    ...(def.consentProvider
      ? {
          consentProvider: {
            policyVersion: { ...def.consentProvider.policyVersion },
            strictness: [...def.consentProvider.strictness],
          },
        }
      : {}),
    ...(def.bakedData
      ? {
          bakedData: {
            description: def.bakedData.description,
            triggers: def.bakedData.triggers.map((t) => ({
              operation: t.operation,
              pageIds: { ...t.pageIds },
            })),
          },
        }
      : {}),
    ...(def.config ? { config: def.config } : {}),
    ...(def.entityConfig ? { entityConfig: def.entityConfig } : {}),
    ...(def.configPreviewOperation ? { configPreviewOperation: def.configPreviewOperation } : {}),
    ...(def.collections ? { collections: def.collections } : {}),
    ...(def.collectionOperations && def.collectionOperations.length > 0
      ? { collectionOperations: [...def.collectionOperations] }
      : {}),
    ...(def.aiChatOperations && def.aiChatOperations.length > 0
      ? { aiChatOperations: [...def.aiChatOperations] }
      : {}),
    ...(def.contentFeed ? { contentFeed: def.contentFeed } : {}),
    ...(def.renderOwnRows ? { renderOwnRows: def.renderOwnRows } : {}),
    ...(def.batchOperations && def.batchOperations.length > 0
      ? { batchOperations: [...def.batchOperations] }
      : {}),
    ...(def.imports && def.imports.length > 0 ? { imports: [...def.imports] } : {}),
  });
}

/**
 * Define a Web Component. Open Shadow DOM by default; closed mode
 * configurable. Theme tokens injected as CSS custom properties on the
 * shadow root automatically.
 */
export function defineComponent(
  spec: PluginComponent & {
    readonly mounted?: (host: HTMLElement, ctx: PluginFrontendContext) => Promise<void> | void;
  },
): PluginComponent & {
  readonly mounted?: (host: HTMLElement, ctx: PluginFrontendContext) => Promise<void> | void;
} {
  return Object.freeze({ ...spec, shadowMode: spec.shadowMode ?? "open" });
}

/** Optional author-preview contract; the host owns navigation and selection scripts. */
export type {
  PluginPreviewDocument,
  PluginPreviewSelection,
  PluginPreviewTarget,
} from "@caelo-cms/shared";
export * from "./ai-chat-operations.js";
export * from "./batch.js";
export * from "./collection-operations.js";
export * from "./collections.js";
export * from "./config.js";
export * from "./content-feed.js";
export * from "./imports.js";
export * from "./page-output.js";
