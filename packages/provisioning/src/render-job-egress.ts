// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — where the render job's traffic can go. Part of the render
 * job's setup (render-job-setup.ts): run on install and on every converge,
 * before the job is deployed into the network it checks.
 *
 * Why. A task renders a Stage's pages and holds an access token of the
 * job's account, valid up to an hour. With open internet egress, a task
 * that something in a page's content took over could send that token
 * anywhere, and from outside the token reads every run's objects in the
 * pipeline bucket (unpublished drafts included) and creates a later run's
 * outputs before its tasks do. So the job sends ALL its traffic into the
 * install's VPC (Cloud Run direct VPC egress, `--vpc-egress=all-traffic`),
 * where it reaches Google's APIs and nothing else:
 *
 *   - the subnet is the admin's, which both Google Cloud stacks create with
 *     Private Google Access on: a task without an external address reaches
 *     Cloud Storage through it. The metadata server (the task's token) and
 *     the VPC's DNS answer on 169.254.169.254;
 *   - the VPC has no Cloud NAT, so no address on the internet outside
 *     Google answers. Neither stack nor the CLI creates one; a NAT that
 *     covers the subnet (an operator added it) is refused here, because the
 *     job would reach the internet through it;
 *   - the VPC also holds Cloud SQL's private address (the stacks' private
 *     services peering) and the services' own. The firewall rule
 *     `caelo-<env>-render-deny-private` denies the job's network tag every
 *     private range at priority 0, the highest, so a task cannot open a
 *     connection to the database's port. A deny wins over an allow of the
 *     same priority, so no rule anyone adds opens a range again.
 *
 * What it costs: nothing. Direct VPC egress has no connector, a VPC
 * firewall rule without logging is free, and traffic to Cloud Storage in
 * the install's region is free.
 *
 * What it does not stop: a task still reaches every Google API with its
 * token, so data can leave through a Google service the attacker prepared
 * (a bucket in their own project that admits the job's account, say).
 * VPC Service Controls around the project would close that; it needs an
 * organization and an access policy, which a Caelo install does not have
 * (docs/dev/render-job.md, "Network: Google's APIs only").
 */

import type { LiveFirewallRule } from "./default-firewall.js";
import type { GcloudResult } from "./gcloud.js";
import type { GcloudRunner } from "./gcloud-retry.js";
import { renderEgressFirewallName, renderNetworkTag } from "./gcp-names.js";

/**
 * The private ranges the render job may not reach: RFC 1918 (the VPC's
 * subnets, and the private services range Cloud SQL's address comes from,
 * which Google allocates there when the stack names none) and the shared
 * address space, which a VPC may use too.
 */
export const RENDER_DENIED_RANGES = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
] as const;

/** The deny rule's priority: the highest there is. */
export const RENDER_EGRESS_FIREWALL_PRIORITY = 0;

/** Where the job's traffic goes: the admin's VPC and subnet, by short name. */
export interface RenderEgressTarget {
  readonly projectId: string;
  readonly region: string;
  /** Pulumi stack name (`production`). */
  readonly env: string;
  readonly network: string;
  readonly subnet: string;
}

export type RenderEgressResult =
  | { readonly ok: true; readonly done: string[] }
  | { readonly ok: false; readonly done: string[]; readonly error: string };

/** A firewall rule as `gcloud compute firewall-rules list --format=json` returns it. */
export type LiveRenderFirewallRule = LiveFirewallRule & {
  readonly priority?: number;
  readonly disabled?: boolean;
};

/** A Cloud Router as `gcloud compute routers list --format=json` returns it. */
interface LiveRouter {
  readonly name?: string;
  readonly region?: string;
  readonly network?: string;
  readonly nats?: readonly {
    readonly name?: string;
    readonly sourceSubnetworkIpRangesToNat?: string;
    readonly subnetworks?: readonly { readonly name?: string }[];
  }[];
}

/** The last segment of a resource URL or name. */
const tail = (ref: string | undefined): string => (ref ?? "").split("/").pop() ?? "";

const sameSet = (a: readonly string[] | undefined, b: readonly string[]): boolean =>
  (a ?? []).length === b.length && b.every((v) => (a ?? []).includes(v));

/**
 * Whether a live rule is exactly the rule {@link ensureRenderEgress}
 * creates. Anything narrower, wider, disabled, lower in priority or aimed
 * elsewhere is drift.
 */
export function isRenderEgressRule(
  rule: LiveRenderFirewallRule,
  target: Pick<RenderEgressTarget, "env" | "network">,
): boolean {
  return (
    tail(rule.network) === target.network &&
    rule.direction === "EGRESS" &&
    rule.priority === RENDER_EGRESS_FIREWALL_PRIORITY &&
    rule.disabled !== true &&
    (rule.allowed ?? []).length === 0 &&
    JSON.stringify(rule.denied ?? []) === JSON.stringify([{ IPProtocol: "all" }]) &&
    sameSet(rule.destinationRanges, RENDER_DENIED_RANGES) &&
    sameSet(rule.targetTags, [renderNetworkTag(target.env)]) &&
    (rule.sourceRanges ?? []).length === 0 &&
    (rule.sourceTags ?? []).length === 0 &&
    (rule.sourceServiceAccounts ?? []).length === 0 &&
    (rule.targetServiceAccounts ?? []).length === 0
  );
}

