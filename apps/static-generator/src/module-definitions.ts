// SPDX-License-Identifier: MPL-2.0

/**
 * #1876 S3 — module definitions, read and parsed once per build.
 *
 * A page placement used to carry its module's HTML, CSS, JS and fields
 * (`page-batch.ts`), so a module placed on every page was read, sent and
 * parsed once per placement: at 3,620 pages and about six placements a
 * page, 21,720 copies of a few hundred modules. The nested-module loader
 * read the same columns again per batch. Now a placement row carries the
 * module's id, and this cache holds each module's definition for the build:
 * read once (by id, the modules a batch needs that it does not hold yet)
 * and its fields parsed once.
 *
 * The same filters as the reads it replaces: a module that is deleted or
 * lives on a chat branch has no definition, and a placement of it renders
 * nothing (it never did: the placement read joined on those filters).
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import {
  type ComposeField,
  type NestedModuleResource,
  templateFieldsFromJson,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

/** One module as the build composes it. */
export interface ModuleDefinition {
  readonly moduleId: string;
  readonly slug: string;
  readonly displayName: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
  /** The `fields` column as stored (JSON text), for the plugins that read it raw. */
  readonly fieldsJson: string | null;
  /** The fields the template engine renders with; undefined when there are none. */
  readonly fields: ComposeField[] | undefined;
}

/**
 * Parse the jsonb `modules.fields` column into the fields the shared
 * template engine renders with. Undefined when the column is null, empty
 * or malformed: the caller treats that as no field defaults, so a legacy
 * module with a NULL fields column still ships.
 */
export function parseModuleFields(raw: string | null): ComposeField[] | undefined {
  if (!raw) return undefined;
  try {
    const out = templateFieldsFromJson(JSON.parse(raw));
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** The build's module definitions: each read once, by id, when first needed. */
export class ModuleDefinitions {
  readonly #byId = new Map<string, ModuleDefinition>();
  /** Ids read and found deleted or branched: never asked again. */
  readonly #absent = new Set<string>();
  /** The nested renderer's view of a definition, built once per module. */
  readonly #nested = new Map<string, NestedModuleResource>();
  #reads = 0;

  /** Read the definitions of `ids` this build has not read yet (one statement). */
  async load(tx: TransactionRunner, ids: Iterable<string>): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !this.#byId.has(id) && !this.#absent.has(id));
    if (missing.length === 0) return;
    this.#reads += 1;
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, slug, display_name, html, css, js, fields::text AS fields
      FROM modules
      WHERE id = ANY(${uuidArray(missing)})
        AND deleted_at IS NULL
        AND chat_branch_id IS NULL
    `)) as unknown as {
      id: string;
      slug: string;
      display_name: string;
      html: string;
      css: string;
      js: string;
      fields: string | null;
    }[];
    for (const r of rows) {
      this.#byId.set(r.id, {
        moduleId: r.id,
        slug: r.slug,
        displayName: r.display_name,
        html: r.html,
        css: r.css,
        js: r.js,
        fieldsJson: r.fields,
        fields: parseModuleFields(r.fields),
      });
    }
    for (const id of missing) if (!this.#byId.has(id)) this.#absent.add(id);
  }

  /** A module's definition, or undefined when it is deleted, branched or was never loaded. */
  get(id: string): ModuleDefinition | undefined {
    return this.#byId.get(id);
  }

  /**
   * A module as the nested renderer takes it: its fields read as the
   * nested loader always read them (a NULL column has none; a malformed
   * one throws), built once per module.
   */
  nested(id: string): NestedModuleResource | undefined {
    const hit = this.#nested.get(id);
    if (hit) return hit;
    const def = this.#byId.get(id);
    if (!def) return undefined;
    const resource: NestedModuleResource = {
      moduleId: def.moduleId,
      slug: def.slug,
      html: def.html,
      css: def.css,
      js: def.js,
      fields: templateFieldsFromJson(def.fieldsJson === null ? null : JSON.parse(def.fieldsJson)),
    };
    this.#nested.set(id, resource);
    return resource;
  }

  /** How many statements read definitions (for the statement-count test). */
  get reads(): number {
    return this.#reads;
  }
}
