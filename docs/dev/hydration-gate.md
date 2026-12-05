# Controls that wait for hydration

Every admin page is server-rendered, so its controls show up before their JavaScript does. A control that only works through its handler does nothing in that window. Before #1950, four things went wrong there:

- **A click was lost.** A `type="button"`, a tab, a popover trigger or a checkbox that only a handler reads had no handler yet.
- **A value was lost.** A field whose `oninput` feeds the component's state keeps what was typed on screen, but the state never gets it, so a later save drops it.
- **A value was set back.** When Svelte (5.59) hydrates a field whose state it sets one way, it writes that state into the field again. A box ticked before hydration with `checked={…}` comes out unticked, a field typed into with `value={…}` gets its old text back, and a `<select>` with `value=` or `bind:value` gets its old option back. Save then posts the old value. Fields bound with `bind:value`, `bind:checked` or `bind:group`, and fields set with `defaultValue` / `defaultChecked`, keep what was entered: Svelte takes it over at hydration.
- **A question was skipped.** A form with `use:confirmSubmit` asks through a JavaScript dialog. Before hydration, its submit button posted at once.

## The rules

**A control that needs JavaScript waits until the page is hydrated.** It renders disabled (or `aria-disabled` on an element that cannot be disabled), so a click waits instead of going nowhere. Playwright's actionability checks wait for it the same way.

**A named field never sets its state one way.** It uses `defaultChecked={…}` / `defaultValue={…}` for a value the server rendered and a form posts, or `bind:checked` / `bind:group` / `bind:value` when the component reads the value. Both render the value on the server and keep what was entered before hydration.

The shared state is `apps/admin/src/lib/hydration.svelte.ts`:

- `untilHydrated(disabled?)` is what a control puts in its `disabled`: true until the page is hydrated (so always true in a server render), and whenever the control's own `disabled` is.
- `markHydratedAfterHydration()` flips it. The root layout's script calls it; on the server it does nothing.
  - In the browser it queues a microtask. Svelte hydrates the whole tree synchronously, so the microtask runs once every element and handler is in place.
  - It runs even when a component's mount effect throws. A root `onMount` would not: that error aborts the effect flush and skips it, leaving every gated control of the admin disabled.
  - A client-side navigation keeps the state flipped.
- It also sets `data-hydrated` on `<html>`. Drags have no control to disable, so tests that drag wait for that attribute.

## Who applies it

The UI wrappers in `lib/components/ui/` apply it themselves:

| Wrapper | Waits when |
|---|---|
| `Button` | `type="button"` (the default). A submit button posts its form and keeps its own `disabled`. |
| `Select` | it has no `name` (disabled); or it has a `name` and a `value` (see below) |
| `Input`, `Textarea` | it has no `name` and an `oninput` / `onchange` handler drives it |
| `Toggle`, `TabsTrigger`, `PopoverTrigger`, `DropdownMenuTrigger`, `DialogTrigger` / `SheetTrigger`, `Combobox` | always |

**A named `Select` with a value** would be set back at hydration, but it belongs to a form that must still post the saved choice. A disabled field is left out of its form, so the wrapper does not disable it. Until hydration it is `inert` (nobody can change it) and `aria-disabled` (it looks disabled, and tests wait for it). It still posts the option it shows, exactly as the browser would.

Exception: a **required** select with nothing chosen (`value=""`) does not wait. There is no saved choice to keep, and the browser's required check stops a submit until something is picked. Without JavaScript such a form works as a plain form action; accepting imported pages (Settings → Import) is one.

A raw control in a route or component uses `untilHydrated()` itself:

```svelte
<button type="button" disabled={untilHydrated(busy)} onclick={save}>Save</button>
<select disabled={untilHydrated()} onchange={pick}>…</select>
<tr role="button" aria-disabled={untilHydrated()} onclick={toggle} class="aria-disabled:opacity-60">…</tr>
<input type="checkbox" name="enabled" defaultChecked={settings.enabled} />
```

For a form that asks first (`use:confirmSubmit`) or that only its `onsubmit` handler sends, every submit control gets the gate.

**What works without JavaScript:**
- links;
- fields set with `defaultValue` / `defaultChecked` or bound with `bind:`, and the submit buttons of forms that post as plain SvelteKit form actions (with or without `use:enhance`);
- required selects with nothing chosen.

**What needs JavaScript:**
- a form that asks for confirmation first;
- a named select with a saved value: it stays `inert` without JavaScript, but its form still posts the shown option;
- every control that only a handler drives.

## The guard

`apps/admin/src/lib/hydration-gate.test.ts` scans every `.svelte` file outside `lib/components/ui/`. It reads attributes as the Svelte compiler sees them: shorthand `{onclick}`, Svelte 4's `on:click`, and `<svelte:element this="button">` all count, and `}` or `<` inside strings and blocks does not hide the next control.

It fails when one of these lacks `untilHydrated(`:

- a raw button with a handler that does not submit or reset a form;
- a select without a `name`;
- an unnamed field driven by `oninput` / `onchange`;
- another element with `onclick` / `onkeydown`, except a link with an `href`;
- each submit control of a form that only `onsubmit` sends (no `method="post"`, in any case), or of a form with `use:confirmSubmit`. A submit rendered from a snippet gets the gate passed in from inside the form.

It also fails, gate or not, on:

- a named field with a one-way `checked={…}` or `value={…}` (use `defaultChecked` / `defaultValue` or `bind:`);
- a raw named select with `value=` / `bind:value` (use the `Select` wrapper);
- bits-ui used directly instead of through the wrappers;
- `markHydratedAfterHydration()` called anywhere but the root layout.

The guard asks for the gate by the kind of control, not by where it renders. A control inside a menu or dialog renders in the browser only, so the gate is a no-op there. A component that renders in the browser only today can be server-rendered tomorrow, so the guard asks for it anyway. Drags (pointer handlers, `use:dndzone`) are not checked: without JavaScript there is no drag at all.

## Tests

`apps/admin/e2e/no-javascript.browser.ts` loads a representative set of pages with JavaScript turned off and checks what the server renders:

- sign-in;
- the app shell;
- Live Edit;
- the menu editor and the list structure editor;
- MCP and email settings, and a required select with nothing chosen;
- the theme editor.

It then loads pages with JavaScript and checks that the gate lifts. It also holds a page's script, ticks a role checkbox before hydration, and checks that Save stores the ticked role.

`apps/admin/e2e/hydration-mark.browser.ts` compiles a small root with a component whose mount effect throws. It renders the root on the server, hydrates it, and checks that the gate still lifts.
