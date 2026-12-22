// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-sandbox/schema — the shared rules of plugin schema DDL.
 *
 * Every plugin schema (`plugin_<slug>`, in cms_admin and in each public
 * database) is built from these: identifiers quoted and length-checked,
 * FORCE row security with the per-plugin policy on `caelo.plugin_id`,
 * grants only to the roles a database's target names, columns a version
 * stops declaring dropped, host-made indexes a version stops needing
 * dropped. The plugin's own tables are emitted by `tables-schema.ts`
 * (manifest format 2, docs/plugin-tables.md); this file also emits the
 * host's own tables in a plugin's admin schema ({@link hostTablesFromSpec}:
 * the plugin's configuration and mail template overrides).
 *
 * Column types map to Postgres types:
 *   uuid       → uuid
 *   string     → text
 *   text       → text
 *   int        → integer
 *   bool       → boolean
 *   timestamp  → timestamptz default now()
 *   jsonb      → jsonb
 *   enum:a,b,c → text CHECK (col IN ('a','b','c'))
 */

import { createHash } from "node:crypto";
import type { RoleNames } from "@caelo-cms/shared";

export interface EmittedSchema {
  /** The cms_public sub-schema name (e.g. "plugin_comments"). */
  readonly schemaName: string;
  /** The full SQL the activation path runs in one tx. */
  readonly sql: string;
}

const PLUGIN_UUID_RE = /^[0-9a-f-]{36}$/i;

/**
 * Refuse a plugin id that is not a UUID: it is spliced into the RLS policy.
 *
 * @throws naming `caller` when `pluginId` is not a UUID.
 */
export function assertValidPluginId(pluginId: string, caller: string): void {
  if (!PLUGIN_UUID_RE.test(pluginId)) {
    throw new Error(`${caller}: plugin id "${pluginId}" is not a valid UUID`);
  }
}

/**
 * #1689 — the install's roles plugin schema DDL names: the shape of
 * `RoleNames` in `@caelo-cms/shared` install-names.ts (an adapter's
 * `installNames.roles` fits), so a plugin of one install on a shared
 * Postgres server grants to that install's roles only.
 */
export type PluginSchemaRoles = Pick<
  RoleNames,
  "admin" | "public" | "publicStaging" | "formerGateway"
>;

/**
 * Only {@link publicGrantTargets} and {@link adminGrantTarget} build a grant
 * target (type-level brand, no runtime value). {@link grantStatement}
 * allows the roles its target names, so a target written by hand could
 * pair the staging database with the live gateway's login, which the fixed
 * per-database sets before #1689 refused; built from one install's roles,
 * every target pairs each database with its own login.
 */
declare const GRANT_TARGET: unique symbol;

/**
 * #1332 — a public plugin database the visitor GRANTs are generated for:
 * which database (logical name), the role visitors' requests run as there,
 * and the admin's role. One generator for every such database, so the
 * live and the staging database (#1329) cannot drift apart.
 */
export interface PublicGrantTarget {
  readonly [GRANT_TARGET]: true;
  readonly database: Exclude<PluginSchemaDatabase, "cms_admin">;
  readonly visitorRole: string;
  readonly adminRole: string;
}

/** #389 — the plugin's own cms_admin schema: only the admin role holds privileges there. */
export interface AdminGrantTarget {
  readonly [GRANT_TARGET]: true;
  readonly database: "cms_admin";
  readonly adminRole: string;
  /** The gateway's former cms_admin login (#635), whose old grants every provisioning revokes. */
  readonly formerGatewayRole: string;
}

/**
 * `roles`, each a role name the emitters may splice, all different: one
 * login holding two slots would put the live gateway's login into the
 * staging database (or the admin role among the visitors).
 */
function checkedRoles(roles: PluginSchemaRoles): PluginSchemaRoles {
  const names = [roles.admin, roles.public, roles.publicStaging, roles.formerGateway];
  for (const role of names) roleIdent(role);
  if (new Set(names).size !== names.length) {
    throw new Error(
      `plugin schema: the install's roles must all differ (admin ${roles.admin}, public ${roles.public}, publicStaging ${roles.publicStaging}, formerGateway ${roles.formerGateway}; #1329, #1689)`,
    );
  }
  return roles;
}

/**
 * Every public database a plugin's tables are provisioned in, for the
 * install `roles` (#1329, #1689): the live one, where the live gateway's
 * login is the visitor role, and the staging site's twin, where the
 * staging gateway's login is, which reaches nothing of the live database.
 */
export function publicGrantTargets(roles: PluginSchemaRoles): {
  readonly live: PublicGrantTarget;
  readonly staging: PublicGrantTarget;
} {
  const r = checkedRoles(roles);
  return Object.freeze({
    live: Object.freeze({
      database: "cms_public",
      visitorRole: r.public,
      adminRole: r.admin,
    }) as PublicGrantTarget,
    staging: Object.freeze({
      database: "cms_public_staging",
      visitorRole: r.publicStaging,
      adminRole: r.admin,
    }) as PublicGrantTarget,
  });
}

/** The cms_admin target of the install `roles` (#389, #1689). */
export function adminGrantTarget(roles: PluginSchemaRoles): AdminGrantTarget {
  const r = checkedRoles(roles);
  return Object.freeze({
    database: "cms_admin",
    adminRole: r.admin,
    formerGatewayRole: r.formerGateway,
  }) as AdminGrantTarget;
}

/** A role name the emitters may splice into DDL: a plain lower-case identifier. */
function roleIdent(role: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(role) || role.length > 63) {
    throw new Error(`plugin schema: "${role}" is not a role name`);
  }
  return role;
}

