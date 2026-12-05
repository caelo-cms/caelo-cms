<script lang="ts">
  // SPDX-License-Identifier: MPL-2.0

  /**
   * P6.7 — the floating chat overlay that sits on top of the live-edit
   * iframe. P6.7.4 changes:
   *   - Clearer pin icons (Move / PanelBottom / PanelRight) + tooltips.
   *   - Resize affordance for pinned-bottom (top edge → height) and
   *     pinned-right (left edge → width). New pinnedHeight + pinnedWidth
   *     fields on OverlayLayout.
   *   - Publish strip moved out — lives in /edit's toolbar header now.
   *   - Chat history dropdown + "+ New chat" form for page-bound chats.
   */

  import {
    History,
    Move,
    PanelBottom,
    PanelRight,
    Plus,
    GripHorizontal,
    Minimize2,
  } from "lucide-svelte";
  import { onDestroy, onMount, tick } from "svelte";
  import type {
    ChatMessage,
    ChatModule,
    ChatSession,
    ChatSuggestion,
  } from "#lib/components/chat/types.js";
  import ChatPanel from "#lib/components/chat/ChatPanel.svelte";
  import MediaPicker from "#lib/components/MediaPicker.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Card } from "#lib/components/ui/card/index.js";
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
  } from "#lib/components/ui/dropdown-menu/index.js";
  import { untilHydrated } from "#lib/hydration.svelte.js";
  import { cn } from "#lib/utils.js";
  import { floatingRect, isCompactOverlay, overlayPositionStyle } from "./overlay-position.js";
  import {
    DEFAULT_LAYOUT,
    debounced,
    type OverlayLayout,
    type PinMode,
    saveOverlayLayout,
  } from "./use-overlay-layout.svelte.js";

  type ToolResultPayload = {
    toolCallId: string;
    ok: boolean;
    content: string;
    arguments?: { moduleId?: string; html?: string };
  };

  interface ChatRef {
    id: string;
    title: string;
    lastActiveAt?: string;
    publishedAt: string | null;
  }

  import type { PluginPreviewSelection } from "@caelo-cms/shared";
  interface Props {
    docked?: boolean;
    /** px from the viewport top to the bottom of the /edit chrome (the strips
     *  above the toolbar + the toolbar). The pinned-right column starts below
     *  it, so it never covers the toolbar's controls when a strip pushes them
     *  down. */
    chromeBottom?: number;
    previewSelection?: PluginPreviewSelection | null;
    onClearPreviewSelection?: () => void;
    /** Onboarding quick replies forwarded to ChatPanel. */
    firstRunSuggestions?: ChatSuggestion[];
    session: ChatSession;
    initialMessages: ChatMessage[];
    /** #1216 — passed to ChatPanel: older transcript pages exist. */
    initialHasMore?: boolean;
    modules: ChatModule[];
    csrfToken: string;
    initialLayout?: OverlayLayout;
    activePageId?: string | null;
    /** P6.7.4 — chats bound to the active page (`page_id = activePageId`). */
    pageChats?: ChatRef[];
    /** v0.2.14 — global chats (`page_id IS NULL`) for cross-cutting work. */
    globalChats?: ChatRef[];
    /** #1253 — external agents' chats, one group per client app. */
    agentChatGroups?: readonly { client: string; chats: readonly ChatRef[] }[];
    onToolResult?: (payload: ToolResultPayload) => void;
    /** Passed straight through to ChatPanel — see its `onSpendUpdate`. */
    onSpendUpdate?: (spend7dMicrocents: number) => void;
    /**
     * v0.9.4 — fires `true` when a drag or resize gesture starts and
     * `false` when it ends (or is browser-cancelled). The parent uses
     * this to disable `pointer-events` on the live-preview iframe for
     * the gesture's duration — without it, the iframe's document
     * hijacks the pointer-up event as soon as the cursor crosses into
     * its rectangle, leaving setPointerCapture stuck and swallowing
     * every subsequent click on the overlay.
     */
    onDragStateChange?: (active: boolean) => void;
  }
  let {
    docked = false,
    chromeBottom = 44,
    previewSelection = null,
    onClearPreviewSelection,
    firstRunSuggestions = [],
    session,
    initialMessages,
    initialHasMore = false,
    modules,
    csrfToken,
    initialLayout = DEFAULT_LAYOUT,
    activePageId = null,
    pageChats = [],
    globalChats = [],
    agentChatGroups = [],
    onToolResult,
    onSpendUpdate,
    onDragStateChange,
  }: Props = $props();

  // Old persisted layouts may lack pinnedHeight/pinnedWidth — merge with
  // defaults so missing fields don't crash the resize math.
  let layout = $state<OverlayLayout>({ ...DEFAULT_LAYOUT, ...initialLayout });
  const persist = debounced((next: OverlayLayout) => {
    void saveOverlayLayout(csrfToken, next);
  }, 500);
  $effect(() => {
    persist(layout);
  });

  function setPin(pin: PinMode): void {
    layout = { ...layout, pin };
  }
  function toggleCollapsed(): void {
    layout = { ...layout, collapsed: !layout.collapsed };
  }

  // Drag handler for the title bar (floating mode only). Skip when the
  // pointer lands on a child Button — capturing the pointer there
  // swallows the click and the user can't actually use the toolbar.
  let dragState: { startX: number; startY: number; origX: number; origY: number } | null = null;
  function onPointerDownTitle(e: PointerEvent): void {
    if (docked || compact || layout.pin !== "floating") return;
    const target = e.target as HTMLElement | null;
    if (target && target.closest("button") !== null) return;
    // Start from where the box is drawn (clamped to the viewport), not from
    // a stored position that may lie off-screen after the window narrowed.
    const drawn = floatingRect(layout, viewport);
    dragState = {
      startX: e.clientX,
      startY: e.clientY,
      origX: drawn.x,
      origY: drawn.y,
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    onDragStateChange?.(true);
  }
  function onPointerMoveTitle(e: PointerEvent): void {
    if (!dragState) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    // Store what is drawn: a drag past the edge does not bank an
    // off-screen offset the next drag would have to undo.
    const next = floatingRect(
      { ...layout, x: dragState.origX + dx, y: dragState.origY + dy },
      viewport,
    );
    layout = { ...layout, x: Math.max(0, next.x), y: Math.max(0, next.y) };
  }
  function onPointerUpTitle(e: PointerEvent): void {
    if (dragState === null) return;
    dragState = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // Capture may already be gone (pointercancel path); ignore.
    }
    onDragStateChange?.(false);
  }

  // Resize handlers. SE corner in floating mode; top edge in
  // pinned-bottom; left edge in pinned-right.
  type ResizeKind = "se" | "top" | "left";
  let resizeState: {
    kind: ResizeKind;
    startX: number;
    startY: number;
    origW: number;
    origH: number;
  } | null = null;
  const MIN_W = 280;
  const MIN_H = 220;

  function startResize(kind: ResizeKind, e: PointerEvent): void {
    if (docked) return;
    e.stopPropagation();
    e.preventDefault();
    resizeState = {
      kind,
      startX: e.clientX,
      startY: e.clientY,
      origW: kind === "left" ? layout.pinnedWidth : layout.width,
      origH: kind === "top" ? layout.pinnedHeight : layout.height,
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    onDragStateChange?.(true);
  }
  function onPointerMoveResize(e: PointerEvent): void {
    if (!resizeState) return;
    const dx = e.clientX - resizeState.startX;
    const dy = e.clientY - resizeState.startY;
    if (resizeState.kind === "se") {
      layout = {
        ...layout,
        width: Math.max(MIN_W, resizeState.origW + dx),
        height: Math.max(MIN_H, resizeState.origH + dy),
      };
    } else if (resizeState.kind === "top") {
      // Dragging up grows the pinned-bottom strip; clamp to viewport-100.
      const max = (typeof window !== "undefined" ? window.innerHeight : 800) - 100;
      layout = {
        ...layout,
        pinnedHeight: Math.max(MIN_H, Math.min(max, resizeState.origH - dy)),
      };
    } else {
      // Dragging left grows the pinned-right strip.
      const max = (typeof window !== "undefined" ? window.innerWidth : 1200) - 200;
      layout = {
        ...layout,
        pinnedWidth: Math.max(MIN_W, Math.min(max, resizeState.origW - dx)),
      };
    }
  }
  function onPointerUpResize(e: PointerEvent): void {
    if (resizeState === null) return;
    resizeState = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // Capture may already be gone (pointercancel path); ignore.
    }
    onDragStateChange?.(false);
  }

  // The window size, measured in the browser (undefined during SSR). It keeps
  // every pin mode on screen and switches phones to the full-width surface.
  let innerWidth = $state<number | undefined>(undefined);
  let innerHeight = $state<number | undefined>(undefined);
  const viewport = $derived(
    innerWidth !== undefined && innerHeight !== undefined
      ? { width: innerWidth, height: innerHeight }
      : undefined,
  );
  /** Phone width: one full-width chat under the toolbar; no float / pin / resize. */
  const compact = $derived(!docked && isCompactOverlay(viewport));

  // Position styles per pin mode.
  const positionStyle = $derived(
    overlayPositionStyle(layout, { docked, chromeBottom, viewport }),
  );

  function handleToolResult(payload: ToolResultPayload): void {
    onToolResult?.(payload);
  }

  // P7 review-pass: Cmd+M opens the MediaPicker. The picker's onPick
  // dispatches a `caelo:insert-into-composer` CustomEvent that the
  // ChatPanel listens for; we don't reach into the panel's $state
  // directly so the panel stays callable from /content/chat without
  // /edit-specific coupling.
  let mediaPickerOpen = $state(false);

  function onMediaPicked(m: { url: string; alt: string }): void {
    const altAttr = m.alt ? ` alt="${m.alt.replace(/"/g, "&quot;")}"` : ' alt=""';
    const snippet = `<img src="${m.url}"${altAttr} />`;
    document.dispatchEvent(
      new CustomEvent("caelo:insert-into-composer", { detail: { text: snippet } }),
    );
  }

  function onGlobalKeyDown(e: KeyboardEvent): void {
    if (layout.collapsed) return;
    if (!(e.metaKey || e.ctrlKey)) return;
    if (e.key.toLowerCase() !== "m") return;
    const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
    // Don't pre-empt the user typing m in some other input — only fire
    // when focus is in the composer textarea OR not in any field at
    // all (lets the user trigger from anywhere on /edit).
    if (tag === "input" || tag === "select") return;
    e.preventDefault();
    mediaPickerOpen = true;
  }

  // A reference from the preview (right-click / selection → Ask AI or
  // Add to chat) is for ChatPanel, which is not mounted while the overlay
  // is collapsed. Expand first, then hand the same event on once the
  // panel has mounted; the re-dispatch finds the overlay open and passes.
  async function onChipWhileCollapsed(ev: Event): Promise<void> {
    if (!layout.collapsed || docked) return;
    ev.stopImmediatePropagation();
    layout = { ...layout, collapsed: false };
    await tick();
    window.dispatchEvent(new CustomEvent("caelo:chip", { detail: (ev as CustomEvent).detail }));
  }

  // Text for the composer (a toolbar's "ask the AI" button) has the same
  // problem: expand, then hand it on to the now-mounted panel.
  async function onComposerTextWhileCollapsed(ev: Event): Promise<void> {
    if (!layout.collapsed || docked) return;
    ev.stopImmediatePropagation();
    layout = { ...layout, collapsed: false };
    await tick();
    document.dispatchEvent(
      new CustomEvent("caelo:insert-into-composer", { detail: (ev as CustomEvent).detail }),
    );
  }

  onMount(() => {
    document.addEventListener("keydown", onGlobalKeyDown);
    window.addEventListener("caelo:chip", onChipWhileCollapsed);
    document.addEventListener("caelo:insert-into-composer", onComposerTextWhileCollapsed);
  });
  onDestroy(() => {
    if (typeof document !== "undefined") {
      document.removeEventListener("keydown", onGlobalKeyDown);
      window.removeEventListener("caelo:chip", onChipWhileCollapsed);
      document.removeEventListener("caelo:insert-into-composer", onComposerTextWhileCollapsed);
    }
  });

  function fmtRelative(iso: string | undefined): string {
    if (!iso) return "";
    const d = new Date(iso);
    const diff = Date.now() - d.getTime();
    if (diff < 60_000) return "just now";
    if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
    if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)}h ago`;
    return `${Math.round(diff / 86_400_000)}d ago`;
  }
</script>

<svelte:window bind:innerWidth bind:innerHeight />

{#if layout.collapsed && !docked}
  <button
    type="button"
    disabled={untilHydrated()}
    class="fixed z-40 inline-flex items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg hover:scale-105"
    style={positionStyle}
    aria-label="Open live-edit chat overlay"
    title="Open live-edit chat"
    onclick={toggleCollapsed}
    data-testid="overlay-collapsed-button"
  >
    💬
  </button>
{:else}
  <Card
    class={cn(
      "fixed z-40 flex flex-col overflow-hidden",
      (layout.pin !== "floating" || compact) && "rounded-none",
    )}
    style={positionStyle}
    data-testid="live-edit-overlay"
    data-compact={compact ? "true" : undefined}
  >
    <!-- Pinned-bottom: top-edge resize handle -->
    {#if !docked && !compact && layout.pin === "pinned-bottom"}
      <button
        type="button"
        disabled={untilHydrated()}
        aria-label="Resize chat strip height"
        title="Drag to resize"
        class="absolute left-0 right-0 top-0 z-10 h-1.5 cursor-ns-resize bg-transparent hover:bg-primary/20"
        style="touch-action: none;"
        onpointerdown={(e) => startResize("top", e)}
        onpointermove={onPointerMoveResize}
        onpointerup={onPointerUpResize}
        onpointercancel={onPointerUpResize}
      ></button>
    {/if}

    <!-- Pinned-right: left-edge resize handle -->
    {#if !docked && !compact && layout.pin === "pinned-right"}
      <button
        type="button"
        disabled={untilHydrated()}
        aria-label="Resize chat strip width"
        title="Drag to resize"
        class="absolute bottom-0 left-0 top-0 z-10 w-1.5 cursor-ew-resize bg-transparent hover:bg-primary/20"
        style="touch-action: none;"
        onpointerdown={(e) => startResize("left", e)}
        onpointermove={onPointerMoveResize}
        onpointerup={onPointerUpResize}
        onpointercancel={onPointerUpResize}
      ></button>
    {/if}

    <!-- Title bar -->
    <div
      role="toolbar"
      tabindex="0"
      aria-label="Live-edit overlay controls"
      class={cn(
        "flex items-center gap-1 border-b bg-muted/40 px-3 py-1.5",
        layout.pin === "floating" && !compact && "cursor-move",
      )}
      onpointerdown={onPointerDownTitle}
      onpointermove={onPointerMoveTitle}
      onpointerup={onPointerUpTitle}
      onpointercancel={onPointerUpTitle}
    >
      {#if !compact}
        <GripHorizontal class="size-4 text-muted-foreground" />
        <span class="text-xs font-medium text-muted-foreground">Live edit</span>
      {/if}

      <!-- Chat picker — page-bound + global, with active-chat label
           visible without requiring the dropdown to open. v0.2.14
           replaced the prior History-icon-only design that buried
           the picker behind two clicks. -->
      <DropdownMenu>
        <DropdownMenuTrigger>
          {#snippet child({ props })}
            <Button
              {...props}
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Switch chat"
              title="Switch chat"
              data-testid="chat-picker-trigger"
              class={cn(
                "ml-1 h-7 max-w-[160px] gap-1.5 px-2 text-xs font-normal",
                compact && "ml-0 h-9 max-w-[55vw]",
              )}
            >
              <History class="size-3 shrink-0" />
              <span class="truncate">{session.title || "chat"}</span>
            </Button>
          {/snippet}
        </DropdownMenuTrigger>
        <!-- Scrollable: with many chats the list outgrows the viewport and the
             New-chat actions at its end became unreachable. -->
        <DropdownMenuContent align="start" class="max-h-[min(70vh,32rem)] min-w-[240px] overflow-y-auto">
          {#if activePageId}
            <div class="px-2 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              This page
            </div>
            {#if pageChats.length === 0}
              <DropdownMenuItem disabled>No page chats yet</DropdownMenuItem>
            {:else}
              {#each pageChats as c (c.id)}
                <DropdownMenuItem>
                  {#snippet child({ props })}
                    <a
                      {...props}
                      href={`/edit?page=${activePageId}&chat=${c.id}`}
                      class={cn(
                        "flex flex-col gap-0.5 px-2 py-1.5 text-xs",
                        c.id === session.id && "bg-accent",
                      )}
                    >
                      <span class="truncate">{c.title}</span>
                      <span class="text-muted-foreground">{fmtRelative(c.lastActiveAt)}</span>
                    </a>
                  {/snippet}
                </DropdownMenuItem>
              {/each}
            {/if}
            <DropdownMenuItem>
              {#snippet child({ props })}
                <form
                  {...props}
                  method="post"
                  action="?/newChat"
                  class="flex w-full items-center gap-1.5 px-2 py-1.5 text-xs hover:bg-accent"
                >
                  <input type="hidden" name="_csrf" value={csrfToken} />
                  <input type="hidden" name="pageId" value={activePageId} />
                  <Plus class="size-3" />
                  <button type="submit" class="flex-1 text-left" data-testid="new-page-chat-btn">
                    New page chat
                  </button>
                </form>
              {/snippet}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          {/if}
          <div class="px-2 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Global
          </div>
          {#if globalChats.length === 0}
            <DropdownMenuItem disabled>No global chats yet</DropdownMenuItem>
          {:else}
            {#each globalChats as c (c.id)}
              <DropdownMenuItem>
                {#snippet child({ props })}
                  <a
                    {...props}
                    href={activePageId
                      ? `/edit?page=${activePageId}&chat=${c.id}`
                      : `/edit?chat=${c.id}`}
                    class={cn(
                      "flex flex-col gap-0.5 px-2 py-1.5 text-xs",
                      c.id === session.id && "bg-accent",
                    )}
                  >
                    <span class="truncate">{c.title}</span>
                    <span class="text-muted-foreground">{fmtRelative(c.lastActiveAt)}</span>
                  </a>
                {/snippet}
              </DropdownMenuItem>
            {/each}
          {/if}
          <DropdownMenuItem>
            {#snippet child({ props })}
              <form
                {...props}
                method="post"
                action="?/newChat"
                class="flex w-full items-center gap-1.5 px-2 py-1.5 text-xs hover:bg-accent"
              >
                <input type="hidden" name="_csrf" value={csrfToken} />
                <!-- Empty pageId → server creates a global chat. -->
                <input type="hidden" name="pageId" value="" />
                <Plus class="size-3" />
                <button type="submit" class="flex-1 text-left" data-testid="new-global-chat-btn">
                  New global chat
                </button>
              </form>
            {/snippet}
          </DropdownMenuItem>
          <!-- Issue #620 — every chat works in the site's shared draft; an
               experiment gets its own branch, invisible to other chats until
               it is staged. -->
          <DropdownMenuItem>
            {#snippet child({ props })}
              <form
                {...props}
                method="post"
                action="?/newChat"
                class="flex w-full items-center gap-1.5 px-2 py-1.5 text-xs hover:bg-accent"
              >
                <input type="hidden" name="_csrf" value={csrfToken} />
                <input type="hidden" name="pageId" value="" />
                <input type="hidden" name="isolation" value="experiment" />
                <Plus class="size-3" />
                <button type="submit" class="flex-1 text-left" data-testid="new-experiment-btn">
                  New experiment (own branch)
                </button>
              </form>
            {/snippet}
          </DropdownMenuItem>
          <!-- Issue #1253 — each external agent works in a chat of its own;
               they are listed per client app, apart from your own chats. -->
          {#each agentChatGroups as group (group.client)}
            <DropdownMenuSeparator />
            <div
              class="px-2 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
              data-testid="agent-chat-group"
            >
              Agents · {group.client}
            </div>
            {#each group.chats as c (c.id)}
              <DropdownMenuItem>
                {#snippet child({ props })}
                  <a
                    {...props}
                    href={activePageId
                      ? `/edit?page=${activePageId}&chat=${c.id}`
                      : `/edit?chat=${c.id}`}
                    class={cn(
                      "flex flex-col gap-0.5 px-2 py-1.5 text-xs",
                      c.id === session.id && "bg-accent",
                    )}
                  >
                    <span class="truncate">{c.title}</span>
                    <span class="text-muted-foreground">{fmtRelative(c.lastActiveAt)}</span>
                  </a>
                {/snippet}
              </DropdownMenuItem>
            {/each}
          {/each}
        </DropdownMenuContent>
      </DropdownMenu>

      {#if compact}
        <!-- Phones: the chat fills the screen under the toolbar, so the one
             control is "show the page"; the round button brings it back. -->
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onclick={toggleCollapsed}
          aria-label="Collapse"
          title="Show the page"
          class="ml-auto h-9 gap-1.5 px-3 text-xs"
        >
          <Minimize2 class="size-4" />
          Show page
        </Button>
      {:else if !docked}
      <div class="ml-auto flex items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onclick={() => setPin("floating")}
          aria-label="Float"
          title="Float (drag to move)"
          class={cn("h-7 px-2", layout.pin === "floating" && "bg-accent")}
        >
          <Move class="size-3" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onclick={() => setPin("pinned-bottom")}
          aria-label="Pin to bottom"
          title="Pin to bottom"
          class={cn("h-7 px-2", layout.pin === "pinned-bottom" && "bg-accent")}
        >
          <PanelBottom class="size-3" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onclick={() => setPin("pinned-right")}
          aria-label="Pin to right"
          title="Pin to right"
          class={cn("h-7 px-2", layout.pin === "pinned-right" && "bg-accent")}
        >
          <PanelRight class="size-3" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onclick={toggleCollapsed}
          aria-label="Collapse"
          title="Collapse"
          class="h-7 px-2"
        >
          <Minimize2 class="size-3" />
        </Button>
      </div>
      {/if}
    </div>

    <!-- Embedded chat panel -->
    <ChatPanel
      {previewSelection}
      {onClearPreviewSelection}
      {session}
      {initialMessages}
      {initialHasMore}
      {modules}
      {csrfToken}
      {activePageId}
      {firstRunSuggestions}
      compact
      onToolResult={handleToolResult}
      {onSpendUpdate}
    />

    <!-- P7 review-pass: Cmd+M opens the media picker; on pick, the URL +
         alt drop into the chat composer as an <img> hint. The user
         then describes what to do with it ("place this on the hero")
         and the AI places the URL in the module. -->
    <MediaPicker
      bind:open={mediaPickerOpen}
      onPick={onMediaPicked}
    />

    <!-- SE-corner resize (floating mode only) -->
    {#if !docked && !compact && layout.pin === "floating"}
      <button
        type="button"
        disabled={untilHydrated()}
        aria-label="Resize overlay"
        title="Drag to resize"
        class="absolute bottom-0 right-0 size-3 cursor-se-resize bg-transparent"
        style="touch-action: none;"
        onpointerdown={(e) => startResize("se", e)}
        onpointermove={onPointerMoveResize}
        onpointerup={onPointerUpResize}
        onpointercancel={onPointerUpResize}
      ></button>
    {/if}
  </Card>
{/if}
