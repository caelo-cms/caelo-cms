// SPDX-License-Identifier: MPL-2.0

/**
 * CI never pulls Docker Hub anonymously. Since 2026-12-16 Docker Hub answers
 * GitHub's runners with 429 from auth.docker.io/token or "authentication
 * required" (main's CI run 49898481412), and no workflow logs in to it. So
 * every Docker Hub image a workflow pulls comes through Google's mirror
 * instead: `mirror.gcr.io/<repository>` (`library/` for an official image)
 * serves the same manifests by the same digest and does not rate-limit the
 * runners.
 *
 * The scan reads each workflow's image references: `image:` of a service, a
 * job container or a step's `with:`, `uses: docker://…`, `image=` in a step's
 * `driver-opts`, and the image of every `docker run|pull|create` (through
 * `$VAR` to the env value or script assignment that names it). An image a
 * build-push-action step in the same workflow tags is local. It also checks
 * the pulls no line names: setup-buildx-action starts BuildKit
 * (`moby/buildkit`), which pulls the Dockerfiles' bases; setup-qemu-action
 * pulls `tonistiigi/binfmt`; `docker compose up` pulls docker-compose.yml's
 * images. The Caddy tests that run Docker use the mirror themselves.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as yaml from "js-yaml";

const WORKFLOWS = resolve(import.meta.dir, "../.github/workflows");
const DOCKER_HUB = new Set(["docker.io", "index.docker.io", "registry-1.docker.io"]);

/** The registry an image pulls from: its first path part when that is a host, else Docker Hub. */
function registryOf(image: string): string {
  const [first = "", ...rest] = image.split("/");
  const isHost = rest.length > 0 && (/[.:]/.test(first) || first === "localhost");
  return isHost ? first : "docker.io";
}

/** `docker run|create|pull` options that take the next word as their value. */
const VALUE_OPTIONS = new Set(
  "-e --env --env-file -v --volume --mount --name --network --network-alias -p --publish -m --memory --cpus --entrypoint -w --workdir -u --user -l --label --platform --add-host --cap-add --cap-drop --shm-size --restart --pull --tmpfs --ulimit -h --hostname --health-cmd".split(
    " ",
  ),
);