/**
 * The policy that scopes a plugin table to its plugin: only a session
 * whose `caelo.plugin_id` is this plugin's id sees or writes a row.
 *
 * Spelled through `caelo_setting_is` (migration 0475), not as
 * `current_setting('caelo.plugin_id', true) = '<id>'`: Postgres never
 * treats a policy qual as a one-time filter, so the plain comparison is a
 * row filter estimated at 0.5 % of the rows (no statistics on either
 * side), and an unfiltered `ORDER BY … LIMIT` read planned a full scan +
 * sort instead of reading its index in order (#1297). The helper inlines
 * to a NullTest the planner estimates at 99.5 %, with the same truth
 * table (a missing setting matches nothing).
 */
export function pluginScopePolicy(fqTable: string, policyName: string, pluginId: string): string {
  const scope = `caelo_setting_is('caelo.plugin_id', '${pluginId}')`;
  return [
    `DROP POLICY IF EXISTS ${quoteIdent(policyName)} ON ${fqTable};`,
    `CREATE POLICY ${quoteIdent(policyName)} ON ${fqTable}`,
    `  USING (${scope})`,
    `  WITH CHECK (${scope});`,
  ].join("\n");
}

/**
 * The GUC the drop blocks append `<table>.<column>` entries to, so the
 * provisioning transaction can audit what it dropped
 * (`provisionPluginSchemaInTx`). Transaction-local.
 */
export const DROPPED_COLUMNS_SETTING = "caelo.plugin_dropped_columns";

/**
 * #1146 — drop the columns of a plugin table its spec no longer declares.
 *
 * Provisioning only ever added columns, so a column a new plugin version
 * removed stayed on every install with its old values: three columns that
 * held visitor ids outlived the purpose they were collected for (#1145).
 * Pre-1.0, destructive schema changes are allowed (CLAUDE.md §2). The
 * row id and every host-owned `caelo_` column are never touched; each
 * dropped column is recorded in {@link DROPPED_COLUMNS_SETTING} for the
 * audit row.
 */
