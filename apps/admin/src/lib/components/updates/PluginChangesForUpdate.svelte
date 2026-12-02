<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0

  /**
   * #1894 — the offered release's plugin changes on Settings → Updates: per
   * shipped plugin it changes, the same content as the #1420 approval
   * dialog (new permissions, what it declares differently), read from the
   * signed release manifest, with Approve before installing. The approval
   * is bound to the digest on screen; the plugin host applies it when the
   * update loads exactly that manifest.
   */

  import { enhance } from "$app/forms";
  import PluginReleaseDetails from "#lib/components/PluginReleaseDetails.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
  } from "#lib/components/ui/card/index.js";
  import {
    type OfferedPluginChanges,
    pluginChangesLead,
    stoppingPlugins,
  } from "#lib/update-plugin-changes.js";

  let {
    offered,
    canApprove,
    autoInstall,
    csrfToken,
    error,
  }: {
    offered: OfferedPluginChanges;
    canApprove: boolean;
    autoInstall: boolean;
    csrfToken: string;
    error: string | null;
  } = $props();

  const waiting = $derived(stoppingPlugins(offered).filter((p) => p.state === "needs_approval"));
  let submitting = $state(false);

  const submit = () => {
    submitting = true;
    return async ({ update }: { update: (opts?: { reset?: boolean }) => Promise<void> }) => {
      await update({ reset: false });
      submitting = false;
    };
  };
</script>

<Card data-testid="update-plugin-changes">
  <CardHeader>
    <CardTitle class="text-base">Plugin changes in v{offered.release}</CardTitle>
    <CardDescription data-testid="update-plugin-changes-lead">
      {pluginChangesLead(offered, autoInstall)}
    </CardDescription>
  </CardHeader>
  {#if offered.plugins.length > 0}
    <CardContent class="space-y-5 text-sm">
      {#if error}
        <p class="text-destructive" role="alert" data-testid="update-plugin-changes-error">{error}</p>
      {/if}
      {#each offered.plugins as plugin (plugin.slug)}
        <section
          class="space-y-2"
          data-testid="update-plugin-{plugin.slug}"
          data-state={plugin.state}
        >
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="font-medium">
              {plugin.slug} <span class="text-muted-foreground">{plugin.version}</span>
            </h3>
            {#if plugin.state === "approved"}
              <Badge variant="success">Approved, runs after the update</Badge>
            {:else if plugin.state === "needs_approval"}
              <Badge variant="warning">Stops after the update until approved</Badge>
            {:else}
              <Badge variant="destructive">Cannot be approved ahead</Badge>
            {/if}
          </div>

          <PluginReleaseDetails release={plugin} testidPrefix="update-plugin" />

          {#if plugin.problem}
            <p class="text-xs text-destructive">{plugin.problem}</p>
          {/if}

          {#if plugin.state === "needs_approval"}
            {#if canApprove}
              <form method="post" action="?/preapprovePlugins" use:enhance={submit}>
                <input type="hidden" name="_csrf" value={csrfToken} />
                <input type="hidden" name="releaseVersion" value={offered.release} />
                <input type="hidden" name="plugin" value="{plugin.slug}:{plugin.manifestDigest}" />
                <Button
                  type="submit"
                  size="sm"
                  disabled={submitting}
                  data-testid="preapprove-{plugin.slug}"
                >
                  Approve these changes
                </Button>
              </form>
            {:else}
              <p class="text-xs text-muted-foreground">An Owner needs to approve these changes.</p>
            {/if}
          {/if}
        </section>
      {/each}

      {#if canApprove && waiting.length > 1}
        <form method="post" action="?/preapprovePlugins" use:enhance={submit}>
          <input type="hidden" name="_csrf" value={csrfToken} />
          <input type="hidden" name="releaseVersion" value={offered.release} />
          {#each waiting as plugin (plugin.slug)}
            <input type="hidden" name="plugin" value="{plugin.slug}:{plugin.manifestDigest}" />
          {/each}
          <Button type="submit" disabled={submitting} data-testid="preapprove-all">
            Approve all {waiting.length} plugin changes
          </Button>
        </form>
      {/if}
    </CardContent>
  {/if}
</Card>
