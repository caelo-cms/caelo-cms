// SPDX-License-Identifier: MPL-2.0

/**
 * Converge an existing GCP install to what its Pulumi stack would produce,
 * through gcloud (`cms-provision upgrade` does not run Pulumi). The desired
 * state comes from stack-contract.ts, which the stacks use too.
 *
 *   - {@link planEnvUpdate}: the env-var flags for the `services update` that
 *     rolls the image, so env changes ride the same new revision — including
 *     moving a plain var to a Secret Manager reference.
 *   - {@link ensureStackInvariants}: IAM bindings + CDN settings (incl. the
 *     #891 response headers and the SVG backfill, static-svg-gcp.ts). Each binding
 *     is checked against the resource's policy first and only added when
 *     missing, so an operator without IAM-admin rights can still upgrade an
 *     install that is already in shape.
 *   - {@link ensureStackInvariants} also deletes the firewall rules GCP
 *     pre-populates on the `default` network (SSH, RDP, ICMP, internal)
 *     (default-firewall.ts), the one thing it removes.
 *   - {@link ensureStackInvariants} opens a gcp-firebase gateway created
 *     load-balancer-only to all traffic (#650, #732), before migrations:
 *     the upgrade's own health check reaches it on its run.app URL.
 *   - {@link planMediaVolume}: the admin's media bucket volume (gen2 + Cloud
 *     Storage volume + mount), added in the same `services update` when
 *     missing.
 *   - {@link planSecretFiles} / {@link planRequestTimeout} (#806): the
 *     MCP-Auth-Proxy.s secret file (the remote-MCP OAuth client) and its request
 *     timeout, in the same `services update`.
 *   - {@link planCpuIdle}: request-based CPU where the contract wants it
 *     (`SERVICE_CPU_IDLE`), in the same `services update`.
 *   - {@link planMaxInstances} (#1463, #1772): the admin's and a gateway's
 *     scale-out down to what the connection budget allows, in the same
 *     `services update`.
 */

import { isIpLiteral } from "@caelo-cms/shared";
import { removeDefaultFirewallRules } from "./default-firewall.js";
import { gcloud as defaultGcloud, type GcloudResult } from "./gcloud.js";
import { type GcloudRunner, realSleep, runWithRetry, type Sleep } from "./gcloud-retry.js";
import { firebaseStagingSiteId, gcpBucketName, gcpSecretId } from "./gcp-names.js";
import { selfCommand } from "./self-command.js";
import {
  ADMIN_MEMORY_DEFAULT,
  type AdminEnvInputs,
  adminEnvContract,
  CLOUD_RUN_SLUGS,
  type CloudRunEnvVar,
  type CloudRunSlug,
  DATABASE_URL_VARS,
  databaseUrls,
  GATEWAY_CDN_POLICY,
  type GcpProvider,
  gatewayBackendPrefix,
  gatewayEnvContract,
  type IamInvariant,
  type IamTarget,
  iamMember,
  type MediaVolumeContract,
  mcpAuthProxyEnvContract,
  memoryQuantityMiB,
  RETIRED_IAM_BINDINGS,
  RETIRED_RUNTIME_SECRETS,
  RETIRED_SERVICE_ENV,
  type RetiredIamBinding,
  type RetiredSecretFile,
  type RuntimeEnvInputs,
  SERVICE_MEMORY_FLOOR,
  type SecretFileContract,
  type ServiceEnvInputs,
  STATIC_CDN_POLICY,
  secretFilePath,
  stackIamInvariants,
  stagingGatewayEnvContract,
  staticBackendBucketPrefix,
} from "./stack-contract.js";
import {
  GCP_STATIC_RESPONSE_HEADERS,
  withStaticResponseHeaders,
} from "./static-security-headers.js";
import { ensureSvgDownloads } from "./static-svg-gcp.js";

// ===========================================================================
// Env vars
// ===========================================================================

/** An env var as a deployed Cloud Run service carries it. */
export type LiveEnvValue =
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "secret"; readonly secret: string; readonly version: string };

/**
 * Env vars of the first container in `gcloud run services describe
 * --format=json` output (Knative `serving.knative.dev/v1` Service).
 */
export function liveContainerEnv(serviceJson: string): Map<string, LiveEnvValue> {
  const svc = JSON.parse(serviceJson) as {
    spec?: {
      template?: {
        spec?: {
          containers?: {
            env?: {
              name: string;
              value?: string;
              valueFrom?: { secretKeyRef?: { name: string; key: string } };
            }[];
          }[];
        };
      };
    };
  };
  const env = svc.spec?.template?.spec?.containers?.[0]?.env ?? [];
  const out = new Map<string, LiveEnvValue>();
  for (const e of env) {
    const ref = e.valueFrom?.secretKeyRef;
    out.set(
      e.name,
      ref
        ? { kind: "secret", secret: secretIdOf(ref.name), version: ref.key }
        : { kind: "value", value: e.value ?? "" },
    );
  }
  return out;
}

/** `projects/<p>/secrets/<id>` → `<id>`; a bare id stays as it is. */
function secretIdOf(name: string): string {
  return name.slice(name.lastIndexOf("/") + 1);
}

/** The service account the service's revisions run as (`undefined`: the default compute SA). */
export function liveServiceAccount(serviceJson: string): string | undefined {
  const svc = JSON.parse(serviceJson) as {
    spec?: { template?: { spec?: { serviceAccountName?: string } } };
  };
  return svc.spec?.template?.spec?.serviceAccountName || undefined;
}

export interface EnvChange {
  readonly name: string;
  /** `undefined` when the service does not have the var yet. */
  readonly from: string | undefined;
  /** `undefined` when the var is removed. */
  readonly to: string | undefined;
}

export type EnvUpdatePlan =
  | { readonly ok: true; readonly changes: EnvChange[]; readonly flags: string[] }
  | { readonly ok: false; readonly error: string };

/**
 * A live value as upgrade prints it. Passwords in URLs are masked: before
 * the move to Secret Manager the database URLs carried them inline.
 */
function describeLive(v: LiveEnvValue): string {
  return v.kind === "value" ? maskUrlPassword(v.value) : `secret:${v.secret}:${v.version}`;
}

/**
 * Whether a service still carries a URL with an inline password in a plain
 * var — the pre-Secret Manager shape. Such a password is in every revision
 * Cloud Run keeps, so it should be rotated once the services moved off it.
 */
export function liveEnvHasInlinePassword(liveEnv: ReadonlyMap<string, LiveEnvValue>): boolean {
  return [...liveEnv.values()].some(
    (v) => v.kind === "value" && maskUrlPassword(v.value) !== v.value,
  );
}

function maskUrlPassword(value: string): string {
  if (!value.includes("://")) return value;
  try {
    const url = new URL(value);
    if (!url.password) return value;
    url.password = "***";
    return url.toString();
  } catch {
    return value;
  }
}

/**
 * gcloud's list flags split on `,`; a value containing one needs the
 * `^<delim>^` escape syntax (`gcloud topic escaping`).
 */
export function listFlag(flag: string, pairs: string[]): string {
  const joined = pairs.join(",");
  if (!pairs.some((p) => p.includes(","))) return `${flag}=${joined}`;
  const delim = ["@", "|", "#", "~", ";"].find((d) => !pairs.some((p) => p.includes(d)));
  if (!delim) throw new Error(`${flag}: no free delimiter for ${pairs.join(" ")}`);
  return `${flag}=^${delim}^${pairs.join(delim)}`;
}