export function dropUndeclaredColumns(
  schemaName: string,
  tableName: string,
  declared: string[],
): string {
  const keep = [...new Set(["id", ...declared])].map((c) => `'${quoteIdent(c).slice(1, -1)}'`);
  const schema = `'${quoteIdent(schemaName).slice(1, -1)}'`;
  const table = `'${quoteIdent(tableName).slice(1, -1)}'`;
  return [
    "DO $caelo_drop$",
    "DECLARE",
    "  col text;",
    `  dropped text := coalesce(current_setting('${DROPPED_COLUMNS_SETTING}', true), '');`,
    "BEGIN",
    "  FOR col IN",
    "    SELECT column_name FROM information_schema.columns",
    `     WHERE table_schema = ${schema} AND table_name = ${table}`,
    "       AND column_name NOT LIKE 'caelo\\_%'",
    `       AND column_name <> ALL (ARRAY[${keep.join(", ")}]::text[])`,
    "  LOOP",
    `    EXECUTE format('ALTER TABLE %I.%I DROP COLUMN %I', ${schema}, ${table}, col);`,
    `    dropped := dropped || ${table} || '.' || col || ',';`,
    "  END LOOP;",
    `  PERFORM set_config('${DROPPED_COLUMNS_SETTING}', dropped, true);`,
    "END",
    "$caelo_drop$;",
  ].join("\n");
}

/** Every index the host creates on a plugin table starts with this. */
export const PLUGIN_INDEX_PREFIX = "caelo_ix_";

/**
 * The predicate of a private-storage index on declared columns: exactly
 * the main-line filter every host read of that zone carries (`privateList`
 * and the reads beside it), so the planner can use the index for them and
 * branch rows and tombstones never bloat it.
 */
export const PRIVATE_LIVE_ROW_PREDICATE =
  `"caelo_chat_branch_id" IS NULL AND "caelo_deleted_at" IS NULL` as const;

interface EmittedIndex {
  readonly name: string;
  readonly sql: string;
}

/**
 * #1292 — a deterministic, length-safe index name. Readable part first
 * (table + columns, cut to fit), then 8 hex of a hash over the whole
 * definition (columns, uniqueness, predicate, method), so an index whose
 * definition changes gets a new name — the old one is dropped and the
 * new one built — and two long definitions never truncate into one name.
 */
export function pluginIndexName(
  table: string,
  columns: readonly string[],
  unique: boolean,
  predicate: string,
  method: "btree" | "hash" = "btree",
): string {
  // `method` enters the hash only when it is not the default btree, so a
  // btree index keeps the name it had before hash indexes existed.
  const definition =
    method === "btree"
      ? { table, columns, unique, predicate }
      : { table, columns, unique, predicate, method };
  const digest = createHash("sha256").update(JSON.stringify(definition)).digest("hex").slice(0, 8);
  const room = 63 - PLUGIN_INDEX_PREFIX.length - digest.length - 1;
  const readable = `${table}_${columns.join("_")}`.slice(0, room).replace(/_+$/, "");
  return `${PLUGIN_INDEX_PREFIX}${readable}_${digest}`;
}

/**
 * The indexes of one host table in a plugin's admin schema: the declared
 * ones (main-line rows only, like every host read of the zone) and the
 * branch column's, which a chat's publish and discard select by. Every
 * other `caelo_ix_` index of the table is dropped.
 */
