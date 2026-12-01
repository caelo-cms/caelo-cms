// SPDX-License-Identifier: MPL-2.0

/**
 * The forms runtime's logic without the DOM (#1829): what a form sends,
 * and what its address fills in.
 *
 * Each function is self-contained (it names no import and no other
 * module-level value) because `runtime.ts` puts their source text into
 * the browser script: the unit tests run exactly the code visitors'
 * browsers run.
 */

/** One field of a form as the runtime reads it from the DOM. */
export interface FormControl {
  readonly name: string;
  /** `input` type, or `select` / `textarea`. */
  readonly type: string;
  readonly value: string;
  readonly checked: boolean;
}

/**
 * The `data` a form submits: every named field once. A checkbox sends
 * whether it is ticked, a radio group the value of its ticked button (""
 * when none is), every other field its value as typed; buttons send
 * nothing.
 *
 * @param controls - the form's fields in document order
 */
export function formDataOf(controls: readonly FormControl[]): Record<string, string | boolean> {
  const data: Record<string, string | boolean> = {};
  for (let i = 0; i < controls.length; i++) {
    const c = controls[i];
    if (!c?.name) continue;
    const type = String(c.type || "text").toLowerCase();
    if (type === "submit" || type === "button" || type === "reset" || type === "image") continue;
    if (type === "checkbox") data[c.name] = c.checked === true;
    else if (type === "radio") {
      if (c.checked) data[c.name] = c.value;
      else if (!(c.name in data)) data[c.name] = "";
    } else data[c.name] = c.value;
  }
  return data;
}

/**
 * The value a field with `data-form-prefill` takes from the page's
 * address: the query parameter the attribute names, or the field's own
 * name when the attribute is empty. `null` when the address carries none
 * (the field keeps what the markup gave it).
 *
 * @param search - `location.search` (with or without the leading `?`)
 * @param param - the attribute's value
 * @param fieldName - the field's `name`
 */
export function prefillValueOf(search: string, param: string, fieldName: string): string | null {
  const key = String(param || "").trim() || fieldName;
  const params = new URLSearchParams(String(search || ""));
  return params.has(key) ? String(params.get(key)) : null;
}

/**
 * Whether a prefilled value ticks a checkbox: the usual spellings of yes.
 *
 * @param value - the query parameter's value
 */
export function prefillTicks(value: string): boolean {
  const v = String(value).trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** The functions `runtime.ts` puts into the browser script, in that order. */
export const RUNTIME_LOGIC = [formDataOf, prefillValueOf, prefillTicks] as const;
