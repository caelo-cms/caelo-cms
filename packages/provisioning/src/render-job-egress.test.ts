// SPDX-License-Identifier: MPL-2.0

/**
 * Where the render job's traffic can go (render-job-egress.ts), against a
 * fake gcloud: the subnet must have Private Google Access and no Cloud NAT,
 * and the rule that denies the job every private address is created,
 * left alone when it is exactly right, and replaced when anything about it
 * changed.
 */

import { describe, expect, it } from "bun:test";
import type { LiveFirewallRule } from "./default-firewall.js";
import type { GcloudResult } from "./gcloud.js";
import { renderEgressFirewallName, renderNetworkTag } from "./gcp-names.js";
import {
  ensureRenderEgress,
  isRenderEgressRule,
  RENDER_DENIED_RANGES,
  RENDER_EGRESS_FIREWALL_PRIORITY,
  type RenderEgressTarget,
  renderEgressFirewallCreateArgs,
} from "./render-job-egress.js";

const ok = (stdout = ""): GcloudResult => ({ ok: true, stdout, stderr: "", exitCode: 0 });
const fail = (stderr: string): GcloudResult => ({ ok: false, stdout: "", stderr, exitCode: 1 });

const NETWORK = "caelo-production-vpc-1a2b3c4";
const SUBNET = "caelo-production-subnet-5d6e7f8";
const COMPUTE = "https://www.googleapis.com/compute/v1/projects/acme";
const RULE = renderEgressFirewallName("production");
const TAG = renderNetworkTag("production");

const TARGET: RenderEgressTarget = {
  projectId: "acme",
  region: "europe-west1",
  env: "production",
  network: NETWORK,
  subnet: SUBNET,
};

const subnetJson = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    name: SUBNET,
    network: `${COMPUTE}/global/networks/${NETWORK}`,
    privateIpGoogleAccess: true,
    ...over,
  });

/** The rule exactly as the setup creates it, as gcloud lists it. */
const GOOD_RULE: LiveFirewallRule & { priority: number; disabled: boolean } = {
  name: RULE,
  network: `${COMPUTE}/global/networks/${NETWORK}`,
  direction: "EGRESS",
  priority: 0,
  disabled: false,
  denied: [{ IPProtocol: "all" }],
  destinationRanges: [...RENDER_DENIED_RANGES],
  targetTags: [TAG],
};

const router = (nats: unknown[], over: Record<string, unknown> = {}) => ({
  name: "router-1",
  region: `${COMPUTE}/regions/europe-west1`,
  network: `${COMPUTE}/global/networks/${NETWORK}`,
  nats,
  ...over,
});

function fakeGcloud(overrides: [RegExp, GcloudResult][] = []) {
  const calls: string[] = [];
  const rules: [RegExp, GcloudResult][] = [
    ...overrides,
    [/^compute networks subnets describe /, ok(subnetJson())],
    [/^compute routers list /, ok("[]")],
    [/^compute firewall-rules list /, ok("[]")],
  ];
  const run = async (args: string[]) => {
    const line = args.join(" ");
    calls.push(line);
    return rules.find(([re]) => re.test(line))?.[1] ?? ok("");
  };
  return { run, calls };
}

const writes = (calls: string[]) =>
  calls.filter((c) => /^compute firewall-rules (create|delete|update) /.test(c));

