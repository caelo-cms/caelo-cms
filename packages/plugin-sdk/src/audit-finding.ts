// SPDX-License-Identifier: MPL-2.0

/**
 * The shape of one Stage-audit finding a plugin contributes: through its
 * content feed answers (`ContentFeedAnswer.findings`, #1843) or its
 * `siteAuditOperation`. Its own file so the content feed's answer and the
 * plugin definition share it.
 */

import { z } from "zod";

/**
 * Epic #1107 — one Stage-audit finding a plugin contributes: a page's
 * finding in its content feed answer, or any finding of its
 * `siteAuditOperation` (see {@link PluginDefinition.siteAuditOperation}).
 * Core files it under the rule `plugin.<slug>/<rule>` in the same audit
 * report as its own checks: an `error` blocks Publish live until fixed or
 * accepted by the Owner, `warning` / `info` are reported.
 */
export const pluginAuditFinding = z
  .object({
    /** Lower-case kebab words (`translation-missing`). */
    rule: z.string().regex(/^[a-z][a-z0-9-]{0,59}$/),
    severity: z.enum(["error", "warning", "info"]),
    /** A page of the staged build (one of the `pages` passed in); absent = site-wide. */
    pageId: z.string().uuid().optional(),
    /**
     * AI-actionable: lead with a short label before the first colon
     * ("Translation missing: …"), then what is wrong and why it matters.
     */
    message: z.string().min(1).max(1000),
    /**
     * The AI tool that fixes it (the plugin's own or a core tool) and one
     * sentence of how. `tool` is a tool name as a model calls it (letters,
     * digits, `_` and `-`, the names AI providers accept), never free text.
     */
    fix: z
      .object({
        tool: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,80}$/, "a tool name: letters, digits, _ and -, at most 80"),
        hint: z.string().min(1).max(500),
      })
      .strict()
      .optional(),
  })
  .strict();

export type PluginAuditFinding = z.infer<typeof pluginAuditFinding>;
