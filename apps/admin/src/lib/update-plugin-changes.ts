// SPDX-License-Identifier: MPL-2.0

/**
 * #1894 — what the release offered on Settings → Updates changes of the
 * shipped plugins this site runs (admin-core `plugins.offered_release_changes`,
 * read from the signed release manifest), and the sentences the page says
 * about it. Pure, so the words are tested once (update-plugin-changes.test.ts).
 */

import type { ReleaseApproval } from "#lib/plugin-approvals.svelte.js";

/** One plugin the offered release changes, as the Owner reviews it. */
export interface OfferedPluginChange extends ReleaseApproval {
  state: "needs_approval" | "approved" | "broken";
  /** Why a broken entry cannot be approved ahead; null otherwise. */
  problem: string | null;
}

/** The offered release's plugin changes. */
export interface OfferedPluginChanges {
  /** The release offered; null: nothing newer to install. */
  release: string | null;
  /** Caelo has read the release's plugins from its manifest (false: not yet, or unreadable). */
  listed: boolean;
  plugins: OfferedPluginChange[];
}

/** The plugins that would stop after installing the offered release now. */
export function stoppingPlugins(offered: OfferedPluginChanges): OfferedPluginChange[] {
  return offered.plugins.filter((p) => p.state !== "approved");
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * What installing the offered release now does to its plugins, in one
 * sentence for the status card and the install dialog; null when nothing
 * stops.
 */
export function stoppingSentence(offered: OfferedPluginChanges): string | null {
  const slugs = (state: OfferedPluginChange["state"]) =>
    offered.plugins.filter((p) => p.state === state).map((p) => p.slug);
  const approvable = slugs("needs_approval");
  const broken = slugs("broken");
  const sentences: string[] = [];
  if (approvable.length > 0) {
    const one = approvable.length === 1;
    sentences.push(
      `${joinNames(approvable)} ${one ? "stops" : "stop"} on your live site after this update until you approve ${one ? "its" : "their"} changes. Approve ${one ? "it" : "them"} under "Plugin changes" before you install, and ${one ? "it runs" : "they run"} right after the update.`,
    );
  }
  if (broken.length > 0) {
    const one = broken.length === 1;
    sentences.push(
      `${joinNames(broken)} ${one ? "stops" : "stop"} on your live site after this update until you approve ${one ? "it" : "them"} in Settings → Plugins: this release's description of ${one ? "it" : "them"} cannot be approved before the install.`,
    );
  }
  return sentences.length > 0 ? sentences.join(" ") : null;
}

/**
 * The block's lead sentence: what the release changes of the plugins and
 * what the Owner's approval does. `autoInstall`: the policy installs
 * releases by itself, so it says that the install waits.
 */
export function pluginChangesLead(offered: OfferedPluginChanges, autoInstall: boolean): string {
  const v = offered.release ? `v${offered.release}` : "This release";
  if (!offered.listed) {
    return `Caelo has not read yet which of your plugins ${v} changes ("Check now" reads it). A plugin it changes stops after the update until you approve it.${autoInstall ? " Automatic updates wait until it is read." : ""}`;
  }
  if (offered.plugins.length === 0) return `${v} changes none of the plugins your site runs.`;
  if (stoppingPlugins(offered).length === 0) {
    return `You approved what ${v} changes of your plugins. They run right after the update.`;
  }
  if (!offered.plugins.some((p) => p.state === "needs_approval")) {
    return `${v} changes what these plugins may do, and its description of them cannot be approved before the install. Install it when it suits you and approve them afterwards in Settings → Plugins.${autoInstall ? " It does not install automatically." : ""}`;
  }
  return `${v} changes what these plugins may do. Approve the changes now and the plugins run right after the update; without your approval they stop on your live site until you approve.${autoInstall ? " Automatic updates wait for your approval." : ""}`;
}
