// SPDX-License-Identifier: MPL-2.0

/**
 * #1876 S3 — module definitions, read and parsed once per build, at the
 * version the batch renders.
 *
 * A page placement used to carry its module's HTML, CSS, JS and fields
 * (`page-batch.ts`), so a module placed on every page was read, sent and
 * parsed once per placement: at 3,620 pages and about six placements a
 * page, 21,720 copies of a few hundred modules. Now a placement row carries
 * the module's id and version, and this cache holds each module's
 * definition: read once while it stays the same, its fields parsed once.
 *
 * **Versions.** A module's code and the values a page fills it with must
 * come from one moment. The build reads in READ COMMITTED: each statement
 * sees what was committed when it began, and a chat that merges while a
 * Stage builds (deploy-trigger.ts) can change a module's template and
 * migrate its content values in one commit. So the placement read selects
 * each module's version (its row's `xmin`, which every write of the row
 * changes) in the same statement as the values, and a batch takes a
 * definition only at that version ({@link ModuleDefinitions.atVersions}):
 * another version is read again, and a module that moved on between the
 * placement read and that read is named, so the caller reads its
 * placements again. Nested modules and content-variant override modules
 * are named by values (a ref, a plugin's answer), not by a placement row:
 * {@link ModuleDefinitions.current} asks for their current versions in the
 * statement that reads the code it does not hold at them, which is what
 * the build read per batch before this cache, without the code it holds.
 *
 * **No cached absence.** A module that is gone (deleted, or on a chat
 * branch) is not remembered as gone: the placement join, or the version
 * read, decides it every time, so a module restored or merged in the
 * middle of a build renders from then on, as it did before this cache.
 *
 * **Memory.** On a site built with inline modules every page has modules
 * of its own, so the cache would grow with the site. It holds at most
 * {@link MODULE_DEFINITIONS_MAX_CHARS} characters of definitions, the least
 * recently used leaving first; a module needed again after it left is
 * read again (one statement per batch, as before the cache). What a batch
 * took stays referenced by the batch until it is written, so leaving the
 * cache never takes a module from a batch that renders it.
 */

import { type TransactionRunner, textArray, uuidArray } from "@caelo-cms/query-api";
import {
  type ComposeField,
  type NestedModuleResource,
  templateFieldsFromJson,
} from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";

/**
 * Characters of module code and fields the cache holds at most (about 8 to
 * 16 MB). A few hundred shared modules of a few KB each fit many times
 * over, so a site of shared modules reads each one once; a site of inline
 * modules, each placed on one page, keeps about the last batches' worth
 * and never grows with the site.
 */
export const MODULE_DEFINITIONS_MAX_CHARS = 8 * 1024 * 1024;

