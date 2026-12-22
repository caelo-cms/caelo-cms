// SPDX-License-Identifier: MPL-2.0

/**
 * The consent manager's tables (manifest format 2, docs/plugin-tables.md).
 *
 * - `consent_log` is the proof of consent. Visitors write it through the
 *   gateway (`record_consent`) into the public database, and the admin
 *   collects it within the hour. Decisions made on the staging site are
 *   kept as test data and deleted after 7 days. Live decisions are kept
 *   for the Owner's retention window (`settings.retention_days`, enforced
 *   by the `prune_log` worker); the declared `retention.live` is the
 *   longest window the Owner may set.
 * - `settings` and `categories` are what the gateway checks a decision
 *   against (the current policy version, the category keys) and what the
 *   gateway's consent rule reads (`consentProvider`). They are released
 *   with Publish live, so a new policy version reaches visitors together
 *   with the built pages whose banner asks for it: a page built before
 *   the release keeps posting the version the gateway still accepts.
 * - `module_guards`, `value_hosts` and `tags` are the editors' draft, as
 *   before: a chat's change stays on its branch until Stage.
 *
 * The names are the format-1 names: the loader's legacy step finds an
 * install's existing rows by name.
 */

import type { PluginTables } from "@caelo-cms/plugin-sdk";

/** The longest retention the Owner may set (the panel's maximum). */
export const MAX_RETENTION_DAYS = 3650;

/** The most consent categories one decision can grant (the gateway's input limit). */
export const MAX_GRANTED_CATEGORIES = 32;

export const CONSENT_TABLES = {
  consent_log: {
    description:
      "Proof of consent: one row per decision a visitor made in the cookie banner (date and time, the categories granted, the policy version, the random id of the consent cookie). Personal data: only the Owner reads rows.",
    columns: {
      /** Random, from the consent cookie itself; see `describeConsentLog`. */
      consent_id: "uuid",
      granted: { list: "string", max: MAX_GRANTED_CATEGORIES, maxLength: 64 },
      policy_version: "int",
    },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["consent_id", "granted", "policy_version"] },
    // The retention worker deletes records past the Owner's window.
    team: { delete: true },
    retention: { live: `${MAX_RETENTION_DAYS}d` },
    // A decision is one click per browser and policy version; a flood
    // beyond this is no visitor's decision.
    dailyCap: 100_000,
    // The log is paged and swept by time, across both environments.
    indexes: [["created_at"]],
  },
  categories: {
    description:
      "The consent categories a visitor can grant (necessary, functional, analytics, marketing): the fixed key, the wording the banner shows and the display order.",
    columns: {
      key: "string",
      display_name: "string",
      description: "text",
      required: "bool",
      position: "int",
    },
    direction: { publish: { when: "release", columns: ["key", "position"] } },
    indexes: [["position"], ["created_at"]],
  },
  settings: {
    description:
      "The one settings row: the current consent policy version, how long decisions are kept, the placeholder shown in place of withheld embeds, and when the cookie declaration last changed.",
    columns: {
      policy_version: "int",
      retention_days: "int",
      placeholder_module_slug: "string",
      /** Last change to the cookie declaration; the date the privacy page shows. */
      declaration_updated_at: "timestamp",
    },
    direction: { publish: { when: "release", columns: ["policy_version"] } },
    indexes: [["created_at"]],
  },
  module_guards: {
    description:
      "One verdict per module that reaches a third party: pending (nobody has ruled yet, so the module is withheld), gated (withheld until the visitor grants the category) or allowed (renders for everyone).",
    columns: {
      module_id: "ref:modules:cascade",
      category_key: "string",
      detected_hosts: "jsonb",
      status: "enum:pending,gated,allowed",
      decided_by: "string",
    },
    direction: { adminOnly: { draft: true } },
    indexes: [["status", "category_key"], ["created_at"]],
  },
  value_hosts: {
    description:
      "The third-party hosts in content values: one row per content instance, key and host, so a verdict reads no instance.",
    columns: { module_id: "uuid", instance_id: "uuid", key: "string", host: "string" },
    direction: { adminOnly: { draft: true } },
    indexes: [["instance_id"], ["module_id"]],
  },
  tags: {
    description:
      "The tracking tags the site loads after consent: vendor, category, the ids their code is built from, the cookies they set, the vendor data for the cookie declaration and where they run.",
    columns: {
      name: "string",
      vendor: "string",
      category_key: "string",
      script_src: "text",
      inline_snippet: "text",
      position: "enum:head,body_end",
      /** Required for `necessary`; the audit trail for claiming a tag may run before anyone is asked. */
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
    },
    direction: { adminOnly: { draft: true } },
    indexes: [["name"], ["category_key", "enabled"]],
  },
} as const satisfies PluginTables;
