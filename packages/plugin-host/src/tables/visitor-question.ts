// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a site-assistant question kept as plugin data: the gateway
 * stores each question of a conversation whose `ai-chat` operation
 * declares `questions` (SDK `ai-chat-operations.ts`) while it answers the
 * turn.
 *
 * The store is an insert run like any visitor write (`public-run-host.ts`),
 * built from the declaration: the Owner's switch (`onlyIf` a released
 * config leaf), the personal-data patterns that store nothing (`drop`),
 * the value checks and the table's door. So a question gets no path into
 * the plugin's data that a public operation lacks.
 */

import type {
  AiChatOperationManifest,
  PluginContextTier1,
  PublicOperationDef,
} from "@caelo-cms/plugin-sdk";
import { z } from "zod";
import { makePluginContext } from "../capabilities.js";
import { hostInfra, isPluginDisabled, loadedPlugins } from "../dispatch.js";
import { runDeclaredPublicOperation } from "../public-run-host.js";
import { format2Tables } from "./definition.js";
import { isTooManyTodayError } from "./door.js";

/** What became of a question. */
export type VisitorQuestionOutcome =
  /** The operation declares no `questions`, or its plugin is not running. */
  | "not-kept"
  /** Stored, or answered without storing by the switch or a drop pattern. */
  | "done"
  /** The table's door is closed for today. */
  | "too-many-today";

/**
 * Keep one visitor question of the parsed `ai-chat` operation `op`. Throws
 * on a failure the declaration cannot explain (the caller logs it; the
 * visitor's turn goes on).
 */
export async function recordVisitorQuestion(opts: {
  readonly slug: string;
  readonly op: AiChatOperationManifest;
  readonly question: string;
  readonly lang: string;
}): Promise<VisitorQuestionOutcome> {
  const kept = opts.op.questions;
  if (!kept) return "not-kept";
  const plugin = loadedPlugins.bySlug(opts.slug);
  if (!plugin || isPluginDisabled(opts.slug)) return "not-kept";
  const tables = format2Tables(plugin.definition);
  const decl = tables?.[kept.table];
  if (!tables || !decl)
    throw new Error(
      `visitor question: "${opts.slug}" keeps questions in "${kept.table}", which its tables do not declare`,
    );
  const withLang = decl.visitors?.insert.includes("lang") === true;
  const op: PublicOperationDef = {
    name: opts.op.name,
    kind: "write",
    captcha: "none",
    input: z.object({ question: z.string(), lang: z.string() }).strict(),
    reads: [],
    writes: [kept.table],
    run: {
      action: "insert",
      table: kept.table,
      values: {
        question: { from: "input", field: "question" },
        ...(withLang ? { lang: { from: "input", field: "lang" } } : {}),
      },
      ...(kept.onlyIf
        ? { onlyIf: { config: kept.onlyIf.config, equals: kept.onlyIf.equals, answer: {} } }
        : {}),
      ...(kept.drop
        ? { drop: { fields: ["question"], patterns: kept.drop.patterns, answer: {} } }
        : {}),
      answer: {},
    },
  };
  const ctx = (await makePluginContext({
    plugin,
    infra: hostInfra(),
    invocation: { origin: "visitor", actorId: "visitor" },
    visitorContext: {
      visitorId: null,
      sessionToken: null,
      captcha: { enforced: false, proofVerified: false },
    },
    publicOperation: op,
  })) as PluginContextTier1;
  try {
    await runDeclaredPublicOperation(
      op,
      ctx,
      { question: opts.question, lang: opts.lang },
      plugin.pluginId,
      { pluginId: plugin.pluginId, pluginSlug: plugin.slug },
      tables,
    );
    return "done";
  } catch (e) {
    if (isTooManyTodayError(e)) return "too-many-today";
    throw e;
  }
}
