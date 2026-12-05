// SPDX-License-Identifier: MPL-2.0
/**
 * Whether the page is hydrated (#1950).
 *
 * Every admin page is server-rendered, so its controls show up before their
 * JavaScript does. A control that only works through its handler (a
 * `type="button"`, a select or checkbox that no form posts, a field whose
 * `oninput` feeds the component's state, a tab, a popover trigger) does
 * nothing in that window: the click is lost, and a value typed there stays on
 * screen but never reaches the state, so a later save drops it. Two more
 * cases: a select whose value Svelte sets is selected again at hydration,
 * which undoes an option picked before; and a form that asks first
 * (`use:confirmSubmit`) would post without asking.
 *
 * Such controls render disabled until the root layout has mounted. The UI
 * wrappers do it themselves (`Button` with `type="button"`; `Select` without
 * a `name` or with a `value`; `Input` / `Textarea` driven by a handler,
 * without a `name`; `Toggle`, `TabsTrigger`, the popover, menu and dialog
 * triggers, `Combobox`); a raw control puts `untilHydrated()` in its
 * `disabled` (or `aria-disabled`). `hydration-gate.test.ts` fails when a raw
 * one is missing it. Controls that work without JavaScript stay enabled:
 * links, and the fields and submit buttons of forms that post as plain form
 * actions. See docs/dev/hydration-gate.md.
 *
 * `ready` is false in every server render: only the root layout's `onMount`
 * sets it, and that runs in the browser only, after the whole page is
 * hydrated. A client-side navigation keeps it true.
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
 * Marks the page hydrated. Called once, by the root layout's `onMount`. It
 * also sets `data-hydrated` on `<html>`: drags have no control to disable, so
 * tests that drag wait for that attribute.
 */
export function markHydrated(): void {
  ready = true;
  document.documentElement.dataset.hydrated = "";
}
