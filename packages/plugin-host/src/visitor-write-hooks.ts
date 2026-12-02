// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — what runs after a visitor's write succeeded.
 *
 * The gateway runs a public write operation's declaration (core code,
 * `public-run-host.ts`). When it stored a row, or a core block ran, every
 * registered hook gets the event before the gateway answers: the mail
 * framework (part C) sends the plugin's declared mails from here, inside
 * the request, because the gateway's CPU is throttled after the answer.
 *
 * A hook never changes the visitor's answer. The row is stored already, so
 * a failed hook is recorded and reported, never thrown at the visitor.
 * Hooks run one after another in registration order, each awaited, so a
 * hook's own time bound is the caller's to set.
 */

import type { PluginContextTier1 } from "@caelo-cms/plugin-sdk";

/** A row the declaration stored. */
export interface VisitorInsertedRow {
  /** The plugin table the row went into. */
  readonly table: string;
  /** The row's id, as the insert returned it. */
  readonly id: string;
  /** The values the declaration wrote (after the visitor's input was resolved). */
  readonly values: Readonly<Record<string, unknown>>;
}

/**
 * A mail a core block of manifest format 2 names (signup, password reset,
 * double opt-in): one of the plugin's declared `mails`, `on: { send: true }`.
 * The mail framework sends it; the block never sends itself.
 */
export interface BlockMail {
  /** The mail's name in the plugin's `mails`. */
  readonly mail: string;
  /** The address it goes to: the one the visitor typed, normalised. */
  readonly to: string;
  /** The token the mail's link carries; the host signs the link over it. */
  readonly token?: string;
}

/** One successful visitor write. */
export interface VisitorWriteEvent {
  readonly pluginId: string;
  readonly pluginSlug: string;
  /** The public operation's name. */
  readonly operation: string;
  /**
   * The row an `insert` run stored; null for a core block (which reports
   * what it did through its own declaration). A honeypot answer, an
   * `onlyIf` switch or a `drop` pattern stores nothing and fires no event.
   */
  readonly inserted: VisitorInsertedRow | null;
  /** The mails a format-2 block named, in order; empty for every other run. */
  readonly blockMails: readonly BlockMail[];
  /** The visitor's input, after the contract checks (captcha, input schema). */
  readonly args: unknown;
  /** What the operation answers the visitor. */
  readonly answer: unknown;
  /** The visitor call's context, for a hook that reads the plugin's released data. */
  readonly ctx: PluginContextTier1;
}

/** A hook. It may throw; the runner records the failure and goes on. */
export type VisitorWriteHook = (event: VisitorWriteEvent) => Promise<void>;

/** A hook that threw, with what it threw. */
export interface VisitorWriteHookFailure {
  readonly hook: string;
  readonly error: unknown;
}

const hooks = new Map<string, VisitorWriteHook>();

/**
 * Register `hook` under `name`. Registering the same function again is a
 * no-op, so a module that registers at import time stays idempotent.
 *
 * @throws when another function holds `name`: two packages would each
 *   believe they own it.
 */
export function registerVisitorWriteHook(name: string, hook: VisitorWriteHook): void {
  const existing = hooks.get(name);
  if (existing !== undefined && existing !== hook) {
    throw new Error(`visitor write hook "${name}" is registered already, by another function`);
  }
  hooks.set(name, hook);
}

/** Remove the hook registered under `name`, if any. */
export function unregisterVisitorWriteHook(name: string): void {
  hooks.delete(name);
}

/** The names of the registered hooks, in the order they run. */
export function visitorWriteHookNames(): string[] {
  return [...hooks.keys()];
}

/**
 * Run every hook for `event`, in registration order. Never throws: each
 * failure is logged with the plugin and operation and returned, so the
 * caller answers the visitor as if nothing failed.
 */
export async function runVisitorWriteHooks(
  event: VisitorWriteEvent,
): Promise<VisitorWriteHookFailure[]> {
  const failures: VisitorWriteHookFailure[] = [];
  for (const [name, hook] of [...hooks]) {
    try {
      await hook(event);
    } catch (error) {
      failures.push({ hook: name, error });
      console.error(
        `visitor write hook "${name}" failed after ${event.pluginSlug}.${event.operation}:`,
        error,
      );
    }
  }
  return failures;
}