/** One module as the build composes it, at one version of its row. */
export interface ModuleDefinition {
  readonly moduleId: string;
  /** The row version it was read at (`xmin` as text): every write of the module row changes it. */
  readonly version: string;
  readonly slug: string;
  readonly displayName: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
  /** The `fields` column as stored (JSON text), for the readers that parse it their own way. */
  readonly fieldsJson: string;
  /** The fields the template engine renders with; undefined when there are none. */
  readonly fields: ComposeField[] | undefined;
  /**
   * Review of #1972 — its `updated_at` at this version, in milliseconds:
   * what dates the content of the pages that render it (content-times.ts).
   */
  readonly updatedAt: number;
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

/** The nested renderer's view of each definition, built once per definition. */
const nestedViews = new WeakMap<ModuleDefinition, NestedModuleResource>();

/**
 * A module as the nested renderer takes it: its fields read as the nested
 * loader always read them (a malformed column throws), built once per
 * definition.
 */
export function nestedResourceOf(def: ModuleDefinition): NestedModuleResource {
  const hit = nestedViews.get(def);
  if (hit) return hit;
  const resource: NestedModuleResource = {
    moduleId: def.moduleId,
    slug: def.slug,
    html: def.html,
    css: def.css,
    js: def.js,
    fields: templateFieldsFromJson(JSON.parse(def.fieldsJson)),
  };
  nestedViews.set(def, resource);
  return resource;
}

/** What a batch took for the placements it read. */
export interface DefinitionsAtVersions {
  /** Every asked module whose definition is at the version its placement read. */
  readonly definitions: ReadonlyMap<string, ModuleDefinition>;
  /**
   * Modules whose row changed (or went) between the placement read and the
   * read of their code: the caller reads its placements again.
   */
  readonly moved: readonly string[];
}

/** A row of the definition reads; the code columns are null where `held` is true. */
interface DefinitionRow {
  id: string;
  version: string;
  /** {@link ModuleDefinitions.current}: true when the cache holds this version (no code sent). */
  held?: boolean;
  slug: string | null;
  display_name: string | null;
  html: string | null;
  css: string | null;
  js: string | null;
  fields: string | null;
  updated_at: string | Date;
}

/** What one definition costs the cache, in characters. */
function charsOf(def: ModuleDefinition): number {
  // The parsed fields are about as large as their JSON text again.
  return (
    def.slug.length +
    def.displayName.length +
    def.html.length +
    def.css.length +
    def.js.length +
    2 * def.fieldsJson.length
  );
}

/** A definition from a row that carries its code (every one of those columns is NOT NULL). */
function definitionOf(row: DefinitionRow): ModuleDefinition {
  const { slug, display_name, html, css, js, fields } = row;
  if (
    slug === null ||
    display_name === null ||
    html === null ||
    css === null ||
    js === null ||
    fields === null
  ) {
    throw new Error(
      `static-generator: module ${row.id} at version ${row.version} was read without its code (a Caelo bug)`,
    );
  }
  return {
    moduleId: row.id,
    version: row.version,
    slug,
    displayName: display_name,
    html,
    css,
    js,
    fieldsJson: fields,
    fields: parseModuleFields(fields),
    updatedAt: new Date(row.updated_at).getTime(),
  };
}

/**
 * Epic #1872 (the Stage pipeline) — a definition from the columns a bundle
 * or a chunk carries it by.
 */
export function moduleDefinitionOf(row: {
  readonly id: string;
  readonly version: string;
  readonly slug: string;
  readonly displayName: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
  readonly fields: string | null;
  readonly updatedAt: number;
}): ModuleDefinition {
  if (row.fields === null) {
    throw new Error(
      `static-generator: module ${row.id} at version ${row.version} carries no fields column (a Caelo bug)`,
    );
  }
  return {
    moduleId: row.id,
    version: row.version,
    slug: row.slug,
    displayName: row.displayName,
    html: row.html,
    css: row.css,
    js: row.js,
    fieldsJson: row.fields,
    fields: parseModuleFields(row.fields),
    updatedAt: row.updatedAt,
  };
}

/** The build's module definitions (see the file header). */
export class ModuleDefinitions {
  readonly #maxChars: number;
  /** In order of last use, least recent first (a use re-inserts). */
  readonly #byId = new Map<string, ModuleDefinition>();
  #chars = 0;
  #reads = 0;

  /** @param maxChars the most characters the cache holds ({@link MODULE_DEFINITIONS_MAX_CHARS}). */
  constructor(maxChars: number = MODULE_DEFINITIONS_MAX_CHARS) {
    this.#maxChars = maxChars;
  }

