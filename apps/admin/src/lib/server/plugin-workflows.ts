// SPDX-License-Identifier: MPL-2.0

import type { ChatSuggestion } from "#lib/components/chat/types.js";

/**
 * Which plugin workflows a new Live Edit chat offers as chips (#519).
 *
 * A chip is a way to discover what a plugin the Owner just switched on can
 * do, not a permanent menu: once every plugin brought its skills, a page
 * chat opened on eight chips that had nothing to do with the page. So a
 * workflow is offered only while it is new — its skill went active within
 * {@link NEW_WORKFLOW_DAYS} — and no chat has used it yet, at most
 * {@link MAX_WORKFLOW_CHIPS} of them, newest first. "Used" means a chat
 * loaded the skill (`skills.loaded_in_chats`): the AI loads it whenever it
 * works on what the skill covers, whether the operator clicked the chip or
 * asked in their own words.
 */

/** How long after its plugin went active a workflow is offered in a new chat. */
export const NEW_WORKFLOW_DAYS = 14;

/** The most workflow chips one new chat shows. */
export const MAX_WORKFLOW_CHIPS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The most new workflows {@link newPluginWorkflows} returns: what
 * `skills.loaded_in_chats` takes in one call. No install activates more
 * plugin skills than that within {@link NEW_WORKFLOW_DAYS}; if one did, the
 * newest are the ones that matter.
 */
const MAX_NEW_WORKFLOWS = 50;

interface VisibleSkill {
  slug: string;
  displayName: string;
  /**
   * ISO timestamp the skill went active; null for a skill that is not. A
   * plugin's skills are stamped when the Owner's activation first loads the
   * plugin, and the stamp does not move on restarts.
   */
  activatedAt?: string | null;
}

/**
 * The plugin workflows new enough to offer: skills of a plugin that runs
 * here and went active within {@link NEW_WORKFLOW_DAYS} before `now`,
 * newest first, at most {@link MAX_NEW_WORKFLOWS}. Whether a chat used
 * them is the caller's next question, asked only for these.
 *
 * @param pluginSkillSlugs - the skills of the plugins that run here; a
 *   standalone skill is not a plugin workflow and is never offered.
 */
export function newPluginWorkflows<S extends VisibleSkill>(
  skills: readonly S[],
  pluginSkillSlugs: ReadonlySet<string>,
  now: Date,
): (S & { activatedAt: string })[] {
  const oldest = now.getTime() - NEW_WORKFLOW_DAYS * DAY_MS;
  const fresh = skills.filter(
    (skill): skill is S & { activatedAt: string } =>
      pluginSkillSlugs.has(skill.slug) &&
      typeof skill.activatedAt === "string" &&
      Date.parse(skill.activatedAt) >= oldest,
  );
  // Stable: the skills one activation brought share the stamp and keep the
  // order they were listed in.
  fresh.sort((a, b) => Date.parse(b.activatedAt) - Date.parse(a.activatedAt));
  return fresh.slice(0, MAX_NEW_WORKFLOWS);
}

/**
 * The chips a new chat shows: the new workflows ({@link newPluginWorkflows})
 * that no chat has used, one per display name, at most
 * {@link MAX_WORKFLOW_CHIPS}.
 *
 * The label is the plugin's own name for the workflow. The message speaks
 * as the operator and asks the AI to find out the goal first: a click says
 * which capability, not what the operator wants from it.
 *
 * @param used - slugs a chat has loaded since the oldest new workflow went active.
 */
export function pluginWorkflowSuggestions(
  skills: readonly VisibleSkill[],
  pluginSkillSlugs: ReadonlySet<string>,
  used: ReadonlySet<string>,
  now: Date,
): ChatSuggestion[] {
  const seen = new Set<string>();
  return newPluginWorkflows(skills, pluginSkillSlugs, now)
    .filter((skill) => {
      if (used.has(skill.slug) || seen.has(skill.displayName)) return false;
      seen.add(skill.displayName);
      return true;
    })
    .slice(0, MAX_WORKFLOW_CHIPS)
    .map((skill) => ({
      kind: "workflow" as const,
      label: skill.displayName,
      message: `Help me with “${skill.displayName}”. First ask what I want to achieve.`,
    }));
}