/**
 * The `gcloud run services update` flags that bring `live` to `desired`.
 * Only vars that differ are touched; vars the contract does not own
 * (operator additions) are left alone, and the `retired` ones are removed.
 *
 * A plain var that becomes a Secret Manager reference moves in the same
 * update: `--remove-env-vars=X --update-secrets=X=…`. gcloud applies all
 * literal env changes (removals included) before the secret changes of one
 * `services update` (googlecloudsdk/command_lib/run/flags.py
 * `_GetConfigurationChanges`), so the new revision has X as a secret and no
 * revision is ever without X. The reverse — a secret becoming a plain value
 * — cannot be expressed in one update (the literal is set while X is still
 * a secret, which gcloud rejects), so it is refused rather than attempted.
 */
export function planEnvUpdate(
  live: ReadonlyMap<string, LiveEnvValue>,
  desired: readonly CloudRunEnvVar[],
  retired: readonly string[] = [],
): EnvUpdatePlan {
  const changes: EnvChange[] = [];
  const plain: string[] = [];
  const secrets: string[] = [];
  const removePlain: string[] = [];
  const removeSecrets: string[] = [];
  for (const entry of desired) {
    const current = live.get(entry.name);
    if ("value" in entry) {
      if (current?.kind === "secret") {
        return {
          ok: false,
          error: `${entry.name} is a Secret Manager reference on the service but a plain value in the contract`,
        };
      }
      if (current?.value === entry.value) continue;
      plain.push(`${entry.name}=${entry.value}`);
      changes.push({
        name: entry.name,
        from: current ? describeLive(current) : undefined,
        to: entry.value,
      });
    } else {
      const { secret, version } = entry.valueSource.secretKeyRef;
      if (current?.kind === "secret" && current.secret === secret && current.version === version) {
        continue;
      }
      // Plain → secret: drop the literal in the same update (see above).
      // The old literal may be a secret value, so it is never printed.
      if (current?.kind === "value") removePlain.push(entry.name);
      secrets.push(`${entry.name}=${secret}:${version}`);
      changes.push({
        name: entry.name,
        from:
          current === undefined
            ? undefined
            : current.kind === "value"
              ? "(plain value)"
              : describeLive(current),
        to: `secret:${secret}:${version}`,
      });
    }
  }
  for (const name of retired) {
    if (desired.some((e) => e.name === name)) {
      return { ok: false, error: `${name} is both in the contract and retired` };
    }
    const current = live.get(name);
    if (!current) continue;
    (current.kind === "value" ? removePlain : removeSecrets).push(name);
    // A retired var may hold a secret value (a plain KEK), so a literal is
    // never printed.
    changes.push({
      name,
      from: current.kind === "value" ? "(plain value)" : describeLive(current),
      to: undefined,
    });
  }
  const flags = [
    ...(removePlain.length > 0 ? [listFlag("--remove-env-vars", removePlain)] : []),
    ...(plain.length > 0 ? [listFlag("--update-env-vars", plain)] : []),
    ...(removeSecrets.length > 0 ? [listFlag("--remove-secrets", removeSecrets)] : []),
    ...(secrets.length > 0 ? [listFlag("--update-secrets", secrets)] : []),
  ];
  return { ok: true, changes, flags };
}

/** A deployed Cloud Run service as upgrade found it. */
export interface DeployedService {
  /** Pulumi-suffixed service name. */
  readonly serviceName: string;
  readonly liveEnv: ReadonlyMap<string, LiveEnvValue>;
}

/**
 * The Cloud SQL host the admin connects to, from its live `ADMIN_DATABASE_URL`
 * (with or without an inline password — before and after the move to Secret
 * Manager).
 */
export function liveDatabaseHost(
  liveEnv: ReadonlyMap<string, LiveEnvValue>,
): { ok: true; host: string } | { ok: false; error: string } {
  const url = liveEnv.get("ADMIN_DATABASE_URL");
  if (url?.kind !== "value" || !url.value) {
    return { ok: false, error: "it has no plain ADMIN_DATABASE_URL" };
  }
  try {
    const host = new URL(url.value).hostname;
    if (host) return { ok: true, host };
  } catch {
    // falls through to the error below
  }
  return { ok: false, error: "its ADMIN_DATABASE_URL is not a valid URL" };
}

/**
 * The env changes that bring both deployed services to their env contract
 * (stack-contract.ts — the contract the stacks deploy). Values Pulumi
 * generated at install time (database host, Firebase site) are read from the
 * live services. Fails instead of guessing when one can't be determined.
 */