describe("ensureRenderEgress", () => {
  it("checks the admin's subnet and creates the deny rule on a fresh install", async () => {
    const { run, calls } = fakeGcloud();
    const r = await ensureRenderEgress(TARGET, run);
    expect(r.ok).toBe(true);
    expect(calls[0]).toBe(
      `compute networks subnets describe ${SUBNET} --region=europe-west1 --project=acme --format=json(name,network,privateIpGoogleAccess)`,
    );
    expect(writes(calls)).toEqual([renderEgressFirewallCreateArgs(TARGET).join(" ")]);
  });

  it("denies the job's tag every private range at the highest priority, and nothing else", () => {
    const args = renderEgressFirewallCreateArgs(TARGET);
    const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
    expect(args[3]).toBe("caelo-production-render-deny-private");
    expect(flag("network")).toBe(NETWORK);
    expect(flag("direction")).toBe("EGRESS");
    expect(flag("action")).toBe("DENY");
    expect(flag("rules")).toBe("all");
    expect(flag("target-tags")).toBe("caelo-production-render");
    expect(flag("priority")).toBe("0");
    expect(RENDER_EGRESS_FIREWALL_PRIORITY).toBe(0);
    // RFC 1918 (the subnets and Cloud SQL's private services range) and the
    // shared address space. The metadata server and the VPC's DNS
    // (169.254.169.254) and Google's APIs (public addresses) stay reachable.
    expect(flag("destination-ranges")?.split(",")).toEqual([
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "100.64.0.0/10",
    ]);
    expect(args.some((a) => a.startsWith("--allow"))).toBe(false);
    expect(args.some((a) => a.startsWith("--source-"))).toBe(false);
  });

  it("leaves the rule alone when it is exactly right", async () => {
    const { run, calls } = fakeGcloud([
      [/^compute firewall-rules list /, ok(JSON.stringify([GOOD_RULE]))],
    ]);
    expect((await ensureRenderEgress(TARGET, run)).ok).toBe(true);
    expect(writes(calls)).toEqual([]);
    expect(calls.find((c) => c.startsWith("compute firewall-rules list"))).toContain(
      `--filter=name=${RULE}`,
    );
  });

  it("replaces a rule anyone changed: narrowed, disabled, outranked, retargeted, turned into an allow", async () => {
    const drifts: Record<string, Record<string, unknown>> = {
      "a range dropped": { destinationRanges: ["192.168.0.0/16"] },
      disabled: { disabled: true },
      "a lower priority": { priority: 1000 },
      "another tag": { targetTags: ["caelo-production-capture"] },
      "a service-account target": { targetServiceAccounts: ["x@acme.iam.gserviceaccount.com"] },
      "a source range": { sourceRanges: ["10.20.0.0/24"] },
      "an allow": { denied: undefined, allowed: [{ IPProtocol: "all" }] },
      "a port only": { denied: [{ IPProtocol: "tcp", ports: ["5432"] }] },
      "another network": { network: `${COMPUTE}/global/networks/default` },
      ingress: { direction: "INGRESS" },
    };
    for (const [why, change] of Object.entries(drifts)) {
      const drifted = { ...GOOD_RULE, ...change };
      expect([why, isRenderEgressRule(drifted, TARGET)]).toEqual([why, false]);
      const { run, calls } = fakeGcloud([
        [/^compute firewall-rules list /, ok(JSON.stringify([drifted]))],
      ]);
      const r = await ensureRenderEgress(TARGET, run);
      expect([why, r.ok]).toEqual([why, true]);
      expect([why, writes(calls)]).toEqual([
        why,
        [
          `compute firewall-rules delete ${RULE} --project=acme --quiet`,
          renderEgressFirewallCreateArgs(TARGET).join(" "),
        ],
      ]);
    }
    expect(isRenderEgressRule(GOOD_RULE, TARGET)).toBe(true);
  });

  it("refuses a subnet without Private Google Access: the tasks could not reach their bucket", async () => {
    const { run, calls } = fakeGcloud([
      [/^compute networks subnets describe /, ok(subnetJson({ privateIpGoogleAccess: false }))],
    ]);
    const r = await ensureRenderEgress(TARGET, run);
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringContaining("--enable-private-ip-google-access"),
    });
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a subnet in another network than the admin's", async () => {
    const { run } = fakeGcloud([
      [
        /^compute networks subnets describe /,
        ok(subnetJson({ network: `${COMPUTE}/global/networks/default` })),
      ],
    ]);
    expect(await ensureRenderEgress(TARGET, run)).toMatchObject({
      ok: false,
      error: expect.stringContaining("is in the network default"),
    });
  });

  it("refuses when a Cloud NAT gives the subnet the internet, and names it", async () => {
    for (const nat of [
      { name: "all", sourceSubnetworkIpRangesToNat: "ALL_SUBNETWORKS_ALL_IP_RANGES" },
      { name: "primary", sourceSubnetworkIpRangesToNat: "ALL_SUBNETWORKS_ALL_PRIMARY_IP_RANGES" },
      {
        name: "listed",
        sourceSubnetworkIpRangesToNat: "LIST_OF_SUBNETWORKS",
        subnetworks: [{ name: `${COMPUTE}/regions/europe-west1/subnetworks/${SUBNET}` }],
      },
    ]) {
      const { run, calls } = fakeGcloud([
        [/^compute routers list /, ok(JSON.stringify([router([nat])]))],
      ]);
      const r = await ensureRenderEgress(TARGET, run);
      expect(r).toMatchObject({
        ok: false,
        error: expect.stringContaining(`Cloud NAT ${nat.name} on the router router-1`),
      });
      expect(writes(calls)).toEqual([]);
    }
  });

  it("does not mind a NAT that cannot reach the subnet: other subnets, another region, another network", async () => {
    const other = {
      name: "other",
      sourceSubnetworkIpRangesToNat: "LIST_OF_SUBNETWORKS",
      subnetworks: [{ name: `${COMPUTE}/regions/europe-west1/subnetworks/vms` }],
    };
    const all = { name: "all", sourceSubnetworkIpRangesToNat: "ALL_SUBNETWORKS_ALL_IP_RANGES" };
    const { run } = fakeGcloud([
      [
        /^compute routers list /,
        ok(
          JSON.stringify([
            router([other]),
            router([all], { region: `${COMPUTE}/regions/us-central1` }),
            router([all], { network: `${COMPUTE}/global/networks/default` }),
            router([]),
          ]),
        ),
      ],
    ]);
    expect((await ensureRenderEgress(TARGET, run)).ok).toBe(true);
  });

  it("stops with the step that failed and never reads an answer it does not understand as empty", async () => {
    const failing: [RegExp, GcloudResult, string][] = [
      [/^compute networks subnets describe /, fail("NOT_FOUND"), `read the subnet ${SUBNET}`],
      [/^compute routers list /, fail("PERMISSION_DENIED"), "list the Cloud Routers"],
      [/^compute routers list /, ok("{}"), "unexpected output from gcloud compute routers list"],
      [
        /^compute firewall-rules list /,
        fail("PERMISSION_DENIED"),
        `read the firewall rule ${RULE}`,
      ],
      [
        /^compute firewall-rules list /,
        ok("{}"),
        "unexpected output from gcloud compute firewall-rules list",
      ],
      [
        /^compute firewall-rules create /,
        fail("PERMISSION_DENIED"),
        `create the firewall rule ${RULE}`,
      ],
    ];
    for (const [re, answer, says] of failing) {
      const { run } = fakeGcloud([[re, answer]]);
      expect(await ensureRenderEgress(TARGET, run)).toMatchObject({
        ok: false,
        error: expect.stringContaining(says),
      });
    }
  });
});
