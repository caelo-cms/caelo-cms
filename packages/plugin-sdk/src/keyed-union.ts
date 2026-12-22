// SPDX-License-Identifier: MPL-2.0

/**
 * Unions of strict objects that are told apart by which key they carry
 * (`{ collect: … }` or `{ both: … }`, `{ insert: … }` or `{ operation: … }`).
 *
 * Zod reports a failed union as one "invalid input" naming no branch. The
 * manifest checks answer plugin authors and the AI, so a union built here
 * reports the issues of the branch whose key the value carries ("within:
 * a duration is …") and only falls back to the list of shapes when the
 * value carries none of the keys.
 */

import { z } from "zod";

interface FinalIssue {
  readonly path: ReadonlyArray<PropertyKey>;
  readonly message: string;
}

/**
 * A union of `branches`, each an object schema with one required key that
 * no other branch has (`keys[i]` for `branches[i]`); `null` marks a branch
 * that is not an object (a plain string spec), chosen for any non-object
 * value. `shapes` lists the accepted shapes for a value that fits none.
 */
export function keyedUnion<const T extends readonly [z.ZodType, z.ZodType, ...z.ZodType[]]>(
  branches: T,
  keys: { readonly [K in keyof T]: string | null },
  shapes: string,
): z.ZodUnion<T> {
  return z.union(branches, {
    error: (iss) => {
      const input = iss.input;
      const index =
        typeof input === "object" && input !== null && !Array.isArray(input)
          ? keys.findIndex((k) => k !== null && Object.hasOwn(input, k))
          : keys.indexOf(null);
      const errors = (iss as { readonly errors?: ReadonlyArray<ReadonlyArray<FinalIssue>> }).errors;
      const branch = index >= 0 ? errors?.[index] : undefined;
      if (!branch || branch.length === 0) return `expected ${shapes}`;
      return branch
        .slice(0, 3)
        .map((e) => (e.path.length > 0 ? `${e.path.map(String).join(".")}: ` : "") + e.message)
        .join("; ");
    },
  });
}
