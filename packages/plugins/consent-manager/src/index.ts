// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-consent-manager — GDPR consent and tracking
 * management, entirely as a plugin (epic #448).
 *
 * ## The split this plugin is built around
 *
 * The plugin owns BEHAVIOUR and DATA; the AI owns everything visible.
 *
 * Recording a choice, keeping a tag from firing before it, and holding
 * a third-party embed until the visitor agrees are the parts a
 * regulator asks about — they cannot depend on AI-authored module JS
 * being right this time. Every pixel, though, should look like the site
 * it lives on: a banner carrying a plugin's fixed markup is the reason
 * every consent dialog on the web looks the same and none of them look
 * like the site behind it.
 *
 * So: the plugin ships a runtime (#449) that binds to documented
 * attributes, and a `consent_categories` list source (#447) the banner
 * module iterates. The AI writes the markup.
 *
 * ## Where the pieces live
 *
 *   cms_admin  plugin_consent_manager.categories  — the four categories
 *              plugin_consent_manager.settings    — policy version, retention
 *   cms_public plugin_consent_manager.consent_log — proof of consent
 *
 * Consent records are the evidence half of the obligation, so they live
 * in cms_public where the gateway can write them on a visitor request,
 * and they outlive deactivation (uninstall drops the schema — export
 * first; see `export_log`). They are personal data, so the AI sees them
 * only as counts (`consent_stats`); the rows are the Owner's.
 */

import {
  type ContentFeedCall,
  definePlugin,
  type ModuleDeferralSpec,
  type PluginAdminQuery,
  type PluginContextTier1,
  type RenderOwnRows,
  renderDistinctKey,
  VISITOR_CONSENT_HEADER,
  z,
} from "@caelo-cms/plugin-sdk";
import { unreviewedEmbedFindings } from "./audit.js";
import { type CategoryRow, DEFAULT_CATEGORIES } from "./categories.js";
import { consentLogCsv, consentLogPage, consentStats, describeConsentLog } from "./consent-log.js";
import { tagCspSources } from "./csp-sources.js";
import {
  CONSENT_VENDOR_FIELDS,
  consentPurposesOf,
  enabledTagCategories,
  usedCategoryKeys,
  vendorEntries,
} from "./declaration.js";
import { judgeDraft } from "./feed.js";
import {
  classifyHosts,
  type EmbedScan,
  gatedCategoryKeys,
  scanEmbeds,
  verdictFor,
} from "./guards.js";
import { DEFERRAL_PLACEHOLDERS, defaultPlaceholder, editorNotice } from "./placeholder.js";
import { CONSENT_COOKIE, RUNTIME_CSS, RUNTIME_JS, type RuntimeConfig } from "./runtime.js";
import { deferralReason, moduleHosts } from "./scan.js";
import { CONSENT_SKILLS } from "./skills.js";
import {
  adminQueryOf,
  bumpPolicyVersion,
  categoriesOf,
  cmsOf,
  type GuardRow,
  type SettingsRow,
  settingsOf,
} from "./storage.js";
import { addTag, bakeTags, listTags, removeTag, updateTagsMany } from "./tag-ops.js";
import { describeIssues, type TagRow } from "./tags.js";
import { CONSENT_TOOLS } from "./tools.js";

const SLUG = "consent-manager";
/**
 * Offers a list source field to a translating plugin. An attribute, not a
 * dependency: without that plugin running nobody reads it.
 */
const PER_LANGUAGE = { "international-site": { translate: true } };
const RECORD_ENDPOINT = `/api/plugin/${SLUG}/record_consent`;

/** A visitor's decision as the runtime posts it through the gateway. */
const recordConsentArgs = z
  .object({
    consentId: z.string().uuid(),
    granted: z
      .array(
        z
          .string()
          .max(64)
          .regex(/^[a-z][a-z0-9_-]*$/),
      )
      .max(32),
    policyVersion: z.number().int().positive(),
  })
  .strict();

/**
 * What the Owner may change in the consent panel. Retention has a floor
 * because a decision stays valid for the consent cookie's year: proof of
 * it must outlive it, or the log cannot demonstrate a consent still in use.
 */
const settingsArgs = z
  .object({
    retentionDays: z.number().int().min(365).max(3650),
    placeholderModuleSlug: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[a-z0-9][a-z0-9-]*$/, "must be a module slug"),
  })
  .strict();

/**
 * The module an operator decision is about, read fresh; refuses one with
 * no third-party host. One module, so one filtered read (#1214), not a
 * whole-site scan.
 */
async function embedToDecide(
  ctx: PluginContextTier1,
  op: string,
  moduleId: unknown,
): Promise<EmbedScan> {
  if (typeof moduleId !== "string" || !z.string().uuid().safeParse(moduleId).success) {
    throw new Error(
      `${op}: \`moduleId\` must be a module id (a uuid) — list_external_embeds shows them`,
    );
  }
  const [scan] = await scanEmbeds(ctx, [moduleId]);
  if (!scan || scan.hosts.length === 0) {
    throw new Error(
      `${op}: module ${moduleId} has no detected third-party host — nothing to decide. Run list_external_embeds to see what does.`,
    );
  }
  return scan;
}

/**
 * Store a decision about the hosts the module reaches now; the row may
 * not exist yet. A chat call is the AI's decision (an approved one is the
 * approver's), and the stored `decided_by` says so rather than crediting
 * the operator.
 */
async function recordEmbedVerdict(
  ctx: PluginContextTier1,
  scan: EmbedScan,
  decision: Pick<GuardRow, "category_key" | "status">,
): Promise<void> {
  const q = adminQueryOf(ctx);
  const decidedBy = ctx.invocation.origin === "chat" ? "ai" : "operator";
  const fields = { ...decision, detected_hosts: scan.hosts, decided_by: decidedBy };
  if (scan.guard) await q.update("module_guards", scan.guard.id, fields);
  else await q.insert("module_guards", { module_id: scan.moduleId, ...fields });
}

/** A render call's own rows (`renderOwnRows`), as the host passes them. */
const ownRowsArgs = {
  ownRows: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
  distinct: z.record(z.string(), z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))),
};

