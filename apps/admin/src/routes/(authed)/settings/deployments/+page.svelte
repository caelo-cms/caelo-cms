<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import { describeStageRun, type StageStatusRun } from "@caelo-cms/shared";
  import { Rocket } from "lucide-svelte";
  import { onDestroy, onMount } from "svelte";
  import CloudCapacityCard from "#lib/components/CloudCapacityCard.svelte";
  import EmptyStatePlaceholder from "#lib/components/EmptyStatePlaceholder.svelte";
  import { coalescedRefresh } from "#lib/components/edit/coalesced-refresh.js";
  import { Badge, type BadgeVariant } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
  } from "#lib/components/ui/card/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Progress } from "#lib/components/ui/progress/index.js";
  import { Select } from "#lib/components/ui/select/index.js";
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from "#lib/components/ui/table/index.js";
  import { liveFetch, liveHub } from "#lib/live/live-refresh.js";

  let { data, form } = $props();

  const statusVariant = (status: string): BadgeVariant => {
    if (status === "succeeded") return "success";
    if (status === "failed") return "destructive";
    if (status === "running") return "secondary";
    return "outline";
  };

  // P6.6b — live progress. While any run is in `running` or `pending`
  // state, the Progress bar and status badges advance without a manual
  // reload. #1215 — not by polling (CLAUDE.md §11.B): /api/deploy-runs is
  // re-read on every `deploys` live topic (a run's progress commit), via
  // the live-events wait that the hub holds while a run is in flight, and
  // when the tab regains focus. Nothing is read while the tab is hidden.
  let runs = $state(data.runs);
  // #1288 — a Stage run's step, progress and estimated time left, by run id.
  let stageStatus = $state<StageStatusRun[]>(data.stageStatus);
  let stageStatusError = $state<string | null>(data.stageStatusError);
  const stageById = $derived(new Map(stageStatus.map((s) => [s.runId, s])));
  /** Why the latest re-read of the runs failed; null after a good one. */
  let runsError = $state<string | null>(null);
  let unregister: (() => void) | null = null;
  const inFlight = $derived(
    runs.some((r: { status: string }) => r.status === "running" || r.status === "pending"),
  );

  // One read on the wire at a time; a topic meanwhile re-reads once after it.
  const refetch = coalescedRefresh(async () => {
    if (document.visibilityState !== "visible") return;
    try {
      const r = await liveFetch("/api/deploy-runs", { headers: { accept: "application/json" } });
      if (!r.ok) {
        // The table keeps the last runs it showed; the header names the failure.
        const body = (await r.json().catch(() => ({}))) as { error?: string };
        runsError = body.error ?? `HTTP ${r.status}`;
        return;
      }
      runsError = null;
      const json = (await r.json()) as {
        runs: typeof data.runs;
        stageStatus: StageStatusRun[];
        stageStatusError: string | null;
      };
      runs = json.runs;
      stageStatus = json.stageStatus;
      stageStatusError = json.stageStatusError;
    } catch {
      // Network blip or deadline: the next topic or focus re-reads.
    }
    liveHub.kick();
  });
  onMount(() => {
    // Initial refetch right after mount picks up any run that was
    // already in flight when the page loaded.
    void refetch();
    unregister = liveHub.register({
      topics: ["deploys"],
      refresh: () => void refetch(),
      waiting: () => inFlight,
    });
  });
  onDestroy(() => {
    unregister?.();
  });
</script>

