<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0

  /**
   * A stand-in for the root layout: it marks hydration the way the root
   * layout does and puts its own component, whose mount effect throws, in a
   * boundary the same way. Below it, as a page would: a control that waits
   * for hydration, and forms that ask before they post, as on Content →
   * Changes: hidden `use:confirmSubmit` forms in an `{#each}`, posted by a
   * button elsewhere (`form=`). The action is a mount effect in a branch that
   * holds no gated control, so nothing re-runs it once the gate lifts.
   */
  import { confirmState, confirmSubmit } from "../../../src/lib/confirm.svelte.ts";
  import { markHydratedAfterHydration, untilHydrated } from "../../../src/lib/hydration.svelte.ts";
  import Throws from "./Throws.svelte";

  markHydratedAfterHydration();
  let clicked = $state(false);
  const drafts = ["only"];

  function reportRootError(error: unknown): void {
    console.error("[root layout] a component failed to mount", error);
  }
</script>

<svelte:boundary onerror={reportRootError}><Throws /></svelte:boundary>
<button type="button" disabled={untilHydrated()} onclick={() => (clicked = true)}>Go</button>
<p data-testid="clicked">{clicked}</p>
<button type="submit" form="discard-only" disabled={untilHydrated()}>Discard</button>
{#each drafts as draft (draft)}
  <form
    id={`discard-${draft}`}
    method="post"
    action="/discard"
    hidden
    use:confirmSubmit={{ title: `Discard ${draft}?`, confirmLabel: "Discard" }}
  ></form>
{/each}
{#if confirmState.current}<p data-testid="asked">{confirmState.current.title}</p>{/if}
