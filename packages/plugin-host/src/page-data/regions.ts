// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — what a page-data region is made of
 * (docs/plugin-page-data.md "Regions"). A build stores each region's
 * template under {@link sourceTemplateHash}; the marker in the page names
 * that hash, and the plugin-data build renders the stored template again
 * (`shared/page-data-regions.ts`) from the rows that are live.
 */

import { createHash } from "node:crypto";
import type { DeclaredSourceBinding } from "./declarations.js";

/** Entry keys every list entry answers besides its fields (`positionValue`, `id`). */
const POSITION_KEYS = ["id", "index", "first", "last", "depth"] as const;

/**
 * Whether a section over this source becomes a region: a table source
 * whose rows change between releases (no draft) and whose showing does
 * not depend on the plugin's configuration (`when`), which goes live only
 * with a Publish live.
 */
export function regionCapable(binding: DeclaredSourceBinding): boolean {
  const from = binding.source.from;
  return binding.regions && "table" in from && from.when === undefined;
}

/** The names an entry of `binding` answers: kept as tags in a region's template. */
export function regionEntryKeys(binding: DeclaredSourceBinding): ReadonlySet<string> {
  return new Set([...Object.keys(binding.source.fields), ...POSITION_KEYS]);
}

/**
 * A region template's hash: the source, the declaration digest it was
 * built under, the language its dates were formatted in and the template
 * text. Equal hashes render equal bytes from equal rows.
 */
export function sourceTemplateHash(parts: {
  readonly source: string;
  readonly digest: string;
  readonly siteLanguage: string;
  readonly template: string;
}): string {
  return createHash("sha256")
    .update(`${parts.source}\n${parts.digest}\n${parts.siteLanguage}\n${parts.template}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}