const deferralsArgs = z.object({
  modules: z.array(
    z.object({
      moduleId: z.string().uuid(),
      html: z.string(),
      css: z.string(),
      js: z.string(),
      fields: z.unknown(),
      contentValues: z.array(z.unknown()),
    }),
  ),
  ...ownRowsArgs,
});

const listSourcesArgs = z.object({ pageIds: z.array(z.string()), ...ownRowsArgs });

/** The key of the gated categories in a list-sources call's `distinct`. */
const GATED = renderDistinctKey({ table: "module_guards", column: "category_key" });

/**
 * The one settings row and the categories in display order, from a render
 * call's own rows. Missing means activation did not seed them
 * (`onActivate`), as {@link settingsOf} and {@link categoriesOf} say.
 */
function seededFrom(own: RenderOwnRows["ownRows"]): {
  settings: SettingsRow;
  categories: CategoryRow[];
} {
  const settings = (own.settings ?? [])[0] as unknown as SettingsRow | undefined;
  if (!settings)
    throw new Error("consent-manager: settings row missing — onActivate has not seeded it");
  const categories = [...((own.categories ?? []) as unknown as CategoryRow[])].sort(
    (a, b) => a.position - b.position,
  );
  if (categories.length === 0)
    throw new Error("consent-manager: no categories — onActivate has not seeded them");
  return { settings, categories };
}

/** A module the render-time gate withholds now, and why. */
interface Withheld {
  readonly scan: EmbedScan;
  /** A consent category key, or `unclassified` while nobody has ruled. */
  readonly reason: string;
}

/**
 * Every module the render-time gate would withhold right now — the same
 * `deferralReason` judgement, over the same scan `list_embeds` reports.
 * Reads the whole site: for the AI's tools, never for a render hook.
 */
async function withheldModules(ctx: PluginContextTier1): Promise<Withheld[]> {
  const out: Withheld[] = [];
  for (const scan of await scanEmbeds(ctx)) {
    const reason = deferralReason(scan.hosts, scan.guard, classifyHosts);
    if (reason !== null) out.push({ scan, reason });
  }
  return out;
}

/**
 * The categories the banner offers: required ones plus everything
 * something uses — a tag, a plugin's declared purpose, or a module a
 * stored verdict withholds behind it. Three reads however many categories,
 * tags or guards: the categories, and one distinct read each of the gated
 * and the tagged categories. Reads verdicts, not modules (#1214).
 */
async function offeredCategories(ctx: PluginContextTier1) {
  const q = adminQueryOf(ctx);
  const categories = await categoriesOf(q);
  const used = usedCategoryKeys(
    await consentPurposesOf(ctx),
    await gatedCategoryKeys(q),
    await enabledTagCategories(q),
  );
  return { categories, used };
}

/** Default placeholder module slug, seeded with the settings row. */
const DEFAULT_PLACEHOLDER_SLUG = "consent-placeholder";

/**
 * Write the create-time defaults — the one settings row and the default
 * categories — when they are missing. Runs from `onActivate`, on main:
 * render and visitor calls cannot write private storage, so the read
 * helpers below never seed (CMS_REQUIREMENTS §14.7). The host serializes
 * activations (#1144), so the check-then-insert below cannot race; an
 * install seeded twice before that collapses here to one settings row and
 * one category per key (the oldest of each), so its next build passes the
 * duplicate-id check of list sources.
 */
async function seedDefaults(q: PluginAdminQuery): Promise<void> {
  const settings = await q.list<string, { id: string }>("settings", {
    orderBy: "created_at",
    orderDir: "asc",
    limit: 1000,
  });
  if (settings.length === 0) {
    await q.insert("settings", {
      policy_version: 1,
      retention_days: 365,
      placeholder_module_slug: DEFAULT_PLACEHOLDER_SLUG,
    });
  }
  for (const extra of settings.slice(1)) await q.delete("settings", extra.id);

  const categories = await q.list<string, { id: string; key: string }>("categories", {
    orderBy: "created_at",
    orderDir: "asc",
    limit: 1000,
  });
  if (categories.length === 0) {
    for (const c of DEFAULT_CATEGORIES) {
      await q.insert("categories", {
        key: c.key,
        display_name: c.displayName,
        description: c.description,
        required: c.required,
        position: c.position,
      });
    }
    return;
  }
  const seen = new Set<string>();
  for (const c of categories) {
    if (seen.has(c.key)) await q.delete("categories", c.id);
    else seen.add(c.key);
  }
}

