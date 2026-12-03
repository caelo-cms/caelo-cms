// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-forms — forms visitors send, the inbox they land in,
 * and the team's mail about each new message.
 *
 * #1829 — a form is a module the AI writes (`skills.ts`), worded with
 * site texts and styled with the theme; the plugin's runtime sends it
 * (`runtime.ts`, through `clientFiles`). What visitors may send is read
 * from that module's markup by `save_forms` (`contract.ts`) and stored as
 * the form's definition: draft state like the module, released to the
 * staging site with the Stage and to the live site with Publish live. The
 * gateway holds every message to the released definition (the `fields`
 * column of `form_submissions`). The Stage audit (`audit.ts`) blocks
 * Publish live while a form's markup and its definition differ.
 *
 * Storage (manifest format 2, `tables.ts`, docs/plugin-tables.md):
 *   forms               publish release: each form's fields and mail setting
 *   form_submissions    collect: what visitors sent, collected into the
 *                       admin within the hour, live and staging (test) rows.
 *                       No visitor id: a message is answered by what it
 *                       says, so the plugin declares no consent purpose.
 *   form_notifications  admin only: who gets each form's mails
 *
 * Mails (`mails.ts`): `new_submission`, sent by the gateway when a message
 * arrives, to the form's addresses, the visitor as Reply-To.
 *
 * Operations:
 *   submit                       PUBLIC, declared and run by the host (#1340).
 *   save_forms / list_forms / delete_forms        the registered forms.
 *   list_submissions / mark_read / archive / set_submission_status / summarize
 *                                the inbox (`inbox.ts`).
 *   list_form_notifications / set_form_notifications(_panel) /
 *   clear_form_notifications     who gets the mails (`notifications.ts`).
 *   write_hints                  core's hook after a module write by the AI.
 *   audit_findings               core's whole-site call in every Stage audit.
 */

import { HONEYPOT_FIELD_NAME } from "@caelo-cms/plugin-component-kit";
import { definePlugin, type PluginContextTier1, z } from "@caelo-cms/plugin-sdk";
import { MAX_FIELDS } from "./contract.js";
import { archive, listSubmissions, markRead, setSubmissionStatus, summarize } from "./inbox.js";
import { formsMails } from "./mails.js";
import {
  clearFormNotifications,
  listFormNotifications,
  setFormNotifications,
  setFormNotificationsFromPanel,
} from "./notifications.js";
import { FORMS_PANELS } from "./panels.js";
import {
  auditFindings,
  deleteForms,
  listForms,
  saveForms,
  writeHintsOperation,
} from "./registry.js";
import { FORMS_RUNTIME_JS, RUNTIME_CSS } from "./runtime.js";
import { FORMS_SKILLS } from "./skills.js";
import { FORMS_TABLES } from "./tables.js";
import { FORMS_TOOLS } from "./tools.js";

/** Longest value one form field takes. */
const MAX_FIELD_VALUE = 10_000;
/** The team mails one site may send a day (the Owner sees it when approving). */
const MAX_DAILY_MAILS = 500;

/**
 * The visitor's submission (#1332): validated by the host before `submit`
 * runs. The answers are checked against the form's released fields
 * afterwards (the `fields` column), because only the stored form knows them.
 */
const submitInput = z
  .object({
    formSlug: z.string().min(1).max(120),
    /** The page the form sits on (`{{page.id}}` in the module); the runtime always sends it. */
    pageId: z.string().uuid(),
    data: z
      .record(
        z.string().min(1).max(64),
        z.union([z.string().max(MAX_FIELD_VALUE), z.number(), z.boolean(), z.null()]),
      )
      .refine((d) => Object.keys(d).length <= MAX_FIELDS, `at most ${MAX_FIELDS} fields`),
    [HONEYPOT_FIELD_NAME]: z.string().max(500).optional(),
  })
  .strict();

export default definePlugin<PluginContextTier1>({
  slug: "forms",
  version: "3.0.0",
  tier: 1,
  manifestFormat: 2,
  requestedCapabilities: [
    "cms_admin",
    "ai_provider",
    "chat_runner_tools",
    "client_assets",
    "companion_skills",
    "email",
  ],
  capabilityReasons: {
    cms_admin:
      "Reads the modules a form is written in, to register its fields and to check them at every Stage.",
    ai_provider: "Lets the site's AI sum up what visitors sent, on request.",
    chat_runner_tools:
      "Gives the AI tools to register forms, to read and sort what visitors sent, and to ask the Owner who gets the mails.",
    client_assets:
      "Sends the forms on the site's pages (runtime.js) and keeps their spam trap field out of sight (runtime.css).",
    companion_skills: "Teaches the AI how to put a form on a page in every language of the site.",
    email:
      "Mails the addresses the Owner set for a form about each new message, so the team can answer from its own mailbox.",
  },
  requires: ["email"],
  capabilityConstraints: { email: { maxDailySends: MAX_DAILY_MAILS } },
  schema: {},
  tables: FORMS_TABLES,
  mails: formsMails,
  /** Visitor-facing surface (default deny). */
  publicOperations: [
    {
      name: "submit",
      kind: "write",
      input: submitInput,
      rateLimit: { max: 10, windowSeconds: 60 },
      reads: [],
      writes: ["form_submissions"],
      // #1340 — declared, run by the host: the answers must fit the form's
      // released fields (no field the form lacks, every required one
      // filled, an email field holding an address, a choice the form
      // offers). A filled spam trap gets the answer of a real submission,
      // so the bot learns nothing, and nothing is stored. No refusal names
      // the form's slug (P6).
      run: {
        action: "insert",
        table: "form_submissions",
        values: {
          form_slug: { from: "input", field: "formSlug" },
          page_id: { from: "input", field: "pageId" },
          data: { from: "input", field: "data" },
        },
        honeypot: {
          field: HONEYPOT_FIELD_NAME,
          store: "nothing",
          answer: { submissionId: "00000000-0000-0000-0000-000000000000" },
        },
        answer: { submissionId: { from: "inserted-id" } },
      },
    },
  ],
  operations: {
    save_forms: saveForms,
    list_forms: listForms,
    delete_forms: deleteForms,
    list_submissions: listSubmissions,
    mark_read: markRead,
    archive,
    set_submission_status: setSubmissionStatus,
    summarize,
    list_form_notifications: listFormNotifications,
    set_form_notifications: setFormNotifications,
    set_form_notifications_panel: setFormNotificationsFromPanel,
    clear_form_notifications: clearFormNotifications,
    write_hints: writeHintsOperation,
    audit_findings: auditFindings,
  },
  writeHintsOperation: "write_hints",
  // #1843 — a whole-site check (every form module against the registered
  // definitions): one call per Stage audit.
  siteAuditOperation: "audit_findings",
  clientFiles: { "runtime.js": FORMS_RUNTIME_JS, "runtime.css": RUNTIME_CSS },
  skills: FORMS_SKILLS,
  adminPanels: FORMS_PANELS,
  tools: FORMS_TOOLS,
});