function emitHostIndexes(
  schemaName: string,
  tableName: string,
  columns: HostTableColumns,
  specs: HostTableIndexes[string] | undefined,
): string {
  const fqTable = `${quoteIdent(schemaName)}.${quoteIdent(tableName)}`;
  const out: EmittedIndex[] = [];
  const add = (cols: readonly string[], predicate: string) => {
    const name = pluginIndexName(tableName, cols, false, predicate);
    out.push({
      name,
      sql: `CREATE INDEX IF NOT EXISTS ${quoteIdent(name)} ON ${fqTable} (${cols.map(quoteIdent).join(", ")}) WHERE ${predicate};`,
    });
  };
  for (const index of specs ?? []) {
    for (const c of index.columns)
      if (!(c in columns) || columns[c] === "jsonb")
        throw new Error(
          `plugin schema: the host table ${tableName} cannot index "${c}" — only its declared, non-jsonb columns`,
        );
    add(index.columns, PRIVATE_LIVE_ROW_PREDICATE);
  }
  add(["caelo_chat_branch_id"], `"caelo_chat_branch_id" IS NOT NULL`);
  const keep = out.map((ix) => `'${ix.name}'`);
  return [
    ...out.map((ix) => ix.sql),
    "DO $caelo_indexes$",
    "DECLARE",
    "  ix text;",
    "BEGIN",
    "  FOR ix IN",
    "    SELECT indexname FROM pg_indexes",
    `     WHERE schemaname = '${schemaName}' AND tablename = '${tableName}'`,
    // starts_with, not LIKE: "_" is a LIKE wildcard in the prefix.
    `       AND starts_with(indexname, '${PLUGIN_INDEX_PREFIX}')`,
    `       AND indexname <> ALL (ARRAY[${keep.join(", ")}]::text[])`,
    "  LOOP",
    `    EXECUTE format('DROP INDEX %I.%I', '${schemaName}', ix);`,
    "  END LOOP;",
    "END",
    "$caelo_indexes$;",
  ].join("\n");
}

/**
 * The column definition of a base column type (see the file comment for
 * the mapping); `tables-schema.ts` builds on it.
 *
 * @throws for a type this emitter does not know.
 */
export function emitColumnDef(name: string, spec: string): string {
  const ident = quoteIdent(name);
  if (spec.startsWith("enum:")) {
    const values = spec
      .slice("enum:".length)
      .split(",")
      .map((v) => `'${v.replace(/'/g, "''")}'`);
    return `${ident} text CHECK (${ident} IN (${values.join(", ")}))`;
  }
  switch (spec) {
    case "uuid":
      return name === "id"
        ? `${ident} uuid PRIMARY KEY DEFAULT gen_random_uuid()`
        : `${ident} uuid`;
    case "string":
    case "text":
      return `${ident} text`;
    case "int":
      return `${ident} integer`;
    case "bool":
      return `${ident} boolean`;
    case "timestamp":
      return `${ident} timestamptz NOT NULL DEFAULT now()`;
    case "timestamp_nullable":
      // P12 — for status-flag columns (confirmed_at, unsubscribed_at,
      // email_verified_at, used_at) that mean "when did this event
      // happen". Omit on insert → NULL, write later to record the event.
      return `${ident} timestamptz`;
    case "jsonb":
      return `${ident} jsonb`;
    default:
      throw new Error(`plugin schema: unknown column type "${spec}" for column "${name}"`);
  }
}

/** The database a plugin schema's DDL runs in. */
export type PluginSchemaDatabase = "cms_admin" | "cms_public" | "cms_public_staging";

/**
 * A REVOKE of every privilege, held to the same role set as
 * {@link grantStatement}: the emitters never touch the privileges of a
 * role they may not grant to.
 */
export function revokeStatement(target: PublicGrantTarget, object: string, role: string): string {
  const grantees = targetGrantees(target);
  if (!grantees.has(role)) {
    throw new Error(
      `plugin schema: refusing to REVOKE ON ${object} FROM ${role} in ${target.database} — only ${[...grantees].join(", ")} hold plugin-schema privileges there`,
    );
  }
  return `REVOKE ALL ON ${object} FROM ${role};`;
}

/**
 * Issue #635 — the roles plugin schema DDL may grant to in a target's
 * database. The admin runs this DDL at every boot, so this is the runtime
 * twin of the migration grant lint: cms_admin grants go to the admin role
 * (the public side has no path to cms_admin, CLAUDE.md §2); cms_public
 * grants go to the live gateway's login (the gateway and the Tier 2
 * sandbox) and the admin role; and (#1329) cms_public_staging grants go to
 * the staging gateway's login and the admin role — never one gateway's
 * login in the other's database. Since #1689 the roles are the install's
 * own ({@link publicGrantTargets}, {@link adminGrantTarget}, the only
 * builders of a target, from one install's distinct roles): never another
 * install's on the same server, never the other environment's login.
 */
