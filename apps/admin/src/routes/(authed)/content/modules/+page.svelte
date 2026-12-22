<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import { Layers } from "lucide-svelte";
  import EmptyStatePlaceholder from "#lib/components/EmptyStatePlaceholder.svelte";
  import { Alert, AlertDescription } from "#lib/components/ui/alert/index.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
  } from "#lib/components/ui/card/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from "#lib/components/ui/table/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";

  let { data, form } = $props();
</script>

<div class="space-y-6">
  <div>
    <h1 class="text-2xl font-semibold tracking-tight">Modules</h1>
    <p class="text-sm text-muted-foreground">The only place raw HTML lives. Pages reference modules.</p>
  </div>

  {#if form?.error}
    <Alert variant="destructive"><AlertDescription>{form.error}</AlertDescription></Alert>
  {/if}

  <Card>
    <CardHeader>
      <CardTitle class="text-base">Existing modules</CardTitle>
    </CardHeader>
    <CardContent>
      {#if data.modules.length === 0}
        <EmptyStatePlaceholder
          icon={Layers}
          title="No modules yet"
          description="Modules hold the HTML, CSS, and JS that pages assemble. Create your first one below to use it on a page."
        />
      {:else}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Slug</TableHead>
              <TableHead>Display name</TableHead>
              <TableHead>Updated</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {#each data.modules as m (m.id)}
              <TableRow>
                <TableCell>
                  <a class="font-medium underline-offset-4 hover:underline" href={`/content/modules/${m.id}`}>
                    {m.slug}
                  </a>
                </TableCell>
                <TableCell>
                  {m.displayName}
                  {@const origin = data.origins[m.id]}
                  {#if origin}
                    <Badge variant="secondary" class="ml-2" title={`Copied from the template "${origin.template}"`}>
                      From {origin.plugin}
                    </Badge>
                    {#if origin.updateOffered}
                      <Badge
                        variant="outline"
                        class="ml-1"
                        data-testid="module-update-offered"
                        title="The plugin now ships another version of this template. Your copy is not changed; ask the AI to compare and adapt it."
                      >
                        Update offered
                      </Badge>
                    {/if}
                  {/if}
                </TableCell>
                <TableCell class="text-muted-foreground">{m.updatedAt.slice(0, 10)}</TableCell>
              </TableRow>
            {/each}
          </TableBody>
        </Table>
      {/if}
    </CardContent>
  </Card>

  <Card>
    <CardHeader>
      <CardTitle class="text-base">New module</CardTitle>
      <CardDescription>HTML body now; CSS &amp; JS land in the module editor.</CardDescription>
    </CardHeader>
    <CardContent>
      <form method="post" action="?/create" class="space-y-4">
        <input type="hidden" name="_csrf" value={data.csrfToken} />
        <div class="grid gap-4 md:grid-cols-2">
          <div class="space-y-2">
            <Label for="slug">Slug</Label>
            <Input id="slug" name="slug" type="text" pattern={"[a-z0-9](?:[a-z0-9\\-]{0,62}[a-z0-9])?"} required />
          </div>
          <div class="space-y-2">
            <Label for="displayName">Display name</Label>
            <Input id="displayName" name="displayName" type="text" required />
          </div>
        </div>
        <div class="space-y-2">
          <Label for="html">HTML</Label>
          <Textarea id="html" name="html" rows={6} required />
        </div>
        <Button type="submit">Create</Button>
      </form>
    </CardContent>
  </Card>
</div>
