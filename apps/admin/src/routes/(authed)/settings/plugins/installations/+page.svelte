<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import { confirmSubmit } from "#lib/confirm.svelte.js";
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import { untilHydrated } from "#lib/hydration.svelte.js";
  import { externalSourceLines } from "#lib/plugin-manifest-lines.js";
  import { shortUtc } from "#lib/plugin-installations.js";
  let { data, form } = $props();

  type Entry = (typeof data.plugins)[number];
  type Version = NonNullable<Entry["waiting"]>;
  type Reviewable = Extract<Version, { kind: "reviewable" }>;

  /** Who submitted a version and how, in the Owner's words. */
  function submitted(v: Version): string {
    const by = v.submittedBy ?? "someone";
    const how = v.kind === "reviewable" && v.origin === "runtime-authored" ? "written in Caelo" : "uploaded as a package";
    return `Submitted by ${by} on ${shortUtc(v.submittedAt)}, ${how}.`;
  }

  /** `1 line`, `3 lines`. */
  function count(n: number, noun: string): string {
    return `${n} ${noun}${n === 1 ? "" : "s"}`;
  }

  /** The line under a plugin's name: what runs. */
  function runningLine(entry: Entry): string {
    const c = entry.current;
    if (!c) return "Not running: no version of it has been approved yet.";
    const approved = c.approvedAt ? ` Approved by ${c.approvedBy ?? "someone"} on ${shortUtc(c.approvedAt)}.` : "";
    if (c.status === "approved") return `Version ${c.version} is approved, but starting it did not complete.${approved}`;
    if (c.status === "retired") return `Version ${c.version} is installed but switched off: one of its permissions was revoked. Approve its access again to start it.${approved}`;
    if (c.currentStatus === "disabled") return `Version ${c.version} is installed but switched off. Approve its access again to start it.${approved}`;
    return `Running version ${c.version}.${approved}`;
  }
</script>

