<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import { Toggle as TogglePrimitive } from "bits-ui";
  import { cn } from "#lib/utils.js";
  import { type ToggleSize, type ToggleVariant, toggleVariants } from "./toggle-variants.js";

  type Props = TogglePrimitive.RootProps & {
    variant?: ToggleVariant;
    size?: ToggleSize;
    class?: string;
  };
  let {
    ref = $bindable(null),
    pressed = $bindable(false),
    variant = "default",
    size = "default",
    class: className,
    ...rest
  }: Props = $props();
</script>

<TogglePrimitive.Root
  bind:ref
  bind:pressed
  class={cn(toggleVariants({ variant, size }), className)}
  {...rest}
/>
