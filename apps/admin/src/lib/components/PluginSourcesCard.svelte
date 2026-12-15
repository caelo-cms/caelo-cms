<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  // #1990 — Settings → Plugins: the documents on other websites that
  // plugins keep a list up to date from. Per source: where it reads, how
  // often, how the last fetch went, and the actions a person has: fetch
  // now, try without saving, pause, and decide on a result Caelo held
  // because it would remove most of the entries.
  import { enhance } from "$app/forms";
  import { confirmSubmit } from "#lib/confirm.svelte.js";
  import { untilHydrated } from "#lib/hydration.svelte.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
  } from "#lib/components/ui/card/index.js";

  interface PluginSource {
    pluginSlug: string;
    name: string;
    description: string;
    url: string;
    schedule: string;
    fills: string;
    mode: "mirror" | "append";
    paused: boolean;
    lastRunAt: string | null;
    lastOutcome: "unchanged" | "applied" | "held" | "discarded" | "failed" | null;
    lastSuccessAt: string | null;
    lastChangeAt: string | null;
    rowCount: number | null;
    lastChange: { inserted: number; updated: number; removed: number };
    held: {
      digest: string;
      reader: string;
      at: string | null;
      state: "pending" | "confirmed" | "discarded";
      summary: {
        stored: number;
        result: number;
        inserted: number;
        updated: number;
        removed: number;
        removedKeys: string[];
      };
    } | null;
    lastError: string | null;
    lastErrorAt: string | null;
    failures: number;
    nextRunAt: string | null;
    goesLive: "minutes" | "publish";
  }

  let { sources }: { sources: PluginSource[] } = $props();

  function when(iso: string | null): string {
    return iso ? new Date(iso).toLocaleString() : "never";
  }

  /** How the last fetch ended, in a person's words. */
  function lastFetch(s: PluginSource): string {
    if (s.lastRunAt === null) return "Not fetched yet. The first fetch runs within minutes.";
    switch (s.lastOutcome) {
      case "unchanged":
        return `Checked ${when(s.lastRunAt)}: nothing new.`;
      case "applied":
        return `Updated ${when(s.lastRunAt)}.`;
      case "held":
        return `Fetched ${when(s.lastRunAt)}: the result is waiting for your decision.`;
      case "discarded":
        return `Checked ${when(s.lastRunAt)}: still the document whose result you discarded.`;
      case "failed":
        return `Failed ${when(s.lastRunAt)}.`;
      default:
        return `Last fetch ${when(s.lastRunAt)}.`;
    }
  }
</script>

