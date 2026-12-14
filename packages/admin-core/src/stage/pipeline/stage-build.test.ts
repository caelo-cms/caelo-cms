// SPDX-License-Identifier: MPL-2.0

import { afterEach, describe, expect, it } from "bun:test";
import type { DeployTarget } from "@caelo-cms/static-generator";
import { inProcessLauncher } from "./launcher.js";
import { pipelineKeptStore, setPipelineBackend } from "./stage-build.js";
import { DirectoryStore } from "./store.js";

const target: DeployTarget = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "staging",
  env: "staging",
  outDir: "output/staging",
  baseUrl: "https://staging.example.com",
  robotsDefault: "noindex",
};

afterEach(() => setPipelineBackend(null));

describe("where a pipeline Stage keeps what outlives a run", () => {
  it("is the target's directory on the admin's disk unless the install registers a backend", async () => {
    const local = pipelineKeptStore("/srv/caelo", target);
    expect(await local.readUrl("runs/x")).toBe("file:///srv/caelo/output/staging/pipeline/runs/x");

    const store = new DirectoryStore("/mnt/bucket");
    setPipelineBackend((t) => (t.id === target.id ? { store, launcher: inProcessLauncher } : null));
    expect(pipelineKeptStore("/srv/caelo", target)).toBe(store);
    // A target the install has no backend for stays on the admin's disk.
    const other = pipelineKeptStore("/srv/caelo", { ...target, id: target.id.replace(/1$/, "2") });
    expect(await other.readUrl("runs/x")).toStartWith("file:///srv/caelo/");
  });
});