export default definePlugin<PluginContextTier1>({
  slug: SLUG,
  version: "0.3.0",
  tier: 1,
  requestedCapabilities: [
    "cms_admin_schema",
    "chat_runner_tools",
    "cms_admin",
    "change_journal",
    // #1843 — the content feed: module and content changes with their
    // content and this plugin's rows, instead of reading them itself.
    "page_output",
    "background_workers",
    "list_sources",
    "consent_provider",
    // #1729 — the runtime on every page and the withheld modules: the
    // grant every plugin needs for them (one plugin model).
    "client_assets",
  ],

  /** Proof of consent. Written by the gateway on a visitor request. */
  schema: {
    consent_log: {
      /** Random, from the consent cookie itself; see `describeConsentLog`. */
      consent_id: "uuid",
      granted: "jsonb",
      policy_version: "int",
      created_at: "timestamp",
    },
  },

  /** #1387 — the site's cookie declaration; no column here is personal or secret. */
  aiReadableTables: ["categories", "settings", "module_guards", "tags"],
  adminSchema: {
    categories: {
      key: "string",
      display_name: "string",
      description: "text",
      required: "bool",
      position: "int",
      created_at: "timestamp",
    },
    settings: {
      policy_version: "int",
      retention_days: "int",
      placeholder_module_slug: "string",
      /** Last change to the cookie declaration; the date the privacy page shows. */
      declaration_updated_at: "timestamp",
      /**
       * #1269 — when `value_hosts` was first filled on main. Unused since
       * #1843 (the content feed's full pass fills them); kept, as a column
       * of an installed schema is never dropped by a release.
       */
      value_hosts_filled_at: "timestamp_nullable",
      created_at: "timestamp",
    },
    /**
     * One verdict per module that reaches a third party. `pending`
     * means the scanner found a host nobody has ruled on yet — and a
     * pending module is WITHHELD, because "we have not decided" and
     * "it is fine" must not render the same.
     */
    module_guards: {
      module_id: "ref:modules:cascade",
      category_key: "string",
      detected_hosts: "jsonb",
      status: "enum:pending,gated,allowed",
      decided_by: "string",
      created_at: "timestamp",
    },
    /**
     * #1269 — the third-party hosts in content values: one row per
     * instance, key and host (value-hosts.ts), so a verdict reads no
     * instance. An instance without an external URL has no row.
     */
    value_hosts: {
      module_id: "uuid",
      instance_id: "uuid",
      key: "string",
      host: "string",
      created_at: "timestamp",
    },
    tags: {
      name: "string",
      vendor: "string",
      category_key: "string",
      script_src: "text",
      inline_snippet: "text",
      position: "enum:head,body_end",
      /** Required for `necessary`; the audit trail for claiming a tag
       *  may run before anyone is asked. */
      justification: "text",
      enabled: "bool",
      /** Validated vendor ids (`{measurementId}`) a known vendor's code is built from. */
      config: "jsonb",
      /** `[{name, pattern?, lifetime, purpose}]` — declared, and deleted on withdrawal. */
      cookies: "jsonb",
      /** Recipient, seat, purpose, legal basis, third country, transfer basis, privacy URL. */
      vendor_info: "jsonb",
      /** Where it runs: path globs, page ids, template ids, locales. */
      scope: "jsonb",
      updated_at: "timestamp",
      created_at: "timestamp",
    },
  },

  /**
   * #1292 — the consent log is paged and swept by time; guards are read
   * by module (a `ref:` column, indexed by the host), by verdict and
   * category, and paged by creation time; tags by name and category.
   */
  indexes: {
    schema: { consent_log: [["created_at"]] },
    adminSchema: {
      settings: [["created_at"]],
      categories: [["position"], ["created_at"]],
      module_guards: [["status", "category_key"], ["created_at"]],
      value_hosts: [["instance_id"], ["module_id"]],
      tags: [["name"], ["category_key", "enabled"]],
    },
  },

  /** Only the record itself. Everything else is the Owner's. */
  publicOperations: [
    {
      name: "record_consent",
      kind: "write",
      input: recordConsentArgs,
      // E4 (#1332, P6): a consent click writes one row and is answered by
      // the banner on every page; the rate limit alone guards it. Asking a
      // proof-of-work first would delay the very decision the banner waits
      // for, and a forged row proves nothing a visitor did not choose.
      captcha: "none",
      rateLimit: { max: 20, windowSeconds: 60 },
      writes: ["consent_log"],
      // #1340 — declared, run by the host. A consent row is evidence: one
      // with a category or policy version the site never offered is worse
      // than none, because it looks like proof. The record holds the
      // decision and the consent cookie's own random id, nothing that
      // identifies the visitor anywhere else.
      run: {
        action: "insert",
        table: "consent_log",
        values: {
          consent_id: { from: "input", field: "consentId" },
          granted: { from: "input", field: "granted", distinct: true },
          policy_version: { from: "input", field: "policyVersion" },
        },
        checks: [
          {
            check: "equals-row",
            field: "policyVersion",
            source: { table: "settings", of: "adminSchema" },
            column: "policy_version",
            refusal:
              "record_consent: the policy version is not the current one; the visitor must be asked again",
          },
          {
            check: "all-in",
            field: "granted",
            source: { table: "categories", of: "adminSchema" },
            column: "key",
            refusal: "record_consent: unknown consent categories",
          },
        ],
        answer: { recorded: true },
      },
    },
  ],
  /**
   * #1340 — the rule core applies in the gateway (which purpose sits under
   * which category, under which policy version), computed from this and
   * the purposes the active plugins declare, without running this plugin.
   */
  consentProvider: {
    policyVersion: { table: "settings", column: "policy_version" },
    strictness: ["functional", "analytics", "marketing"],
  },
  /** #1332 — the proof of consent is an inbox: visitors write it, only the admin reads it. */
  tableKinds: { consent_log: "inbox" },

  /**
   * What the API gateway may read of the private storage (#635): the
   * current policy version (the consent rule + `record_consent`'s version
   * check) and the category keys (`record_consent` rejects unknown ones).
   * The gateway has no cms_admin login; the admin publishes exactly these
   * columns into cms_public. Tags, guards and descriptions stay private.
   */
  visitorProjection: {
    settings: ["policy_version"],
    categories: ["key", "position"],
  },

  /**
   * The banner iterates this instead of receiving markup from the
   * plugin, so it looks like the site it lives on. Placing that module
   * in the LAYOUT covers every page from one placement.
   */
  listSources: [
    {
      name: "consent_categories",
      label: "Consent categories",
      description:
        "The consent categories a visitor can accept or decline, in display order. Always non-empty while the plugin runs.",
      node: {
        label: "Consent category",
        fields: [
          { name: "key", label: "Key", type: "text", required: true, maxLength: 64 },
          // Offered to a translating plugin, the wording only: `key`,
          // `required` and `used` are what a visitor's decision means and
          // stay out of an overlay's reach (#1323). Inert without one.
          { name: "label", label: "Label", type: "text", required: true, ext: PER_LANGUAGE },
          {
            name: "description",
            label: "Description",
            type: "text",
            maxLength: 2000,
            ext: PER_LANGUAGE,
          },
          { name: "required", label: "Always on", type: "boolean" },
          { name: "used", label: "Controls something on this site", type: "boolean" },
        ],
      },
    },
    {
      name: "consent_vendors",
      label: "Cookie declaration",
      description:
        "Every recipient of visitor data and the cookies it sets, grouped by consent category, with the date the declaration last changed. For the privacy page's cookie table.",
      node: { label: "Recipient", fields: CONSENT_VENDOR_FIELDS },
    },
  ],
  listSourcesOperation: "consent_data_lists",

  /**
   * Which modules core must withhold (#450). A module whose third-party
   * host has no verdict yet is withheld too — see feed.ts and `consent_deferrals`.
   */
  deferralsOperation: "consent_deferrals",
  /** What a verdict names (#1729): reviewed markup, filled with escaped text. */
  deferralPlaceholders: DEFERRAL_PLACEHOLDERS,

  /**
   * #1843 — the render hooks read nothing themselves: their rows come with
   * each chunk. Deferrals get the verdicts of the chunk's modules and the
   * settings and categories (placeholder, labels); the banner's lists the
   * categories, settings and tags, and the gated categories in one
   * distinct read.
   */
  renderOwnRows: {
    deferrals: {
      byItem: [{ table: "module_guards", key: "module_id" }],
      tables: ["settings", "categories"],
    },
    listSources: {
      tables: ["categories", "settings", "tags"],
      distinct: [{ table: "module_guards", column: "category_key", where: { status: "gated" } }],
    },
  },

  /**
   * Keeps each module's verdict current after the write that changed it,
   * on that write's branch (#1214, #1267), from the content feed's draft
   * feed (#1843): each module and content-instance change comes with its
   * content and this plugin's rows for it (feed.ts). Its full pass judges
   * every module of main on activation and with a new version.
   */
  contentFeed: {
    operation: "consent_feed",
    subscriptions: [
      {
        name: "modules",
        feed: "draft",
        items: "modules",
        // A chat's embed is judged on its branch, before its Stage.
        lines: "all",
        ownRows: [
          { table: "module_guards", key: "module_id" },
          { table: "value_hosts", key: "module_id" },
        ],
      },
      {
        name: "shared_content",
        feed: "draft",
        items: "sharedContent",
        lines: "all",
        ownRows: [{ table: "value_hosts", key: "instance_id" }],
        // An instance deleted while the plugin did not follow (inactive,
        // or its cursor behind the journal) comes at the end of a full
        // pass as its deletion would have: its hosts go and its module is
        // judged again (Codex on #1845). Without it the pass judged the
        // module with the gone instance's hosts and then only removed them.
        goneFrom: [{ table: "value_hosts", column: "instance_id" }],
      },
    ],
  },

  /**
   * A pending module blocks Publish live: one whole-site call per Stage
   * audit (`site_audit`). A withheld module leaves nothing in a built page
   * that a page finding could point at, and one decision resolves it on
   * every page it is placed on.
   */
  siteAuditOperation: "site_audit",

  workers: [
    // No scheduled embed scan (#1269): the change consumer judges every
    // committed module and instance change, and its rebuild the rest.
    // Keeping consent evidence forever is itself a data-protection
    // problem, so the window is enforced rather than documented.
    { name: "consent-log-retention", cron: "17 3 * * *", operationName: "prune_log" },
  ],

  // The modules a site already has were written before anyone could tell
  // this plugin about them: the content feed's full pass judges them all
  // after activation, and the draft feed keeps them current after that.
  onActivate: async (ctx) => {
    await seedDefaults(adminQueryOf(ctx));
  },

  /**
   * The runtime and its stylesheet (#449), reviewed with the plugin
   * (#1729): the same bytes on every build. The site's categories and tags
   * reach it as build data (`consent_build_data`).
   */
  clientFiles: { "runtime.js": RUNTIME_JS, "runtime.css": RUNTIME_CSS },
  buildDataOperation: "consent_build_data",

  operations: {
    /**
     * The runtime's data for one build (#1729): this site's categories and
     * tags, baked rather than fetched because the runtime has to decide
     * whether a tag may fire before anything else loads. `csp` is what the
     * tags reach, each tag an Owner approval (`add_tracking_tag`).
     */
    consent_build_data: async (ctx) => {
      const q = adminQueryOf(ctx);
      const settings = await settingsOf(q);
      // Only what the banner offers can be granted: "accept all" must not
      // record consent to a category the visitor was never shown, or a
      // plugin activated later would run under a consent nobody gave.
      const { categories: all, used } = await offeredCategories(ctx);
      const categories = all.filter((c) => c.required || used.has(c.key));
      const tags = await bakeTags(ctx);
      const data: RuntimeConfig = {
        slug: SLUG,
        policyVersion: settings.policy_version,
        recordEndpoint: RECORD_ENDPOINT,
        consentHeader: VISITOR_CONSENT_HEADER,
        categories: categories.map((c) => ({
          key: c.key,
          displayName: c.display_name,
          required: c.required,
        })),
        tags,
      };
      return { data, csp: tagCspSources(tags) };
    },

    /**
     * The visitor's decision. The ONLY operation reachable from the
     * gateway; it takes no identity from the caller beyond what the
     * gateway itself resolved.
     */
    consent_data_lists: async (ctx, args) => {
      // Its rows come with the call (renderOwnRows.listSources): no read here.
      const { pageIds, ownRows, distinct } = listSourcesArgs.parse(args);
      const purposes = await consentPurposesOf(ctx);
      const { settings, categories } = seededFrom(ownRows);
      const tags = (ownRows.tags ?? []) as unknown as TagRow[];
      const used = usedCategoryKeys(
        purposes,
        new Set((distinct[GATED] ?? []).filter((k): k is string => typeof k === "string")),
        new Set(tags.filter((t) => t.enabled).map((t) => t.category_key)),
      );
      // Only real choices (#1129): the required categories, told rather
      // than asked, plus the ones something on the site is pinned to.
      // The category key is the entry id: stable across renders, and the
      // same thing the banner's data-consent-category hook names.
      const entries = categories
        .filter((c) => c.required || used.has(c.key))
        .map((c) => ({
          id: c.key,
          values: {
            key: c.key,
            label: c.display_name,
            description: c.description,
            required: c.required,
            used: used.has(c.key),
          },
        }));
      const vendors = vendorEntries({ categories, tags, purposes, settings });
      // The same lists on every page: the banner is site chrome, and a
      // per-page answer would invite placing it per page.
      const sources: Record<string, Record<string, unknown[]>> = {};
      for (const id of pageIds) {
        sources[id] = { consent_categories: entries, consent_vendors: vendors };
      }
      return { sources };
    },

    /** Everything the AI needs to set the banner up, in one call. */
    consent_status: async (ctx) => {
      const q = adminQueryOf(ctx);
      const declared = await consentPurposesOf(ctx);
      const settings = await settingsOf(q);
      const withheld = await withheldModules(ctx);
      const { categories, used } = await offeredCategories(ctx);
      // What visitors do not see right now (#1123): reported here so the
      // AI can tell the operator straight after activation, before they
      // find a missing header themselves.
      const withheldNow = withheld.map(({ scan, reason }) => ({
        moduleId: scan.moduleId,
        moduleSlug: scan.moduleSlug,
        hosts: scan.hosts,
        status: reason === "unclassified" ? "pending" : "gated",
        ...(reason === "unclassified" ? {} : { category: reason }),
        siteChrome: scan.siteChrome,
      }));
      return {
        policyVersion: settings.policy_version,
        retentionDays: settings.retention_days,
        categories: categories.map((c) => ({
          key: c.key,
          displayName: c.display_name,
          description: c.description,
          required: c.required,
          // Only used and required categories reach the banner's list.
          used: used.has(c.key),
        })),
        withheldNow,
        ...(withheldNow.some((w) => w.siteChrome)
          ? {
              withheldNote:
                "Site chrome (header, footer, navigation) is withheld: on EVERY page visitors see nothing in its place (pending) or a consent placeholder (gated). Tell the operator now, then resolve each module with classify_external_embed (or allow_external_embed, which asks the Owner to approve).",
            }
          : {}),
        consentLog: describeConsentLog(settings.retention_days),
        bannerContract: {
          list: "{{#consent_categories}}…{{/consent_categories}} with key, label, description, required, used — only the required categories and the ones something on the site uses",
          declaration:
            "{{#consent_vendors}}…{{/consent_vendors}} with category, category_label, category_first, vendor, vendor_seat, purpose, legal_basis, third_country, transfer_basis, privacy_policy (link), cookies, updated — the cookie declaration for the privacy page",
          hooks: [
            "data-consent-banner (the dialog root)",
            'data-consent-category="<key>" (a checkbox)',
            "data-consent-accept-all",
            "data-consent-reject-all",
            "data-consent-save",
            "data-consent-open (re-open it later)",
          ],
          placement: "Put the banner module in the site LAYOUT — one placement covers every page.",
        },
        // The cookies the site's own code sets, so the banner's category
        // copy and the privacy policy can name them (#677): this plugin's
        // decision cookie, plus whatever the active plugins declare
        // (`consentPurposes`). Registered tags add their vendors' cookies
        // on top.
        siteCookies: [
          {
            name: CONSENT_COOKIE,
            category: "necessary",
            lifetime: "1 year",
            purpose: "Remembers the visitor's consent choice.",
          },
          ...declared.flatMap((p) =>
            p.cookies.map((c) => ({
              name: c.name,
              category: p.category,
              lifetime: c.lifetime,
              purpose: c.purpose,
              declaredBy: p.pluginSlug,
            })),
          ),
        ],
      };
    },

    /**
     * Rewrite a category's operator-facing copy. The keys themselves are
     * fixed: they are what tags and withheld modules refer to, so
     * renaming one would orphan every reference to it.
     */
    describe_categories: async (ctx, args) => {
      const { categories } = args as {
        categories?: Array<{ key?: unknown; displayName?: unknown; description?: unknown }>;
      };
      if (!Array.isArray(categories) || categories.length === 0) {
        throw new Error("describe_categories: pass at least one category");
      }
      const q = adminQueryOf(ctx);
      const existing = await categoriesOf(q);
      let updated = 0;
      for (const c of categories) {
        if (typeof c.key !== "string") throw new Error("describe_categories: `key` is required");
        const row = existing.find((r) => r.key === c.key);
        if (!row) {
          throw new Error(
            `describe_categories: no category "${c.key}". The keys are fixed (${existing.map((r) => r.key).join(", ")}) because tags and withheld modules refer to them.`,
          );
        }
        const patch: Record<string, unknown> = {};
        if (typeof c.displayName === "string") patch.display_name = c.displayName;
        if (typeof c.description === "string") patch.description = c.description;
        if (Object.keys(patch).length === 0) continue;
        await q.update("categories", row.id, patch);
        updated += 1;
      }
      return { updated };
    },

    /**
     * Core asks which modules to withhold; this answers.
     *
     * `pending` withholds too: a module whose vendor nobody has ruled
     * on is not known to be harmless, and rendering it while the
     * question is open would send the request this whole mechanism
     * exists to hold back. But the visitor cannot answer that question,
     * so a pending module is omitted from the built page altogether; the
     * editor preview shows a notice in its place, and the Stage audit
     * blocks Publish live until it is resolved (`site_audit`).
     */
    consent_deferrals: async (_ctx, args) => {
      // The chunk's verdicts, settings and categories come with the call
      // (renderOwnRows.deferrals): read once per chunk by the host (#1843).
      const { modules, ownRows } = deferralsArgs.parse(args);
      const { settings, categories } = seededFrom(ownRows);
      const labelOf = new Map(categories.map((c) => [c.key, c.display_name]));
      const deferrals: Record<string, ModuleDeferralSpec> = {};
      const reaching = modules
        .map((m) => ({ moduleId: m.moduleId, hosts: moduleHosts(m) }))
        .filter((m) => m.hosts.length > 0);
      const guards = new Map(
        ((ownRows.module_guards ?? []) as unknown as GuardRow[]).map((g) => [g.module_id, g]),
      );
      for (const { moduleId, hosts } of reaching) {
        const reason = deferralReason(hosts, guards.get(moduleId), classifyHosts);
        if (reason === null) continue;
        if (reason === "unclassified") {
          deferrals[moduleId] = { reason, omit: true, editorNotice: editorNotice(hosts) };
          continue;
        }
        const label = labelOf.get(reason);
        if (label === undefined) {
          throw new Error(
            `consent_deferrals: module ${moduleId} is gated under category "${reason}", which does not exist (categories: ${[...labelOf.keys()].join(", ")}). Re-classify it with classify_external_embed.`,
          );
        }
        deferrals[moduleId] = {
          reason,
          placeholderModuleSlug: settings.placeholder_module_slug,
          placeholder: defaultPlaceholder(reason, label),
        };
      }
      return { deferrals };
    },

    /**
     * The Stage audit's whole-site call (./audit.ts): one read of the
     * pending verdicts the draft feed keeps current, and the modules they
     * name. Read-only, main line.
     */
    site_audit: async (ctx) => {
      const pending = await adminQueryOf(ctx).readAll<string, GuardRow>("module_guards", {
        status: "pending",
      });
      if (pending.length === 0) return { findings: [] };
      const ids = [...new Set(pending.map((g) => g.module_id))];
      const modules: { id: string; slug: string; kind: string }[] = [];
      for (let i = 0; i < ids.length; i += 1000) {
        const r = await cmsOf(ctx).call<{ modules: { id: string; slug: string; kind: string }[] }>(
          "modules.list",
          { moduleIds: ids.slice(i, i + 1000) },
        );
        modules.push(...r.modules);
      }
      const byId = new Map(pending.map((g) => [g.module_id, g]));
      return {
        findings: unreviewedEmbedFindings(
          modules.map((m) => ({
            moduleId: m.id,
            moduleSlug: m.slug,
            siteChrome: m.kind === "chrome",
            hosts: byId.get(m.id)?.detected_hosts ?? [],
            reason: "unclassified",
          })),
        ),
      };
    },

    /**
     * The content feed (feed.ts): module and content-instance changes on
     * their branch, and the full pass on main, with this plugin's rows for
     * them; the answer is the verdicts and value hosts to store there.
     */
    consent_feed: async (_ctx, args) => {
      const call = args as ContentFeedCall;
      if (call.feed !== "draft")
        throw new Error(
          `consent_feed: the consent-manager subscribes to the draft feed only, not "${call.feed}"`,
        );
      return judgeDraft(call);
    },

    // Read-only: reports the verdict every module would get now, stored
    // or not, so the list is never older than what the render gate
    // withholds — without a read tool writing author data.
    list_embeds: async (ctx) => {
      const embeds = [];
      for (const scan of await scanEmbeds(ctx)) {
        const verdict = verdictFor(scan);
        if (verdict === null) continue;
        embeds.push({
          moduleId: scan.moduleId,
          moduleSlug: scan.moduleSlug,
          hosts: verdict.detected_hosts,
          status: verdict.status,
          category: verdict.category_key,
          decidedBy: verdict.decided_by,
        });
      }
      return { embeds };
    },

    // Only the direction that keeps a module withheld until consent. A
    // category every visitor is in (`necessary`) renders the module for
    // everyone, which is allow_embed's decision and needs its approval.
    classify_embed: async (ctx, args) => {
      const { moduleId, category } = args as { moduleId?: unknown; category?: unknown };
      const q = adminQueryOf(ctx);
      const scan = await embedToDecide(ctx, "classify_embed", moduleId);
      const consentCategories = (await categoriesOf(q)).filter((c) => !c.required);
      if (typeof category !== "string" || !consentCategories.some((c) => c.key === category)) {
        throw new Error(
          `classify_embed: \`category\` must be one of ${consentCategories.map((c) => c.key).join(", ")}. To render the module for every visitor without consent, use allow_external_embed (it asks the Owner to approve).`,
        );
      }
      await recordEmbedVerdict(ctx, scan, { category_key: category, status: "gated" });
      return { moduleId, status: "gated", category };
    },

    // The loosening direction: the module renders for every visitor,
    // before any consent. A §11.A tool (approvalMode), so a chat reaches
    // this only through the Owner's click, and the approver sees the
    // hosts they let through — which must be exactly the ones the module
    // reaches now, or the approval would cover requests nobody named.
    allow_embed: async (ctx, args) => {
      const { moduleId, moduleSlug, hosts } = args as {
        moduleId?: unknown;
        moduleSlug?: unknown;
        hosts?: unknown;
      };
      if (typeof moduleId !== "string") throw new Error("allow_embed: `moduleId` is required");
      const scan = await embedToDecide(ctx, "allow_embed", moduleId);
      if (moduleSlug !== scan.moduleSlug) {
        throw new Error(
          `allow_embed: module ${moduleId} is "${scan.moduleSlug}", not ${JSON.stringify(moduleSlug)}. Pass the slug list_external_embeds reports.`,
        );
      }
      const named = Array.isArray(hosts) ? [...hosts].map(String).sort() : [];
      if (JSON.stringify(named) !== JSON.stringify(scan.hosts)) {
        throw new Error(
          `allow_embed: module "${scan.moduleSlug}" reaches ${scan.hosts.join(", ")} now, not ${named.join(", ") || "nothing"}. Call list_external_embeds again and ask for approval of exactly those hosts.`,
        );
      }
      await recordEmbedVerdict(ctx, scan, {
        category_key: scan.guard?.category_key ?? "marketing",
        status: "allowed",
      });
      return { moduleId, status: "allowed" };
    },

    add_tag: async (ctx, args) => addTag(ctx, args),
    update_tags_many: async (ctx, args) => updateTagsMany(ctx, args),
    list_tags: async (ctx) => listTags(ctx),
    remove_tag: async (ctx, args) => removeTag(ctx, args),

    /** How visitors decide, in aggregate (#1131) — counts only, never a record. */
    consent_stats: async (ctx, args) => {
      const { categories, used } = await offeredCategories(ctx);
      return consentStats(ctx.query, args, categories, used);
    },

    /**
     * The evidence half of the obligation: who consented to what, when.
     *
     * Returned as CSV text rather than written to a file, because the
     * operator's next step is always to hand it to someone — a DPO, an
     * auditor, a form — and a path inside the install is not that.
     *
     * Deactivating the plugin stops it running; UNINSTALL drops its
     * schema and takes these rows with it. Export before that, not
     * after: there is no recovery path once the schema is gone.
     *
     * No AI tool reaches it: the rows are personal data, so only the
     * Owner exports them, from the admin panel.
     */
    export_log: async (ctx) => consentLogCsv(ctx.query),

    /** One newest-first page of the log for the Owner's consent panel. */
    list_log: async (ctx, args) => consentLogPage(ctx.query, args),

    /** The settings the Owner edits in the consent panel. */
    get_settings: async (ctx) => {
      const settings = await settingsOf(adminQueryOf(ctx));
      return {
        retentionDays: settings.retention_days,
        placeholderModuleSlug: settings.placeholder_module_slug,
        policyVersion: settings.policy_version,
      };
    },

    set_settings: async (ctx, args) => {
      const parsed = settingsArgs.safeParse(args);
      if (!parsed.success) throw new Error(describeIssues("set_settings", parsed.error));
      const q = adminQueryOf(ctx);
      const settings = await settingsOf(q);
      await q.update("settings", settings.id, {
        retention_days: parsed.data.retentionDays,
        placeholder_module_slug: parsed.data.placeholderModuleSlug,
      });
      return { retentionDays: parsed.data.retentionDays };
    },

    /**
     * Drop records past the retention window.
     *
     * Keeping consent evidence forever is itself a data-protection
     * problem, so the window is data the operator sets rather than a
     * constant nobody revisits.
     */
    prune_log: async (ctx) => {
      const q = adminQueryOf(ctx);
      const settings = await settingsOf(q);
      const cutoff = Date.now() - settings.retention_days * 24 * 60 * 60 * 1000;
      // Oldest first, a batch at a time, until the oldest remaining
      // record is inside the window. A single capped pass per day never
      // caught up on a site recording more decisions than the cap.
      const batch = 1000;
      let deleted = 0;
      for (;;) {
        const oldest = (await ctx.query.list("consent_log", {
          limit: batch,
          orderBy: "created_at",
          orderDir: "asc",
        })) as unknown as Array<{ id: string; created_at: string | Date }>;
        let reachedWindow = false;
        for (const row of oldest) {
          // Compare instants, not strings. The driver hands back a Date
          // (or a Postgres timestamp string, whose format differs from an
          // ISO one) and lexical comparison across those two silently
          // deletes records that are well inside the window.
          const at = new Date(row.created_at).getTime();
          if (!Number.isFinite(at)) {
            throw new Error(`prune_log: unreadable created_at on consent record ${row.id}`);
          }
          if (at >= cutoff) {
            reachedWindow = true;
            break;
          }
          await ctx.query.delete("consent_log", row.id);
          deleted += 1;
        }
        if (reachedWindow || oldest.length < batch) break;
      }
      return { deleted, cutoff: new Date(cutoff).toISOString() };
    },

    /**
     * Re-ask everyone. Separate from `describe_categories` because
     * rewording a description is cosmetic while invalidating consent
     * puts the banner back in front of every visitor.
     */
    bump_policy_version: async (ctx) => ({
      policyVersion: await bumpPolicyVersion(adminQueryOf(ctx)),
    }),
  },

  /**
   * The Owner's view of the consent log. `privacy.view`, which only the
   * Owner role holds: the log is personal data, so editors and the AI see
   * the aggregate `consent_stats` and nothing row by row.
   */
  adminPanels: [
    {
      slug: "consent",
      title: "Consent",
      description:
        "How visitors answer the cookie banner, the record of every decision, and how long it is kept.",
      icon: "shield-check",
      permission: "privacy.view",
      sections: [
        {
          kind: "stats",
          id: "rates",
          title: "Last 30 days",
          description:
            'Share of decisions; "accept all" means every optional category the banner offers now.',
          operation: "consent_stats",
          args: { days: 30 },
          items: [
            { key: "decisions", label: "Decisions", format: "number" },
            { key: "acceptAll.percent", label: "Accept all (%)", format: "number", decimals: 1 },
            { key: "rejectAll.percent", label: "Reject all (%)", format: "number", decimals: 1 },
            { key: "custom.percent", label: "Custom choice (%)", format: "number", decimals: 1 },
          ],
        },
        {
          kind: "stats",
          id: "categories",
          title: "Per category, last 30 days",
          operation: "consent_stats",
          args: { days: 30 },
          entriesKey: "categoryShares",
        },
        {
          kind: "table",
          id: "log",
          title: "Consent log",
          description:
            "Every decision, newest first: the proof of consent an authority or a data protection officer asks for.",
          operation: "list_log",
          rowsKey: "rows",
          rowKey: "id",
          emptyMessage: "No decisions recorded yet.",
          columns: [
            { key: "recordedAt", label: "Recorded", format: "datetime" },
            { key: "consentId", label: "Consent id", format: "code" },
            { key: "policyVersion", label: "Policy version", format: "number" },
            { key: "granted", label: "Granted", format: "list" },
          ],
          paging: {
            pageSize: 50,
            limitArg: "limit",
            // The last row's own timestamp is the cursor: `list_log` cuts each
            // page at a millisecond boundary, so it equals its `nextBefore`.
            cursor: { arg: "before", key: "recordedAt" },
            hasMoreKey: "hasMore",
          },
          download: {
            label: "Download CSV",
            operation: "export_log",
            csvKey: "csv",
            filename: "consent-log.csv",
          },
        },
        {
          kind: "settings",
          id: "settings",
          title: "Settings",
          readOperation: "get_settings",
          writeOperation: "set_settings",
          submitLabel: "Save",
          successMessage: "Saved. Records older than {retentionDays} days are deleted nightly.",
          fields: [
            {
              arg: "retentionDays",
              valueKey: "retentionDays",
              label: "Keep records for (days)",
              description:
                "At least a year: a decision stays valid for a year, and its record has to prove it for that long.",
              input: "number",
              required: true,
              integer: true,
              min: 365,
              max: 3650,
            },
            {
              arg: "placeholderModuleSlug",
              valueKey: "placeholderModuleSlug",
              label: "Placeholder module",
              description: "The module shown in place of an embed until the visitor agrees.",
              input: "text",
              required: true,
              maxLength: 120,
            },
          ],
        },
      ],
    },
  ],

  tools: CONSENT_TOOLS,

  skills: CONSENT_SKILLS,
});
