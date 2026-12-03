// SPDX-License-Identifier: MPL-2.0

/**
 * #1292 — the index rules every plugin schema emitter shares:
 * deterministic, length-safe names and the drop of indexes a new version
 * no longer needs, here on the host's own tables in a plugin's admin
 * schema (`hostTablesFromSpec`). The plugin's tables:
 * `tables-schema.test.ts`; the database side:
 * `plugin-host/src/plugin-indexes.integration.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import { DEFAULT_INSTALL_NAMES } from "@caelo-cms/shared";
import {
  adminGrantTarget,
  hostTablesFromSpec,
  PLUGIN_INDEX_PREFIX,
  PRIVATE_LIVE_ROW_PREDICATE,
  pluginIndexName,
} from "./index.js";

const ADMIN_TARGET = adminGrantTarget(DEFAULT_INSTALL_NAMES.roles);

const PID = "11111111-1111-4111-8111-111111111111";

describe("pluginIndexName", () => {
  it("is deterministic, prefixed and within Postgres' 63-byte limit", () => {
    const a = pluginIndexName("entries", ["status", "created_at"], false, "");
    expect(a).toBe(pluginIndexName("entries", ["status", "created_at"], false, ""));
    expect(a.startsWith(`${PLUGIN_INDEX_PREFIX}entries_status_created_at_`)).toBe(true);
    const long = pluginIndexName(
      "t".repeat(60),
      ["c".repeat(60), "d".repeat(60), "e".repeat(60), "f".repeat(60)],
      false,
      "",
    );
    expect(long.length).toBeLessThanOrEqual(63);
    expect(long).toMatch(/^[a-z0-9_]+_[0-9a-f]{8}$/);
  });

  it("changes with every part of the definition, so a changed index is rebuilt", () => {
    const base = pluginIndexName("t", ["a", "b"], false, "");
    expect(pluginIndexName("t", ["b", "a"], false, "")).not.toBe(base);
    expect(pluginIndexName("t", ["a", "b"], true, "")).not.toBe(base);
    expect(pluginIndexName("t", ["a", "b"], false, PRIVATE_LIVE_ROW_PREDICATE)).not.toBe(base);
    // Two long definitions sharing the readable prefix still get two names.
    const long = "x".repeat(60);
    expect(pluginIndexName("t", [long, "a"], false, "")).not.toBe(
      pluginIndexName("t", [long, "b"], false, ""),
    );
  });
});

describe("hostTablesFromSpec — indexes", () => {
  const tables = { caelo_entity_config: { entity_kind: "string", values: "jsonb" } };

  it("makes declared indexes partial on the live main-line rows the host reads, and indexes the branch column", () => {
    const { sql } = hostTablesFromSpec({
      target: ADMIN_TARGET,
      pluginId: PID,
      slug: "probe",
      tables,
      indexes: { caelo_entity_config: [{ columns: ["entity_kind"] }] },
    });
    const name = pluginIndexName(
      "caelo_entity_config",
      ["entity_kind"],
      false,
      PRIVATE_LIVE_ROW_PREDICATE,
    );
    expect(sql).toContain(
      `CREATE INDEX IF NOT EXISTS "${name}" ON "plugin_probe"."caelo_entity_config" ("entity_kind") WHERE ${PRIVATE_LIVE_ROW_PREDICATE};`,
    );
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS "caelo_ix_caelo_entity_config_caelo_chat_branch_id_[0-9a-f]{8}" ON "plugin_probe"\."caelo_entity_config" \("caelo_chat_branch_id"\) WHERE "caelo_chat_branch_id" IS NOT NULL;/,
    );
  });

  it("drops the table's caelo_ix_ indexes it does not emit", () => {
    const { sql } = hostTablesFromSpec({
      target: ADMIN_TARGET,
      pluginId: PID,
      slug: "probe",
      tables,
      indexes: {},
    });
    expect(sql).toContain(`starts_with(indexname, '${PLUGIN_INDEX_PREFIX}')`);
    expect(sql).toContain("EXECUTE format('DROP INDEX %I.%I', 'plugin_probe', ix);");
  });

  it("refuses an index on an undeclared or jsonb column", () => {
    const emit = (columns: string[]) =>
      hostTablesFromSpec({
        target: ADMIN_TARGET,
        pluginId: PID,
        slug: "probe",
        tables,
        indexes: { caelo_entity_config: [{ columns }] },
      });
    expect(() => emit(["missing"])).toThrow('cannot index "missing"');
    expect(() => emit(["values"])).toThrow('cannot index "values"');
  });
});
