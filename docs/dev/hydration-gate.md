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
- `isHydrating()` is true in the browser during that first render. A component can then read the server-rendered DOM, which may hold input made before hydration.

The root layout's own components (`NavigationProgress`, `Toaster`, `SubmitLoadingObserver`) each sit in a `<svelte:boundary onerror>`. Without it, an error in one of their mount effects aborts Svelte's effect flush. The page's own mount effects in that flush never run: a `use:confirmSubmit` action is not attached, and its form posts without asking. A new component in the root layout gets a boundary too; the guard test checks this.

## Who applies it

The UI wrappers in `lib/components/ui/` apply it themselves:

| Wrapper | Waits when |
|---|---|
| `Button` | `type="button"` (the default). A submit button posts its form and keeps its own `disabled`. |
| `Select` | it has no `name` (disabled). A named one never waits (see below). |
| `Input`, `Textarea` | it has no `name` and an `oninput` / `onchange` handler drives it |
| `Toggle`, `TabsTrigger`, `PopoverTrigger`, `DropdownMenuTrigger`, `DialogTrigger` / `SheetTrigger`, `Combobox` | always |

**A named `Select` with a value** would be set back at hydration: Svelte selects the value again and undoes an option picked before. So while the page hydrates (`isHydrating()`), the wrapper reads its server-rendered select. When the option shown is not the one the server marked, someone picked it, and the wrapper takes it over as its value; Svelte does the same for a typed field.
- Such a select never waits. It stays usable and in the accessibility tree, and without JavaScript it posts the option it shows like any select.
- That holds for a required select whose empty option is the one the server marked (pages and templates create, import accept): a pick made before hydration is kept, and while nothing is picked, the browser's required check stops a submit.
- A select whose value matches no option has no marked option, so a pick made before hydration is not kept: hydration resets it to blank, visibly, and the required check then stops a submit (a required plugin field with no stored value and no empty option, `FieldsSection`).
- The pick is taken over as one string. A named `Select` with `multiple` or non-string option values would need its own handling; none exists today.
- Accepting imported pages (Settings → Import) works without JavaScript this way.

Two earlier designs were dropped (PR #1951 reviews):
- Disabling the select left it out of its form.
- An `inert` select removed it from the accessibility tree, so screen readers announced the label with no control behind it.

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
- fields set with `defaultValue` / `defaultChecked` or bound with `bind:`, named selects, and the submit buttons of forms that post as plain SvelteKit form actions (with or without `use:enhance`).

**What needs JavaScript:**
- a form that asks for confirmation first;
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
- a raw named select with `value=` / `bind:value` (use the `Select` wrapper, which keeps an option picked before hydration);
- bits-ui used directly instead of through the wrappers;
- `markHydratedAfterHydration()` called anywhere but the root layout, and a component of the root layout outside a `<svelte:boundary onerror>`.

The guard asks for the gate by the kind of control, not by where it renders. A control inside a menu or dialog renders in the browser only, so the gate is a no-op there. A component that renders in the browser only today can be server-rendered tomorrow, so the guard asks for it anyway. Drags (pointer handlers, `use:dndzone`) are not checked: without JavaScript there is no drag at all.

## Tests

`apps/admin/e2e/no-javascript.browser.ts` loads a representative set of pages with JavaScript turned off and checks what the server renders:

- sign-in;
- the app shell;
- Live Edit;
- the menu editor and the list structure editor;
- MCP and email settings (named selects bound to the page: usable, and present in Chromium's accessibility tree), and a required select with nothing chosen;
- the theme editor.

It then loads pages with JavaScript and checks that the gate lifts. With the page's script held, it also:
- ticks a role checkbox before hydration, and checks that Save stores the ticked role;
- picks an email transport before hydration, and checks that the pick is kept and the page's state follows it.

`apps/admin/e2e/hydration-mark.browser.ts` compiles a small root like the root layout: a component whose mount effect throws, inside a boundary, and a `use:confirmSubmit` form. It renders the root on the server, hydrates it, and checks two things: the gate still lifts, and the form still asks before it posts.
