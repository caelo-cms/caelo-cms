<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import { Dialog as DialogPrimitive } from "bits-ui";
  import { untilHydrated } from "#lib/hydration.svelte.js";

  let { ref = $bindable(null), disabled, ...rest }: DialogPrimitive.TriggerProps = $props();
</script>

<!-- Opening the dialog needs JavaScript: disabled until the page is hydrated (#1950). -->
<DialogPrimitive.Trigger bind:ref disabled={untilHydrated(disabled)} {...rest} />