/** The `gcloud compute firewall-rules create` argv of the deny rule. */
export function renderEgressFirewallCreateArgs(
  target: Pick<RenderEgressTarget, "projectId" | "env" | "network">,
): string[] {
  return [
    "compute",
    "firewall-rules",
    "create",
    renderEgressFirewallName(target.env),
    `--project=${target.projectId}`,
    `--network=${target.network}`,
    "--direction=EGRESS",
    "--action=DENY",
    "--rules=all",
    `--destination-ranges=${RENDER_DENIED_RANGES.join(",")}`,
    `--target-tags=${renderNetworkTag(target.env)}`,
    `--priority=${RENDER_EGRESS_FIREWALL_PRIORITY}`,
    "--description=Caelo render job: no private address in the VPC (Cloud SQL, services); it reaches Google APIs only",
    "--quiet",
    "--format=none",
  ];
}

/** `stdout` as a JSON array, or null when it is not one. */
function jsonArray<T>(stdout: string): T[] | null {
  try {
    const parsed: unknown = JSON.parse(stdout.trim() === "" ? "[]" : stdout);
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

/**
 * Check that the subnet reaches Google's APIs and nothing else on the
 * internet, and put the deny rule in place. Never throws for a gcloud
 * failure.
 */
export async function ensureRenderEgress(
  target: RenderEgressTarget,
  run: GcloudRunner,
): Promise<RenderEgressResult> {
  const { projectId, region, network, subnet, env } = target;
  const project = `--project=${projectId}`;
  const done: string[] = [];
  const fail = (step: string, r: GcloudResult): RenderEgressResult => ({
    ok: false,
    done,
    error: `${step}: ${r.stderr.trim()}`,
  });
  const refuse = (error: string): RenderEgressResult => ({ ok: false, done, error });

  // 1. Private Google Access on the subnet: the task's only way to its bucket.
  const sub = await run([
    "compute",
    "networks",
    "subnets",
    "describe",
    subnet,
    `--region=${region}`,
    project,
    "--format=json(name,network,privateIpGoogleAccess)",
  ]);
  if (!sub.ok) return fail(`read the subnet ${subnet}`, sub);
  let described: { readonly network?: unknown; readonly privateIpGoogleAccess?: unknown };
  try {
    described = JSON.parse(sub.stdout) as typeof described;
  } catch {
    return refuse(`unexpected output reading the subnet ${subnet}: ${sub.stdout.slice(0, 200)}`);
  }
  const subnetNetwork = typeof described.network === "string" ? tail(described.network) : "";
  if (subnetNetwork !== network) {
    return refuse(
      `the subnet ${subnet} is in the network ${subnetNetwork || "(none)"}, not in ${network}, the admin's; the render job takes the admin's network and subnet`,
    );
  }
  if (described.privateIpGoogleAccess !== true) {
    return refuse(
      `Private Google Access is off on the subnet ${subnet}. The render job sends all its traffic through that subnet, so its tasks could not reach their bucket. Turn it on again (gcloud compute networks subnets update ${subnet} --region=${region} ${project} --enable-private-ip-google-access; the install's stack sets it) and run upgrade again`,
    );
  }
  done.push(`subnet ${subnet}: Private Google Access on`);

  // 2. No Cloud NAT on the subnet: with one, the job would reach the internet.
  const routers = await run(["compute", "routers", "list", project, "--format=json"]);
  if (!routers.ok) return fail(`list the Cloud Routers of project ${projectId}`, routers);
  const live = jsonArray<LiveRouter>(routers.stdout);
  if (live === null) {
    return refuse(
      `unexpected output from gcloud compute routers list: ${routers.stdout.slice(0, 200)}`,
    );
  }
  for (const router of live) {
    if (tail(router.network) !== network || tail(router.region) !== region) continue;
    for (const nat of router.nats ?? []) {
      const covers =
        (nat.sourceSubnetworkIpRangesToNat ?? "").startsWith("ALL_SUBNETWORKS") ||
        (nat.subnetworks ?? []).some((s) => tail(s.name) === subnet);
      if (covers) {
        return refuse(
          `the Cloud NAT ${nat.name ?? "(unnamed)"} on the router ${router.name ?? "(unnamed)"} gives the subnet ${subnet} internet access. The render job sends all its traffic through that subnet and must reach Google's APIs only. Limit the NAT to other subnets or remove it, then run upgrade again`,
        );
      }
    }
  }
  done.push(`network ${network}: no Cloud NAT on the subnet ${subnet}`);

  // 3. The deny rule: absent, it is created; of any other shape, it is
  //    deleted and created anew (direction, action and network cannot be
  //    updated in place, and one path for every drift keeps this short).
  const name = renderEgressFirewallName(env);
  const listed = await run([
    "compute",
    "firewall-rules",
    "list",
    project,
    `--filter=name=${name}`,
    "--format=json",
  ]);
  if (!listed.ok) return fail(`read the firewall rule ${name}`, listed);
  const rules = jsonArray<LiveRenderFirewallRule>(listed.stdout);
  if (rules === null) {
    return refuse(
      `unexpected output from gcloud compute firewall-rules list: ${listed.stdout.slice(0, 200)}`,
    );
  }
  const existing = rules.find((r) => r.name === name);
  if (existing && isRenderEgressRule(existing, target)) {
    done.push(`firewall rule ${name}: the job reaches no private address`);
    return { ok: true, done };
  }
  if (existing) {
    const del = await run(["compute", "firewall-rules", "delete", name, project, "--quiet"]);
    if (!del.ok) return fail(`delete the firewall rule ${name}, which was changed`, del);
    done.push(`firewall rule ${name}: changed, deleted`);
  }
  const created = await run(renderEgressFirewallCreateArgs(target));
  if (!created.ok) return fail(`create the firewall rule ${name}`, created);
  done.push(`firewall rule ${name}: the job reaches no private address`);
  return { ok: true, done };
}
