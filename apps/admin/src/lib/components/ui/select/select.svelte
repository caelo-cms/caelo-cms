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
   * Hydration (#1950):
   * - Without a `name`, no form posts it: it only works through its handler
   *   or binding, so it is disabled until the page is hydrated.
   * - With a `name` and a `value`, Svelte selects that value again when it
   *   hydrates, which would undo an option picked before. So while the page
   *   hydrates, the wrapper takes over the option the server-rendered select
   *   shows when it is not the one the server marked: someone picked it. That
   *   is what Svelte does for a typed field. Such a select never waits: it
   *   stays usable and in the accessibility tree, and without JavaScript it
   *   posts the option it shows like any select.
   */

  import { untrack } from "svelte";
  import type { HTMLSelectAttributes } from "svelte/elements";
  import { isHydrating, untilHydrated } from "#lib/hydration.svelte.js";
  import { cn } from "#lib/utils.js";

  type Props = HTMLSelectAttributes & { class?: string };
  let { class: className, value = $bindable(), children, name, disabled, ...rest }: Props = $props();

  const uid = $props.id();
  // Once, at hydration: read the server-rendered select before Svelte's
  // binding selects `value` in it again.
  untrack(() => {
    if (!name || value === undefined || !isHydrating()) return;
    const shown = document.querySelector<HTMLSelectElement>(`select[data-select-uid="${uid}"]`);
    const options = shown ? [...shown.options] : [];
    const marked = options.some((o) => o.defaultSelected);
    const picked = options.some((o) => o.selected !== o.defaultSelected);
    if (shown && marked && picked) value = shown.value;
  });

  const off = $derived(name ? disabled : untilHydrated(disabled));
</script>

<select
  class={cn(
    "flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
    className,
  )}
  bind:value
  {name}
  disabled={off}
  data-select-uid={uid}
  {...rest}
>
  {@render children?.()}
</select>