export function targetGrantees(target: PublicGrantTarget | AdminGrantTarget): ReadonlySet<string> {
  return target.database === "cms_admin"
    ? new Set([target.adminRole])
    : new Set([target.visitorRole, target.adminRole]);
}

/**
 * Every database's plugin-schema grantees for the install `roles`
 * ({@link targetGrantees} of each target).
 */
export function pluginSchemaGrantees(
  roles: PluginSchemaRoles,
): Readonly<Record<PluginSchemaDatabase, ReadonlySet<string>>> {
  const targets = publicGrantTargets(roles);
  return {
    cms_admin: targetGrantees(adminGrantTarget(roles)),
    cms_public: targetGrantees(targets.live),
    cms_public_staging: targetGrantees(targets.staging),
  };
}

/**
 * The only way the emitters write a GRANT, so no code path can grant a
 * plugin schema to a role outside {@link targetGrantees}. (The expand
 * release also let the former gateway_role keep read-only grants; this
 * contract release dropped the role and that allowance.)
 *
 * @throws when `grantee` may not hold `privileges` in the target's database.
 */
export function grantStatement(
  target: PublicGrantTarget | AdminGrantTarget,
  privileges: string,
  object: string,
  grantee: string,
): string {
  const grantees = targetGrantees(target);
  if (!grantees.has(grantee)) {
    throw new Error(
      `plugin schema: refusing to GRANT ${privileges} ON ${object} TO ${grantee} in ${target.database} — only ${[...grantees].join(", ")} may hold plugin-schema privileges there (CLAUDE.md §2, #635, #1689)`,
    );
  }
  return `GRANT ${privileges} ON ${object} TO ${roleIdent(grantee)};`;
}

/** Defensive identifier quoting. Plugin slugs + table names are
 *  already validated against `[a-z][a-z0-9-_]*` by the manifest +
 *  source schemas, so this is belt-and-suspenders.
 *
 * @throws for anything but a lower-case identifier of at most 63 bytes. */
export function quoteIdent(s: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) {
    throw new Error(`plugin schema: refusing to quote identifier "${s}"`);
  }
  // Postgres truncates identifiers past 63 bytes without an error, so two
  // distinct long names would address the same schema, table or policy.
  if (s.length > 63) {
    throw new Error(
      `plugin schema: identifier "${s}" is longer than Postgres' 63-byte limit — shorten the plugin slug or table name`,
    );
  }
  return `"${s}"`;
}

// ---------------------------------------------------------------------------
// #389 — cms_admin plugin schema: core references and the host's tables.
// ---------------------------------------------------------------------------

/**
 * Core tables a plugin table's `ref:` column may FK onto. Kept
 * deliberately short: the FK is the plugin's read-consistency anchor
 * into core (ON DELETE CASCADE cleans plugin rows when the core row
 * dies), never a write path. Extending this list is a reviewed core
 * change, not a plugin-side decision.
 */
export const ADMIN_REF_ALLOWLIST: ReadonlySet<string> = new Set([
  "pages",
  "modules",
  "templates",
  "media_assets",
]);

/** Host-owned columns every private-zone plugin table carries. */
export const PRIVATE_HOST_COLUMN_DEFS = [
  "caelo_chat_branch_id uuid NULL",
  "caelo_deleted_at timestamptz NULL",
  "caelo_version integer NOT NULL DEFAULT 1",
  "caelo_updated_at timestamptz NOT NULL DEFAULT now()",
] as const;

/** Column name → column type, in the base vocabulary (see the file comment). */
export type HostTableColumns = Readonly<Record<string, string>>;

