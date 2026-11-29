// SPDX-License-Identifier: MPL-2.0

/**
 * #1818 review — how a template's sections pair, for the engine that
 * renders them (`template-sections.ts`) and the reading that checks a
 * plugin's values against them (`template-contexts.ts`). One function, so
 * the two cannot pair a template differently: the reading had paired with
 * one stack (by nesting) while the engine pairs by name, and on crossed
 * sections (`{{#a}}on{{#b}} x{{/a}} {{/b}}click="{{v}}"`) the reading
 * checked blocks the engine never rendered.
 */

/** One `{{…}}` tag as pairing sees it: a section's open (`#`, `^`) or close (`/`) tag, or anything else. */
export interface SectionTag {
  readonly role: "open" | "close" | "other";
  readonly name: string;
}

/** Where the sections stop nesting: the first close tag that does not close the innermost open section. */
export interface SectionCrossing {
  /** The close tag's index. */
  readonly close: number;
  /** The open tag it closes by name, or null when no section of that name is open. */
  readonly open: number | null;
}

/**
 * Pair every section's open tag with its close tag, as the engine does: one
 * stack per name, so a name nests inside itself, an unclosed open stays
 * unpaired and a close with no open of its name pairs with nothing.
 * `crossedAt` is where that pairing stops being a nesting, the first close
 * tag that closes a section other than the innermost open one, or null.
 * From there no reading by nesting matches what the engine renders.
 *
 * @returns `pairs`: open tag index → close tag index, in the order the close
 *   tags come.
 */
export function pairSections(tags: readonly SectionTag[]): {
  readonly pairs: Map<number, number>;
  readonly crossedAt: SectionCrossing | null;
} {
  const pairs = new Map<number, number>();
  const byName = new Map<string, number[]>();
  // Every open section, innermost last.
  const nesting: number[] = [];
  let crossedAt: SectionCrossing | null = null;
  tags.forEach((t, i) => {
    if (t.role === "open") {
      const stack = byName.get(t.name);
      if (stack) stack.push(i);
      else byName.set(t.name, [i]);
      nesting.push(i);
      return;
    }
    if (t.role !== "close") return;
    const open = byName.get(t.name)?.pop();
    if (open === undefined) {
      crossedAt ??= { close: i, open: null };
      return;
    }
    pairs.set(open, i);
    const at = nesting.lastIndexOf(open);
    if (at !== nesting.length - 1) crossedAt ??= { close: i, open };
    nesting.splice(at, 1);
  });
  return { pairs, crossedAt };
}
