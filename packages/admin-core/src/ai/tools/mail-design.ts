// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part C — the AI's mail tools (docs/dev/mail.md).
 *
 * The operator says "the confirmation mail should look like our site" or
 * "tell the visitor we answer within two days"; these tools let the AI do
 * it without asking which plugin or which template (CLAUDE.md §1A):
 * `get_mail_design` lists every mail the active plugins send, with when it
 * goes out, to whom, its template and the placeholders it may use.
 *
 * The frame and the templates are draft state: they reach the gateways
 * with a Stage and the live site with Publish live. The gateways' sender
 * and caps are §11.A settings (`propose_set_gateway_mail`); their keys are
 * pasted by a human in Settings → Email and never pass through a tool.
 */

import { execute } from "@caelo-cms/query-api";
import {
  getMailDesignToolInput,
  previewMailToolInput,
  proposeSetGatewayMailToolInput,
  sendTestMailToolInput,
  setMailFrameToolInput,
  setMailTemplatesManyToolInput,
  untrustedToolResult,
} from "@caelo-cms/shared";
import { z } from "zod";
import type { getMailDesignOp } from "../../ops/mail/design.js";
import type { getGatewayMailOp } from "../../ops/mail/gateway.js";
import { describeError, toolError } from "./_describe-error.js";
import { makeProposeTool } from "./_make-propose-tool.js";
import { makeReadTool } from "./_make-read-tool.js";
import type { ToolDefinitionWithHandler } from "./dispatch.js";
import { generateInputSchema } from "./generate-input-schema.js";

type OpValue<O extends { output: z.ZodType }> = z.infer<O["output"]>;

/** A tool that runs one mail op and words its result (a write, unlike makeReadTool). */
function mailOpTool<I>(args: {
  name: string;
  description: string;
  opName: string;
  input: z.ZodType<I>;
  format: (value: unknown) => string;
}): ToolDefinitionWithHandler<I> {
  return {
    name: args.name,
    description: args.description,
    schema: args.input,
    inputSchema: generateInputSchema(args.input),
    handler: async (ctx, input, toolCtx) => {
      const r = await execute(toolCtx.registry, toolCtx.adapter, ctx, args.opName, input);
      if (!r.ok) return toolError(r.error, `${args.opName} failed: ${describeError(r.error)}`);
      return { ok: true, content: args.format(r.value), value: r.value };
    },
  };
}

export const getMailDesignTool = makeReadTool({
  name: "get_mail_design",
  description:
    "Read how the site's mails look: the frame around every mail (on the active theme) and, per active plugin, each mail it sends: when, to whom, the plugin's template, the site's own version (siteTemplate, null = the plugin's is used) and the placeholders it may use.\n" +
    "USE BEFORE set_mail_frame, set_mail_templates_many, preview_mail and send_test_mail, and when the operator asks what the site mails. `plugin` narrows to one plugin.",
  opName: "mail_design.get",
  input: getMailDesignToolInput,
  format: (value) => JSON.stringify(value as OpValue<typeof getMailDesignOp>),
});

export const setMailFrameTool = mailOpTool({
  name: "set_mail_frame",
  description:
    "Set the HTML frame around every mail the site sends: header with the logo, footer with the address, colours of the site. One frame per site, on the active theme.\n" +
    "RULES: exactly one {{content}} (where each mail's body goes); besides it only {{site.name}}, {{site.url}}, {{site.logo_url}}. Inline styles only (mail clients drop <style> and classes); no script, form, iframe or svg; images and links over https. A table layout at most 600px wide renders in every client. null = the neutral default frame.\n" +
    "It is draft state like every theme change: the gateways send with it after the next Stage (staging) and Publish live (live). Check the result with preview_mail.",
  opName: "mail_design.set_frame",
  input: setMailFrameToolInput,
  format: () =>
    "Frame saved. Call preview_mail on one mail to see it; it reaches the gateways with the next Stage and Publish live.",
});

