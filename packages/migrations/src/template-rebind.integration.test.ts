// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1689 — the template rebind on a table with a dropped column that
 * held a column grant (cms_public 0361 drops `gateway_request_log`'s
 * `visitor_id_hash`, which the visitor logins could insert).
 *
 * PostgreSQL 16 keeps a dropped column's privileges in `pg_attribute`
 * under the name `........pg.dropped.N........`; 17 clears them. A rebind
 * that read every `attacl` issued `GRANT INSERT ("........pg.dropped.4........")`
 * on 16 and failed, so every copy on a PostgreSQL 16 server was refused.
 * Production Cloud SQL runs 16: this test must pass on both majors.
 *
 * Needs the superuser (POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_PORT,
 * the host of ADMIN_DATABASE_URL), as the rebind does.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { REBIND_MAP_SETTING, REBIND_SQL, templateReferencesSql } from "./template-rebind.js";

const env = process.env;
const missing = ["POSTGRES_USER", "POSTGRES_PORT", "ADMIN_DATABASE_URL"].filter((n) => !env[n]);
if (missing.length > 0) throw new Error(`${missing.join(", ")} required (see .env.example)`);

const SUFFIX = Date.now().toString(36);
const DB = `rebind_dropped_${SUFFIX}`;
const TEMPLATE_OWNER = `rebind_t_owner_${SUFFIX}`;
const TEMPLATE_VISITOR = `rebind_t_visitor_${SUFFIX}`;
const NEW_OWNER = `rebind_n_owner_${SUFFIX}`;
const NEW_VISITOR = `rebind_n_visitor_${SUFFIX}`;
const ROLES = [TEMPLATE_OWNER, TEMPLATE_VISITOR, NEW_OWNER, NEW_VISITOR];

/** A superuser connection on this server to `database`. */
function connect(database: string): SQL {
  const u = new URL(`postgres://${new URL(env.ADMIN_DATABASE_URL as string).hostname}/${database}`);
  u.port = env.POSTGRES_PORT as string;
  u.username = env.POSTGRES_USER as string;
  if (env.POSTGRES_PASSWORD) u.password = env.POSTGRES_PASSWORD;
  return new SQL(u.toString(), { max: 1 });
}

const server = connect("postgres");

beforeAll(async () => {
  for (const role of ROLES) await server.unsafe(`CREATE ROLE "${role}" NOLOGIN`);
  await server.unsafe(`CREATE DATABASE "${DB}"`);
  const db = connect(DB);
  try {
    await db.unsafe(`
      CREATE TABLE request_log (id int, visitor_id_hash text, path text);
      ALTER TABLE request_log OWNER TO "${TEMPLATE_OWNER}";
      GRANT INSERT (id, visitor_id_hash, path) ON request_log TO "${TEMPLATE_VISITOR}";
      ALTER TABLE request_log DROP COLUMN visitor_id_hash;
    `);
  } finally {
    await db.end();
  }
});

afterAll(async () => {
  await server.unsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  for (const role of ROLES) await server.unsafe(`DROP ROLE IF EXISTS "${role}"`);
  await server.end();
});

describe("template rebind with a dropped column that held a column grant (#1689)", () => {
  it("moves the grants of the live columns and leaves no template reference", async () => {
    const db = connect(DB);
    try {
      const map = { [TEMPLATE_OWNER]: NEW_OWNER, [TEMPLATE_VISITOR]: NEW_VISITOR };
      const left = await db.begin(async (tx) => {
        await tx`SELECT set_config(${REBIND_MAP_SETTING}, ${JSON.stringify(map)}, true)`;
        await tx.unsafe(REBIND_SQL);
        return (await tx.unsafe(templateReferencesSql(Object.keys(map)))) as {
          reference: string;
        }[];
      });
      expect(left).toEqual([]);
      const [can] = (await db.unsafe(`
        SELECT has_column_privilege('${NEW_VISITOR}', 'request_log', 'id', 'INSERT') AS new_id,
               has_column_privilege('${NEW_VISITOR}', 'request_log', 'path', 'INSERT') AS new_path,
               has_column_privilege('${TEMPLATE_VISITOR}', 'request_log', 'id', 'INSERT') AS old_id,
               (SELECT r.rolname::text FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
                 WHERE c.relname = 'request_log') AS owner
      `)) as { new_id: boolean; new_path: boolean; old_id: boolean; owner: string }[];
      expect(can).toEqual({ new_id: true, new_path: true, old_id: false, owner: NEW_OWNER });
    } finally {
      await db.end();
    }
  });
});
