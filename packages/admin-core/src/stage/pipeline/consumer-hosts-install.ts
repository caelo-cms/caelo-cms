// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the host parts of the install's
 * consumers (`consumer-hosts.ts`), registered once in the admin. Never
 * loaded in a shard: a host part writes to the database.
 */

let installed = false;

/** Register the host parts of the install's consumers, once per process. */
export function installConsumerHosts(): void {
  if (installed) return;
  installed = true;
  // A host part is added here with one line: registerConsumerHost(theHost).
}