export function planContractEnv(
  install: ServiceEnvInputs,
  services: Readonly<Record<CloudRunSlug, DeployedService>>,
  opts: {
    /** Contract vars to leave exactly as the services have them. */
    readonly leaveUntouched?: readonly string[];
    /**
     * Vars beyond the contract to set as well (#806: the remote-MCP identity
     * env, resolved by the converge). A name the contract also sets is
     * refused rather than silently doubled.
     */
    readonly extraEnv?: Readonly<Partial<Record<CloudRunSlug, readonly CloudRunEnvVar[]>>>;
    /**
     * #1338 — the database host the converge just set up (the instance's
     * DNS name, cloudsql-tls.ts), in place of the one the services dialled
     * when the plan was read.
     */
    readonly databaseHost?: string;
  } = {},
):
  | {
      readonly ok: true;
      readonly services: Record<CloudRunSlug, { flags: string[]; changes: EnvChange[] }>;
      /**
       * #1338 — the services still dial the instance's IP, which no
       * verify-full connection can use; their database URLs were left as
       * they are. Only a converge moves them (cloudsql-tls.ts); a roll must
       * not start while this is true.
       */
      readonly databaseHostPending: boolean;
    }
  | { readonly ok: false; readonly error: string } {
  const live = liveDatabaseHost(services.admin.liveEnv);
  if (!opts.databaseHost && !live.ok) {
    return {
      ok: false,
      error: `the Cloud SQL host is unknown: the admin service (${services.admin.serviceName}) ${live.error}`,
    };
  }
  const host = opts.databaseHost ?? (live.ok ? live.host : "");
  const databaseHostPending = isIpLiteral(host);
  // An IP cannot carry a verify-full URL (databaseUrls refuses it): the URLs
  // are planned from a placeholder name and then left untouched, so the
  // rest of the env still plans and the caller can see what is pending.
  const runtime: RuntimeEnvInputs = {
    ...install,
    databaseUrls: databaseUrls(databaseHostPending ? "pending.invalid" : host),
  };
  let inputs: AdminEnvInputs;
  if (install.provider === "gcp-firebase") {
    // The site id carries a random suffix Pulumi generated at install time.
    const site = services.admin.liveEnv.get("CAELO_FIREBASE_SITE");
    if (site?.kind !== "value" || !site.value) {
      return {
        ok: false,
        error: `the admin service has no CAELO_FIREBASE_SITE, so the Firebase Hosting site is unknown. Set it (gcloud run services update ${services.admin.serviceName} --update-env-vars=CAELO_FIREBASE_SITE=<site-id>) and re-run.`,
      };
    }
    inputs = {
      ...runtime,
      provider: "gcp-firebase",
      firebaseSiteId: site.value,
      firebaseStagingSiteId: firebaseStagingSiteId(install.env, site.value),
      gatewayService: services.gateway.serviceName,
    };
  } else {
    inputs = { ...runtime, provider: "gcp" };
  }
  const skip = new Set([
    ...(opts.leaveUntouched ?? []),
    ...(databaseHostPending ? [...DATABASE_URL_VARS.admin, ...DATABASE_URL_VARS.gateway] : []),
  ]);
  const desired = (slug: CloudRunSlug, contract: readonly CloudRunEnvVar[]) => {
    const extra = opts.extraEnv?.[slug] ?? [];
    const clash = extra.find((e) => contract.some((c) => c.name === e.name));
    if (clash) throw new Error(`${slug}: ${clash.name} is both in the contract and extra env`);
    return [...contract, ...extra].filter((e) => !skip.has(e.name));
  };
  let contracts: Record<CloudRunSlug, CloudRunEnvVar[]>;
  try {
    contracts = {
      admin: desired("admin", adminEnvContract(inputs)),
      gateway: desired("gateway", gatewayEnvContract(runtime)),
      "staging-gateway": desired("staging-gateway", stagingGatewayEnvContract(runtime)),
      "mcp-auth-proxy": desired("mcp-auth-proxy", mcpAuthProxyEnvContract(install)),
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const out = {} as Record<CloudRunSlug, { flags: string[]; changes: EnvChange[] }>;
  for (const slug of CLOUD_RUN_SLUGS) {
    const plan = planEnvUpdate(services[slug].liveEnv, contracts[slug], RETIRED_SERVICE_ENV[slug]);
    if (!plan.ok) return { ok: false, error: `${slug}: ${plan.error}` };
    out[slug] = { flags: plan.flags, changes: plan.changes };
  }
  return { ok: true, services: out, databaseHostPending };
}

// ===========================================================================
// IAM + CDN invariants
// ===========================================================================

/** The deployed install `ensureStackInvariants` works on. */
export interface InstallTarget {
  readonly provider: GcpProvider;
  readonly projectId: string;
  readonly region: string;
  /** Pulumi stack name (`production`). */
  readonly env: string;
  /** Deployed (Pulumi-suffixed) Cloud Run service names. */
  readonly services: Readonly<Record<CloudRunSlug, string>>;
}

export interface InvariantOutcome {
  /** Human-readable identity, e.g. `roles/run.viewer → serviceAccount:… on gateway`. */
  readonly id: string;
  readonly status: "present" | "applied" | "failed";
  /** What a failure means for the upgrade (from the invariant). */
  readonly onFailure: "abort" | "warn";
  readonly why: string;
  readonly error?: string;
}

export interface InvariantsReport {
  readonly outcomes: InvariantOutcome[];
  /** True when a failed invariant is one the install cannot work without. */
  readonly mustAbort: boolean;
}

function targetLabel(target: IamTarget): string {
  switch (target.kind) {
    case "project":
      return "project";
    case "secret":
      return `secret ${target.name}`;
    case "bucket":
      return `bucket ${target.bucket}`;
    case "run-service":
      return `${target.service} service`;
  }
}

/** gcloud argv (minus the trailing verb args) addressing an IAM target. */
function iamCommand(
  target: IamTarget,
  verb: "get-iam-policy" | "add-iam-policy-binding" | "remove-iam-policy-binding",
  install: InstallTarget,
): string[] {
  const project = `--project=${install.projectId}`;
  switch (target.kind) {
    case "project":
      return ["projects", verb, install.projectId];
    case "secret":
      return ["secrets", verb, gcpSecretId(install.env, target.name), project];
    case "bucket":
      return [
        "storage",
        "buckets",
        verb,
        `gs://${gcpBucketName(install.projectId, install.env, target.bucket)}`,
        project,
      ];
    case "run-service":
      return [
        "run",
        "services",
        verb,
        install.services[target.service],
        `--region=${install.region}`,
        project,
      ];
  }
}

/** Whether an IAM policy (JSON) grants `role` to `member` unconditionally. */
export function policyGrants(policyJson: string, role: string, member: string): boolean {
  const policy = JSON.parse(policyJson) as {
    bindings?: { role: string; members?: string[]; condition?: unknown }[];
  };
  return (policy.bindings ?? []).some(
    (b) => b.role === role && !b.condition && (b.members ?? []).includes(member),
  );
}

/** gcloud's error when the resource a binding targets does not exist. */
const RESOURCE_MISSING = /NOT_FOUND|not found|does not exist/i;

async function ensureIam(
  invariants: readonly IamInvariant[],
  install: InstallTarget,
  projectNumber: string,
  run: GcloudRunner,
  sleep: Sleep,
): Promise<InvariantOutcome[]> {
  const outcomes: InvariantOutcome[] = [];
  // One policy read per resource; several invariants share a resource.
  const policies = new Map<
    string,
    Promise<{ ok: true; json: string } | { ok: false; error: string }>
  >();
  const readPolicy = (target: IamTarget) => {
    const args = [...iamCommand(target, "get-iam-policy", install), "--format=json"];
    const key = args.join(" ");
    let p = policies.get(key);
    if (!p) {
      p = run(args).then((r) =>
        r.ok
          ? { ok: true as const, json: r.stdout }
          : { ok: false as const, error: r.stderr.trim() },
      );
      policies.set(key, p);
    }
    return p;
  };

  for (const inv of invariants) {
    const member = iamMember(inv.member, { ...install, projectNumber });
    const id = `${inv.role} → ${member} on ${targetLabel(inv.target)}`;
    const base = { id, onFailure: inv.onFailure, why: inv.why };
    const policy = await readPolicy(inv.target);
    if (policy.ok && policyGrants(policy.json, inv.role, member)) {
      outcomes.push({ ...base, status: "present" });
      continue;
    }
    // Policy unreadable or binding missing: add it. `--condition=None` only
    // where gcloud prompts for it (project policies with conditional bindings).
    const add = await runWithRetry(run, sleep, [
      ...iamCommand(inv.target, "add-iam-policy-binding", install),
      `--member=${member}`,
      `--role=${inv.role}`,
      ...(inv.target.kind === "project" ? ["--condition=None"] : []),
      "--quiet",
      "--format=none",
    ]);
    if (add.ok) {
      outcomes.push({ ...base, status: "applied" });
      continue;
    }
    const error = policy.ok ? add.stderr.trim() : `${policy.error}; ${add.stderr.trim()}`;
    outcomes.push({
      ...base,
      status: "failed",
      // upgrade only adds bindings; it never creates the resource itself.
      error: RESOURCE_MISSING.test(error)
        ? `${error}\n    The ${targetLabel(inv.target)} or the account it grants to does not exist on this install (the install predates it). Re-run the installer (${selfCommand()}) to create it — it keeps the release this install runs — then re-run upgrade.`
        : error,
    });
  }
  return outcomes;
}

/**
 * Bring the `gcp` stack's static backend bucket to {@link STATIC_CDN_POLICY}
 * and its custom response headers to {@link GCP_STATIC_RESPONSE_HEADERS}.
 */
async function ensureCdnPolicy(
  install: InstallTarget,
  run: GcloudRunner,
): Promise<InvariantOutcome> {
  const base = {
    id: `Cloud CDN policy of ${staticBackendBucketPrefix(install.env)}*`,
    onFailure: "warn" as const,
    why: "immutable assets stay cached for a year instead of 1h (#555), and every file is served nosniff (#891)",
  };
  const project = `--project=${install.projectId}`;
  const list = await run([
    "compute",
    "backend-buckets",
    "list",
    project,
    `--filter=name~^${staticBackendBucketPrefix(install.env)}`,
    "--format=value(name)",
  ]);
  const name = list.ok ? list.stdout.trim().split("\n")[0]?.trim() : "";
  if (!name) {
    return {
      ...base,
      status: "failed",
      error: list.ok ? "static backend bucket not found" : list.stderr.trim(),
    };
  }
  const describe = await run([
    "compute",
    "backend-buckets",
    "describe",
    name,
    project,
    "--format=json",
  ]);
  let liveHeaders: readonly string[] = [];
  if (describe.ok) {
    const live = JSON.parse(describe.stdout) as {
      cdnPolicy?: Record<string, unknown>;
      customResponseHeaders?: unknown;
    };
    const cdn = live.cdnPolicy;
    if (Array.isArray(live.customResponseHeaders)) {
      liveHeaders = live.customResponseHeaders.map(String);
    }
    const inShape =
      cdn !== undefined &&
      (Object.keys(STATIC_CDN_POLICY) as (keyof typeof STATIC_CDN_POLICY)[]).every(
        (k) => String(cdn[k]) === String(STATIC_CDN_POLICY[k]),
      ) &&
      GCP_STATIC_RESPONSE_HEADERS.every((h) => liveHeaders.includes(h));
    if (inShape) return { ...base, status: "present" };
  }
  const update = await run([
    "compute",
    "backend-buckets",
    "update",
    name,
    project,
    `--cache-mode=${STATIC_CDN_POLICY.cacheMode}`,
    `--default-ttl=${STATIC_CDN_POLICY.defaultTtl}`,
    `--max-ttl=${STATIC_CDN_POLICY.maxTtl}`,
    `--client-ttl=${STATIC_CDN_POLICY.clientTtl}`,
    // Replaces the bucket's list, so this is the complete set: the stack's
    // own headers and those of the live build (#1454, Publish live writes them).
    ...withStaticResponseHeaders(liveHeaders).map((h) => `--custom-response-header=${h}`),
    "--quiet",
  ]);
  return update.ok
    ? { ...base, status: "applied" }
    : { ...base, status: "failed", error: update.stderr.trim() };
}

/**
 * Epic #1644 (#1649) — bring the `gcp` stack's live gateway backend to
 * {@link GATEWAY_CDN_POLICY}: Cloud CDN on, caching only what the gateway
 * marks cacheable, the query string in the key. Without it every visitor's
 * search reaches the gateway; with it a repeated query is answered at the
 * edge.
 */
export async function ensureGatewayCdnPolicy(
  install: InstallTarget,
  run: GcloudRunner,
): Promise<InvariantOutcome> {
  const prefix = gatewayBackendPrefix(install.env);
  const base = {
    id: `Cloud CDN on ${prefix}*`,
    onFailure: "warn" as const,
    why: "visitors' repeated searches are answered at the edge instead of by the gateway (#1649)",
  };
  const project = `--project=${install.projectId}`;
  const list = await run([
    "compute",
    "backend-services",
    "list",
    project,
    "--global",
    `--filter=name~^${prefix}`,
    "--format=value(name)",
  ]);
  if (!list.ok) return { ...base, status: "failed", error: list.stderr.trim() };
  const names = list.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  // The gateway is declared with `deployGateways` only; an install that
  // has not deployed it yet has no backend to cache in front of.
  if (names.length === 0) return { ...base, status: "present" };
  if (names.length > 1) {
    return {
      ...base,
      status: "failed",
      error: `more than one backend service starts with ${prefix} (${names.join(", ")}); remove the one the load balancer does not use`,
    };
  }
  const name = names[0] as string;
  const describe = await run([
    "compute",
    "backend-services",
    "describe",
    name,
    project,
    "--global",
    "--format=json",
  ]);
  if (describe.ok) {
    const live = JSON.parse(describe.stdout) as {
      enableCDN?: boolean;
      cdnPolicy?: {
        cacheMode?: string;
        negativeCaching?: boolean;
        serveWhileStale?: number;
        cacheKeyPolicy?: Record<string, unknown>;
      };
    };
    const cdn = live.cdnPolicy;
    const key = cdn?.cacheKeyPolicy ?? {};
    const inShape =
      live.enableCDN === true &&
      cdn?.cacheMode === GATEWAY_CDN_POLICY.cacheMode &&
      (cdn.negativeCaching ?? false) === GATEWAY_CDN_POLICY.negativeCaching &&
      (cdn.serveWhileStale ?? 0) === GATEWAY_CDN_POLICY.serveWhileStale &&
      Object.entries(GATEWAY_CDN_POLICY.cacheKeyPolicy).every(([k, v]) => key[k] === v);
    if (inShape) return { ...base, status: "present" };
  }
  const update = await run(gatewayCdnUpdateArgs(name, install.projectId));
  return update.ok
    ? { ...base, status: "applied" }
    : { ...base, status: "failed", error: update.stderr.trim() };
}

/** The `gcloud compute backend-services update` argv that applies {@link GATEWAY_CDN_POLICY}. */
export function gatewayCdnUpdateArgs(name: string, projectId: string): string[] {
  return [
    "compute",
    "backend-services",
    "update",
    name,
    `--project=${projectId}`,
    "--global",
    "--enable-cdn",
    `--cache-mode=${GATEWAY_CDN_POLICY.cacheMode}`,
    GATEWAY_CDN_POLICY.negativeCaching ? "--negative-caching" : "--no-negative-caching",
    `--serve-while-stale=${GATEWAY_CDN_POLICY.serveWhileStale}`,
    "--cache-key-include-host",
    "--cache-key-include-protocol",
    "--cache-key-include-query-string",
    "--quiet",
  ];
}

/** The ingress of a described service (`all`, `internal-and-cloud-load-balancing`, …; null: unset). */
export function liveIngress(serviceJson: string): string | null {
  const svc = JSON.parse(serviceJson) as {
    metadata?: { annotations?: Record<string, string> };
  };
  return svc.metadata?.annotations?.["run.googleapis.com/ingress"] ?? null;
}

/**
 * Open a gcp-firebase gateway to all traffic, as the stack declares it
 * (`INGRESS_TRAFFIC_ALL` since #650). There is no load balancer on
 * gcp-firebase: the staging domain mapping, remote-MCP clients and the
 * upgrade's own health probe reach the gateway's run.app URL. A gateway
 * created before #650 kept `internal-and-cloud-load-balancing` (only
 * `pulumi up` would change it), answered those requests with Google's HTML
 * 404, and every upgrade rolled back after its migrations (#732).
 *
 * Ingress is a service-level setting: the update creates no revision, so
 * the serving one and the app-roll's rollback target stay as they are. On
 * `gcp` the stack declares load-balancer-only and `staging-domain enable`
 * (admin-domain.ts) opens it deliberately, so this never runs there.
 *
 * #1328 — both public services of a gcp-firebase install: the data gateway
 * (the Firebase rewrite, the health probe) and the MCP-Auth-Proxy (remote-MCP
 * clients, and until #1331 the staging mapping it forwards).
 */
async function ensurePublicIngress(
  install: InstallTarget,
  slug: "gateway" | "mcp-auth-proxy",
  run: GcloudRunner,
): Promise<InvariantOutcome> {
  const service = install.services[slug];
  const base = {
    id: `ingress all on ${service}`,
    onFailure: "abort" as const,
    why:
      slug === "gateway"
        ? "the gcp-firebase stack's gateway ingress (#650); Firebase Hosting and the health check reach its run.app URL"
        : "the gcp-firebase stack's MCP-Auth-Proxy ingress (#1328); remote-MCP clients, the health check and the staging domain reach its run.app URL",
  };
  const where = [`--region=${install.region}`, `--project=${install.projectId}`];
  const describe = await run(["run", "services", "describe", service, ...where, "--format=json"]);
  if (!describe.ok) return { ...base, status: "failed", error: describe.stderr.trim() };
  const live = liveIngress(describe.stdout);
  if (live === "all") return { ...base, status: "present" };
  const update = await run([
    "run",
    "services",
    "update",
    service,
    ...where,
    "--ingress=all",
    "--quiet",
  ]);
  return update.ok
    ? { ...base, id: `ingress ${live ?? "(unset)"} → all on ${service}`, status: "applied" }
    : { ...base, status: "failed", error: update.stderr.trim() };
}

/**
 * Idempotently ensure every IAM binding and CDN setting the install's stack
 * declares (stack-contract.ts), a gcp-firebase gateway's ingress, and that
 * the firewall rules GCP pre-populates on the default network are gone
 * (ABSENT_DEFAULT_FIREWALL_RULES). Bindings
 * are only added, never removed; those firewall rules are the only deletion. Never
 * throws for a gcloud failure; the report says what failed and whether the
 * upgrade must stop.
 */
export async function ensureStackInvariants(
  install: InstallTarget,
  deps: { run?: GcloudRunner; sleep?: Sleep } = {},
): Promise<InvariantsReport> {
  const run = deps.run ?? defaultGcloud;
  const sleep = deps.sleep ?? realSleep;
  const invariants = stackIamInvariants(install.provider);

  const outcomes: InvariantOutcome[] = [];
  let projectNumber = "";
  if (invariants.some((i) => i.member === "iap-service-agent")) {
    const r = await run([
      "projects",
      "describe",
      install.projectId,
      "--format=value(projectNumber)",
    ]);
    projectNumber = r.ok ? r.stdout.trim() : "";
    if (!projectNumber) {
      // Without the project number the IAP agent's binding can't be checked;
      // report each of those invariants as failed instead of guessing.
      for (const inv of invariants.filter((i) => i.member === "iap-service-agent")) {
        outcomes.push({
          id: `${inv.role} → IAP service agent on ${targetLabel(inv.target)}`,
          status: "failed",
          onFailure: inv.onFailure,
          why: inv.why,
          error: `read project number: ${r.stderr.trim() || "empty"}`,
        });
      }
    }
  }
  const checkable = projectNumber
    ? invariants
    : invariants.filter((i) => i.member !== "iap-service-agent");
  outcomes.push(...(await ensureIam(checkable, install, projectNumber, run, sleep)));
  if (install.provider === "gcp") {
    outcomes.push(await ensureCdnPolicy(install, run));
    outcomes.push(await ensureGatewayCdnPolicy(install, run));
    outcomes.push(await ensureSvgDownloads(install, run));
  }
  if (install.provider === "gcp-firebase") {
    outcomes.push(await ensurePublicIngress(install, "gateway", run));
    outcomes.push(await ensurePublicIngress(install, "mcp-auth-proxy", run));
  }
  outcomes.push(...(await removeDefaultFirewallRules(install.projectId, { run })));

  return {
    outcomes,
    mustAbort: outcomes.some((o) => o.status === "failed" && o.onFailure === "abort"),
  };
}

/** What happened to one retired binding. */
export interface RetiredBindingOutcome {
  readonly id: string;
  /** `absent`: nothing to remove. */
  readonly status: "absent" | "removed" | "failed";
  readonly why: string;
  readonly error?: string;
}

/**
 * Remove the bindings older stacks declared and the contract retired
 * ({@link RETIRED_IAM_BINDINGS}) — run by upgrade AFTER the services rolled
 * off them. Checks the policy first, so an operator without IAM-admin
 * rights can still upgrade an install that is already clean. Never throws
 * for a gcloud failure; the caller decides how loudly to report it.
 */
export async function removeRetiredIamBindings(
  install: InstallTarget,
  deps: { run?: GcloudRunner; sleep?: Sleep; retired?: readonly RetiredIamBinding[] } = {},
): Promise<RetiredBindingOutcome[]> {
  const run = deps.run ?? defaultGcloud;
  const sleep = deps.sleep ?? realSleep;
  const outcomes: RetiredBindingOutcome[] = [];
  for (const b of deps.retired ?? RETIRED_IAM_BINDINGS) {
    // Retired bindings never name the IAP agent, so no project number.
    const member = iamMember(b.member, { ...install, projectNumber: "" });
    const id = `${b.role} → ${member} on ${targetLabel(b.target)}`;
    const policy = await run([...iamCommand(b.target, "get-iam-policy", install), "--format=json"]);
    if (policy.ok && !policyGrants(policy.stdout, b.role, member)) {
      outcomes.push({ id, status: "absent", why: b.why });
      continue;
    }
    if (!policy.ok && RESOURCE_MISSING.test(policy.stderr)) {
      outcomes.push({ id, status: "absent", why: b.why });
      continue;
    }
    const remove = await runWithRetry(run, sleep, [
      ...iamCommand(b.target, "remove-iam-policy-binding", install),
      `--member=${member}`,
      `--role=${b.role}`,
      ...(b.target.kind === "project" ? ["--condition=None"] : []),
      "--quiet",
      "--format=none",
    ]);
    outcomes.push(
      remove.ok
        ? { id, status: "removed", why: b.why }
        : { id, status: "failed", why: b.why, error: remove.stderr.trim() },
    );
  }
  return outcomes;
}

/**
 * Delete the secrets older contracts created and nothing reads any more
 * ({@link RETIRED_RUNTIME_SECRETS}) — run by upgrade AFTER both services
 * rolled onto revisions that no longer reference them (Cloud Run would
 * refuse a revision whose secret is gone). Deleting a secret drops its IAM
 * bindings with it. An absent secret is `absent`; never throws for a
 * gcloud failure.
 */
export async function deleteRetiredSecrets(
  install: Pick<InstallTarget, "projectId" | "env">,
  deps: {
    run?: GcloudRunner;
    retired?: readonly { readonly name: string; readonly why: string }[];
  } = {},
): Promise<RetiredBindingOutcome[]> {
  const run = deps.run ?? defaultGcloud;
  const outcomes: RetiredBindingOutcome[] = [];
  for (const s of deps.retired ?? RETIRED_RUNTIME_SECRETS) {
    const id = `secret ${gcpSecretId(install.env, s.name)}`;
    const project = `--project=${install.projectId}`;
    const describe = await run([
      "secrets",
      "describe",
      gcpSecretId(install.env, s.name),
      project,
      "--format=value(name)",
    ]);
    if (!describe.ok && RESOURCE_MISSING.test(describe.stderr)) {
      outcomes.push({ id, status: "absent", why: s.why });
      continue;
    }
    const del = await run([
      "secrets",
      "delete",
      gcpSecretId(install.env, s.name),
      project,
      "--quiet",
    ]);
    outcomes.push(
      del.ok || RESOURCE_MISSING.test(del.stderr)
        ? { id, status: del.ok ? "removed" : "absent", why: s.why }
        : { id, status: "failed", why: s.why, error: del.stderr.trim() },
    );
  }
  return outcomes;
}

/** The memory limit of the service's container (`512Mi`, `2Gi`), or null
 *  when the service declares none (Cloud Run then runs it with 512Mi). */
export function liveContainerMemory(serviceJson: string): string | null {
  const svc = JSON.parse(serviceJson) as {
    spec?: {
      template?: {
        spec?: { containers?: { resources?: { limits?: { memory?: string } } }[] };
      };
    };
  };
  return svc.spec?.template?.spec?.containers?.[0]?.resources?.limits?.memory ?? null;
}

/** Cloud Run's memory when a service declares no limit. */
const CLOUD_RUN_DEFAULT_MEMORY = "512Mi";

/**
 * #553 — raise the admin's memory to the stack's default (it runs the
 * Lighthouse quality audit). Upgrade only ever RAISES: an operator who set
 * more keeps it, and a value this contract cannot parse is left alone and
 * reported, never overwritten blindly.
 */
export function planAdminMemory(
  live: string | null,
  desired: string = ADMIN_MEMORY_DEFAULT,
): MemoryPlan {
  return planMemoryFloor(live, desired, "admin");
}

/** What {@link planServiceMemory} decided. */
export type MemoryPlan =
  | { readonly ok: true; readonly flags: readonly string[]; readonly from: string | null }
  | { readonly ok: false; readonly error: string };

/**
 * #553, epic #1644 — raise a Cloud Run service to its memory floor
 * ({@link SERVICE_MEMORY_FLOOR}: the admin for the quality audit, both
 * gateways for the collection index files they keep in memory). Never
 * lowers; a service without a floor keeps what the stack gave it.
 */
export function planServiceMemory(slug: CloudRunSlug, live: string | null): MemoryPlan {
  const floor = SERVICE_MEMORY_FLOOR[slug];
  if (floor === null) return { ok: true, flags: [], from: live };
  return planMemoryFloor(live, floor, slug);
}

function planMemoryFloor(live: string | null, desired: string, service: string): MemoryPlan {
  const desiredMiB = memoryQuantityMiB(desired);
  if (desiredMiB === null) return { ok: false, error: `invalid desired memory "${desired}"` };
  const liveMiB = memoryQuantityMiB(live ?? CLOUD_RUN_DEFAULT_MEMORY);
  if (liveMiB === null) {
    return {
      ok: false,
      error: `the ${service}'s memory "${live}" is not a quantity upgrade understands`,
    };
  }
  if (liveMiB >= desiredMiB) return { ok: true, flags: [], from: live };
  return { ok: true, flags: [`--memory=${desired}`], from: live };
}

// ===========================================================================
// Media volume
// ===========================================================================

/** The CSI driver Cloud Run reports for a Cloud Storage (gcsfuse) volume. */
const GCSFUSE_DRIVER = "gcsfuse.run.googleapis.com";
const EXECUTION_ENVIRONMENT_ANNOTATION = "run.googleapis.com/execution-environment";

interface KnativeVolume {
  readonly name: string;
  /** A Secret Manager volume (#806 secret files). */
  readonly secret?: {
    readonly secretName?: string;
    readonly items?: readonly { readonly key?: string; readonly path?: string }[];
  };
  readonly csi?: {
    readonly driver?: string;
    readonly readOnly?: boolean;
    readonly volumeAttributes?: { readonly bucketName?: string; readonly mountOptions?: string };
  };
}

interface KnativeVolumeMount {
  readonly name: string;
  readonly mountPath: string;
}

/** The volume-related parts of a `gcloud run services describe --format=json` service. */
export interface LiveVolumes {
  /** `gen1`, `gen2`, or null when the service leaves it to Cloud Run. */
  readonly executionEnvironment: string | null;
  readonly volumes: readonly KnativeVolume[];
  /** Mounts of the first container. */
  readonly mounts: readonly KnativeVolumeMount[];
}

/** Read the execution environment, volumes and mounts of a described service. */
export function liveVolumes(serviceJson: string): LiveVolumes {
  const svc = JSON.parse(serviceJson) as {
    spec?: {
      template?: {
        metadata?: { annotations?: Record<string, string> };
        spec?: {
          volumes?: KnativeVolume[];
          containers?: { volumeMounts?: KnativeVolumeMount[] }[];
        };
      };
    };
  };
  const template = svc.spec?.template;
  return {
    executionEnvironment:
      template?.metadata?.annotations?.[EXECUTION_ENVIRONMENT_ANNOTATION] ?? null,
    volumes: template?.spec?.volumes ?? [],
    mounts: template?.spec?.containers?.[0]?.volumeMounts ?? [],
  };
}

export type MediaVolumePlan =
  | {
      readonly ok: true;
      /** Flags for the roll's `services update`; empty when converged. */
      readonly flags: string[];
      /** One line per change, for the upgrade log. */
      readonly changes: string[];
    }
  | { readonly ok: false; readonly error: string };

function describeVolume(v: KnativeVolume): string {
  if (v.csi?.driver === GCSFUSE_DRIVER) {
    return `Cloud Storage volume "${v.name}" of bucket ${v.csi.volumeAttributes?.bucketName ?? "(none)"}${v.csi.readOnly ? " (read-only)" : ""}`;
  }
  return `volume "${v.name}" (not a Cloud Storage volume)`;
}

/**
 * The flags that give the admin service its media volume
 * ({@link adminMediaVolume} in stack-contract.ts), adding only what is
 * missing: the gen2 execution environment, the volume, the mount. A service
 * that already has exactly that volume and mount — from the stack, an
 * earlier upgrade, or an operator's manual
 * `gcloud run services update … --execution-environment gen2
 *   --add-volume name=media,type=cloud-storage,bucket=<bucket>
 *   --add-volume-mount volume=media,mount-path=<path>` — is converged and
 * gets no volume flags. Mount options on that volume are left as they are.
 *
 * Something else at that name or path (another bucket, a read-only or
 * non-Cloud-Storage volume, the media volume mounted elsewhere) is refused
 * with what was found instead of being replaced: replacing it could point
 * the admin at different media than it has been serving.
 */
export function planMediaVolume(live: LiveVolumes, desired: MediaVolumeContract): MediaVolumePlan {
  const flags: string[] = [];
  const changes: string[] = [];
  const fix = `Remove it (gcloud run services update <admin-service> --remove-volume-mount=${desired.mountPath} --remove-volume=${desired.volumeName}) only if it is not the media you mean to keep, then re-run upgrade.`;

  const volume = live.volumes.find((v) => v.name === desired.volumeName);
  if (volume) {
    const inShape =
      volume.csi?.driver === GCSFUSE_DRIVER &&
      volume.csi.volumeAttributes?.bucketName === desired.bucket &&
      volume.csi.readOnly !== true;
    if (!inShape) {
      return {
        ok: false,
        error: `the admin has ${describeVolume(volume)}, but media must be the read-write Cloud Storage volume of bucket ${desired.bucket}. ${fix}`,
      };
    }
  }
  const atPath = live.mounts.find((m) => m.mountPath === desired.mountPath);
  if (atPath && atPath.name !== desired.volumeName) {
    return {
      ok: false,
      error: `the admin mounts volume "${atPath.name}" at ${desired.mountPath}, where the media bucket belongs. ${fix}`,
    };
  }
  const elsewhere = live.mounts.find(
    (m) => m.name === desired.volumeName && m.mountPath !== desired.mountPath,
  );
  if (elsewhere && !atPath) {
    return {
      ok: false,
      error: `the admin mounts the media volume at ${elsewhere.mountPath}, but the admin reads media from ${desired.mountPath}. ${fix}`,
    };
  }

  if (live.executionEnvironment !== "gen2") {
    flags.push("--execution-environment=gen2");
    changes.push(
      `execution environment: ${live.executionEnvironment ?? "(default)"} → gen2 (Cloud Storage volumes need it)`,
    );
  }
  if (!volume) {
    flags.push(
      `--add-volume=name=${desired.volumeName},type=cloud-storage,bucket=${desired.bucket}`,
    );
    changes.push(`volume ${desired.volumeName}: (none) → Cloud Storage bucket ${desired.bucket}`);
  }
  if (!atPath) {
    flags.push(`--add-volume-mount=volume=${desired.volumeName},mount-path=${desired.mountPath}`);
    changes.push(`volume mount: (none) → ${desired.volumeName} at ${desired.mountPath}`);
  }
  return { ok: true, flags, changes };
}

// ===========================================================================
// Secret files + request timeout (#806)
// ===========================================================================

export type RollAdditionsPlan =
  | { readonly ok: true; readonly flags: string[]; readonly changes: string[] }
  | { readonly ok: false; readonly error: string };

/** `projects/<p>/secrets/<id>` or `<id>` → `<id>`. */
function bareSecretId(name: string | undefined): string {
  return (name ?? "").slice((name ?? "").lastIndexOf("/") + 1);
}

/**
 * The flags that mount each of `files` (stack-contract.ts
 * SERVICE_SECRET_FILES) where the stacks mount it, adding only what is
 * missing — `--update-secrets=<dir>/<file>=<secret>:latest`, the form
 * cloud.google.com/run/docs/configuring/services/secrets documents (gcloud
 * names the volume itself). A file already mounted from the same secret at
 * `latest` is converged whatever its volume is called. Anything else at that
 * directory is refused with what was found: replacing it could feed the
 * gateway a different credential.
 */
export function planSecretFiles(
  live: LiveVolumes,
  files: readonly SecretFileContract[],
  env: string,
  retired: readonly RetiredSecretFile[] = [],
): RollAdditionsPlan {
  const flags: string[] = [];
  const changes: string[] = [];
  // #914 — mounts an older contract made and nothing reads any more
  // (RETIRED_SECRET_FILES) go in the same revision that mounts their
  // replacement. `--remove-secrets=<dir>/<file>` drops the file and its
  // mount, but NOT the volume: gcloud's `_PruneManagedVolumeMapping` only
  // deletes the mount, so the volume stayed behind naming a secret the
  // upgrade deletes after the roll, and the next revision could not deploy
  // (#954, searchviu). The plan therefore removes that volume itself, plus
  // any volume of a retired secret that an earlier roll already orphaned.
  // Repeated map/list flags merge (gcloud UpdateAction); removing a volume
  // or mount that is already gone is a no-op in gcloud.
  const removedVolumes = new Set<string>();
  const removeVolume = (name: string, why: string) => {
    if (removedVolumes.has(name)) return;
    removedVolumes.add(name);
    flags.push(`--remove-volume=${name}`);
    changes.push(`volume ${name}: removed (${why})`);
  };
  for (const old of retired) {
    const retiredId = gcpSecretId(env, old.secret);
    const mount = live.mounts.find((m) => m.mountPath === old.mountDir);
    if (mount) {
      const volume = live.volumes.find((v) => v.name === mount.name);
      const volumeSecret = bareSecretId(volume?.secret?.secretName);
      if (volume && volumeSecret !== retiredId) {
        return {
          ok: false,
          error: `the service mounts volume "${mount.name}" (secret ${volumeSecret || "(none)"}) at ${old.mountDir}, where only the retired ${retiredId} was ever mounted. Check what it is; remove it (gcloud run services update <service> --remove-volume-mount=${old.mountDir} --remove-volume=${mount.name}) only if nothing needs it, then re-run upgrade.`,
        };
      }
      flags.push(`--remove-secrets=${old.mountDir}/${old.fileName}`);
      flags.push(`--remove-volume-mount=${old.mountDir}`);
      changes.push(`secret file ${old.mountDir}/${old.fileName}: removed (${old.why})`);
      if (volume) removeVolume(volume.name, old.why);
    }
    const mounted = new Set(
      live.mounts.filter((m) => m.mountPath !== old.mountDir).map((m) => m.name),
    );
    for (const v of live.volumes) {
      if (bareSecretId(v.secret?.secretName) !== retiredId) continue;
      if (mounted.has(v.name)) {
        return {
          ok: false,
          error: `the service mounts volume "${v.name}" of the retired secret ${retiredId} somewhere other than ${old.mountDir}. Nothing reads that secret any more and upgrade deletes it after the roll; remove the mount and the volume (gcloud run services update <service> --remove-volume-mount=<path> --remove-volume=${v.name}), then re-run upgrade.`,
        };
      }
      removeVolume(v.name, `${old.why}; nothing mounts it`);
    }
  }
  for (const file of files) {
    const secretId = gcpSecretId(env, file.secret);
    const mount = live.mounts.find((m) => m.mountPath === file.mountDir);
    if (mount) {
      const volume = live.volumes.find((v) => v.name === mount.name);
      const item = volume?.secret?.items?.find((i) => i.path === file.fileName);
      const inShape =
        bareSecretId(volume?.secret?.secretName) === secretId && item?.key === file.version;
      if (inShape) continue;
      return {
        ok: false,
        error: `the service mounts volume "${mount.name}" at ${file.mountDir}, where ${secretId}:${file.version} belongs as ${file.fileName}. Remove it (gcloud run services update <service> --remove-volume-mount=${file.mountDir}) only if nothing else needs it, then re-run upgrade.`,
      };
    }
    flags.push(`--update-secrets=${secretFilePath(file)}=${secretId}:${file.version}`);
    changes.push(`secret file ${secretFilePath(file)}: (none) → ${secretId}:${file.version}`);
  }
  return { ok: true, flags, changes };
}

/**
 * #954 — the secret volumes of a service whose secret no longer exists in
 * Secret Manager. Cloud Run refuses every new revision of such a service,
 * so the upgrade names each one with the exact fix before it starts a roll
 * instead of failing mid-roll. Volumes in `removing` (the roll's own
 * `--remove-volume` flags) are skipped: the roll takes them off anyway.
 * A secret gcloud cannot read for another reason is reported too — the
 * roll's outcome would be unknowable.
 */
export async function findVolumesWithMissingSecrets(
  live: LiveVolumes,
  where: { readonly serviceName: string; readonly projectId: string; readonly region: string },
  removing: readonly string[],
  run: GcloudRunner,
): Promise<string[]> {
  const problems: string[] = [];
  for (const v of live.volumes) {
    const secretId = bareSecretId(v.secret?.secretName);
    if (!secretId || removing.includes(v.name)) continue;
    const r = await run([
      "secrets",
      "describe",
      secretId,
      `--project=${where.projectId}`,
      "--format=value(name)",
    ]);
    if (r.ok) continue;
    const mounts = live.mounts.filter((m) => m.name === v.name).map((m) => m.mountPath);
    const fix = [
      `gcloud run services update ${where.serviceName}`,
      `--region=${where.region}`,
      `--project=${where.projectId}`,
      ...mounts.map((p) => `--remove-volume-mount=${p}`),
      `--remove-volume=${v.name}`,
    ].join(" ");
    problems.push(
      RESOURCE_MISSING.test(r.stderr)
        ? `${where.serviceName} has volume "${v.name}"${mounts.length > 0 ? ` (mounted at ${mounts.join(", ")})` : " (not mounted)"} pointing at secret ${secretId}, which no longer exists, so Cloud Run would refuse the next revision. If nothing reads it, remove it: ${fix} — then re-run upgrade.`
        : `could not check secret ${secretId} behind volume "${v.name}" of ${where.serviceName}: ${r.stderr.trim() || `gcloud exited ${r.exitCode}`}`,
    );
  }
  return problems;
}

/** The request timeout of a described service, in seconds (null: Cloud Run's default, 300). */
export function liveTimeoutSeconds(serviceJson: string): number | null {
  const svc = JSON.parse(serviceJson) as {
    spec?: { template?: { spec?: { timeoutSeconds?: number | string } } };
  };
  const t = svc.spec?.template?.spec?.timeoutSeconds;
  return t === undefined ? null : Number(t);
}

/** `--timeout=<desired>` when the live timeout differs; nothing when it matches. */
export function planRequestTimeout(live: number | null, desired: number): RollAdditionsPlan {
  if (live === desired) return { ok: true, flags: [], changes: [] };
  return {
    ok: true,
    flags: [`--timeout=${desired}`],
    changes: [`request timeout: ${live === null ? "(default 300)" : live}s → ${desired}s`],
  };
}

/**
 * Whether a described service gets CPU only during requests. Cloud Run keeps
 * the setting in the `run.googleapis.com/cpu-throttling` revision
 * annotation; a missing annotation is Cloud Run's default, throttled.
 */
export function liveCpuIdle(serviceJson: string): boolean {
  const svc = JSON.parse(serviceJson) as {
    spec?: { template?: { metadata?: { annotations?: Record<string, string> } } };
  };
  return (
    svc.spec?.template?.metadata?.annotations?.["run.googleapis.com/cpu-throttling"] !== "false"
  );
}

/**
 * `--cpu-throttling` when the contract wants request-based CPU and the
 * service still runs always-on. Never the other way: always-on CPU is
 * billed around the clock, so a service the operator already moved to
 * request-based CPU keeps it.
 */
export function planCpuIdle(live: boolean, desired: boolean): RollAdditionsPlan {
  if (!desired || live) return { ok: true, flags: [], changes: [] };
  return {
    ok: true,
    flags: ["--cpu-throttling"],
    changes: ["CPU: always allocated → only during requests"],
  };
}

/**
 * The most instances a described service may start: the revision template's
 * `autoscaling.knative.dev/maxScale` annotation. Null without one, which is
 * Cloud Run's default of 100.
 */
export function liveMaxInstances(serviceJson: string): number | null {
  const svc = JSON.parse(serviceJson) as {
    spec?: { template?: { metadata?: { annotations?: Record<string, string> } } };
  };
  const raw = svc.spec?.template?.metadata?.annotations?.["autoscaling.knative.dev/maxScale"];
  return raw === undefined ? null : Number(raw);
}

/**
 * The instances a described service keeps warm: the revision template's
 * `autoscaling.knative.dev/minScale` annotation. Null without one, which is
 * none (scale to zero).
 */
export function liveMinInstances(serviceJson: string): number | null {
  const svc = JSON.parse(serviceJson) as {
    spec?: { template?: { metadata?: { annotations?: Record<string, string> } } };
  };
  const raw = svc.spec?.template?.metadata?.annotations?.["autoscaling.knative.dev/minScale"];
  return raw === undefined ? null : Number(raw);
}

/**
 * The instances a described service keeps warm across all its revisions:
 * the service's own `run.googleapis.com/minScale` annotation, which the
 * console's service scaling and `gcloud run services update --min` set.
 * Null without one.
 */
export function liveServiceMinInstances(serviceJson: string): number | null {
  const svc = JSON.parse(serviceJson) as {
    metadata?: { annotations?: Record<string, string> };
  };
  const raw = svc.metadata?.annotations?.["run.googleapis.com/minScale"];
  return raw === undefined ? null : Number(raw);
}

/**
 * The labels of a described service (`metadata.labels`). gcloud copies a
 * service's labels onto each new revision, so the service's are the ones
 * to read.
 */
export function liveLabels(serviceJson: string): Map<string, string> {
  const svc = JSON.parse(serviceJson) as { metadata?: { labels?: Record<string, string> } };
  return new Map(Object.entries(svc.metadata?.labels ?? {}));
}

/**
 * `--update-labels=…` for the labels of `wanted` the service does not carry
 * with that value; no flag when it carries them all.
 */
export function planLabels(
  live: ReadonlyMap<string, string>,
  wanted: Readonly<Record<string, string>>,
): string[] {
  const missing = Object.entries(wanted).filter(([key, value]) => live.get(key) !== value);
  return missing.length === 0
    ? []
    : [`--update-labels=${missing.map(([key, value]) => `${key}=${value}`).join(",")}`];
}

/**
 * `--max-instances=<most>` when the service may start more instances than
 * the connection budget has room for (#1463, #1772).
 *
 * As a ceiling (the default) it never raises the value: a lower live value
 * stays. An unset or unreadable value counts as above the ceiling. With
 * `opts.exact` the service gets exactly `most`, up or down: the caller
 * decided whose value it is (pool-budget-stack.ts `liveScaleOut`).
 *
 * @param opts.why what set the number, for the line the roll prints.
 * @param opts.liveMin the instances the revision keeps warm now
 *   ({@link liveMinInstances}). Cloud Run refuses a maximum below the
 *   minimum, so a minimum above the new maximum comes down with it in the
 *   same update.
 * @param opts.liveServiceMin the service-level minimum
 *   ({@link liveServiceMinInstances}); it comes down the same way, because
 *   instances kept warm beyond what may start are never what was meant.
 */
export function planMaxInstances(
  live: number | null,
  most: number,
  opts: {
    readonly why?: string;
    readonly liveMin?: number | null;
    readonly liveServiceMin?: number | null;
    readonly exact?: boolean;
  } = {},
): RollAdditionsPlan {
  const asIs = opts.exact ? live === most : live !== null && live <= most;
  if (asIs) return { ok: true, flags: [], changes: [] };
  const above = (min: number | null | undefined): min is number =>
    min !== null && min !== undefined && Number.isInteger(min) && min > most;
  const lowerMin = above(opts.liveMin);
  const lowerServiceMin = above(opts.liveServiceMin);
  return {
    ok: true,
    flags: [
      `--max-instances=${most}`,
      ...(lowerMin ? [`--min-instances=${most}`] : []),
      ...(lowerServiceMin ? [`--min=${most}`] : []),
    ],
    changes: [
      `max instances: ${live ?? "(default 100)"} → ${most}${opts.why ? ` (${opts.why})` : ""}`,
      ...(lowerMin ? [`min instances: ${opts.liveMin} → ${most} (no more than the maximum)`] : []),
      ...(lowerServiceMin
        ? [`service min instances: ${opts.liveServiceMin} → ${most} (no more than the maximum)`]
        : []),
    ],
  };
}

/**
 * Whether the service's revision template egresses into a VPC (Direct VPC
 * egress, the stacks' `vpcAccess.networkInterfaces`).
 */
export function liveDirectVpc(serviceJson: string): boolean {
  const svc = JSON.parse(serviceJson) as {
    spec?: { template?: { metadata?: { annotations?: Record<string, string> } } };
  };
  return Boolean(
    svc.spec?.template?.metadata?.annotations?.["run.googleapis.com/network-interfaces"],
  );
}

/**
 * #1328 — `--clear-network` when a service the contract keeps off the VPC
 * still egresses into it. The MCP-Auth-Proxy on gcp-firebase is the service
 * that was the gateway, which reached Cloud SQL's private IP that way; the
 * proxy talks to the admin's public URL only, so it loses the route to the
 * database's network together with its database credentials.
 */
export function planNoVpc(live: boolean): RollAdditionsPlan {
  if (!live) return { ok: true, flags: [], changes: [] };
  return {
    ok: true,
    flags: ["--clear-network"],
    changes: ["VPC egress (private ranges) → none"],
  };
}

/**
 * The single `gcloud run services update` that rolls a service to a new
 * image, its run SA and its env changes, so all land in one new revision.
 */
export function serviceRollArgs(roll: {
  readonly serviceName: string;
  readonly region: string;
  readonly projectId: string;
  readonly imageRef: string;
  /** The SA the new revision runs as (stack-contract.ts per-service SAs). */
  readonly serviceAccount: string;
  readonly envFlags: readonly string[];
  /** Resource changes (`--memory=…`) that ride the same revision. */
  readonly resourceFlags?: readonly string[];
  /** The admin's media volume ({@link planMediaVolume}), in the same revision. */
  readonly volumeFlags?: readonly string[];
}): string[] {
  return [
    "run",
    "services",
    "update",
    roll.serviceName,
    "--region",
    roll.region,
    "--project",
    roll.projectId,
    "--image",
    roll.imageRef,
    `--service-account=${roll.serviceAccount}`,
    ...roll.envFlags,
    ...(roll.resourceFlags ?? []),
    ...(roll.volumeFlags ?? []),
    "--quiet",
  ];
}

/**
 * Cloud Run checks at deploy time that the revision's SA can read every
 * secret it references. A `secretAccessor` binding upgrade added seconds
 * earlier (a new secret, the new gateway SA) can take a while to reach that
 * check, so the deploy fails with a permission error that resolves itself.
 */
const SECRET_ACCESS_PROPAGATING = /Permission denied on secret|secretmanager\.versions\.access/i;
const ROLL_RETRY_DELAYS_MS: readonly number[] = [10_000, 20_000, 30_000, 60_000];

/**
 * Run a roll (`serviceRollArgs`), retrying while it fails only because a
 * fresh secret binding has not propagated yet. Any other failure returns at
 * once.
 */
export async function rollService(
  args: string[],
  deps: { run?: GcloudRunner; sleep?: Sleep } = {},
): Promise<GcloudResult> {
  const run = deps.run ?? defaultGcloud;
  const sleep = deps.sleep ?? realSleep;
  let r = await run(args);
  for (const delay of ROLL_RETRY_DELAYS_MS) {
    if (r.ok || !SECRET_ACCESS_PROPAGATING.test(r.stderr)) break;
    await sleep(delay);
    r = await run(args);
  }
  return r;
}
