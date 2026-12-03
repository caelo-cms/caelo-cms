<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  // #1735 — Settings → Plugins: how many emails a day each plugin that
  // sends email may send. The Owner can hold one to fewer than approved
  // with it; a higher limit needs a new version the Owner approves.
  import { enhance } from "$app/forms";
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
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from "#lib/components/ui/table/index.js";

  interface PluginMailCap {
    pluginId: string;
    slug: string;
    grantedDailyCap: number | null;
    ownerDailyCap: number | null;
    effectiveDailyCap: number | null;
    binds: "granted" | "owner" | null;
    sentLast24h: number;
  }

  let { caps }: { caps: PluginMailCap[] } = $props();
</script>

<Card data-testid="plugin-mail-caps">
  <CardHeader>
    <CardTitle class="text-base">Daily email limits</CardTitle>
    <CardDescription>
      A plugin that sends email sends at most the number you approved with it in any 24 hours. You can
      hold a plugin to fewer here; the lower limit applies at once. A higher limit needs a new version
      of the plugin that you approve.
    </CardDescription>
  </CardHeader>
  <CardContent>
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Plugin</TableHead>
          <TableHead>Approved</TableHead>
          <TableHead>Your limit</TableHead>
          <TableHead>Applies</TableHead>
          <TableHead>Last 24 hours</TableHead>
          <TableHead>Change</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {#each caps as c (c.pluginId)}
          <TableRow data-testid="mail-cap-{c.slug}">
            <TableCell class="font-mono text-xs">{c.slug}</TableCell>
            {#if c.grantedDailyCap === null}
              <TableCell class="text-sm" data-testid="mail-cap-granted-{c.slug}">None</TableCell>
              <TableCell class="text-sm">—</TableCell>
              <TableCell class="text-sm">Sends no email</TableCell>
              <TableCell class="text-sm">{c.sentLast24h} sent</TableCell>
              <TableCell class="text-xs text-muted-foreground">
                The version you approved has no daily limit. A new version that declares one, once
                you approve it, can send.
              </TableCell>
            {:else}
              <TableCell class="text-sm" data-testid="mail-cap-granted-{c.slug}">
                {c.grantedDailyCap} a day
              </TableCell>
              <TableCell class="text-sm" data-testid="mail-cap-owner-{c.slug}">
                {c.ownerDailyCap === null ? "None" : `${c.ownerDailyCap} a day`}
              </TableCell>
              <TableCell class="text-sm" data-testid="mail-cap-effective-{c.slug}">
                {c.effectiveDailyCap} a day
                <Badge variant="outline" class="ml-1 text-[10px]">
                  {c.binds === "owner" ? "your limit" : "approved"}
                </Badge>
              </TableCell>
              <TableCell class="text-sm">
                {c.sentLast24h} sent
                {#if c.effectiveDailyCap !== null && c.sentLast24h >= c.effectiveDailyCap}
                  <Badge variant="destructive" class="ml-1 text-[10px]">limit reached</Badge>
                {/if}
              </TableCell>
              <TableCell>
                <form method="post" action="?/setMailCap" use:enhance class="flex items-center gap-2">
                  <input type="hidden" name="pluginId" value={c.pluginId} />
                  <Input
                    name="dailyCap"
                    type="number"
                    min="1"
                    max={c.grantedDailyCap}
                    required
                    class="h-8 w-28"
                    aria-label="Emails a day for {c.slug}"
                    value={c.ownerDailyCap ?? ""}
                  />
                  <Button type="submit" size="sm" variant="secondary">Set limit</Button>
                </form>
                {#if c.ownerDailyCap !== null}
                  <form method="post" action="?/clearMailCap" use:enhance class="mt-1">
                    <input type="hidden" name="pluginId" value={c.pluginId} />
                      <Button type="submit" size="sm" variant="outline">Remove your limit</Button>
                  </form>
                {/if}
              </TableCell>
            {/if}
          </TableRow>
        {/each}
      </TableBody>
    </Table>
  </CardContent>
</Card>