/** The image each `docker run|pull|create` in a script names, as written. */
function dockerCommandImages(script: string): string[] {
  const lines = script
    .replace(/\\\n/g, " ")
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"));
  const images: string[] = [];
  for (const line of lines) {
    for (const m of line.matchAll(/\bdocker (?:run|pull|create)\b/g)) {
      // A shell word: unquoted runs and quoted parts, as in `-v "$PWD":/workspace`.
      const words = line
        .slice((m.index ?? 0) + m[0].length)
        .match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
      for (let i = 0; words && i < words.length; i++) {
        const word = words[i] ?? "";
        if (!word.startsWith("-")) {
          images.push(word.replace(/["']/g, "").split(/[);|&]/)[0] ?? "");
          break;
        }
        if (!word.includes("=") && VALUE_OPTIONS.has(word)) i++;
      }
    }
  }
  return images;
}

type Env = Record<string, unknown> | undefined;
interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Env;
  with?: Record<string, unknown>;
}
interface Job {
  env?: Env;
  container?: string | { image?: string };
  services?: Record<string, { image?: string }>;
  steps?: Step[];
}

/** Every finding in one workflow's text, as `<file> <job> <where>: <problem>`. */
function scanWorkflow(file: string, text: string): { images: string[]; problems: string[] } {
  const wf = yaml.load(text) as { env?: Env; jobs?: Record<string, Job> };
  const images: string[] = [];
  const problems: string[] = [];
  const jobs = Object.entries(wf.jobs ?? {});
  // Images a build-push-action step tags are built here; `${{ … }}` matches any value.
  const localTags = jobs
    .flatMap(([, job]) => job.steps ?? [])
    .filter((s) => s.uses?.startsWith("docker/build-push-action@"))
    .flatMap((s) => String(s.with?.tags ?? "").split(/[\n,]/))
    .map((tag) => tag.trim())
    .filter((tag) => tag !== "" && !/^\$\{\{[^}]*\}\}$/.test(tag))
    .map((tag) => {
      const pattern = tag
        .split(/\$\{\{[^}]*\}\}/)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".+");
      return new RegExp(`^${pattern}$`);
    });
  const check = (where: string, image: string) => {
    images.push(image);
    if (localTags.some((tag) => tag.test(image))) return;
    if (image.startsWith("${{")) {
      problems.push(`${file} ${where}: cannot tell which registry ${image} pulls from`);
    } else if (DOCKER_HUB.has(registryOf(image))) {
      problems.push(
        `${file} ${where}: ${image} is an anonymous Docker Hub pull; name it as mirror.gcr.io/<repository> (library/<name> for an official image)`,
      );
    }
  };
  for (const [jobName, job] of jobs) {
    for (const [name, service] of Object.entries(job.services ?? {})) {
      if (service.image) check(`${jobName} services.${name}`, service.image);
    }
    const container = typeof job.container === "string" ? job.container : job.container?.image;
    if (container) check(`${jobName} container`, container);
    const steps = job.steps ?? [];
    steps.forEach((step, index) => {
      const where = `${jobName} step "${step.name ?? step.uses ?? index}"`;
      const env: Record<string, unknown> = { ...wf.env, ...job.env, ...step.env };
      const expand = (value: string) =>
        value.replace(/\$\{\{\s*env\.(\w+)\s*\}\}/g, (all, key: string) =>
          typeof env[key] === "string" ? (env[key] as string) : all,
        );
      if (step.uses?.startsWith("docker://")) check(where, step.uses.slice("docker://".length));
      if (typeof step.with?.image === "string") check(`${where} with.image`, step.with.image);
      for (const opt of String(step.with?.["driver-opts"] ?? "").matchAll(/image=(\S+)/g)) {
        check(`${where} driver-opts`, opt[1] ?? "");
      }
      if (step.uses?.startsWith("docker/setup-buildx-action@")) {
        if (!/image=/.test(String(step.with?.["driver-opts"] ?? ""))) {
          problems.push(`${file} ${where}: set driver-opts image=mirror.gcr.io/moby/buildkit:…`);
        }
        const config = String(step.with?.["buildkitd-config-inline"] ?? "");
        if (!/\[registry\."docker\.io"\]\s*mirrors = \["mirror\.gcr\.io"\]/.test(config)) {
          problems.push(
            `${file} ${where}: mirror docker.io through mirror.gcr.io in buildkitd-config-inline, so the Dockerfiles' bases do not come from Docker Hub`,
          );
        }
      }
      if (step.uses?.startsWith("docker/setup-qemu-action@") && step.with?.image === undefined) {
        problems.push(`${file} ${where}: set with.image to mirror.gcr.io/tonistiigi/binfmt:…`);
      }
      const run = step.run ?? "";
      if (/\bdocker compose up\b/.test(run)) {
        const pulled = steps
          .slice(0, index)
          .some(
            (s) =>
              /docker compose config --images/.test(s.run ?? "") &&
              (s.run ?? "").includes('docker pull "mirror.gcr.io/library/'),
          );
        if (!pulled) {
          problems.push(
            `${file} ${where}: pull docker-compose.yml's images through mirror.gcr.io before docker compose up`,
          );
        }
      }
      for (const named of dockerCommandImages(run)) {
        const variable = /^\$\{?(\w+)\}?$/.exec(named)?.[1];
        let image = named;
        if (variable) {
          const assigned = new RegExp(`^\\s*(?:export\\s+)?${variable}=(\\S+)`, "m").exec(run);
          const value = env[variable] ?? assigned?.[1]?.replace(/^["']|["']$/g, "");
          if (typeof value !== "string") {
            problems.push(`${file} ${where}: no env or assignment names the image in ${named}`);
            continue;
          }
          image = value;
        }
        check(`${where} docker command`, expand(image));
      }
    });
  }
  return { images, problems };
}

describe("CI pulls no Docker Hub image anonymously", () => {
  const files = readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
  const scans = files.map((f) => scanWorkflow(f, readFileSync(resolve(WORKFLOWS, f), "utf8")));

  it("every workflow pulls Docker Hub images through mirror.gcr.io", () => {
    expect(scans.flatMap((s) => s.problems)).toEqual([]);
  });

  it("the scan sees the images the workflows pull", () => {
    const images = new Set(scans.flatMap((s) => s.images));
    for (const image of [
      "mirror.gcr.io/library/postgres:17-alpine",
      "mirror.gcr.io/library/postgres:16",
      "mirror.gcr.io/moby/buildkit:buildx-stable-1",
      "mirror.gcr.io/tonistiigi/binfmt:latest",
      "mirror.gcr.io/oven/bun:1.4.5",
      // release.yml names it in a script assignment.
      `ghcr.io/caelo-cms/\${service}:\${VERSION}`,
    ]) {
      expect({ image, seen: images.has(image) }).toEqual({ image, seen: true });
    }
    expect([...images].some((i) => i.startsWith("mirror.gcr.io/aquasec/trivy:"))).toBe(true);
  });

  it("flags a bare Docker Hub image wherever a workflow names one", () => {
    const bad = `
jobs:
  test:
    services:
      postgres:
        image: postgres:17-alpine
    steps:
      - uses: docker/setup-buildx-action@v4
      - uses: docker/setup-qemu-action@v4
      - run: docker compose up -d --wait
      - env:
          SCANNER: aquasec/trivy:0.76.1
        run: |
          docker run -d --name pg --network host -e A -v "$PWD":/w \\
            docker.io/library/redis:7 -c x=y
          docker pull "\${SCANNER}"
          docker run --rm caelo-admin:smoke
          docker run --rm mirror.gcr.io/library/caddy:2 && docker run ghcr.io/o/x:1
      - uses: docker/build-push-action@v7
        with:
          tags: caelo-\${{ matrix.service }}:smoke
`;
    const hub =
      "is an anonymous Docker Hub pull; name it as mirror.gcr.io/<repository> (library/<name> for an official image)";
    expect(scanWorkflow("bad.yml", bad).problems).toEqual([
      `bad.yml test services.postgres: postgres:17-alpine ${hub}`,
      'bad.yml test step "docker/setup-buildx-action@v4": set driver-opts image=mirror.gcr.io/moby/buildkit:…',
      `bad.yml test step "docker/setup-buildx-action@v4": mirror docker.io through mirror.gcr.io in buildkitd-config-inline, so the Dockerfiles' bases do not come from Docker Hub`,
      'bad.yml test step "docker/setup-qemu-action@v4": set with.image to mirror.gcr.io/tonistiigi/binfmt:…',
      `bad.yml test step "2": pull docker-compose.yml's images through mirror.gcr.io before docker compose up`,
      `bad.yml test step "3" docker command: docker.io/library/redis:7 ${hub}`,
      `bad.yml test step "3" docker command: aquasec/trivy:0.76.1 ${hub}`,
    ]);
  });
});
