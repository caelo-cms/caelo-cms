// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — what runs after a plugin operation succeeded in the admin.
 *
 * `dispatch.ts` runs a plugin's operation, records the audit row, and then
 * hands the outcome to every registered hook. One hook per concern: the
 * re-bake marks of the baked-data triggers (`baked-data-operation-hook.ts`),
 * and later the page-data marks (part B) and the admin-side mails of an
 * operation (part C). Dispatch itself names none of them.
 *
 * Only the admin runs these hooks. A public-side host (the gateway) records
 * an untrusted hint instead and answers the visitor; its own after-write
 * work is the visitor-write hooks (`visitor-write-hooks.ts`). A preview or
 * a render call writes nothing and runs no hook.
 *
 * The operation happened already, so a hook's failure is not the caller's.
 * It is recorded under the plugin (`plugin_errors`, #1008), with the text
 * the hook threw, and the caller still gets the operation's success.
 */

import type { PluginInvocation } from "@caelo-cms/plugin-sdk";
import type { LoadedPlugin, PluginHostInfra } from "./dispatch.js";
import { recordPluginError } from "./runtime-health.js";

/** One operation that succeeded in the admin. */
export interface OperationSuccessEvent {
  readonly plugin: LoadedPlugin;
  /** The operation's name, without the plugin slug. */
  readonly operation: string;
  /** The input the caller passed. */
  readonly args: unknown;
  /** What the operation returned. */
  readonly result: unknown;
  /** The host's adapter and registry, for a hook that writes through the Query API. */
  readonly infra: PluginHostInfra;
  /** The actor the host acts as for its own writes. */
  readonly systemActorId: string;
  /** Who called, and from where (a chat's work waits on its branch: mails skip it). */
  readonly invocation: PluginInvocation;
}

/**
 * A hook. It may throw: the runner records the thrown error under the
 * plugin, so the message should say what did not happen and what fixes it.
 */
export type OperationHook = (event: OperationSuccessEvent) => Promise<void>;

/** A hook that threw, with what it threw. */
export interface OperationHookFailure {
  readonly hook: string;
  readonly error: unknown;
}

const hooks = new Map<string, OperationHook>();

/**
 * Register `hook` under `name`. Registering the same function again is a
 * no-op, so a bootstrap that runs twice stays idempotent.
 *
 * @throws when another function holds `name`: two packages would each
 *   believe they own it.
 */
export function registerOperationHook(name: string, hook: OperationHook): void {
  const existing = hooks.get(name);
  if (existing !== undefined && existing !== hook) {
    throw new Error(`operation hook "${name}" is registered already, by another function`);
  }
  hooks.set(name, hook);
}

/** Remove the hook registered under `name`, if any. */
export function unregisterOperationHook(name: string): void {
  hooks.delete(name);
}

/** The names of the registered hooks, in the order they run. */
export function operationHookNames(): string[] {
  return [...hooks.keys()];
}

/**
 * Run every hook for `event`, in registration order. Never throws: each
 * failure is recorded under the plugin (phase `operation`) and returned.
 * When even the record fails, the process log keeps both errors.
 */
export async function runOperationHooks(
  event: OperationSuccessEvent,
): Promise<OperationHookFailure[]> {
  const failures: OperationHookFailure[] = [];
  for (const [name, hook] of [...hooks]) {
    try {
      await hook(event);
    } catch (error) {
      failures.push({ hook: name, error });
      try {
        await recordPluginError({
          infra: event.infra,
          systemActorId: event.systemActorId,
          slug: event.plugin.slug,
          pluginId: event.plugin.pluginId,
          phase: "operation",
          error,
        });
      } catch (recordError) {
        console.error(
          `[plugin-host] operation hook "${name}" failed after ${event.plugin.slug}.${event.operation}, and the failure was not recorded:`,
          error,
          recordError,
        );
      }
    }
  }
  return failures;
}
