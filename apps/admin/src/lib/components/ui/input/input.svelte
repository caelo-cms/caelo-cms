<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import type { HTMLInputAttributes } from "svelte/elements";
  import { untilHydrated } from "#lib/hydration.svelte.js";
  import { cn } from "#lib/utils.js";

  type Props = HTMLInputAttributes & { class?: string };
  let { class: className, value = $bindable(), disabled, ...rest }: Props = $props();

  // A field without a `name` whose `oninput` / `onchange` feeds the caller's
  // state only works with JavaScript: typed before hydration, the value
  // stays on screen but never reaches that state. So it stays disabled until
  // the page is hydrated (#1950). A named field posts with its form, and a
  // `bind:value` field is taken over by Svelte at hydration.
  const off = $derived(
    !rest.name && (rest.oninput || rest.onchange) ? untilHydrated(disabled) : disabled,
  );
</script>

<input
  class={cn(
    "flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors motion-reduce:transition-none file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
    className,
  )}
  bind:value
  disabled={off}
  {...rest}
/>
