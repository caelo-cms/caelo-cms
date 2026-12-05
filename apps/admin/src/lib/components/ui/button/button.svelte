<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import type { HTMLButtonAttributes } from "svelte/elements";
  import { untilHydrated } from "#lib/hydration.svelte.js";
  import { cn } from "#lib/utils.js";
  import { buttonVariants, type ButtonSize, type ButtonVariant } from "./button-variants.js";

  type Props = HTMLButtonAttributes & {
    variant?: ButtonVariant;
    size?: ButtonSize;
    class?: string;
  };
  let {
    variant = "default",
    size = "default",
    class: className,
    children,
    type = "button",
    disabled,
    ...rest
  }: Props = $props();

  // A `type="button"` only works through its handler, so it stays disabled
  // until the page is hydrated (#1950). A submit button posts its form
  // without JavaScript and keeps its own `disabled`.
  const off = $derived(type === "button" ? untilHydrated(disabled) : disabled);
</script>

<button class={cn(buttonVariants({ variant, size }), className)} {type} disabled={off} {...rest}>
  {@render children?.()}
</button>
