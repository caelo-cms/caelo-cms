<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0

  /**
   * A stand-in for the root layout: it marks hydration the way the root
   * layout does, renders a component whose mount effect throws, and a
   * control that waits for hydration.
   */
  import { markHydratedAfterHydration, untilHydrated } from "../../../src/lib/hydration.svelte.ts";
  import Throws from "./Throws.svelte";

  markHydratedAfterHydration();
  let clicked = $state(false);
</script>

<Throws />
<button type="button" disabled={untilHydrated()} onclick={() => (clicked = true)}>Go</button>
<p data-testid="clicked">{clicked}</p>