export const setMailTemplatesManyTool = mailOpTool({
  name: "set_mail_templates_many",
  description:
    "Set the site's own subject and text of declared mails, or reset them to the plugin's (`reset: true`). Several mails in ONE call; all are checked before any is saved.\n" +
    "USE FOR: the operator wants a mail worded differently (tone, a promise, a signature). Read the mail first (get_mail_design): it lists the placeholders each mail may use; any other {{…}} is refused.\n" +
    "SHAPE: {items:[{plugin, mail, subject, text:[paragraph, …], html?}]}. `text` is the plain-text body (1 to 20 paragraphs); `html` is optional, inside the frame, inline styles only. Team mails show the visitor's input through {{visitor_input}}; never copy row values into the subject.\n" +
    "Draft state on this chat's branch: the gateways send it after the next Stage and Publish live.",
  opName: "mail_design.set_templates_many",
  input: setMailTemplatesManyToolInput,
  format: (value) => {
    const v = value as { set: number; reset: number };
    return `${v.set} set, ${v.reset} reset. Check one with preview_mail; they reach the gateways with the next Stage and Publish live.`;
  },
});

export const previewMailTool = makeReadTool({
  name: "preview_mail",
  description:
    "Render one declared mail in the frame, as the draft has it, with sample data (or your `values`, keyed `row.<column>` / `values.<name>`). Returns subject, HTML, text, or the findings that stop it from rendering. Sends nothing.\n" +
    "USE AFTER set_mail_frame or set_mail_templates_many, to check the result. To see it in a real inbox, send_test_mail.",
  opName: "mail_design.preview",
  input: previewMailToolInput,
  format: (value) => {
    const v = value as {
      subject: string | null;
      html: string | null;
      text: string | null;
      findings: string[];
    };
    return v.findings.length > 0
      ? `The mail does not render: ${v.findings.join("; ")}`
      : JSON.stringify({ subject: v.subject, text: v.text, html: v.html });
  },
});

export const sendTestMailTool = mailOpTool({
  name: "send_test_mail",
  description:
    "Send one declared mail, as the draft renders it with sample data, to the person you work for (their account's address), its subject marked [Test]. Uses the admin's mail transport; counts against the site's hourly mail cap.\n" +
    "USE WHEN the operator wants to see a mail in their inbox. Never to anyone else: there is no recipient argument.",
  opName: "mail_design.send_test",
  input: sendTestMailToolInput,
  format: (value) => {
    const v = value as { sentTo: string; subject: string };
    return `Sent "${v.subject}" to ${v.sentTo}.`;
  },
});

const getGatewayMailInput = z.object({}).strict();

export const getGatewayMailTool: ToolDefinitionWithHandler<z.infer<typeof getGatewayMailInput>> = {
  name: "get_gateway_mail",
  description:
    "Read how the live and the staging gateway send the mails visitors trigger (form, comment, sign-up mails): sender, SMTP server, caps (per address per 24h, all mails per hour, team mails per hour before the team gets one summary), which kind of key is stored (never the key), and the live gateway's last 24 hours (sent, failed, not set up, over a cap, held back).\n" +
    "USE BEFORE propose_set_gateway_mail, and when visitors' mails are reported missing (no key, no sender, a cap, or send errors).",
  schema: getGatewayMailInput,
  inputSchema: generateInputSchema(getGatewayMailInput),
  handler: async (ctx, input, toolCtx) => {
    const r = await execute(toolCtx.registry, toolCtx.adapter, ctx, "gateway_mail.get", input);
    if (!r.ok) return toolError(r.error, `gateway_mail.get failed: ${describeError(r.error)}`);
    const settings = r.value as OpValue<typeof getGatewayMailOp>;
    const h = await execute(toolCtx.registry, toolCtx.adapter, ctx, "gateway_mail.health", {});
    // The ledger is written by the public gateway: untrusted data (#635).
    const health = h.ok
      ? untrustedToolResult(h.value)
      : `the live gateway's ledger could not be read: ${describeError(h.error)}`;
    return {
      ok: true,
      content: `${JSON.stringify(settings)}\nLive gateway, last 24 hours: ${health}`,
      value: settings,
    };
  },
};

export const proposeSetGatewayMailTool = makeProposeTool({
  toolName: "propose_set_gateway_mail",
  opName: "owner_settings.propose_set_gateway_mail",
  pendingQueuePath: "/settings/owner-settings/pending",
  when:
    "Propose one gateway's sender address, sender name or caps for the mails visitors trigger. Read the current values first (get_gateway_mail); send ONLY what changes.\n" +
    "USE FOR: the operator names a sender or a cap, or a cap refused mails they want sent. Never propose a number or address the operator did not name.\n" +
    "DO NOT USE FOR: the key (only a human pastes it, in Settings → Email: tell the operator), the SMTP server (Settings → Email), the admin's own transport (propose_set_email_config).",
  schema: proposeSetGatewayMailToolInput,
  summarize: (_input, preview) => String(preview.summary ?? "gateway mail settings change"),
});
