// SPDX-License-Identifier: MPL-2.0

/**
 * `submit_plugin` — the AI writes a plugin against the SDK and submits it
 * for the Owner's approval (CMS_REQUIREMENTS §14). The AI submits; a human
 * Owner activates and grants. It never edits plugins shipped with Caelo.
 */

import { fetchInLoopHints } from "@caelo-cms/plugin-sandbox";
import { externallyRequestable, externallyUnavailableDeclarations } from "@caelo-cms/plugin-sdk";
import { execute } from "@caelo-cms/query-api";
import { type SubmitPluginToolInput, submitPluginToolInput } from "@caelo-cms/shared";
import { describeError, toolError } from "./_describe-error.js";
import type { ToolDefinitionWithHandler } from "./dispatch.js";

export const submitPluginTool: ToolDefinitionWithHandler<SubmitPluginToolInput> = {
  name: "submit_plugin",
  description:
    "Submit a plugin you wrote for validation + the Owner's approval. USE when the operator needs behaviour no existing tool or module gives (form storing entries, booking list, private notes tool, a list kept up to date from another website).\n" +
    "CORE RULES:\n" +
    "- TWO-STEP: validates and queues only. The Owner approves the exact source at /settings/plugins (/settings/plugins/installations if it requests access) — say it is submitted for approval; never claim it is active.\n" +
    "- `slug` and `version` must equal the manifest's.\n" +
    "- Storage: set `manifestFormat: 2` and declare each table once in `tables` with its `direction`: `collect` (visitors insert; rows reach the plugin within `within`), `both` (visitor state with check columns), `publish` (`when: release|now`, the columns visitors read) or `adminOnly` (`draft: true|false`). The plugin reads and writes them with `ctx.adminQuery`; they need no grant. Writes from a chat stay in the chat until it is published.\n" +
    "- Extra access must be requested + explained: `chat_runner_tools` for chat-callable tools (declare `tools`, each named `<slug_with_underscores>__<name>`); a reason per capability in `capabilityReasons`. The Owner sees every tool name + description verbatim — describe honestly what each does.\n" +
    // #1729 — generated from the status record, so it never offers a grant
    // a runtime-installed plugin cannot get.
    `- Requestable capabilities: ${externallyRequestable()}. Any other is refused.\n` +
    `- Not available yet, refused: ${externallyUnavailableDeclarations()}.\n` +
    "- `ai_provider` needs a daily cap: `capabilityConstraints.ai_provider.maxDailyCostMicrocents` (100000000 = $1). `email` sends the plugin's declared `mails` (`ctx.email.send({ mail, … })`, needs `capabilityConstraints.email.maxDailySends`), from a worker, the Owner panel or an approved tool call; no free-form mail.\n" +
    "- Site content a plugin works through page by page: subscribe in `contentFeed` (Caelo reads once and hands each call its pages and your rows keyed to them); never read storage or core data per item in a loop. Submitting measures each feed handler on sites of 50 and 5,000 pages; the Owner cannot approve one whose cost per page grows, and the result names reads inside loops as writing hints.\n" +
    // #1880 — undeclared, a render point works but makes every Stage of the
    // site build every page: a mistake nothing reports at submission.
    "- A render point (head entries, list sources, content variants, share images, …) declares what it reads in `renderOwnRows.<point>`: its rows by page, group, language or key, whole small tables, and its core reads. The call gets those rows (`args.ownRows`, read them with `renderRowsQuery(ctx.adminQuery, args)`) and may read nothing else. Undeclared, every change of the plugin's data builds every page of the site at the next Stage.\n" +
    // #1990 — plugin code has no network; without this line the model writes a fetch the validator refuses.
    "- Data from another website: never fetch in code. Declare `externalSources: [{name, description, url (public https, no key), schedule (cron, runs >= 15 min apart), maxBytes, operation, fills, key, mode: mirror|append, maxRows}]` + `external_data`. Caelo fetches; `operation` reads `await ctx.source.text()` and returns `{rows}` for the table `fills` (adminOnly or publish release, `indexes: [[key]]`, written by nothing else). `mirror` removes rows the document drops.\n" +
    "- Result has validationErrors[]; on failure read each `hint`, fix the source, resubmit in the same turn.",
  schema: submitPluginToolInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["slug", "version", "manifest", "source"],
    properties: {
      slug: { type: "string", pattern: "^[a-z][a-z0-9-]*$", maxLength: 55, description: "Unique." },
      version: {
        type: "string",
        pattern: "^\\d+\\.\\d+\\.\\d+(-[a-z0-9.]+)?$",
        maxLength: 40,
      },
      manifest: {
        type: "object",
        additionalProperties: true,
        description:
          "{slug, version, tier: 2, manifestFormat: 2, tables, operations, optional tools, requestedCapabilities, capabilityReasons, publicOperations, component}. tables: {<name>: {description, columns: {<col>: uuid|string|text|int|bool|timestamp|timestamp_nullable|email|hash|jsonb|enum:a,b}, direction, indexes?: [[col, …]], visitors?: {insert: [cols], update?: [cols]}, retention?: {live: '30d'|'forever'}, dailyCap?}}; collect and both tables need visitors, retention and dailyCap. publicOperations entries are {name, kind: read|write, captcha: required|none, inputJsonSchema, reads, writes, rateLimit?: {max, windowSeconds}, run}; a run inserts into a collect or both table, lists a published table or runs a core block.",
      },
      source: {
        type: "string",
        minLength: 1,
        maxLength: 4_000_000,
        description:
          "Full JS module; default export = the plugin definition. Sandboxed: import ONLY @caelo-cms/plugin-sdk; no fetch, Deno, dynamic import, eval/Function (nor calling a `.constructor`) or SQL; never alias or pass globalThis (write `globalThis.X` directly).",
      },
    },
  },
  handler: async (ctx, input, toolCtx) => {
    const result = await submit(ctx, input, toolCtx);
    // #1843 — the writing hint: refuses nothing; the measurement before
    // activation refuses a feed handler whose cost per page grows.
    const hints = fetchInLoopHints(input.source).map((h) => `- ${h.hint}`);
    return hints.length === 0
      ? result
      : {
          ...result,
          content: `${result.content}\n\nWriting hints (fix before the Owner activates it):\n${hints.join("\n")}`,
        };
  },
};

