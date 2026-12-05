<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0
  import "../app.css";
  import { beforeNavigate, invalidate } from "$app/navigation";
  import { updated } from "$app/state";
  import NavigationProgress from "#lib/components/NavigationProgress.svelte";
  import SubmitLoadingObserver from "#lib/components/SubmitLoadingObserver.svelte";
  import { Toaster } from "#lib/components/ui/sonner/index.js";
  import { CSRF_DEPENDENCY, fetchFreshCsrfToken, keepCsrfTokenFresh } from "#lib/csrf-refresh.js";
  import { markHydratedAfterHydration } from "#lib/hydration.svelte.js";
  import { fullLoad } from "#lib/version-skew.js";
  let { children, data } = $props();

  // The page's controls that only work with JavaScript render disabled until
  // this tree is hydrated (#1950, `lib/hydration.svelte.ts`).
  markHydratedAfterHydration();

  // #1656 — once a newer release is deployed, this tab's components may not
  // read the server's page data any more: load the target fully instead.
  beforeNavigate((navigation) => {
    const load = fullLoad(updated.current, navigation, location.origin);
    if (load === null) return;
    if (load.kind === "reload") {
      location.reload();
      return;
    }
    navigation.cancel();
    location.href = load.href;
  });

  // Renew the CSRF form token before it expires in a long-lived tab; every
  // new token restarts the countdown. `invalidate(…, true)` keeps
  // `page.state` (shallow routing) as it is.
  $effect(() => {
    if (data.csrfToken === "") return;
    return keepCsrfTokenFresh(data.csrfRefreshAfterMs, () =>
      fetchFreshCsrfToken(fetch, () => invalidate(CSRF_DEPENDENCY, true)),
    );
  });

  // The root's own components each sit in a boundary (#1950). An error in one
  // of their mount effects would otherwise abort Svelte's effect flush, and
  // the page's own effects in it would never run: a `use:confirmSubmit`
  // action would not be attached, and its form would post without asking.
  function reportRootError(error: unknown): void {
    console.error("[root layout] a component failed to mount", error);
  }
</script>

<svelte:boundary onerror={reportRootError}><NavigationProgress /></svelte:boundary>
{@render children()}
<svelte:boundary onerror={reportRootError}><Toaster /></svelte:boundary>
<svelte:boundary onerror={reportRootError}><SubmitLoadingObserver /></svelte:boundary>
