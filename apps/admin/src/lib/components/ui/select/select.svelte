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
   * Waits for the page to be hydrated (#1950) when it needs JavaScript:
   * - Without a `name`, no form posts it: it only works through its handler
   *   or binding, so it is disabled until then.
   * - With a `name` and a `value`, Svelte selects that value again when it
   *   hydrates, which would undo an option picked before. A disabled field is
   *   left out of its form, though, and a submit before hydration (or
   *   without JavaScript) must still post the saved choice. So it is made
   *   `inert` and `aria-disabled` instead: nobody can change it, and it still
   *   posts the option it shows, exactly as the browser would.
   * - A required select with nothing chosen (`value=""`) does not wait: there
   *   is no saved choice to keep, and the browser's required check stops a
   *   submit until one is picked.
   * An uncontrolled named select (no `value`) works in its form without
   * JavaScript and never waits.
   */

  import type { HTMLSelectAttributes } from "svelte/elements";
  import { untilHydrated } from "#lib/hydration.svelte.js";
  import { cn } from "#lib/utils.js";

  type Props = HTMLSelectAttributes & { class?: string };
  let { class: className, value = $bindable(), children, name, disabled, ...rest }: Props = $props();

  const off = $derived(name ? disabled : untilHydrated(disabled));
  const holds = $derived(
    !!name && value !== undefined && !(rest.required && value === "") && untilHydrated(),
  );
</script>

<select
  class={cn(
    "flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
    className,
  )}
  bind:value
  {name}
  disabled={off}
  inert={holds || undefined}
  aria-disabled={holds || undefined}
  {...rest}
>
  {@render children?.()}
</select>
