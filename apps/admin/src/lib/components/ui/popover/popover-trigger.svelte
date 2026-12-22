<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import { Popover as PopoverPrimitive } from "bits-ui";
  import { untilHydrated } from "#lib/hydration.svelte.js";

  let { ref = $bindable(null), disabled, ...rest }: PopoverPrimitive.TriggerProps = $props();
</script>

<!-- Opening the popover needs JavaScript: disabled until the page is hydrated (#1950). -->
<PopoverPrimitive.Trigger bind:ref disabled={untilHydrated(disabled)} {...rest} />