/** The host's own tables in a plugin's admin schema, by name. */
export type HostTables = Readonly<Record<string, HostTableColumns>>;

/** Host table → the column lists the host reads it by. */
export type HostTableIndexes = Readonly<
  Record<string, ReadonlyArray<{ readonly columns: readonly string[] }>>
>;

/**
 * The DDL of the host's own tables in a plugin's cms_admin schema
 * (`plugin_<slug>`): the plugin's configuration and the site's mail
 * template overrides (plugin-host `plugin-config.ts`). Branch-aware like
 * the plugin's tables with a draft (docs/branch-aware-plugin-storage.md),
 * FORCE row security with the per-plugin policy, grants to the admin role
 * only. Columns a version stops declaring are dropped (#1146).
 */
export function hostTablesFromSpec(opts: {
  pluginId: string;
  slug: string;
  tables: HostTables;
  /** Required (pass `{}` for none): the emitter drops every host index a table no longer declares. */
  indexes: HostTableIndexes;
  /** #1689 — the install's admin role ({@link adminGrantTarget}). */
  target: AdminGrantTarget;
}): EmittedSchema {
  assertValidPluginId(opts.pluginId, "hostTablesFromSpec");
  const target = opts.target;
  const schemaName = `plugin_${opts.slug.replace(/-/g, "_")}`;
  const stmts: string[] = [];

  stmts.push(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schemaName)};`);
  stmts.push(grantStatement(target, "USAGE", `SCHEMA ${quoteIdent(schemaName)}`, target.adminRole));

  for (const [tableName, columns] of Object.entries(opts.tables)) {
    const fqTable = `${quoteIdent(schemaName)}.${quoteIdent(tableName)}`;
    const colDefs: string[] = [];
    const evolveStmts: string[] = [];
    let hasId = false;
    for (const [colName, spec] of Object.entries(columns)) {
      if (colName === "id") hasId = true;
      const def = emitColumnDef(colName, spec);
      colDefs.push(def);
      if (colName !== "id") {
        evolveStmts.push(`ALTER TABLE ${fqTable} ADD COLUMN IF NOT EXISTS ${def};`);
      }
    }
    if (!hasId) {
      colDefs.unshift(`id uuid PRIMARY KEY DEFAULT gen_random_uuid()`);
    }
    for (const def of PRIVATE_HOST_COLUMN_DEFS) {
      colDefs.push(def);
      evolveStmts.push(`ALTER TABLE ${fqTable} ADD COLUMN IF NOT EXISTS ${def};`);
    }
    const policyName = `${schemaName}_${tableName}_plugin_scope`;
    stmts.push(
      [
        `CREATE TABLE IF NOT EXISTS ${fqTable} (`,
        `  ${colDefs.join(",\n  ")}`,
        `);`,
        ...evolveStmts,
        dropUndeclaredColumns(schemaName, tableName, Object.keys(columns)),
        `ALTER TABLE ${fqTable} ENABLE ROW LEVEL SECURITY;`,
        `ALTER TABLE ${fqTable} FORCE  ROW LEVEL SECURITY;`,
        pluginScopePolicy(fqTable, policyName, opts.pluginId),
        grantStatement(target, "SELECT, INSERT, UPDATE, DELETE", fqTable, target.adminRole),
        emitHostIndexes(schemaName, tableName, columns, opts.indexes[tableName]),
      ].join("\n"),
    );
  }

  return { schemaName, sql: stmts.join("\n\n") };
}

/**
 * The columns a private-storage read selects: the row's id, the declared
 * columns and the host columns the reads filter on. Exported so the
 * storage read (plugin-host `privateList`) selects exactly these and a
 * column a plugin update dropped from its spec never comes back.
 */
export function privateReadColumns(columns: Readonly<Record<string, unknown>>): string[] {
  return [
    ...new Set([
      "id",
      ...Object.keys(columns),
      ...PRIVATE_HOST_COLUMN_DEFS.map((d) => d.split(" ")[0] as string),
    ]),
  ];
}

/**
 * Issue #635 — the API gateway has no cms_admin login; it reads only what
 * the admin publishes into cms_public. A database from
 * before still has the former `gateway_role` (until bootstrap.sh / the
 * self-hosted role setup drops it) with SELECT grants on this schema:
 * revoke them on every provisioning. Guarded on the role existing; the
 * install's own former login (#1689), never another install's.
 */
export function revokeFormerGatewayGrants(schemaName: string, formerGatewayRole: string): string {
  const schema = quoteIdent(schemaName);
  const role = roleIdent(formerGatewayRole);
  return [
    "DO $caelo_gateway$",
    "BEGIN",
    `  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN`,
    `    REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${role};`,
    `    REVOKE ALL ON SCHEMA ${schema} FROM ${role};`,
    "  END IF;",
    "END",
    "$caelo_gateway$;",
  ].join("\n");
}

/**
 * Issue #635 — keep a plugin's published projection current: a statement
 * trigger on each projected table marks section `plugin:<id>` stale, and
 * every other table of the schema has the trigger dropped (a table that
 * left the projection stops waking the publisher). Guarded on the
 * trigger function existing, so a database older than migration 0281
 * still provisions.
 */
export function projectionTriggers(
  schemaName: string,
  pluginId: string,
  tables: Readonly<Record<string, unknown>>,
  projectedTables: ReadonlyArray<string>,
): string {
  assertValidPluginId(pluginId, "projectionTriggers");
  const projected = new Set(projectedTables);
  for (const t of projected) {
    if (!(t in tables)) {
      throw new Error(
        `projectionTriggers: projected table "${t}" is not one of the plugin's tables`,
      );
    }
  }
  const schema = quoteIdent(schemaName);
  const lines = Object.keys(tables).flatMap((t) => {
    const fq = `${schema}.${quoteIdent(t)}`;
    const drop = `    DROP TRIGGER IF EXISTS caelo_projection ON ${fq};`;
    if (!projected.has(t)) return [drop];
    return [
      drop,
      `    CREATE TRIGGER caelo_projection AFTER INSERT OR UPDATE OR DELETE ON ${fq}`,
      `      FOR EACH STATEMENT EXECUTE FUNCTION caelo_mark_public_projection('plugin:${pluginId.toLowerCase()}');`,
    ];
  });
  return [
    "DO $caelo_projection$",
    "BEGIN",
    "  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'caelo_mark_public_projection') THEN",
    ...lines,
    "  END IF;",
    "END",
    "$caelo_projection$;",
  ].join("\n");
}

/**
 * The cms_admin column definition of a base type: a `ref:` column becomes
 * a uuid FK onto an allowlisted core table, everything else as in
 * {@link emitColumnDef}.
 *
 * @throws for a ref target outside {@link ADMIN_REF_ALLOWLIST} or an unknown action.
 */
export function emitAdminColumnDef(name: string, spec: string): string {
  if (spec.startsWith("ref:")) {
    const [, table, action] = spec.split(":");
    if (!table || !ADMIN_REF_ALLOWLIST.has(table)) {
      throw new Error(
        `plugin schema: ref target "${table ?? ""}" is not in the core-table allowlist (${[...ADMIN_REF_ALLOWLIST].join(", ")})`,
      );
    }
    if (action !== undefined && action !== "cascade") {
      throw new Error(
        `plugin schema: unknown ref action "${action}" for column "${name}" (only "cascade")`,
      );
    }
    const onDelete = action === "cascade" ? " ON DELETE CASCADE" : "";
    // Schema-qualified — core tables live in cms_admin's `public` schema
    // and the DDL tx must not depend on search_path.
    return `${quoteIdent(name)} uuid NOT NULL REFERENCES public.${quoteIdent(table)}(id)${onDelete}`;
  }
  return emitColumnDef(name, spec);
}
