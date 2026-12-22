// SPDX-License-Identifier: MPL-2.0

/**
 * The forms panel in the admin (rendered by core from this declaration):
 * the inbox, the registered forms, and who gets each form's mails.
 *
 * The inbox shows both sites' messages; one sent on the staging site is
 * marked "Test data" and the Live/Test filter narrows the list (#1857).
 */

import type { PluginAdminPanel } from "@caelo-cms/plugin-sdk";
import { MAX_NOTIFY_ADDRESSES } from "./tables.js";

/** The plugin's admin panels. */
export const FORMS_PANELS: PluginAdminPanel[] = [
  {
    slug: "submissions",
    title: "Form submissions",
    description: "Messages visitors sent through your forms, and who gets them by mail.",
    icon: "inbox",
    permission: "settings.write",
    sections: [
      {
        kind: "table",
        id: "inbox",
        title: "Inbox",
        description:
          "New messages arrive as new; mark them read or archive them once handled. Messages sent on the staging site are test data.",
        operation: "list_submissions",
        args: { limit: 200 },
        rowsKey: "submissions",
        rowKey: "id",
        emptyMessage: "No submissions in this view.",
        environments: { arg: "environment" },
        filters: [
          {
            arg: "status",
            label: "Status",
            allLabel: "All",
            options: [
              { value: "new", label: "New" },
              { value: "read", label: "Read" },
              { value: "archived", label: "Archived" },
              { value: "spam", label: "Spam" },
            ],
          },
        ],
        columns: [
          { key: "form_slug", label: "Form", format: "text" },
          { key: "created_at", label: "Submitted", format: "datetime" },
          {
            key: "status",
            label: "Status",
            format: "badge",
            badgeVariants: { new: "default", read: "secondary", spam: "destructive" },
          },
          { key: "data", label: "Data", format: "json" },
        ],
        rowActions: [
          {
            id: "mark-read",
            label: "Mark read",
            operation: "mark_read",
            variant: "secondary",
            rowArgs: { submissionId: "id" },
            when: [{ key: "status", in: ["new"] }],
            successMessage: "Marked as read.",
          },
          {
            id: "archive",
            label: "Archive",
            operation: "archive",
            variant: "outline",
            rowArgs: { submissionId: "id" },
            when: [{ key: "status", notIn: ["archived"] }],
            successMessage: "Archived.",
          },
        ],
        bulkActions: [
          {
            id: "read-selected",
            label: "Mark selected read",
            operation: "set_submission_status",
            args: { status: "read" },
            idsArg: "submissionIds",
            variant: "secondary",
            successMessage: "Marked {updated} submissions as read.",
          },
          {
            id: "archive-selected",
            label: "Archive selected",
            operation: "set_submission_status",
            args: { status: "archived" },
            idsArg: "submissionIds",
            variant: "outline",
            successMessage: "Archived {updated} submissions.",
          },
          {
            id: "spam-selected",
            label: "Mark selected as spam",
            operation: "set_submission_status",
            args: { status: "spam" },
            idsArg: "submissionIds",
            variant: "destructive",
            successMessage: "Marked {updated} submissions as spam.",
          },
        ],
      },
      {
        kind: "table",
        id: "forms",
        title: "Forms",
        description:
          "The forms on your site and the fields each one accepts. Ask the AI to add or change a form.",
        operation: "list_forms",
        rowsKey: "forms",
        emptyMessage:
          "No forms yet. Ask the AI for one, for example a contact form on your contact page.",
        columns: [
          { key: "slug", label: "Form", format: "text" },
          { key: "fields", label: "Fields", format: "json" },
          { key: "mail", label: "Mail", format: "text" },
          { key: "updatedAt", label: "Changed", format: "datetime" },
        ],
      },
      {
        kind: "table",
        id: "notifications",
        title: "Mail notifications",
        description:
          "Who gets a mail for each new message. A change applies to the live site with the next Publish live.",
        operation: "list_form_notifications",
        rowsKey: "notifications",
        rowKey: "formSlug",
        emptyMessage: "No form sends mails yet. Messages arrive only here.",
        columns: [
          { key: "formSlug", label: "Form", format: "text" },
          { key: "addresses", label: "Addresses", format: "json" },
        ],
        rowActions: [
          {
            id: "stop-mails",
            label: "Stop mails",
            operation: "clear_form_notifications",
            variant: "outline",
            rowArgs: { formSlug: "formSlug" },
            successMessage: "This form's messages are no longer mailed.",
          },
        ],
      },
      {
        kind: "form",
        id: "notify",
        title: "Mail a form's messages",
        description: `Up to ${MAX_NOTIFY_ADDRESSES} addresses get a mail for each new message of the form. Replying to the mail answers the visitor.`,
        operation: "set_form_notifications_panel",
        fields: [
          {
            arg: "formSlug",
            label: "Form",
            input: "text",
            required: true,
            placeholder: "enquiry",
            maxLength: 64,
          },
          {
            arg: "addresses",
            label: "Addresses",
            input: "textarea",
            required: true,
            placeholder: "team@example.com, sales@example.com",
            maxLength: 2000,
          },
        ],
        submitLabel: "Save addresses",
        successMessage: "Saved. Mails go to these addresses from the next Publish live.",
      },
    ],
  },
];