<Card data-testid="plugin-sources">
  <CardHeader>
    <CardTitle class="text-base">Data from other websites</CardTitle>
    <CardDescription>
      These plugins keep a list up to date from a document on another website. Caelo fetches the
      address you approved with the plugin, checks every entry and updates the list; the plugin
      itself never reaches the internet. If a fetch would remove most of the entries, Caelo holds
      it and asks you first.
    </CardDescription>
  </CardHeader>
  <CardContent class="space-y-4">
    {#each sources as s (s.pluginSlug + "/" + s.name)}
      <div class="rounded-md border p-3" data-testid="plugin-source-{s.pluginSlug}-{s.name}">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="min-w-0 space-y-1">
            <p class="text-sm font-medium">
              {s.description}
              <span class="ml-1 font-mono text-xs text-muted-foreground">{s.pluginSlug} / {s.name}</span>
              {#if s.paused}
                <Badge variant="secondary" class="ml-1 text-[10px]">paused</Badge>
              {/if}
              {#if s.lastError}
                <Badge variant="destructive" class="ml-1 text-[10px]">failing</Badge>
              {/if}
            </p>
            <p class="break-all text-xs text-muted-foreground">
              Reads <span class="font-mono">{s.url}</span>
            </p>
            <p class="text-xs text-muted-foreground">
              {#if s.paused}
                Paused: nothing is fetched until you resume it.
              {:else if s.nextRunAt}
                Next fetch around {when(s.nextRunAt)} (schedule <code>{s.schedule}</code>).
              {:else}
                Schedule <code>{s.schedule}</code>.
              {/if}
              {s.goesLive === "minutes"
                ? "New entries appear on the live site within minutes."
                : "New entries go live with your next Publish live."}
            </p>
            <p class="text-xs" data-testid="plugin-source-last-{s.pluginSlug}-{s.name}">
              {lastFetch(s)}
              {#if s.rowCount !== null}
                {s.rowCount.toLocaleString()} entries.
              {/if}
              {#if s.lastChangeAt}
                Last change {when(s.lastChangeAt)}: {s.lastChange.inserted} new, {s.lastChange.updated}
                changed, {s.lastChange.removed} removed.
              {/if}
            </p>
            {#if s.lastError}
              <p
                class="max-w-2xl text-xs text-red-700 dark:text-red-400"
                data-testid="plugin-source-error-{s.pluginSlug}-{s.name}"
              >
                Failing since {when(s.lastErrorAt)} ({s.failures}
                {s.failures === 1 ? "fetch" : "fetches"}). The entries stay as they were; the next
                scheduled fetch tries again.
                <code class="break-all">{s.lastError}</code>
              </p>
            {/if}
          </div>
          <div class="flex flex-wrap gap-2">
            <form method="post" action="?/sourceRun" use:enhance>
              <input type="hidden" name="pluginSlug" value={s.pluginSlug} />
              <input type="hidden" name="source" value={s.name} />
              <Button type="submit" size="sm" variant="secondary">Fetch now</Button>
            </form>
            <form method="post" action="?/sourceRun" use:enhance>
              <input type="hidden" name="pluginSlug" value={s.pluginSlug} />
              <input type="hidden" name="source" value={s.name} />
              <input type="hidden" name="dryRun" value="1" />
              <Button type="submit" size="sm" variant="outline">Try without saving</Button>
            </form>
            <form method="post" action="?/sourcePause" use:enhance>
              <input type="hidden" name="pluginSlug" value={s.pluginSlug} />
              <input type="hidden" name="source" value={s.name} />
              <input type="hidden" name="paused" value={s.paused ? "0" : "1"} />
              <Button type="submit" size="sm" variant="outline">{s.paused ? "Resume" : "Pause"}</Button>
            </form>
          </div>
        </div>
        {#if s.held && s.held.state !== "discarded"}
          <div
            class="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs dark:border-amber-700 dark:bg-amber-950"
            data-testid="plugin-source-held-{s.pluginSlug}-{s.name}"
          >
            <p class="font-medium">
              Held since {when(s.held.at)}: this fetch would leave {s.held.summary.result.toLocaleString()}
              of {s.held.summary.stored.toLocaleString()} entries.
            </p>
            <p class="mt-1">
              It would remove {s.held.summary.removed.toLocaleString()}, add
              {s.held.summary.inserted.toLocaleString()} and change
              {s.held.summary.updated.toLocaleString()}. Nothing was changed. This can be right (the
              other website cleaned up) or a mistake there (an empty or broken document).
            </p>
            {#if s.held.summary.removedKeys.length > 0}
              <p class="mt-1 break-all text-muted-foreground">
                First entries it would remove: {s.held.summary.removedKeys.join(", ")}
              </p>
            {/if}
            <div class="mt-2 flex flex-wrap gap-2">
              <form
                method="post"
                action="?/sourceConfirm"
                use:enhance
                use:confirmSubmit={{
                  title: `Remove ${s.held.summary.removed.toLocaleString()} entries?`,
                  description:
                    s.goesLive === "minutes"
                      ? "The list then matches the document. The change is on your live site within minutes."
                      : "The list then matches the document. The change goes live with your next Publish live.",
                  confirmLabel: "Apply the result",
                }}
              >
                <input type="hidden" name="pluginSlug" value={s.pluginSlug} />
                <input type="hidden" name="source" value={s.name} />
                <input type="hidden" name="digest" value={s.held.digest} />
                <input type="hidden" name="reader" value={s.held.reader} />
                <Button type="submit" size="sm" disabled={untilHydrated()}>Apply the result</Button>
              </form>
              <form method="post" action="?/sourceDiscard" use:enhance>
                <input type="hidden" name="pluginSlug" value={s.pluginSlug} />
                <input type="hidden" name="source" value={s.name} />
                <input type="hidden" name="digest" value={s.held.digest} />
                <Button type="submit" size="sm" variant="outline">Keep the entries as they are</Button>
              </form>
            </div>
          </div>
        {/if}
      </div>
    {/each}
  </CardContent>
</Card>
