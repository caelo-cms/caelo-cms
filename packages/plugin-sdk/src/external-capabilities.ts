// SPDX-License-Identifier: MPL-2.0

/**
 * #1729 — which capabilities a runtime-installed (external) plugin can be
 * granted today, as ONE record: the host's load-time allowlist, the refusal
 * at submission and approval, the AI's `submit_plugin` text and the parity
 * test (`plugin-host/src/external-capability-parity.test.ts`) all read it,
 * so a capability is either brokered for external plugins or tracked by an
 * issue, and nothing in between (docs/dev/external-plugin-brokers.md).
 *
 * A `Record` over the enum: a new capability does not compile without an
 * entry, the same pattern as `PLUGIN_CAPABILITY_INFO`.
 */

import { PLUGIN_CAPABILITY_INFO } from "./capability-info.js";
import type { PluginCapability, PluginManifest } from "./index.js";
import { EXTERNAL_URL_SLOTS } from "./url-tables.js";

/** Whether the sandbox broker serves a capability, or the issue that will make it. */
export type ExternalCapabilityStatus =
  | {
      readonly status: "brokered";
      /**
       * What of the capability a runtime-installed plugin gets, when that is
       * less than a shipped plugin's in-process code can do (`url_slots`:
       * the slots data can describe). Shown with the capability wherever
       * the record lists what can be requested.
       */
      readonly only?: string;
    }
  | { readonly status: "planned"; readonly issue: number };

const BROKERED: ExternalCapabilityStatus = Object.freeze({ status: "brokered" });
// #1729 — every capability is brokered. A new one without a broker yet is
// written `{ status: "planned", issue: <its issue> }`: staging and approval
// refuse it with that issue until its broker lands.

/** The status of every capability for a runtime-installed plugin. */
export const EXTERNAL_CAPABILITY_STATUS: Readonly<
  Record<PluginCapability, ExternalCapabilityStatus>
> = Object.freeze({
  cms_admin: BROKERED,
  cms_admin_schema: BROKERED,
  ai_provider: BROKERED,
  chat_runner_tools: BROKERED,
  background_workers: BROKERED,
  change_journal: BROKERED,
  email: BROKERED,
  head_contributions: BROKERED,
  // #1729 (decision Q7 A) — the slots data can describe, read by the host.
  url_slots: Object.freeze({
    status: "brokered",
    only: `slots ${EXTERNAL_URL_SLOTS.join(" and ")} only, declared as urlTables`,
  }),
  client_assets: BROKERED,
  list_sources: BROKERED,
  list_types: BROKERED,
  list_resolve: BROKERED,
  companion_skills: BROKERED,
  font_assets: BROKERED,
  private_files: BROKERED,
  image_generation: BROKERED,
  site_media_read: BROKERED,
  content_variants: BROKERED,
  link_resolve: BROKERED,
  consent_provider: BROKERED,
  page_output: BROKERED,
  collections: BROKERED,
  batch_jobs: BROKERED,
  visitor_ai: BROKERED,
  structured_data: BROKERED,
  sitemap_entries: BROKERED,
});

/**
 * The manifest fields that need each capability: what a refusal tells the
 * author to remove with it, and what the parity test checks the external
 * definition carries once the capability is brokered. A capability with no
 * field of its own (a handle such as `ai_provider`) maps to none.
 */
export const CAPABILITY_MANIFEST_FIELDS: Readonly<
  Record<PluginCapability, ReadonlyArray<keyof PluginManifest>>
> = Object.freeze({
  cms_admin: [],
  cms_admin_schema: ["adminSchema", "renderOwnRows"],
  ai_provider: [],
  chat_runner_tools: ["tools"],
  background_workers: ["workers"],
  // #1843 — the draft subscriptions of `contentFeed` need it, not the whole field.
  change_journal: [],
  email: ["mailTemplates", "mailUnsubscribe", "mails"],
  head_contributions: ["contributes", "hasShareImages"],
  url_slots: ["urlContributions", "urlTables"],
  client_assets: ["clientFiles", "hasBuildData", "hasDeferrals", "deferralPlaceholders"],
  list_sources: ["listSources"],
  list_types: ["listTypes"],
  list_resolve: ["hasListResolve"],
  companion_skills: ["skills"],
  font_assets: [],
  private_files: [],
  image_generation: [],
  site_media_read: [],
  content_variants: ["hasContentVariants"],
  link_resolve: ["hasLinkResolve", "linkResolveReads"],
  consent_provider: [],
  page_output: ["contentFeed"],
  collections: ["collections", "collectionOperations"],
  batch_jobs: ["batchOperations"],
  visitor_ai: ["aiChatOperations"],
  structured_data: ["hasStructuredData"],
  sitemap_entries: ["hasSitemapEntries"],
});

/**
 * #1737 — what a runtime-installed plugin cannot declare yet although it
 * needs no grant: the host would carry it and nothing would ever run it.
 * The same refusal path as a capability without a broker: staging,
 * approval, finalization and every load refuse it with the issue, and
 * `plugins.submit` names it (installation-policy.ts, validate.ts,
 * external-plugin.ts). An installed plugin already running with one stops
 * at its next load, loudly: the load error is recorded for the Owner
 * (#1008), never skipped.
 */
