<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import { DropdownMenu as DropdownMenuPrimitive } from "bits-ui";
  import { untilHydrated } from "#lib/hydration.svelte.js";

  let { ref = $bindable(null), disabled, ...rest }: DropdownMenuPrimitive.TriggerProps = $props();
</script>

<!-- Opening the menu needs JavaScript: disabled until the page is hydrated (#1950). -->
<DropdownMenuPrimitive.Trigger bind:ref disabled={untilHydrated(disabled)} {...rest} />
