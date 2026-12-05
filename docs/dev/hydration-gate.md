# Controls that wait for hydration

Every admin page is server-rendered, so its controls show up before their JavaScript does. A control that only works through its handler does nothing in that window. Before #1950, three things went wrong there:

- **A click was lost.** A `type="button"`, a tab, a popover trigger or a checkbox that only a handler reads had no handler yet.
- **A value was lost.** A field whose `oninput` feeds the component's state keeps what was typed on screen, but the state never gets it, and a later save drops it. A `<select>` whose value Svelte sets (`value=`, `bind:value`) is selected again at hydration, so an option picked before is silently undone. Inputs bound with `bind:value` / `bind:checked` / `bind:group` are safe: Svelte takes over a value changed before hydration.
- **A question was skipped.** A form with `use:confirmSubmit` asks through a JavaScript dialog. Before hydration, its submit button posted at once.

## The rule

A control that needs JavaScript renders **disabled until the page is hydrated**, so a click waits instead of going nowhere. Playwright's actionability checks wait for it the same way.

The shared state is `apps/admin/src/lib/hydration.svelte.ts`:

- `untilHydrated(disabled?)` is what a control puts in its `disabled`: true until the page is hydrated (so always true in a server render), and whenever the control's own `disabled` is.
- `markHydrated()` flips it. The root layout's `onMount` calls it, which runs in the browser only, once the whole page is hydrated. A client-side navigation keeps it flipped.
- `markHydrated()` also sets `data-hydrated` on `<html>`. Drags have no control to disable, so tests that drag wait for that attribute.

## Who applies it

The UI wrappers in `lib/components/ui/` apply it themselves:

| Wrapper | Gated when |
|---|---|
| `Button` | `type="button"` (the default). A submit button posts its form and keeps its own `disabled`. |
| `Select` | it has no `name`, or a `value` is passed. A disabled field is left out of its form, so while a named one waits, a hidden copy posts the value the server rendered: a submit before hydration keeps the saved setting. |
| `Input`, `Textarea` | it has no `name` and an `oninput` / `onchange` handler drives it |
| `Toggle`, `TabsTrigger`, `PopoverTrigger`, `DropdownMenuTrigger`, `DialogTrigger` / `SheetTrigger`, `Combobox` | always |

A raw control in a route or component uses `untilHydrated()` itself:

```svelte
<button type="button" disabled={untilHydrated(busy)} onclick={save}>Save</button>
<select disabled={untilHydrated()} onchange={pick}>…</select>
<tr role="button" aria-disabled={untilHydrated()} onclick={toggle}>…</tr>
```

For a form that asks first (`use:confirmSubmit`) or that only its `onsubmit` handler sends, the gate goes on its submit button.

What stays enabled without JavaScript: links, and the fields and submit buttons of forms that post as plain SvelteKit form actions, with or without `use:enhance`. The exceptions are a form that asks for confirmation first and a select whose value Svelte sets.

## The guard

`apps/admin/src/lib/hydration-gate.test.ts` scans every `.svelte` file outside `lib/components/ui/` and fails when it finds one of these without `untilHydrated(`:

- a raw button with a handler that does not submit or reset a form;
- a select without a `name`; a raw named select with `value=` / `bind:value` must be the `Select` wrapper, which keeps posting its value while it waits;
- an unnamed field driven by `oninput` / `onchange`;
- another element with `onclick` / `onkeydown`, except a link with an `href`;
- a form that only `onsubmit` sends, or one with `use:confirmSubmit`;
- bits-ui used directly instead of through the wrappers.

The guard asks for the gate by the kind of control, not by where it renders. A control inside a menu or dialog renders in the browser only, so the gate is a no-op there. A component that renders in the browser only today can be server-rendered tomorrow, so the guard asks for it anyway. Drags (pointer handlers, `use:dndzone`) are not checked: without JavaScript there is no drag at all.

## Tests

`apps/admin/e2e/no-javascript.browser.ts` loads a representative set of pages with JavaScript turned off and checks what the server renders:

- sign-in;
- the app shell;
- Live Edit;
- the menu editor and the list structure editor;
- MCP and email settings;
- the theme editor.

It then loads one page with JavaScript and checks that the gate lifts.
