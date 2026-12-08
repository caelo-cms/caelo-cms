// SPDX-License-Identifier: MPL-2.0

/**
 * Which plugin workflows a new Live Edit chat offers as chips (#519).
 *
 * A chip is a way to discover what a plugin the Owner just switched on can
 * do, not a permanent menu: once every plugin brought its skills, a page
 * chat opened on eight chips that had nothing to do with the page. So a
 * plugin offers its workflows only while they are new — the skill went
 * active within {@link NEW_WORKFLOW_DAYS} — and no chat has used the plugin
 * yet, at most {@link MAX_WORKFLOW_CHIPS} chips in all, newest first.
 *
 * "Used" is per plugin: once a chat loaded any skill of a plugin
 * (`skills.loaded_in_chats`), the operator has found it and none of its
 * workflows is offered any more. The AI loads a skill whenever it works on
 * what the skill covers, whether the operator clicked the chip or asked in
 * their own words. A load through the Power-MCP is not a chat turn and does
 * not count: an external agent's work does not show the operator the plugin.
 */

/** A chip under a new chat's welcome that sends its message when clicked (the admin's `ChatSuggestion`). */
export interface WorkflowSuggestion {
  readonly kind: "workflow";
  readonly label: string;
  readonly message: string;
}

/** How long after its plugin went active a workflow is offered in a new chat. */
export const NEW_WORKFLOW_DAYS = 14;

/** The most workflow chips one new chat shows. */
export const MAX_WORKFLOW_CHIPS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The most slugs one `skills.loaded_in_chats` call takes. */
export const USAGE_BATCH = 50;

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
 * Which plugin each skill belongs to, for the plugins that run here (skill
 * slug → plugin slug). A standalone skill is not in it: it is not a plugin
 * workflow and is never offered.
 */
export type SkillPlugins = ReadonlyMap<string, string>;

const isActive = <S extends VisibleSkill>(skill: S): skill is S & { activatedAt: string } =>
  typeof skill.activatedAt === "string";

const newestFirst = (a: { activatedAt: string }, b: { activatedAt: string }) =>
  Date.parse(b.activatedAt) - Date.parse(a.activatedAt);

/**
 * The plugin workflows new enough to offer: skills of a plugin that runs
 * here and went active within {@link NEW_WORKFLOW_DAYS} before `now`,
 * newest first. Whether a chat used their plugin is the next question,
 * asked only for these plugins ({@link offeredPluginWorkflows}).
 */
export function newPluginWorkflows<S extends VisibleSkill>(
  skills: readonly S[],
  pluginOf: SkillPlugins,
  now: Date,
): (S & { activatedAt: string })[] {
  const oldest = now.getTime() - NEW_WORKFLOW_DAYS * DAY_MS;
  // Stable sort: the skills one activation brought share the stamp and
  // keep the order they were listed in.
  return skills
    .filter(isActive)
    .filter((skill) => pluginOf.has(skill.slug) && Date.parse(skill.activatedAt) >= oldest)
    .sort(newestFirst);
}

/**
 * The chips a new chat shows: the new workflows ({@link newPluginWorkflows})
 * of plugins no chat has used, one per display name, at most
 * {@link MAX_WORKFLOW_CHIPS}.
 *
 * The label is the plugin's own name for the workflow. The message speaks
 * as the operator and asks the AI to find out the goal first: a click says
 * which capability, not what the operator wants from it.
 *
 * @param usedPlugins - plugins a chat has loaded any skill of.
 */
export function pluginWorkflowSuggestions(
  skills: readonly VisibleSkill[],
  pluginOf: SkillPlugins,
  usedPlugins: ReadonlySet<string>,
  now: Date,
): WorkflowSuggestion[] {
  const seen = new Set<string>();
  return newPluginWorkflows(skills, pluginOf, now)
    .filter((skill) => {
      if (usedPlugins.has(pluginOf.get(skill.slug) ?? "")) return false;
      if (seen.has(skill.displayName)) return false;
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

/**
 * Which slugs of `slugs` a chat loaded at or after `since` (ISO); throws
 * when it cannot tell. Live Edit answers it with `skills.loaded_in_chats`.
 */
export type LoadedAmong = (slugs: string[], since: string) => Promise<readonly string[]>;

/**
 * The chips a new chat shows ({@link pluginWorkflowSuggestions}). Asks
 * whether a chat loaded any skill of the plugins that have a new workflow —
 * every active skill of those plugins, an older one too, since the plugin
 * counts as used either way — in batches of {@link USAGE_BATCH}, newest
 * first, skipping the plugins already known to be used. Usually one call:
 * an install activates a handful of plugins in two weeks.
 */
export async function offeredPluginWorkflows(
  skills: readonly VisibleSkill[],
  pluginOf: SkillPlugins,
  now: Date,
  loadedAmong: LoadedAmong,
): Promise<WorkflowSuggestion[]> {
  const candidates = new Set(
    newPluginWorkflows(skills, pluginOf, now).map((skill) => pluginOf.get(skill.slug)),
  );
  if (candidates.size === 0) return [];
  const asked = skills
    .filter(isActive)
    .filter((skill) => candidates.has(pluginOf.get(skill.slug)))
    .sort(newestFirst);
  const usedPlugins = new Set<string>();
  let next = 0;
  while (next < asked.length) {
    const batch: typeof asked = [];
    for (; next < asked.length && batch.length < USAGE_BATCH; next += 1) {
      const skill = asked[next] as (typeof asked)[number];
      if (!usedPlugins.has(pluginOf.get(skill.slug) ?? "")) batch.push(skill);
    }
    const oldest = batch[batch.length - 1];
    if (!oldest) break;
    const loaded = await loadedAmong(
      batch.map((skill) => skill.slug),
      new Date(oldest.activatedAt).toISOString(),
    );
    for (const slug of loaded) {
      const plugin = pluginOf.get(slug);
      if (plugin) usedPlugins.add(plugin);
    }
  }
  return pluginWorkflowSuggestions(skills, pluginOf, usedPlugins, now);
}
