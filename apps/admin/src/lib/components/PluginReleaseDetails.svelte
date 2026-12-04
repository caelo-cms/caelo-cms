<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0

  /**
   * #1420, #1894 — what a plugin release asks the Owner to approve: each new
   * permission as what it allows (CMS_REQUIREMENTS §14.5) and what the
   * release declares differently. One rendering for both places a release
   * is approved — a stopped plugin (PluginApprovalDialog) and a release
   * offered on Settings → Updates before it is installed — so the Owner
   * reads the same thing in both, including what it reads per page as CI
   * measured the release (#1845).
   */

  import type { ReleaseApproval } from "#lib/plugin-approvals.svelte.js";

  let {
    release,
    testidPrefix = "plugin-approval",
  }: { release: ReleaseApproval; testidPrefix?: string } = $props();
</script>

{#if release.capabilities.length > 0}
  <div data-testid="{testidPrefix}-permissions-{release.slug}">
    <p class="text-xs font-medium text-muted-foreground">New permissions</p>
    <ul class="mt-1 space-y-1">
      {#each release.capabilities as capability (capability.id)}
        <li>
          <span class="font-medium">{capability.label}:</span>
          {capability.allows}
          {#if capability.authorReason}
            <span class="block text-xs text-muted-foreground">
              The plugin's author says: {capability.authorReason}
            </span>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
{/if}

{#if release.changes === null}
  <p class="text-xs text-muted-foreground" data-testid="{testidPrefix}-unknown-{release.slug}">
    What else changed is unknown: Caelo did not record the version you approved before.
  </p>
{:else if release.changes.length > 0}
  <div data-testid="{testidPrefix}-changes-{release.slug}">
    <p class="text-xs font-medium text-muted-foreground">What changed</p>
    <ul class="mt-1 space-y-1">
      {#each release.changes as change (change.area)}
        <li>
          <span class="font-medium">{change.area}:</span>
          {[
            change.added.length > 0 ? `added ${change.added.join(", ")}` : null,
            change.removed.length > 0 ? `removed ${change.removed.join(", ")}` : null,
            change.changed.length > 0 ? `changed ${change.changed.join(", ")}` : null,
          ]
            .filter((part) => part !== null)
            .join("; ")}
        </li>
      {/each}
    </ul>
  </div>
{:else if release.unchangedSummary !== null}
  <p class="text-xs text-muted-foreground">{release.unchangedSummary}</p>
{/if}

{#if release.costPerPage.length > 0}
  <div data-testid="{testidPrefix}-cost-{release.slug}">
    <p class="text-xs font-medium text-muted-foreground">What it reads per page</p>
    {#each release.costPerPage as line (line)}<p class="text-xs">{line}</p>{/each}
  </div>
{/if}