<!-- The approval of one version: what it may do, as the Owner reads it, and
     the access to tick. `scope` keeps the test ids of a form in the history
     apart from the waiting update's. -->
{#snippet approvalForm(item: Reviewable, label: string, scope: string)}
  <form method="post" action="?/approve" use:enhance class="space-y-3">
    <input type="hidden" name="_csrf" value={data.csrfToken} />
    <input type="hidden" name="installationId" value={item.id} />
    <input type="hidden" name="artifactDigest" value={item.artifactDigest} />
    <input type="hidden" name="expectedStateDigest" value={item.currentStateDigest} />
    {#if item.manifest.tools?.length}
      <section class="space-y-2" data-testid="installation-{scope}tools-{item.slug}">
        <h3 class="font-semibold">Tools the AI will see</h3>
        <p class="text-sm">This is exactly what the AI is told about each tool. Approve only if it describes what the tool really does.</p>
        <ul class="space-y-2">
          {#each item.manifest.tools as tool (tool.name)}
            <li class="rounded border p-2">
              <p class="font-mono text-sm">{tool.name}{#if tool.approvalMode} <span class="font-sans text-xs">(asks you before every use)</span>{/if}</p>
              <p class="whitespace-pre-wrap text-sm">{tool.description}</p>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    {#if item.manifest.skills?.length}
      <section class="space-y-2" data-testid="installation-{scope}skills-{item.slug}">
        <h3 class="font-semibold">Instructions the AI will follow</h3>
        <p class="text-sm">These guides become part of how the AI works on your site while this plugin is active. Read them as you would a brief to a new colleague.</p>
        <ul class="space-y-2">
          {#each item.manifest.skills as skill (skill.slug)}
            <li class="rounded border p-2">
              <p class="font-semibold">{skill.displayName} <span class="font-mono text-xs">{skill.slug}</span></p>
              <p class="whitespace-pre-wrap text-sm">{skill.description}</p>
              <details><summary class="cursor-pointer text-sm">Full instructions</summary>
                <pre class="max-h-72 overflow-auto whitespace-pre-wrap text-xs">{skill.body}</pre>
              </details>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    {#if item.panels.length}
      <section class="space-y-2" data-testid="installation-{scope}panels-{item.slug}">
        <h3 class="font-semibold">Admin pages this plugin adds</h3>
        <p class="text-sm">Shown under Plugins in the menu while the plugin is active. Everyone holding the named permission can open the page and use its buttons.</p>
        <ul class="space-y-2">
          {#each item.panels as panel (panel.slug)}
            <li class="rounded border p-2">
              <p class="font-semibold">{panel.title} <span class="font-mono text-xs">needs {panel.permission}</span></p>
              <p class="text-sm">{panel.description}</p>
              <p class="text-xs">Runs: {panel.operations.join(", ")}</p>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    {#if item.toolbarItems.length}
      <section class="space-y-2" data-testid="installation-{scope}toolbar-{item.slug}">
        <h3 class="font-semibold">Live editor toolbar</h3>
        <p class="text-sm">An icon next to the page address in the live editor, for everyone holding the named permission. Its buttons put the text below into the chat; the person sends it.</p>
        <ul class="space-y-2">
          {#each item.toolbarItems as tb (tb.id)}
            <li class="rounded border p-2">
              <p class="font-semibold">{tb.title} <span class="font-mono text-xs">needs {tb.permission}</span></p>
              <p class="text-xs">Runs: {tb.operation}</p>
              {#each tb.prompts as prompt (prompt.label)}
                <p class="text-xs">Button "{prompt.label}": {prompt.text}</p>
              {/each}
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    {#if item.feedCost !== null && item.feedCost.length > 0}
      <section class="space-y-2" data-testid="installation-{scope}feed-cost-{item.slug}">
        <h3 class="font-semibold">What it reads per page</h3>
        {#each item.feedCost as line (line)}<p class="text-sm">{line}</p>{/each}
      </section>
    {:else if item.feedCost === null && item.manifest.contentFeed && item.status === 'pending'}
      <section class="space-y-2" data-testid="installation-{scope}feed-cost-{item.slug}">
        <h3 class="font-semibold">What it reads per page</h3>
        <p class="text-sm">Not measured yet, so it cannot be approved: upload the same package again, which measures it.</p>
      </section>
    {/if}
    {#if item.aiDailyCapUsd !== null}
      <section class="space-y-2" data-testid="installation-{scope}ai-cap-{item.slug}">
        <h3 class="font-semibold">AI spending</h3>
        <p class="text-sm">This plugin can spend at most <strong>${item.aiDailyCapUsd}</strong> of your AI budget in any 24 hours. Its AI calls stop once that is reached. After activation you can set a lower limit; a higher one needs a new version you approve.</p>
      </section>
    {/if}
    {#if item.mails.length}
      <section class="space-y-2" data-testid="installation-{scope}mails-{item.slug}">
        <h3 class="font-semibold">Emails it can send</h3>
        <p class="text-sm">These are the only emails this plugin can send, from your site's mail address. Your site's sending limits apply to each one.</p>
        <ul class="space-y-2">
          {#each item.mails as mail (mail.name)}
            <li class="rounded border p-2">
              <p class="text-xs">To {mail.to}</p>
              <p class="font-semibold">{mail.subject}</p>
              {#each mail.body as paragraph, i (i)}<p class="whitespace-pre-wrap text-sm">{paragraph}</p>{/each}
              {#if mail.linkLabel}<p class="text-sm">Button: "{mail.linkLabel}"</p>{/if}
            </li>
          {/each}
        </ul>
        {#if item.mailDailyCap !== null}
          <p class="text-sm" data-testid="installation-{scope}mail-cap-{item.slug}">It can send at most <strong>{item.mailDailyCap}</strong> of these emails in any 24 hours; past that its emails are not sent. A higher limit needs a new version you approve; a lower one you can set any time under Daily email limits on the Plugins page.</p>
        {/if}
      </section>
    {/if}
    <fieldset class="space-y-2"><legend class="font-semibold">Requested access</legend>
      {#each item.manifest.requestedCapabilities ?? [] as capability}
        <label class="flex items-start gap-2"><input type="checkbox" name="capability" value={capability} required />
          <span><strong>{capability}</strong>: {item.manifest.capabilityReasons?.[capability]}
            {#if capability === 'cms_admin' && item.cmsOperations}
              <span class="block text-xs">Only these site operations. A page preview can never change anything through them.</span>
              <ul class="ml-4 list-disc text-xs">
                {#each item.cmsOperations as group}
                  <li><strong>{group.domain}</strong>:
                    {#if group.reads.length > 0}reads {group.reads.join(', ')}{/if}{#if group.reads.length > 0 && group.writes.length > 0}; {/if}{#if group.writes.length > 0}changes {group.writes.join(', ')}{/if}{#if group.unavailable.length > 0}{#if group.reads.length + group.writes.length > 0}; {/if}not callable by plugins (refused when used): {group.unavailable.join(', ')}{/if}
                  </li>
                {/each}
              </ul>
            {:else if capability === 'client_assets'}
              <span class="block text-xs">Files that run on every page of the public site ({Object.keys(item.manifest.clientFiles ?? {}).join(', ') || 'none'}). They show, hide and toggle what the page has; they never build its content.</span>
              {#if Object.keys(item.manifest.capabilityConstraints?.client_assets?.origins ?? {}).length > 0}
                <span class="block text-xs">They may also reach these other sites, and the site's security headers will allow them:</span>
                <ul class="ml-4 list-disc text-xs">
                  {#each Object.entries(item.manifest.capabilityConstraints?.client_assets?.origins ?? {}) as [kind, origins]}
                    <li><strong>{kind}</strong>: {(origins ?? []).join(', ')}</li>
                  {/each}
                </ul>
              {:else}
                <span class="block text-xs">They reach only this site.</span>
              {/if}
              {#if (item.manifest.consentPurposes ?? []).length > 0}<span class="block text-xs">Their scripts start only after the visitor consents.</span>{/if}
            {:else if capability === 'external_data'}
              <span class="block text-xs">Caelo fetches these addresses for the plugin and checks every entry; the plugin's code never reaches the internet. If a fetch would remove most of the entries, Caelo holds it and asks you first.</span>
              <ul class="ml-4 list-disc text-xs" data-testid="installation-{scope}sources-{item.slug}">
                {#each externalSourceLines(item.manifest) as line (line.key)}
                  <li class="break-all">{line.text}</li>
                {/each}
              </ul>
            {:else if item.manifest.capabilityConstraints?.[capability]}<span class="block text-xs">Scope: {JSON.stringify(item.manifest.capabilityConstraints[capability])}</span>{/if}
          </span>
        </label>
      {/each}
    </fieldset>
    <Button type="submit">{label}</Button>
  </form>
{/snippet}

{#snippet sourceDetails(item: Reviewable, summary: string)}
  <details><summary class="cursor-pointer">{summary}</summary>
    <p class="mt-2 break-all font-mono text-xs">Package SHA-256: {item.artifactDigest}</p>
    <h4 class="mt-3 font-semibold">Manifest</h4><pre class="max-h-72 overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify(item.manifest, null, 2)}</pre>
    <h4 class="mt-3 font-semibold">Source</h4><pre class="max-h-72 overflow-auto whitespace-pre-wrap text-xs">{item.source}</pre>
  </details>
{/snippet}

{#snippet unavailableNotice(item: Reviewable)}
  <div role="alert" class="space-y-1 rounded border border-red-500 p-3 text-sm" data-testid="installation-unavailable-{item.slug}">
    <p class="font-semibold">This package cannot be approved: it asks for access runtime-installed plugins cannot have yet.</p>
    {#each item.unavailable as reason (reason)}<p>{reason}</p>{/each}
  </div>
{/snippet}

<div class="space-y-6">
  <a href="/settings/plugins" class="text-sm underline">Back to plugins</a>
  <h1 class="text-2xl font-semibold">External plugin installations</h1>
  <p>Upload a package, review its source, and approve each requested access. Each plugin is one entry: the version that runs, an update waiting for your review with what it changes, and its earlier versions. Updates require a new review; the running version keeps running until its replacement is ready.</p>
  {#if form?.error}<p role="alert" class="rounded border border-red-500 p-3">{form.error}</p>{/if}
  {#if form?.ok}<p role="status" class="rounded border p-3">{form.message}</p>{/if}
  <form method="post" action="?/stage" enctype="multipart/form-data" use:enhance class="flex flex-wrap items-end gap-3">
    <input type="hidden" name="_csrf" value={data.csrfToken} />
    <label class="grid gap-2">Plugin package (.json, .json.gz or .json.br)<input type="file" name="package" accept=".json,.json.gz,.json.br,application/json,application/gzip" required /></label>
    <Button type="submit">Submit package for review</Button>
  </form>
  {#each data.plugins as entry (entry.pluginId)}
    <article class="space-y-4 rounded border p-4" data-testid="installation-{entry.slug}">
      <div>
        <h2 class="font-semibold">{entry.slug}</h2>
        <p class="text-sm" data-testid="installation-running-{entry.slug}">{runningLine(entry)}</p>
      </div>

      {#if entry.waiting}
        {@const waiting = entry.waiting}
        <section class="space-y-3 rounded border border-amber-500 p-3" data-testid="installation-waiting-{entry.slug}">
          <h3 class="font-semibold">{entry.current ? `Update to version ${waiting.version} waiting for your review` : `Version ${waiting.version} waiting for your review`}</h3>
          <p class="text-sm">{submitted(waiting)}</p>
          {#if waiting.kind === 'refused'}
            <div role="alert" class="space-y-1 rounded border border-red-500 p-3 text-sm" data-testid="installation-refused-{entry.slug}">
              <p class="font-semibold">This package cannot run on this release.</p>
              <p>{waiting.refusal}</p>
            </div>
          {:else}
            {#if entry.update}
              <div class="space-y-2" data-testid="installation-changes-{entry.slug}">
                <h4 class="font-semibold">What changes from version {entry.update.fromVersion}</h4>
                {#if entry.update.changes.length === 0}
                  <p class="text-sm">It declares the same as the running version: the same permissions, sources, tables and AI tools. Only its code changes.</p>
                {:else}
                  <ul class="ml-4 list-disc text-sm">
                    {#each entry.update.changes as change (change.area)}
                      <li><strong>{change.area}</strong>{#if change.added.length}; added: {change.added.join(", ")}{/if}{#if change.removed.length}; removed: {change.removed.join(", ")}{/if}{#if change.changed.length}; changed: {change.changed.join(", ")}{/if}</li>
                    {/each}
                  </ul>
                {/if}
                {#if entry.update.code.kind === 'same'}
                  <p class="text-sm">Its code is the same.</p>
                {:else if entry.update.code.kind === 'too_large'}
                  <p class="text-sm">Its code changes in too many places to show here (more than {entry.update.code.maxEdits} lines); compare the full sources below.</p>
                {:else}
                  <details data-testid="installation-code-diff-{entry.slug}"><summary class="cursor-pointer text-sm">Code changes: {count(entry.update.code.added, "line")} added, {entry.update.code.removed} removed</summary>
                    <div class="mt-2 max-h-96 overflow-auto rounded border text-xs">
                      {#each entry.update.code.hunks as hunk, h (h)}
                        <p class="bg-muted px-2 font-mono">@@ line {hunk.oldStart} → {hunk.newStart}</p>
                        <pre class="m-0 whitespace-pre-wrap font-mono">{#each hunk.lines as line, i (i)}<span class={line.kind === 'add' ? 'block bg-green-500/15' : line.kind === 'del' ? 'block bg-red-500/15' : 'block'}>{line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}{line.text}</span>{/each}</pre>
                      {/each}
                    </div>
                  </details>
                {/if}
              </div>
            {/if}
            {@render sourceDetails(waiting, "Review package source and manifest")}
            {#if waiting.unavailable.length}
              {@render unavailableNotice(waiting)}
            {:else}
              {@render approvalForm(waiting, "Approve selected access and activate", "")}
            {/if}
          {/if}
        </section>
      {/if}

      {#if entry.starting && entry.starting.kind === 'reviewable'}
        {@const starting = entry.starting}
        <section class="space-y-3 rounded border border-amber-500 p-3" data-testid="installation-starting-{entry.slug}">
          <h3 class="font-semibold">Update to version {starting.version} is approved, but starting it did not complete</h3>
          <p class="text-sm">{submitted(starting)} Approved by {starting.approvedBy ?? "someone"} on {shortUtc(starting.approvedAt)}. Version {entry.current?.version} keeps running until it starts.</p>
          {@render sourceDetails(starting, `Source and manifest of version ${starting.version}`)}
          <form method="post" action="?/retry" use:enhance>
            <input type="hidden" name="_csrf" value={data.csrfToken} />
            <input type="hidden" name="installationId" value={starting.id} /><Button type="submit" variant="outline">Retry approved installation</Button>
          </form>
          <div class="flex flex-wrap gap-2">
            {#each starting.manifest.requestedCapabilities ?? [] as capability}
              <form method="post" action="?/revoke" use:enhance use:confirmSubmit={{ title: `Revoke ${capability} from the update of ${starting.slug}?`, description: "The update is cancelled; the running version is unchanged.", confirmLabel: "Revoke" }}>
                <input type="hidden" name="_csrf" value={data.csrfToken} />
                <input type="hidden" name="installationId" value={starting.id} /><input type="hidden" name="capability" value={capability} />
                <Button type="submit" disabled={untilHydrated()} variant="outline">Revoke {capability} from the update</Button>
              </form>
            {/each}
          </div>
        </section>
      {/if}

      {#if entry.current && entry.current.kind === 'reviewable'}
        {@const current = entry.current}
        <section class="space-y-3" data-testid="installation-current-{entry.slug}">
          {@render sourceDetails(current, `Source and manifest of version ${current.version}`)}
          {#if current.status === 'retired' || (current.status === 'active' && current.currentStatus === 'disabled')}
            {#if current.unavailable.length}
              {@render unavailableNotice(current)}
            {:else}
              {@render approvalForm(current, "Approve selected access and activate", "")}
            {/if}
          {:else}
            <form method="post" action="?/retry" use:enhance>
              <input type="hidden" name="_csrf" value={data.csrfToken} />
              <input type="hidden" name="installationId" value={current.id} /><Button type="submit" variant="outline">{current.status === 'active' ? 'Reload approved installation' : 'Retry approved installation'}</Button>
            </form>
          {/if}
          {#if current.status !== 'retired'}
          <div class="flex flex-wrap gap-2">
            {#each current.manifest.requestedCapabilities ?? [] as capability}
              <form method="post" action="?/revoke" use:enhance use:confirmSubmit={{ title: `Revoke ${capability} from ${current.slug}?`, description: "The plugin can no longer use this capability; features that rely on it stop working.", confirmLabel: "Revoke" }}>
                <input type="hidden" name="_csrf" value={data.csrfToken} />
                <input type="hidden" name="installationId" value={current.id} /><input type="hidden" name="capability" value={capability} />
                <Button type="submit" disabled={untilHydrated()} variant="outline">Revoke {capability}</Button>
              </form>
            {/each}
          </div>
          {/if}
        </section>
      {:else if entry.current && entry.current.kind === 'refused'}
        <div role="alert" class="space-y-1 rounded border border-red-500 p-3 text-sm" data-testid="installation-refused-{entry.slug}">
          <p class="font-semibold">Version {entry.current.version} cannot run on this release.</p>
          <p>{entry.current.refusal}</p>
        </div>
      {/if}

      {#if entry.history.length}
        <details data-testid="installation-history-{entry.slug}"><summary class="cursor-pointer text-sm">Earlier versions ({entry.history.length})</summary>
          <ul class="mt-2 space-y-2">
            {#each entry.history as { row, note } (row.id)}
              <li class="rounded border p-2 text-sm">
                <p><strong>Version {row.version}</strong>: {submitted(row)} {note === 'superseded' ? 'Not reviewed: a newer version replaced it.' : row.approvedAt ? `Approved by ${row.approvedBy ?? 'someone'} on ${shortUtc(row.approvedAt)}, replaced since.` : 'Replaced.'}</p>
                {#if row.kind === 'refused'}
                  <p class="text-xs">It cannot run on this release: {row.refusal}</p>
                {:else if note === 'replaced' && !row.unavailable.length}
                  <details class="mt-1"><summary class="cursor-pointer text-xs">Go back to this version</summary>
                    <p class="mt-2 text-xs">Approving it again replaces the running version with this one.</p>
                    {@render sourceDetails(row, `Source and manifest of version ${row.version}`)}
                    {@render approvalForm(row, `Approve access and go back to version ${row.version}`, "history-")}
                  </details>
                {/if}
              </li>
            {/each}
          </ul>
        </details>
      {/if}
    </article>
  {/each}
</div>
