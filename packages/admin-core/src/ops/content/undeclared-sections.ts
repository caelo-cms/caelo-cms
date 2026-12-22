// SPDX-License-Identifier: MPL-2.0

import {
  describeUndeclaredSections,
  LIST_WINDOW_SUFFIX,
  undeclaredSectionsInMarkup,
} from "@caelo-cms/shared";
import { claimedListSourceNames } from "./list-source-names.js";

/**
 * A section tag's list, as the section pass reads it (`{{#name}}`,
 * `{{^name}}`, a window `{{#name.after_10}}`).
 */
const SECTION_OPEN_RE = new RegExp(
  `\\{\\{\\s*[#^]\\s*([a-z][a-z0-9_]*)(?:${LIST_WINDOW_SUFFIX})?\\s*\\}\\}`,
  "g",
);

/**
 * #1822 (C) — the refusal for a module template with a section over no
 * field of the module inside a tag (`<noscript{{#cls}} class="x"{{/cls}}>`),
 * or null. The engine writes such a section's tags into the tag as text, so
 * a browser reads the markup after it otherwise than the module's reading,
 * and a plugin's value there would be escaped for one place and land in
 * another (the render-time verification then refuses it, `#1822`). Refused
 * for a module a plugin's values can reach: one with fields (a content
 * variant fills them) or a section over a plugin's list source. Elsewhere,
 * and in text content (a code sample), it stays allowed, as it always was.
 */
export function undeclaredSectionRefusal(
  html: string,
  fields: readonly { readonly name: string; readonly kind?: string }[],
): string | null {
  const sources = claimedListSourceNames();
  const reachable =
    fields.length > 0 ||
    [...html.matchAll(SECTION_OPEN_RE)].some((m) => sources.has(m[1] as string));
  if (!reachable) return null;
  const undeclared = undeclaredSectionsInMarkup(html, fields, sources);
  return undeclared.length === 0 ? null : describeUndeclaredSections(undeclared);
}
