<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import { confirmSubmit } from "#lib/confirm.svelte.js";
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
  import { Select } from "#lib/components/ui/select/index.js";
  import { GOOGLE_IMAGE_MODELS, MODEL_HELPER_TEXT, modelsForProvider } from "#lib/ai-models.js";
  import { MCP_ONLY_LEAVES_OFF } from "@caelo-cms/shared";
  import { untilHydrated } from "#lib/hydration.svelte.js";

  let { data, form } = $props();
</script>

<div class="space-y-6">
  <div>
    <h1 class="text-2xl font-semibold tracking-tight">AI providers</h1>
    <p class="text-sm text-muted-foreground">
      Configure providers + active model. API keys are encrypted at rest with the project KEK before
      hitting the database, never logged, never returned to the browser. Exactly one provider is
      active at a time. Provider brand is visible only here and on the cost dashboard.
    </p>
    <div class="mt-3 flex flex-wrap gap-2 text-sm">
      <a class="underline" href="/settings/ai/pricing">Pricing rates →</a>
      <a class="underline" href="/settings/ai/budgets">Budgets →</a>
      <a class="underline" href="/settings/ai/telemetry">Telemetry →</a>
      <a class="underline" href="/settings/costs">Cost dashboard →</a>
    </div>
  </div>

  {#if data.aiMode === "mcp_only"}
    <Alert data-testid="ai-mcp-only-mode">
      <AlertDescription>
        <strong>No AI key: this install runs through Power-MCP only.</strong>
        {MCP_ONLY_LEAVES_OFF} To leave this mode, pick a provider below, paste an API key and click
        Save. The chat works at once. Connected agents are set up under
        <a class="underline" href="/settings/mcp">Settings → MCP</a>.
      </AlertDescription>
    </Alert>
  {/if}

  {#if data.firstRun}
    <Alert>
      <AlertDescription>
        <strong>One more step:</strong> configure your first AI provider to enable chat and AI
        tools. Pick a provider below, paste an API key, and click Save. You can switch providers
        anytime from this page.
      </AlertDescription>
    </Alert>
  {/if}

  {#if form?.error}
    <Alert variant="destructive"><AlertDescription>{form.error}</AlertDescription></Alert>
  {/if}
  {#if form?.ok && form?.cleared}
    <Alert
      ><AlertDescription
        >Cleared stored API key for {form.providerName ?? ""} — provider falls back to the env-var
        path (or "not configured" if no env is set).</AlertDescription
      ></Alert
    >
  {:else if form?.ok && form?.translationModelSaved}
    <Alert
      ><AlertDescription>Saved the translation model for {form.providerName ?? ""}.</AlertDescription
      ></Alert
    >
  {:else if form?.ok}
    <Alert
      ><AlertDescription
        >Saved {form.providerName ?? ""}{form.apiKeyChanged
          ? " (API key updated)"
          : ""}.</AlertDescription
      ></Alert
    >
  {/if}

  {#each data.providers as p}
    <Card>
      <CardHeader>
        <CardTitle class="flex items-center gap-2 text-base">
          {p.displayName}
          {#if p.isActive}
            <Badge variant="success">Active</Badge>
          {/if}
          {#if p.keyHealth === "unreadable_kek_mismatch"}
            <Badge variant="destructive">Re-enter required</Badge>
          {:else if p.apiKeySource === "db"}
            <Badge variant="success">Source: DB ✓</Badge>
          {:else if p.apiKeySource === "env"}
            <Badge variant="success">Source: env (fallback) ✓</Badge>
          {:else}
            <Badge variant="destructive">Not configured</Badge>
          {/if}
        </CardTitle>
        <CardDescription>
          {#if p.keyHealth === "unreadable_kek_mismatch"}
            <span class="text-destructive">
              The stored API key was encrypted under a project KEK that no longer matches the
              current one (likely a Pulumi config rotation). The ciphertext cannot be decrypted.
              Paste your API key below and Save to re-encrypt under the current KEK.
            </span>
          {:else if p.apiKeySource === "db" && p.apiKeySetAt}
            Encrypted key set {new Date(p.apiKeySetAt).toLocaleString()}.
          {:else if p.apiKeySource === "env"}
            Reads the legacy environment variable. Save a key below to migrate to the encrypted DB
            path.
          {:else}
            Paste an API key below to configure this provider.
          {/if}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" action="?/set" class="grid gap-4 md:grid-cols-2">
          <input type="hidden" name="_csrf" value={data.csrfToken} />
          <input type="hidden" name="name" value={p.name} />
          <div class="space-y-2 md:col-span-2">
            <Label for="apiKey-{p.name}">
              API key
              {#if p.apiKeySource === "db"}<span class="text-xs text-muted-foreground"
                  >(leave blank to keep current key)</span
                >{/if}
            </Label>
            <Input
              id="apiKey-{p.name}"
              name="apiKey"
              type="password"
              autocomplete="off"
              placeholder={p.name === "anthropic"
                ? "sk-ant-…"
                : p.name === "openai"
                  ? "sk-…"
                  : "API key"}
            />
          </div>
          <div class="space-y-2">
            <Label for="model-{p.name}">Model</Label>
            {#if modelsForProvider(p.name).length > 0}
              <Select id="model-{p.name}" name="model" value={p.model}>
                {#if p.model && !modelsForProvider(p.name).some(m => m.id === p.model)}
                  <option value={p.model}>{p.model} (saved model)</option>
                {/if}
                {#each modelsForProvider(p.name) as m (m.id)}
                  <option value={m.id}>{m.label}</option>
                {/each}
              </Select>
              <p class="text-xs text-muted-foreground">{MODEL_HELPER_TEXT}</p>
            {:else}
              <Input id="model-{p.name}" name="model" type="text" value={p.model} required />
            {/if}
          </div>
          {#if p.name === "google"}
            <div class="space-y-2">
              <Label for="imageModel-google">Image model</Label>
              <Input id="imageModel-google" name="imageModel" list="google-image-models" value={p.imageModel} placeholder="Choose a model to enable images" />
              <datalist id="google-image-models">
                {#each GOOGLE_IMAGE_MODELS as m (m.id)}<option value={m.id}>{m.label}</option>{/each}
              </datalist>
              <p class="text-xs text-muted-foreground">Uses the same Google key. Leave empty to disable image generation. You can enter another supported Gemini image model ID.</p>
            </div>
          {/if}
          <div class="space-y-2">
            <Label for="maxOutputTokens-{p.name}">Max output tokens</Label>
            <Input
              id="maxOutputTokens-{p.name}"
              name="maxOutputTokens"
              type="number"
              min="1024"
              max="200000"
              step="1"
              value={p.maxOutputTokens ?? ""}
              placeholder="16384 (default)"
            />
            <p class="text-xs text-muted-foreground">
              Per-call output ceiling. Tool-use args count against this. Leave blank for the
              16K default. Range 1024-200000.
            </p>
          </div>
          {#if p.name === "local-openai-compat"}
            <div class="space-y-2">
              <Label for="baseUrl-{p.name}">Base URL</Label>
              <Input
                id="baseUrl-{p.name}"
                name="baseUrl"
                type="text"
                value={p.baseUrl ?? ""}
                placeholder="http://localhost:11434/v1"
              />
            </div>
          {/if}
          <div class="md:col-span-2 flex items-center justify-between gap-4">
            <label class="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                name="isActive"
                value="1"
                defaultChecked={p.isActive}
                disabled={p.apiKeySource === null}
              />
              Activate (only one provider can be active at a time)
            </label>
            <Button type="submit">Save</Button>
          </div>
        </form>
        {#if p.configured && modelsForProvider(p.name).length > 0}
          <form
            method="post"
            action="?/set_translation_model"
            class="mt-6 grid gap-2 border-t pt-4 md:grid-cols-2"
          >
            <input type="hidden" name="_csrf" value={data.csrfToken} />
            <input type="hidden" name="name" value={p.name} />
            <div class="space-y-2">
              <Label for="translationModel-{p.name}">Translation model</Label>
              <Select
                id="translationModel-{p.name}"
                name="translationModel"
                value={p.translationModel ?? ""}
              >
                <option value="">Same as chat model</option>
                {#if p.translationModel && !modelsForProvider(p.name).some((m) => m.id === p.translationModel)}
                  <option value={p.translationModel}>{p.translationModel} (saved model)</option>
                {/if}
                {#each modelsForProvider(p.name) as m (m.id)}
                  <option value={m.id}>{m.label}</option>
                {/each}
              </Select>
              <p class="text-xs text-muted-foreground">
                Model used when pages are translated. A smaller model makes translations cheaper;
                the chat keeps its own model.
              </p>
            </div>
            <div class="flex items-end">
              <Button type="submit" variant="outline">Save translation model</Button>
            </div>
          </form>
        {/if}
        {#if p.apiKeySource === "db"}
          <form method="post" action="?/clear_key" class="mt-3" use:confirmSubmit={{ title: `Clear the stored ${p.displayName} key?`, description: "AI features that use this provider stop working until a new key is entered.", confirmLabel: "Clear key" }}>
            <input type="hidden" name="_csrf" value={data.csrfToken} />
            <input type="hidden" name="name" value={p.name} />
            <Button type="submit" disabled={untilHydrated()} variant="outline" size="sm">Clear stored key</Button>
          </form>
        {/if}
      </CardContent>
    </Card>
  {/each}

  <Card>
    <CardHeader>
      <CardTitle class="text-base">Site AI memory</CardTitle>
    </CardHeader>
    <CardContent class="space-y-1 text-sm">
      <p>
        <a class="underline" href="/settings/ai/memory">Site AI memory</a> — Owner-curated brand
        voice, tone, banned phrases, and recurring instructions.
      </p>
      <p>
        <a class="underline" href="/settings/ai/memory-proposals">Memory proposals</a> — review
        queue for AI-suggested memory additions. Nothing auto-applies.
      </p>
    </CardContent>
  </Card>
</div>