export const EXTERNAL_UNAVAILABLE_DECLARATIONS: Readonly<
  Partial<Record<keyof PluginManifest, { readonly issue: number; readonly refusal: string }>>
> = Object.freeze({
  // The static build bakes only release-signed plugins' static renders
  // (`staticRenderPlugins`, plugin-host build-services.ts): an installed
  // plugin's would never reach a published page. Baking it needs a batched
  // entry and a rule for the HTML it may put on a public page.
  hasStaticRender: Object.freeze({
    issue: 1737,
    refusal:
      "a static render (`hasStaticRender`) is not available to runtime-installed plugins yet (#1737): the static build bakes only release-signed plugins' static renders, so this one would never reach a published page. Remove `hasStaticRender` and the definition's `staticRender`, and render the widget in the browser from the plugin's Web Component (`component`) and its public operations.",
  }),
  // Data imports read through `ctx.imports`, which the sandbox broker does
  // not carry yet, and an import's apply operation would run as an author
  // write the installation's grants do not name.
  imports: Object.freeze({
    issue: 1810,
    refusal:
      "import kinds (`imports`) are not available to runtime-installed plugins yet (#1810): the sandbox has no `ctx.imports` and no grant names an import's writes. Remove `imports`; the data can be imported into a release-signed plugin's kind or with the plugin's own tools.",
  }),
});

/** The declarations of `manifest` a runtime-installed plugin cannot make yet, as refusals. */
export function externalDeclarationRefusals(manifest: PluginManifest): string[] {
  return (
    Object.entries(EXTERNAL_UNAVAILABLE_DECLARATIONS) as [
      keyof PluginManifest,
      { readonly refusal: string },
    ][]
  )
    .filter(([field]) => {
      const value = manifest[field];
      return (
        value !== undefined && value !== false && !(Array.isArray(value) && value.length === 0)
      );
    })
    .map(([, { refusal }]) => refusal);
}

/** The declarations no runtime-installed plugin can make yet, each with its issue (`hasStaticRender (#1737)`). */
export function externallyUnavailableDeclarations(): string {
  return Object.entries(EXTERNAL_UNAVAILABLE_DECLARATIONS)
    .map(([field, d]) => `${field} (#${d?.issue})`)
    .join(", ");
}

/** Whether a runtime-installed plugin can be granted `capability` today. */
export function isExternallyBrokered(capability: PluginCapability): boolean {
  return EXTERNAL_CAPABILITY_STATUS[capability].status === "brokered";
}

/** The capabilities a runtime-installed plugin can request, in enum order. */
export function externallyBrokeredCapabilities(): PluginCapability[] {
  return (Object.keys(EXTERNAL_CAPABILITY_STATUS) as PluginCapability[]).filter(
    isExternallyBrokered,
  );
}

/** A capability's name with what of it a runtime-installed plugin gets, when that is limited. */
function withLimit(capability: PluginCapability): string {
  const status = EXTERNAL_CAPABILITY_STATUS[capability];
  return status.status === "brokered" && status.only
    ? `${capability} (${status.only})`
    : capability;
}

/**
 * The capabilities a runtime-installed plugin can request, each with its
 * limit (`url_slots (slots host and path-prefix only, declared as
 * urlTables)`), as one line for a refusal or a tool description.
 */
export function externallyRequestable(): string {
  return externallyBrokeredCapabilities().map(withLimit).join(", ");
}

/**
 * Why a runtime-installed plugin cannot request `capability`, worded for
 * the AI that submitted it: the capability, its issue, what to remove and
 * what it can request instead. Null when the capability is brokered.
 */
export function externalCapabilityRefusal(
  capability: PluginCapability,
  /** The record to read; a test injects one to exercise the refusal once
   *  no capability is planned any more. */
  record: Readonly<Record<PluginCapability, ExternalCapabilityStatus>> = EXTERNAL_CAPABILITY_STATUS,
): string | null {
  const status = record[capability];
  if (status.status === "brokered") return null;
  const fields = CAPABILITY_MANIFEST_FIELDS[capability];
  const remove =
    fields.length === 0
      ? ""
      : ` and remove ${fields.map((f) => `\`${f}\``).join(", ")}, which ${fields.length === 1 ? "needs" : "need"} it`;
  return (
    `\`${capability}\` (${PLUGIN_CAPABILITY_INFO[capability].label}) is not available to runtime-installed plugins yet (#${status.issue}). ` +
    `Remove it from \`requestedCapabilities\`${remove}. ` +
    `Runtime-installed plugins can request: ${externallyRequestable()}.`
  );
}

/**
 * The hint for a manifest field that needs `capability`, on a submission
 * that requests no capabilities (`plugins.submit` / `plugins.revalidate`):
 * request the grant, or, when no runtime-installed plugin can have it,
 * {@link externalCapabilityRefusal}.
 */
export function externalCapabilityHint(
  capability: PluginCapability,
  field: keyof PluginManifest,
): string {
  return (
    externalCapabilityRefusal(capability) ??
    `\`${field}\` needs the \`${capability}\` grant: add it to \`requestedCapabilities\` with a reason in \`capabilityReasons\`. The plugin then waits for the Owner's installation review (submit it with submit_plugin).`
  );
}