<div class="space-y-6">
  <div>
    <h1 class="text-2xl font-semibold tracking-tight">Deployments</h1>
    <p class="text-sm text-muted-foreground">
      Three-environment Ops view. Editors see only Publish; this page exposes the underlying flow.
    </p>
  </div>

  {#if form?.error}
    <div
      role="alert"
      class="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive"
      data-testid="deploy-error"
    >
      {form.error}
    </div>
  {/if}

  <Card>
    <CardHeader>
      <CardTitle class="text-base">Targets</CardTitle>
      {#if data.qualityGate && !data.qualityGate.open}
        <CardDescription data-testid="deploy-quality-gate">
          Production builds publish what is staged and wait for its quality check:
          {data.qualityGate.message}
        </CardDescription>
      {/if}
    </CardHeader>
    <CardContent>
      <ul class="space-y-2">
        {#each data.targets as t (t.id)}
          <li class="flex items-center gap-3 rounded-md border p-3">
            <strong>{t.name}</strong>
            <Badge variant="outline"><code>{t.env}</code></Badge>
            <span class="text-xs text-muted-foreground">
              out_dir={t.outDir} robots={t.robotsDefault}{t.isDefault ? " (default)" : ""}
            </span>
            <!-- Plain POST — refreshing after a build runs another
                 build, which is wasteful but not destructive. Keeping
                 it native so the page-level data.targets list (which
                 reads the "succeeded" status) refreshes correctly. -->
            {#if t.buildRefusal}
              <!-- #1877 — a cloud install builds only by Stage; say why
                   instead of offering a button that is refused. -->
              <span class="ml-auto max-w-md text-xs text-muted-foreground" data-testid="build-refusal">
                {t.buildRefusal}
              </span>
            {:else}
            <form method="post" action="?/trigger" class="ml-auto flex items-center gap-2">
              <input type="hidden" name="_csrf" value={data.csrfToken} />
              <input type="hidden" name="targetName" value={t.name} />
              {#if t.env === "production" && data.qualityGate?.canPublishAnyway}
                <!-- #553 — publishing over a FAILED quality check is an
                     explicit, recorded human decision. -->
                <input
                  type="text"
                  name="publishAnywayReason"
                  required
                  minlength="3"
                  maxlength="500"
                  placeholder="Why publish without a quality result?"
                  aria-label="Reason to publish {t.name} without a quality check result"
                  class="w-64 rounded-md border bg-background p-1.5 text-xs"
                  data-testid="publish-anyway-reason-ops"
                />
              {/if}
              <Button type="submit" size="sm" variant="outline">Build {t.name}</Button>
            </form>
            {/if}
          </li>
        {/each}
      </ul>
    </CardContent>
  </Card>

  <Card>
    <CardHeader>
      <CardTitle class="text-base">Promote</CardTitle>
      <CardDescription>Atomic copy from one target's last build to another's current.</CardDescription>
    </CardHeader>
    <CardContent>
      <form method="post" action="?/promote" class="flex flex-wrap items-end gap-3">
        <input type="hidden" name="_csrf" value={data.csrfToken} />
        <div class="space-y-1">
          <Label for="fromTarget">From</Label>
          <Select id="fromTarget" name="fromTarget" class="w-auto">
            {#each data.targets as t (t.id)}
              <option value={t.name}>{t.name}</option>
            {/each}
          </Select>
        </div>
        <div class="space-y-1">
          <Label for="toTarget">To</Label>
          <Select id="toTarget" name="toTarget" class="w-auto">
            {#each data.targets as t (t.id)}
              <option value={t.name}>{t.name}</option>
            {/each}
          </Select>
        </div>
        <Button type="submit">Promote</Button>
      </form>
    </CardContent>
  </Card>

  <Card>
    <CardHeader>
      <CardTitle class="text-base">Recent runs</CardTitle>
      {#if runsError}
        <CardDescription class="text-destructive" data-testid="deploy-runs-error">
          The runs could not be refreshed: {runsError}
        </CardDescription>
      {/if}
      {#if stageStatusError}
        <CardDescription class="text-destructive" data-testid="stage-status-error">
          The Stage progress and time estimates could not be read: {stageStatusError}
        </CardDescription>
      {/if}
    </CardHeader>
    <CardContent>
      {#if runs.length === 0}
        <EmptyStatePlaceholder
          icon={Rocket}
          title="No deploy runs yet"
          description="Trigger a build for staging or production from the Targets section above. Runs land here with progress + history."
        />
      {:else}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Target</TableHead>
              <TableHead>Env</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Started</TableHead>
              <TableHead>Pages / files</TableHead>
              <TableHead>Progress</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {#each runs as r (r.id)}
              <TableRow>
                <TableCell><strong>{r.targetName}</strong></TableCell>
                <TableCell>
                  <code>{r.env}</code>
                  {#if r.buildKind === "plugin_data"}
                    <!-- #1155 — the live build republished with fresher plugin data only. -->
                    <Badge variant="outline" class="ml-1" title="Plugin data only: the published site with new comments, ratings or other plugin data baked in. Nothing else changed.">plugin data</Badge>
                  {/if}
                </TableCell>
                <TableCell>
                  <Badge variant={statusVariant(r.status)}>{r.targetName} {r.status}</Badge>
                </TableCell>
                <TableCell class="text-muted-foreground">
                  {r.startedAt.slice(0, 19).replace("T", " ")}
                </TableCell>
                <TableCell>
                  {#if r.pageCount !== null}
                    {r.pageCount} / {r.fileCount}
                  {:else}
                    —
                  {/if}
                </TableCell>
                <TableCell>
                  {#if r.progress && r.status === "running"}
                    <!-- P6.6 polish — aria-live region announces page
                         progress to screen readers as the poll ticks.
                         `polite` so it doesn't interrupt other speech;
                         the visually-hidden span carries the actual
                         text content (the Progress bar isn't read). -->
                    <div aria-live="polite" aria-atomic="true">
                      <Progress
                        value={r.progress.pagesDone}
                        max={Math.max(1, r.progress.pagesTotal)}
                      />
                      <span class="sr-only">
                        Deploying {r.targetName}: page {r.progress.pagesDone} of {r.progress.pagesTotal}
                      </span>
                    </div>
                  {/if}
                  {@const stage = stageById.get(r.id)}
                  {#if stage && (stage.status === "queued" || stage.status === "running")}
                    <p class="mt-1 text-xs text-muted-foreground" data-testid="stage-run-eta">
                      {describeStageRun(stage)}
                    </p>
                  {/if}
                  {#if r.errorMessage}
                    <pre class="mt-1 max-w-xl whitespace-pre-wrap text-xs text-destructive">{r.errorMessage}</pre>
                  {/if}
                </TableCell>
              </TableRow>
            {/each}
          </TableBody>
        </Table>
      {/if}
    </CardContent>
  </Card>

  <CloudCapacityCard capacity={data.cloudCapacity} />
</div>
