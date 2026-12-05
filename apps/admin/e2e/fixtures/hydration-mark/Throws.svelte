<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0

  /** A root-level component whose mount effect throws (PR #1951 review). */
  import { onMount } from "svelte";

  onMount(() => {
    throw new Error("mount failed on purpose");
  });
</script>

<p>a broken root component</p>