/** Submit the package (the tool's work before its writing hints). */
async function submit(
  ctx: Parameters<ToolDefinitionWithHandler<SubmitPluginToolInput>["handler"]>[0],
  input: SubmitPluginToolInput,
  toolCtx: Parameters<ToolDefinitionWithHandler<SubmitPluginToolInput>["handler"]>[2],
): Promise<{ ok: boolean; content: string }> {
  if (input.manifest.slug !== input.slug || input.manifest.version !== input.version)
    return {
      ok: false,
      content: "submit_plugin failed: slug and version must match the manifest.",
    };
  if (
    Array.isArray(input.manifest.requestedCapabilities) &&
    input.manifest.requestedCapabilities.length > 0
  ) {
    const staged = await execute(
      toolCtx.registry,
      toolCtx.adapter,
      ctx,
      "plugins.stage_installation",
      {
        manifest: input.manifest,
        source: input.source,
        origin: "runtime-authored",
      },
    );
    if (!staged.ok)
      return toolError(staged.error, `submit_plugin failed: ${describeError(staged.error)}`);
    const { feedCost, refusal, unfinished } = staged.value as {
      feedCost: string[];
      refusal: string | null;
      unfinished: string | null;
    };
    // #1845 — the measurement before activation ran with the submission:
    // an artifact it refuses cannot be approved, so the AI that wrote it
    // gets the verdict and the next step now, not the Owner at approval.
    if (refusal !== null)
      return {
        ok: false,
        content: `Submitted plugin ${input.slug} v${input.version}, but the Owner cannot approve it as it is: ${refusal}. Fix it and submit a new version.`,
      };
    if (unfinished !== null)
      return {
        ok: false,
        content: `Submitted plugin ${input.slug} v${input.version}, but its measurement before activation could not finish: ${unfinished}. Submit the same package again in a minute; the Owner cannot approve it until it is measured.`,
      };
    return {
      ok: true,
      content: `Submitted plugin ${input.slug} v${input.version} for installation review. An Owner must review its exact source and grant each requested capability at /settings/plugins/installations. The package has not been activated.${feedCost.length > 0 ? `\n${feedCost.join("\n")}` : ""}`,
    };
  }
  const r = await execute(toolCtx.registry, toolCtx.adapter, ctx, "plugins.submit", input);
  if (!r.ok) {
    return toolError(r.error, `submit_plugin failed: ${describeError(r.error)}`);
  }
  const { pluginId, status, validationErrors } = r.value as {
    pluginId: string;
    status: string;
    validationErrors: Array<{ kind: string; hint: string; snippet?: string }>;
  };
  if (status === "awaiting_activation") {
    return {
      ok: true,
      content:
        `Submitted plugin ${input.slug} v${input.version} (id=${pluginId}). Status: awaiting_activation. ` +
        `An Owner must click Approve at /settings/plugins to activate. The plugin is NOT active yet.`,
    };
  }
  const errorList = validationErrors
    .map((e, i) => `  ${i + 1}. [${e.kind}] ${e.hint}${e.snippet ? ` — near: ${e.snippet}` : ""}`)
    .join("\n");
  return {
    ok: true,
    content:
      `Submitted plugin ${input.slug} v${input.version} (id=${pluginId}). Status: draft (validation failed).\n\n` +
      `Validator returned ${validationErrors.length} structured error${validationErrors.length === 1 ? "" : "s"}:\n${errorList}\n\n` +
      `Fix the source per each hint and resubmit. Plugins may import ONLY from "@caelo-cms/plugin-sdk".`,
  };
}
