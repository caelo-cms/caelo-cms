// SPDX-License-Identifier: MPL-2.0

/**
 * Every stack's project file (`stacks/<provider>/Pulumi.yaml`) is YAML that
 * Pulumi can load. Regression for v0.12.26–v0.12.29: a config description
 * in the gcp-firebase file held "(db-f1-micro: 6)" in a plain scalar, which
 * YAML reads as a mapping, so Pulumi refused the file. Every Pulumi command
 * on a gcp-firebase stack failed (a fresh install, a wizard re-run, the
 * upgrade's stack pin), and the tests that read the file with a regular
 * expression never noticed. The CI ops smoke (release-images.yml) runs
 * Pulumi itself on these files; this test catches the same thing on every
 * PR without the CLI.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const STACKS = resolve(import.meta.dir, "..", "stacks");

/** Every provider with a stack project file. */
const providers = readdirSync(STACKS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .filter((name) => {
    try {
      readFileSync(resolve(STACKS, name, "Pulumi.yaml"));
      return true;
    } catch {
      return false;
    }
  });

describe("stack project files", () => {
  it("covers every provider", () => {
    expect([...providers].sort()).toEqual(["aws", "azure", "gcp", "gcp-firebase", "self-hosted"]);
  });

  for (const provider of providers) {
    it(`${provider}/Pulumi.yaml parses as YAML, with a project and typed config`, () => {
      const text = readFileSync(resolve(STACKS, provider, "Pulumi.yaml"), "utf8");
      const project = Bun.YAML.parse(text) as {
        name?: unknown;
        runtime?: unknown;
        config?: Record<string, unknown>;
      };
      expect(typeof project.name).toBe("string");
      expect(project.runtime).toBeDefined();
      // Each config key is a declaration with a type; a description that
      // YAML reads as anything but text would not be one.
      for (const [key, entry] of Object.entries(project.config ?? {})) {
        const decl = entry as { type?: unknown; description?: unknown };
        expect({ key, type: typeof decl.type }).toEqual({ key, type: "string" });
        if (decl.description !== undefined) {
          expect({ key, description: typeof decl.description }).toEqual({
            key,
            description: "string",
          });
        }
      }
    });
  }
});
