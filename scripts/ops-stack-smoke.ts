// SPDX-License-Identifier: MPL-2.0

/**
 * The ops image's stack smoke (release-images.yml, "Boot smoke"): Pulumi,
 * as the image ships it, loads every stack's project file and runs the
 * commands the CLI runs on them, against a local file backend (no cloud,
 * no `pulumi login`).
 *
 *   - gcp, gcp-firebase: the CLI's own code from the image — the install's
 *     work dir (`prepareStackWorkDir`), the wizard's first Pulumi step
 *     (`createOrSelectStack`, as `pulumiUpGcp` does) and the upgrade's pin
 *     (`writeImageDigestsToStack`), then the pinned keys in the settings file.
 *   - aws, azure, self-hosted: `pulumi stack init` + `pulumi config set` on
 *     a copy of the project file.
 *
 * Regression for v0.12.26–v0.12.29, when the gcp-firebase project file was
 * not valid YAML and every Pulumi command on it failed, while the smoke
 * only ran `config set` on the gcp stack.
 *
 * Run inside the image: `docker run --rm -v "$PWD/scripts/ops-stack-smoke.ts:/tmp/smoke/ops-stack-smoke.ts:ro"
 * --entrypoint bun caelo-ops:smoke /tmp/smoke/ops-stack-smoke.ts`. Outside it,
 * `CAELO_OPS_ROOT=<repo checkout> bun scripts/ops-stack-smoke.ts` with
 * `pulumi` on PATH.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Where the image keeps the CLI (Dockerfile.ops); a checkout has the same layout. */
const OPS_ROOT = process.env.CAELO_OPS_ROOT ?? "/opt/caelo-ops";
const PROVISIONING = join(OPS_ROOT, "packages", "provisioning");

interface LocalBackend {
  readonly kind: "local";
  readonly url: string;
  readonly secretsProvider: "passphrase";
  readonly envVars: Readonly<Record<string, string>>;
}

interface GcpPulumiModule {
  prepareStackWorkDir(installRoot: string, provider: "gcp" | "gcp-firebase"): string;
  alignStackSettingsFile(workDir: string, backend: LocalBackend): Promise<void>;
  writeImageDigestsToStack(inputs: {
    installRoot: string;
    backend: LocalBackend;
    provider: "gcp" | "gcp-firebase";
    digests: Record<string, string>;
  }): Promise<{ removedOverrides: string[] }>;
}

interface AutomationModule {
  LocalWorkspace: {
    createOrSelectStack(
      args: { stackName: string; workDir: string },
      opts: { envVars: Record<string, string>; secretsProvider: string },
    ): Promise<unknown>;
  };
}

const scratch = mkdtempSync(join(tmpdir(), "caelo-ops-stack-smoke-"));
const failures: string[] = [];

function backendIn(dir: string): LocalBackend {
  const state = join(dir, "state");
  mkdirSync(state, { recursive: true });
  const url = `file://${state}`;
  return {
    kind: "local",
    url,
    secretsProvider: "passphrase",
    envVars: { PULUMI_BACKEND_URL: url, PULUMI_CONFIG_PASSPHRASE: "smoke" },
  };
}

async function step(name: string, run: () => Promise<void> | void): Promise<void> {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    // The Automation API's errors start with "code: -2"; Pulumi's own
    // `error:` line is the reason.
    const reason = text.split("\n").find((l) => /error:/i.test(l)) ?? text.split("\n")[0];
    failures.push(`${name}: ${reason?.trim()}`);
    console.log(`FAIL ${name}: ${reason?.trim()}`);
  }
}

const gcpPulumi = (await import(
  join(PROVISIONING, "src", "wizards", "gcp-pulumi.ts")
)) as GcpPulumiModule;
const automation = (await import(
  join(OPS_ROOT, "node_modules", "@pulumi", "pulumi", "automation", "index.js")
)) as AutomationModule;

const DIGESTS = {
  admin: `sha256:${"a".repeat(64)}`,
  gateway: `sha256:${"b".repeat(64)}`,
};

for (const provider of ["gcp", "gcp-firebase"] as const) {
  const installRoot = mkdtempSync(join(scratch, `${provider}-`));
  const backend = backendIn(installRoot);
  let workDir = "";
  await step(`${provider}: the install's stack work dir`, () => {
    workDir = gcpPulumi.prepareStackWorkDir(installRoot, provider);
  });
  if (!workDir) continue;
  await step(`${provider}: the wizard's first Pulumi step (create the stack)`, async () => {
    await gcpPulumi.alignStackSettingsFile(workDir, backend);
    await automation.LocalWorkspace.createOrSelectStack(
      { stackName: "production", workDir },
      { envVars: { ...backend.envVars }, secretsProvider: backend.secretsProvider },
    );
  });
  await step(`${provider}: the upgrade's pin of the rolled digests`, async () => {
    await gcpPulumi.writeImageDigestsToStack({ installRoot, backend, provider, digests: DIGESTS });
    const settings = Bun.YAML.parse(
      readFileSync(join(workDir, "Pulumi.production.yaml"), "utf8"),
    ) as { config?: Record<string, unknown> };
    for (const [service, digest] of Object.entries(DIGESTS)) {
      const key = `caelo-${provider}:image-digest-${service}`;
      if (settings.config?.[key] !== digest) {
        throw new Error(`error: the settings file does not pin ${key} to ${digest}`);
      }
    }
  });
}

for (const provider of ["aws", "azure", "self-hosted"]) {
  const dir = mkdtempSync(join(scratch, `${provider}-`));
  const backend = backendIn(dir);
  copyFileSync(join(PROVISIONING, "stacks", provider, "Pulumi.yaml"), join(dir, "Pulumi.yaml"));
  const pulumi = (...args: string[]) => {
    const r = spawnSync("pulumi", [...args, "--non-interactive"], {
      cwd: dir,
      env: { ...process.env, ...backend.envVars, PULUMI_SKIP_UPDATE_CHECK: "true" },
      encoding: "utf8",
    });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`${r.stderr}${r.stdout}`);
  };
  await step(`${provider}: pulumi stack init + config set`, () => {
    pulumi("stack", "init", "production");
    pulumi("config", "set", "--stack", "production", `caelo-${provider}:smoke`, "1");
  });
}

if (failures.length > 0) {
  console.error(`The ops image's Pulumi cannot use ${failures.length} stack step(s):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log("Every stack project loads and takes the CLI's Pulumi steps.");
