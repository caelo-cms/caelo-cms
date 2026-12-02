<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import { Mail } from "lucide-svelte";
  import { enhance } from "$app/forms";
  import GatewayMailCard from "#lib/components/GatewayMailCard.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
  } from "#lib/components/ui/card/index.js";
  import { Input } from "#lib/components/ui/input/index.js";

  let { data, form } = $props();

  type Transport = "none" | "smtp" | "resend" | "ses";
  let transport = $state<Transport>(data.config.transport);
  let fromAddress = $state(data.config.fromAddress);
  let apiKey = $state((data.config.config?.apiKey as string | undefined) ?? "");
  // The stored SMTP shape is { host, port, secure, auth?: { user, pass } } (#1836).
  const smtpAuth = data.config.config?.auth as { user?: string; pass?: string } | undefined;
  let smtpHost = $state((data.config.config?.host as string | undefined) ?? "");
  let smtpPort = $state(((data.config.config?.port as number | undefined) ?? 587).toString());
  let smtpEncryption = $state(data.config.config?.secure === true ? "tls" : "starttls");
  let smtpUser = $state(smtpAuth?.user ?? "");
  let smtpPass = $state(smtpAuth?.pass ?? "");
</script>

<div class="space-y-6">
  <div>
    <h1 class="flex items-center gap-2 text-2xl font-semibold tracking-tight">
      <Mail class="size-6" />
      Email transport
    </h1>
    <p class="text-sm text-muted-foreground">
      Plugins that send mail (newsletter confirmations, visitor sign-up and password reset)
      deliver through this transport. A plugin that sends mail cannot be activated while the
      transport is <code>none</code>.
    </p>
  </div>

  {#if form?.error}
    <div class="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-700 dark:bg-red-950 dark:text-red-300">{form.error}</div>
  {/if}
  {#if form?.ok}
    <div class="rounded border border-green-200 bg-green-50 p-3 text-sm text-green-700 dark:border-green-700 dark:bg-green-950 dark:text-green-300">{form.message}</div>
  {/if}
  {#if data.error}
    <div class="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-300">Could not load existing config: {data.error}</div>
  {/if}

  <Card>
    <CardHeader>
      <CardTitle>Transport configuration</CardTitle>
      <CardDescription>Last updated {new Date(data.config.updatedAt).toLocaleString()}.</CardDescription>
    </CardHeader>
    <CardContent>
      <form method="post" action="?/save" use:enhance class="grid gap-4 max-w-xl">
        <label class="grid gap-1 text-sm">
          <span>Transport</span>
          <select bind:value={transport} name="transport" class="rounded border px-3 py-2 text-sm">
            <option value="none">None (no-op stub — logs to stderr)</option>
            <option value="resend">Resend (recommended for production)</option>
            <option value="smtp">SMTP (your mail provider's server)</option>
            <option value="ses" disabled>AWS SES (not available: use SMTP with SES SMTP credentials)</option>
          </select>
        </label>
        <label class="grid gap-1 text-sm">
          <span>From address</span>
          <Input name="fromAddress" type="email" bind:value={fromAddress} placeholder="hello@example.com" />
        </label>

        {#if transport === "resend"}
          <label class="grid gap-1 text-sm">
            <span>Resend API key</span>
            <Input name="apiKey" type="password" bind:value={apiKey} autocomplete="off" />
            <span class="text-xs text-muted-foreground">Stored as plain JSON in cms_admin; rotate via this UI.</span>
          </label>
        {:else if transport === "smtp"}
          <div class="grid grid-cols-3 gap-2">
            <label class="col-span-2 grid gap-1 text-sm">
              <span>SMTP host</span>
              <Input name="smtpHost" bind:value={smtpHost} placeholder="smtp.example.com" />
            </label>
            <label class="grid gap-1 text-sm">
              <span>Port</span>
              <Input name="smtpPort" type="number" bind:value={smtpPort} />
            </label>
          </div>
          <label class="grid gap-1 text-sm">
            <span>Encryption</span>
            <select bind:value={smtpEncryption} name="smtpEncryption" class="rounded border px-3 py-2 text-sm">
              <option value="tls">TLS from the start (usually port 465)</option>
              <option value="starttls">STARTTLS (usually port 587)</option>
            </select>
          </label>
          <label class="grid gap-1 text-sm">
            <span>Username</span>
            <Input name="smtpUser" bind:value={smtpUser} autocomplete="off" />
          </label>
          <label class="grid gap-1 text-sm">
            <span>Password</span>
            <Input name="smtpPass" type="password" bind:value={smtpPass} autocomplete="off" />
          </label>
          <p class="text-xs text-muted-foreground">
            Use the values your mail provider lists for sending from a mail program. Leave username
            and password empty only for a relay that accepts mail without a login. Port 25 does not
            work on Google Cloud. Mail is sent encrypted only, except to a relay at 127.0.0.1.
          </p>
        {/if}

        <div>
          <Button type="submit">Save transport</Button>
        </div>
      </form>
    </CardContent>
  </Card>

  <Card>
    <CardHeader>
      <CardTitle>Send test email</CardTitle>
      <CardDescription>
        Confirms the saved transport actually delivers. Save your config above first.
      </CardDescription>
    </CardHeader>
    <CardContent>
      <form method="post" action="?/testSend" use:enhance class="grid gap-3 max-w-md">
        <label class="grid gap-1 text-sm">
          <span>Recipient</span>
          <Input name="to" type="email" placeholder="you@example.com" required />
        </label>
        <div>
          <Button type="submit" variant="secondary">Send test email</Button>
        </div>
      </form>
    </CardContent>
  </Card>

  <Card>
    <CardHeader>
      <CardTitle>Visitor mail caps</CardTitle>
      <CardDescription>
        How many sign-up confirmations, password resets and newsletter opt-ins the site sends.
        Mails over a cap are dropped, which protects your mail quota and your domain's sending
        reputation from abuse.
      </CardDescription>
    </CardHeader>
    <CardContent>
      <form method="post" action="?/saveCaps" use:enhance class="grid gap-3 max-w-md">
        <label class="grid gap-1 text-sm">
          <span>Per recipient, per 24 hours</span>
          <Input name="perRecipientPerDay" type="number" min="1" max="100" required value={data.mailCaps.perRecipientPerDay} />
        </label>
        <label class="grid gap-1 text-sm">
          <span>Live site, per hour</span>
          <Input name="livePerHour" type="number" min="1" max="100000" required value={data.mailCaps.livePerHour} />
        </label>
        <label class="grid gap-1 text-sm">
          <span>Staging site, per hour (team members only)</span>
          <Input name="stagingPerHour" type="number" min="1" max="10000" required value={data.mailCaps.stagingPerHour} />
        </label>
        <div>
          <Button type="submit" variant="secondary">Save caps</Button>
        </div>
      </form>
    </CardContent>
  </Card>

  <GatewayMailCard settings={data.gatewayMail} health={data.gatewayMailHealth} />

  {#if data.config.transport === "resend"}
    <Card>
      <CardHeader>
        <CardTitle>Sending domain</CardTitle>
        <CardDescription>
          The DNS records Resend needs before it delivers for your from-address domain. Create
          the ones not verified at your domain registrar, then check again.
        </CardDescription>
      </CardHeader>
      <CardContent class="grid gap-3">
        <div class="flex gap-2">
          <form method="post" action="?/checkDomain" use:enhance>
            <Button type="submit" variant="secondary">Show records</Button>
          </form>
          <form method="post" action="?/checkDomain" use:enhance>
            <input type="hidden" name="verify" value="1" />
            <Button type="submit" variant="secondary">Check again</Button>
          </form>
        </div>
        {#if form?.domainStatus}
          {#if !form.domainStatus.found}
            <p class="text-sm">
              Resend does not know <code>{form.domainStatus.domain}</code> yet. Add it in the Resend
              dashboard under Domains, then show the records here.
            </p>
          {:else}
            <p class="text-sm">
              <code>{form.domainStatus.domain}</code>: {form.domainStatus.status}{form.domainStatus
                .verificationStarted
                ? " (Resend is checking again; show the records in a minute)"
                : ""}
            </p>
            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs">
                <thead>
                  <tr>
                    <th class="p-1">Purpose</th>
                    <th class="p-1">Type</th>
                    <th class="p-1">Name</th>
                    <th class="p-1">Value</th>
                    <th class="p-1">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {#each form.domainStatus.records ?? [] as rec (rec.purpose + rec.type + rec.name)}
                    <tr class="border-t align-top">
                      <td class="p-1">{rec.purpose}</td>
                      <td class="p-1">{rec.type}{rec.priority !== null ? ` (${rec.priority})` : ""}</td>
                      <td class="p-1 break-all"><code>{rec.name}</code></td>
                      <td class="p-1 break-all"><code>{rec.value}</code></td>
                      <td class="p-1">{rec.status}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
        {/if}
      </CardContent>
    </Card>
  {/if}
</div>
