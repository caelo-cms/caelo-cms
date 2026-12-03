// SPDX-License-Identifier: MPL-2.0

/**
 * The forms plugin's tables (manifest format 2, docs/plugin-tables.md).
 *
 * - `forms` (publish release): one row per form, the fields `save_forms`
 *   read from the form's markup. Draft state like the module that shows
 *   the form: the staging site accepts a change with the next Stage, the
 *   live site with Publish live, and the gateway holds every submission to
 *   the released fields (the `fields` column of `form_submissions`).
 * - `form_submissions` (collect): what visitors sent. The gateway writes it
 *   in the outside database; the admin collects every row within the hour
 *   and keeps it, with `environment` (`staging` rows are test messages).
 *   `status` is the team's and never comes from outside: empty means new.
 * - `form_notifications` (admin only, no draft, `writes: "approved"`): who
 *   gets a mail for each new message of a form. The host takes a write
 *   only from a call a person approved or from the plugin's admin page
 *   (`notifications.ts`); the release freezes it for the gateway's team
 *   mail (`mails.ts`).
 *
 * The names are the format-1 names: the loader's legacy step finds an
 * install's tables by name, so the old inbox's rows are collected into the
 * new table and the registered forms stay where they are.
 */

import type { PluginTables } from "@caelo-cms/plugin-sdk";

/** Most addresses one form's mails go to. */
export const MAX_NOTIFY_ADDRESSES = 5;

/** The plugin's tables. */
export const FORMS_TABLES = {
  forms: {
    description:
      "One row per form: the fields the site accepts, read from the form's markup by save_forms, and whether its mails carry the answers.",
    columns: {
      slug: "string",
      schema_json: "jsonb",
      module_id: "string",
      mail_answers: "bool",
      updated_at: "timestamp",
    },
    direction: { publish: { when: "release", columns: ["slug", "schema_json"] } },
    indexes: [["slug"]],
  },
  form_submissions: {
    description:
      "What visitors sent through a form. status is the team's: empty until someone marks the message read, archived or spam.",
    columns: {
      form_slug: "string",
      page_id: "uuid",
      data: {
        fields: { table: "forms", key: "slug", definition: "schema_json", rowKey: "form_slug" },
      },
      status: "enum:read,archived,spam",
    },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["form_slug", "page_id", "data"] },
    team: { update: ["status"] },
    // Messages are the operator's records: kept, as they were before.
    retention: { live: "forever" },
    dailyCap: 5000,
    // The inbox reads newest first, by status or form; `environment`
    // leads the host's own (environment, created_at) index.
    indexes: [["created_at"], ["status", "created_at"], ["form_slug", "created_at"]],
  },
  form_notifications: {
    description:
      "Who gets a mail for each new message of a form (up to 5 addresses). Only the Owner sets it.",
    columns: {
      form_slug: "string",
      addresses: { list: "email", max: MAX_NOTIFY_ADDRESSES },
    },
    direction: { adminOnly: { draft: false } },
    // A wrong address hands visitor data to a stranger, and a sent mail
    // cannot be called back: only a person's decision changes it.
    writes: "approved",
    indexes: [["form_slug"]],
  },
} as const satisfies PluginTables;
