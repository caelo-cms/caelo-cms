<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  // Epic #1893 part C — Settings → Email: how each public gateway sends the
  // mails visitors trigger (docs/dev/mail.md). The key is pasted here, sent
  // once to the environment's secret and never shown again.
  import { enhance } from "$app/forms";
  import { Button } from "#lib/components/ui/button/index.js";
  import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
  } from "#lib/components/ui/card/index.js";
  import { Input } from "#lib/components/ui/input/index.js";

  type Environment = "live" | "staging";
  interface GatewayMail {
    fromAddress: string | null;
    fromName: string | null;
    smtp: { host: string; port: number; secure: boolean } | null;
    perRecipientPerDay: number;
    sitePerHour: number;
    teamPerHour: number;
    key: { transport: "resend" | "smtp" | null; setAt: string | null };
  }
  interface Health {
    last24h: Record<string, number>;
    recentErrors: string[];
    dropped: number;
  }

  let {
    settings,
    health,
  }: { settings: Record<Environment, GatewayMail>; health: Health | null } = $props();

  const environments: Environment[] = ["live", "staging"];
  let keyTransport = $state<Record<Environment, "resend" | "smtp">>({
    live: "resend",
    staging: "resend",
  });
  const label: Record<Environment, string> = { live: "Live site", staging: "Staging site" };
</script>

