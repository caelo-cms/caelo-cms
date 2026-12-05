<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0

  /**
   * Native `<select>` wrapper. Keeps form-submission semantics simple
   * (the bits-ui Combobox controlled-state path doesn't compose well
   * with SvelteKit form actions today; revisit in P6.6 once the
   * keyboard/a11y polish wants real virtual scrolling).
   *
   * One source of truth for the select styling — every previous
   * `<select class="flex h-9 w-full rounded-md ...">` in the admin
   * routes pulls from this component.
   *
   * Disabled until the page is hydrated (#1950) when it needs JavaScript:
   * without a `name`, no form posts it, so it only works through its
   * handler or binding; and with a `value`, Svelte sets the selection from
   * that value when it hydrates, which undoes an option picked before. Only
   * an uncontrolled, named select keeps working in its form without
   * JavaScript.
   *
   * A disabled field is left out of its form's data. So while a named select
   * waits, a hidden copy posts the value the server rendered: a submit
   * before hydration (or without JavaScript) keeps the saved setting instead
   * of clearing it.
   */

  import type { HTMLSelectAttributes } from "svelte/elements";
  import { untilHydrated } from "#lib/hydration.svelte.js";
  import { cn } from "#lib/utils.js";

  type Props = HTMLSelectAttributes & { class?: string };
  let { class: className, value = $bindable(), children, name, disabled, ...rest }: Props = $props();

  const off = $derived(name && value === undefined ? disabled : untilHydrated(disabled));
  /** The values a waiting named select still posts. */
  const carried = $derived(
    name && value !== undefined && !disabled && untilHydrated()
      ? (Array.isArray(value) ? value : [value]).map((v) => String(v ?? ""))
      : [],
  );
</script>

<select
  class={cn(
    "flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
    className,
  )}
  bind:value
  {name}
  disabled={off}
  {...rest}
>
  {@render children?.()}
</select>
{#each carried as carriedValue, i (i)}
  <input type="hidden" {name} value={carriedValue} form={rest.form} />
{/each}
