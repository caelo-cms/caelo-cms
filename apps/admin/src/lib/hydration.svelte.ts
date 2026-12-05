// SPDX-License-Identifier: MPL-2.0
/**
 * Whether the page is hydrated (#1950).
 *
 * Every admin page is server-rendered, so its controls show up before their
 * JavaScript does. A control that only works through its handler (a
 * `type="button"`, a select or checkbox that no form posts, a field whose
 * `oninput` feeds the component's state, a tab, a popover trigger) does
 * nothing in that window: the click is lost, and a value typed there stays on
 * screen but never reaches the state, so a later save drops it. And a form
 * that asks first (`use:confirmSubmit`) would post without asking.
 *
 * Such controls render disabled until the page is hydrated. The UI
 * wrappers do it themselves (`Button` with `type="button"`; `Select` without
 * a `name`; `Input` / `Textarea` driven by a handler,
 * without a `name`; `Toggle`, `TabsTrigger`, the popover, menu and dialog
 * triggers, `Combobox`); a raw control puts `untilHydrated()` in its
 * `disabled` (or `aria-disabled`). `hydration-gate.test.ts` fails when a raw
 * one is missing it. Controls that work without JavaScript stay enabled:
 * links, and the fields and submit buttons of forms that post as plain form
 * actions. Such a named field never sets its state one way (`checked={…}`,
 * `value={…}`): Svelte writes that state back when it hydrates and undoes
 * what was entered before, so it uses `defaultChecked` / `defaultValue` or
 * a `bind:`; a named `Select` takes over an option picked before hydration
 * (`isHydrating()`). See docs/dev/hydration-gate.md.
 *
 * `ready` is false in every server render: only `markHydratedAfterHydration()`
 * sets it, which the root layout's script calls and which does nothing on
 * the server. A client-side navigation keeps it true.
 */

let ready = $state(false);

/**
 * `disabled` for a control that only works with JavaScript: true until the
 * page is hydrated, and whenever the control's own `disabled` is.
 *
 * @example <button type="button" onclick={save} disabled={untilHydrated(busy)}>Save</button>
 */
export function untilHydrated(disabled?: boolean | null): boolean {
  return !ready || disabled === true;
}

/**
 * Whether the browser is hydrating the server-rendered page right now: the
 * first render, before `markHydratedAfterHydration()` has run. A component
 * can then read the server-rendered DOM, which may hold a choice made before
 * hydration (the `Select` wrapper takes it over).
 */
export function isHydrating(): boolean {
  return typeof document !== "undefined" && !ready;
}

/**
 * Marks the page hydrated once the current hydration is done. The root
 * layout's script calls it, once; on the server it does nothing.
 *
 * It queues a microtask rather than waiting for the root layout's `onMount`:
 * Svelte hydrates the whole tree synchronously, so the microtask runs after
 * every element and event handler is in place, and it runs even when a
 * component's mount effect throws. That error aborts the effect flush, which
 * would skip the root `onMount` and leave every gated control of the admin
 * disabled (PR #1951 review). It also sets `data-hydrated` on `<html>`: drags
 * have no control to disable, so tests that drag wait for that attribute.
 */
export function markHydratedAfterHydration(): void {
  if (typeof document === "undefined") return;
  queueMicrotask(() => {
    ready = true;
    document.documentElement.dataset.hydrated = "";
  });
}