  /**
   * The definitions of the modules a placement read named, each at the
   * version that read saw: those the cache holds at it come from the
   * cache, the rest are read (one statement, only when there are any).
   *
   * @param seen per module id, the version (`m.xmin::text`) the placement read selected.
   */
  async atVersions(
    tx: TransactionRunner,
    seen: ReadonlyMap<string, string>,
  ): Promise<DefinitionsAtVersions> {
    const definitions = new Map<string, ModuleDefinition>();
    const misses: string[] = [];
    for (const [id, version] of seen) {
      const held = this.#use(id);
      if (held?.version === version) definitions.set(id, held);
      else misses.push(id);
    }
    if (misses.length === 0) return { definitions, moved: [] };
    const rows = await this.#read(
      tx,
      sql`
        SELECT id::text AS id, xmin::text AS version,
               slug, display_name, html, css, js, fields::text AS fields, updated_at
        FROM modules
        WHERE id = ANY(${uuidArray(misses)})
          AND deleted_at IS NULL
          AND chat_branch_id IS NULL
      `,
    );
    const read = new Map(rows.map((r) => [r.id, this.#hold(definitionOf(r))]));
    const moved: string[] = [];
    for (const id of misses) {
      const def = read.get(id);
      if (def !== undefined && def.version === seen.get(id)) definitions.set(id, def);
      else moved.push(id);
    }
    return { definitions, moved };
  }

  /**
   * The current definitions of `ids`, for modules no placement row names
   * (nested modules, content-variant override modules): one statement
   * returns every one's current version and the code of those the cache
   * does not hold at it. A module that is deleted or lives on a chat
   * branch has no definition.
   */
  async current(
    tx: TransactionRunner,
    ids: Iterable<string>,
  ): Promise<Map<string, ModuleDefinition>> {
    const wanted = [...new Set(ids)];
    const definitions = new Map<string, ModuleDefinition>();
    if (wanted.length === 0) return definitions;
    // Taken before the read: these are the versions `held` is decided against.
    const held = new Map<string, ModuleDefinition>();
    for (const id of wanted) {
      const def = this.#use(id);
      if (def) held.set(id, def);
    }
    const rows = await this.#read(
      tx,
      sql`
        SELECT m.id::text AS id, m.xmin::text AS version, m.updated_at,
               (m.xmin::text = k.version) AS held,
               CASE WHEN m.xmin::text = k.version THEN NULL ELSE m.slug END AS slug,
               CASE WHEN m.xmin::text = k.version THEN NULL ELSE m.display_name END AS display_name,
               CASE WHEN m.xmin::text = k.version THEN NULL ELSE m.html END AS html,
               CASE WHEN m.xmin::text = k.version THEN NULL ELSE m.css END AS css,
               CASE WHEN m.xmin::text = k.version THEN NULL ELSE m.js END AS js,
               CASE WHEN m.xmin::text = k.version THEN NULL ELSE m.fields::text END AS fields
        FROM unnest(
               ${uuidArray(wanted)},
               ${textArray(wanted.map((id) => held.get(id)?.version ?? ""))}
             ) AS k(id, version)
          JOIN modules m ON m.id = k.id
        WHERE m.deleted_at IS NULL
          AND m.chat_branch_id IS NULL
      `,
    );
    for (const r of rows) {
      const def = r.held === true ? held.get(r.id) : this.#hold(definitionOf(r));
      if (def === undefined) {
        throw new Error(
          `static-generator: module ${r.id} was read as held at version ${r.version}, which the build's module cache did not hold (a Caelo bug)`,
        );
      }
      definitions.set(r.id, def);
    }
    return definitions;
  }

  /**
   * Epic #1872 (the Stage pipeline) — every live main-line module's
   * definition, read once (one statement): the coordinator ships them with
   * the bundle and holds them here, so a chunk's read asks for a module's
   * code again only when its version moved since.
   */
  async all(tx: TransactionRunner): Promise<ModuleDefinition[]> {
    const rows = await this.#read(
      tx,
      sql`
        SELECT id::text AS id, xmin::text AS version,
               slug, display_name, html, css, js, fields::text AS fields, updated_at
        FROM modules
        WHERE deleted_at IS NULL
          AND chat_branch_id IS NULL
        ORDER BY id
      `,
    );
    return rows.map((r) => this.#hold(definitionOf(r)));
  }

  /** The cached definition of `id` at `version`, or undefined when the cache holds another or none. */
  heldAt(id: string, version: string): ModuleDefinition | undefined {
    const def = this.#byId.get(id);
    return def?.version === version ? def : undefined;
  }

  /** How many statements read definitions (for the statement-count tests). */
  get reads(): number {
    return this.#reads;
  }

  /** How many characters of definitions the cache holds now. */
  get heldChars(): number {
    return this.#chars;
  }

  async #read(tx: TransactionRunner, query: SQL): Promise<DefinitionRow[]> {
    this.#reads += 1;
    return (await tx.execute(query)) as unknown as DefinitionRow[];
  }

  /** The cached definition of `id`, marked as just used. */
  #use(id: string): ModuleDefinition | undefined {
    const def = this.#byId.get(id);
    if (def === undefined) return undefined;
    this.#byId.delete(id);
    this.#byId.set(id, def);
    return def;
  }

  /** Cache `def` (replacing another version of it), then trim to the budget, least recent first. */
  #hold(def: ModuleDefinition): ModuleDefinition {
    const before = this.#byId.get(def.moduleId);
    if (before !== undefined) {
      this.#byId.delete(def.moduleId);
      this.#chars -= charsOf(before);
    }
    this.#byId.set(def.moduleId, def);
    this.#chars += charsOf(def);
    for (const [id, old] of this.#byId) {
      if (this.#chars <= this.#maxChars) break;
      this.#byId.delete(id);
      this.#chars -= charsOf(old);
    }
    return def;
  }
}
