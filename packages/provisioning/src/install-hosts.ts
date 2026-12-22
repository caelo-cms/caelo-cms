// SPDX-License-Identifier: MPL-2.0

/**
 * What the installer's summary says about the two hosts besides the website:
 * the protected staging site and the admin.
 *
 * Both summaries (the terminal install's and the install job's launcher) print
 * these lines, so neither can leave a host out: the launcher used to read the
 * stack's outputs only, which never carry the staging host's records, and
 * said nothing about staging or `admin.<domain>` at all.
 */

import { dnsRecordLine, type InstallDnsRecord } from "./dns/groups.js";
import { selfCommand } from "./self-command.js";

/** What the install found out about the staging host. */
export interface StagingHostResult {
  readonly host: string;
  /** The records it needs; empty when none were reported. */
  readonly records: readonly InstallDnsRecord[];
  /** Why the staging gateway was not set up; null when it was. */
  readonly problem: string | null;
}

/**
 * Why staging was not set up, as the install recorded it. Nothing updates that
 * record later (`upgrade` repairs staging without it), so the lines say when
 * it was true and where the current state is.
 */
export function stagingProblemLines(problem: string): string[] {
  return [
    `When the install ran, staging could not be set up: ${problem}`,
    `The website works without it. To set it up: ${selfCommand("upgrade")}`,
    `If you did that since, its DNS records are under Settings → Updates, and ${selfCommand("staging-domain", "enable")} prints them.`,
  ];
}

/** The staging host's block: its address, its DNS records or why there are none. */
export function stagingHostLines(staging: StagingHostResult, projectId: string): string[] {
  const { host, records, problem } = staging;
  const lines = [`Staging: https://${host} (protected; serves pages after the first Stage)`];
  if (problem !== null) {
    return [...lines, ...stagingProblemLines(problem).map((l) => `  ${l}`)];
  }
  if (records.length === 0) {
    return [
      ...lines,
      "  No DNS records were reported: the host already points here, or this install ran with an older release.",
      `  To print what it needs: ${selfCommand("staging-domain", "enable")}`,
      `  (from another machine first: ${selfCommand("attach", "--project", projectId)})`,
    ];
  }
  const width = Math.max(...records.map((r) => r.hostname.length));
  return [...lines, "  Set now:", ...records.map((r) => `  ${dnsRecordLine(r, width)}`)];
}

/**
 * The admin's block. On `gcp` the load balancer serves `admin.<domain>` and
 * its record is in the website's list; on `gcp-firebase` the name is bound by
 * a command, because Google maps it only for a verified owner of the domain.
 */
export function adminHostLines(args: {
  readonly provider: string;
  readonly domain: string;
  /** The address the admin answers on now. */
  readonly adminUrl: string;
}): string[] {
  const { provider, domain, adminUrl } = args;
  const lines = [`Admin: ${adminUrl}`];
  if (provider !== "gcp-firebase") return lines;
  return [
    ...lines,
    `  This address keeps working. For https://admin.${domain} run:`,
    `    ${selfCommand("admin-domain", "enable")}`,
    "  It confirms with Google that the domain is yours, prints the CNAME record to set",
    "  and waits for the certificate.",
  ];
}

/**
 * Why a catch-all record is not enough: DNS answers a name from `*` only
 * while the name has no record of its own, of any type. Setting staging's TXT
 * record alone therefore takes away the address the catch-all gave it.
 */
export function catchAllLines(domain: string): string[] {
  return [
    `A catch-all record (*.${domain}) does not cover these hosts: it stops applying to a name`,
    "as soon as that name has a record of its own. Set every record listed above.",
  ];
}