<Card data-testid="gateway-mail">
  <CardHeader>
    <CardTitle>Mail your visitors trigger</CardTitle>
    <CardDescription>
      Forms, comments and sign-ups send their mails from the site's public gateway, at once, with
      a key of its own. The transport above is never used for them.
    </CardDescription>
  </CardHeader>
  <CardContent class="grid gap-6">
    <div class="grid gap-2 text-sm">
      <p class="font-medium">Before you paste a key</p>
      <ul class="list-disc space-y-1 pl-5 text-muted-foreground">
        <li>
          Use a key that can only send. At Resend that is an API key with "Sending access" for one
          domain; at an SMTP provider, a login for sending only.
        </li>
        <li>
          Send from a subdomain of its own, such as <code>send.example.com</code>, so misuse can
          never harm the reputation of your main domain.
        </li>
        <li>
          Set a daily limit at the provider. It is the last limit that always holds.
        </li>
      </ul>
      <p
        class="rounded border border-amber-200 bg-amber-50 p-3 text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-300"
        data-testid="gateway-mail-risk"
      >
        The gateway is the public part of your site. If it were ever broken into, an attacker could
        send mail with this key from this address, up to the provider's limit. The caps below hold
        only while the gateway works as it should.
      </p>
    </div>

    {#if health}
      <div class="text-sm" data-testid="gateway-mail-health">
        <p>
          Live site, last 24 hours: {health.last24h.sent ?? 0} sent, {health.last24h.failed ?? 0} failed,
          {health.last24h["not-set-up"] ?? 0} not sent (not set up), {health.last24h.capped ?? 0} over
          a cap, {(health.last24h.held ?? 0) + (health.last24h.summarised ?? 0)} team mails held back.
        </p>
        {#if health.recentErrors.length > 0}
          <p class="mt-1 text-muted-foreground">Latest errors, as the gateway reported them (unverified):</p>
          <ul class="list-disc pl-5 text-muted-foreground">
            {#each health.recentErrors as e (e)}
              <li>{e}</li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}

    {#each environments as env (env)}
      {@const s = settings[env]}
      <section class="grid gap-3 border-t pt-4" data-testid="gateway-mail-{env}">
        <h3 class="font-medium">{label[env]}</h3>
        {#if env === "staging"}
          <p class="text-xs text-muted-foreground">
            Staging sends only to the addresses of people with an account here.
          </p>
        {/if}
        <p class="text-sm" data-testid="gateway-mail-{env}-key">
          {#if s.key.transport}
            Key stored: {s.key.transport === "resend" ? "Resend" : "SMTP login"}{s.key.setAt
              ? `, since ${new Date(s.key.setAt).toLocaleString()}`
              : ""}.
          {:else}
            No key stored: this gateway sends no mail.
          {/if}
        </p>

        <form method="post" action="?/saveGatewayMail" use:enhance class="grid max-w-xl gap-3">
          <input type="hidden" name="environment" value={env} />
          <div class="grid grid-cols-2 gap-2">
            <label class="grid gap-1 text-sm">
              <span>Sender address</span>
              <Input name="fromAddress" type="email" value={s.fromAddress ?? ""} placeholder="mail@send.example.com" />
            </label>
            <label class="grid gap-1 text-sm">
              <span>Sender name</span>
              <Input name="fromName" value={s.fromName ?? ""} placeholder="Example Ltd" />
            </label>
          </div>
          <div class="grid grid-cols-3 gap-2">
            <label class="col-span-2 grid gap-1 text-sm">
              <span>SMTP server (only for an SMTP login)</span>
              <Input name="smtpHost" value={s.smtp?.host ?? ""} placeholder="smtp.example.com" />
            </label>
            <label class="grid gap-1 text-sm">
              <span>Port</span>
              <Input name="smtpPort" type="number" value={String(s.smtp?.port ?? 587)} />
            </label>
          </div>
          <label class="grid gap-1 text-sm">
            <span>Encryption</span>
            <select name="smtpEncryption" class="rounded border px-3 py-2 text-sm" value={s.smtp?.secure ? "tls" : "starttls"}>
              <option value="tls">TLS from the start (usually port 465)</option>
              <option value="starttls">STARTTLS (usually port 587)</option>
            </select>
          </label>
          <div class="grid grid-cols-3 gap-2">
            <label class="grid gap-1 text-sm">
              <span>Per address, per 24 hours</span>
              <Input name="perRecipientPerDay" type="number" min="1" max="100" required value={String(s.perRecipientPerDay)} />
            </label>
            <label class="grid gap-1 text-sm">
              <span>All mails, per hour</span>
              <Input name="sitePerHour" type="number" min="1" max="100000" required value={String(s.sitePerHour)} />
            </label>
            <label class="grid gap-1 text-sm">
              <span>Team mails, per hour</span>
              <Input name="teamPerHour" type="number" min="1" max="1000" required value={String(s.teamPerHour)} />
            </label>
          </div>
          <p class="text-xs text-muted-foreground">
            Past the team limit, the team gets one summary an hour instead of every mail.
          </p>
          <div><Button type="submit" variant="secondary">Save {label[env].toLowerCase()} settings</Button></div>
        </form>

        <form method="post" action="?/storeGatewayMailKey" use:enhance class="grid max-w-xl gap-3">
          <input type="hidden" name="environment" value={env} />
          <label class="grid gap-1 text-sm">
            <span>New key</span>
            <select name="transport" bind:value={keyTransport[env]} class="rounded border px-3 py-2 text-sm">
              <option value="resend">Resend API key (sending access only)</option>
              <option value="smtp">SMTP login (save the SMTP server first)</option>
            </select>
          </label>
          {#if keyTransport[env] === "resend"}
            <Input name="apiKey" type="password" autocomplete="off" placeholder="re_…" aria-label="{label[env]} Resend API key" />
          {:else}
            <div class="grid grid-cols-2 gap-2">
              <Input name="user" autocomplete="off" placeholder="Username" aria-label="{label[env]} SMTP username" />
              <Input name="pass" type="password" autocomplete="off" placeholder="Password" aria-label="{label[env]} SMTP password" />
            </div>
          {/if}
          <div><Button type="submit">Store key</Button></div>
        </form>
        {#if s.key.transport}
          <form method="post" action="?/removeGatewayMailKey" use:enhance>
            <input type="hidden" name="environment" value={env} />
            <Button type="submit" variant="outline">Remove key</Button>
          </form>
        {/if}
      </section>
    {/each}
  </CardContent>
</Card>
