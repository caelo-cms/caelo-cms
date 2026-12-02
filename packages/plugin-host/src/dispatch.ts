// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-host/dispatch — invoke a Tier-1 plugin operation.
 *
 * The route handler / API gateway / chat-runner / scheduler all funnel through
 * `runPluginOperation`. It looks up the plugin's frozen spec, validates that
 * the operation is declared, builds the per-call ctx via `makePluginContext`,
 * and calls the operation handler.
 *
 * Operation results are returned verbatim — no schema validation here (the
 * plugin author is responsible for its own input/output Zod gates inside the
 * operation handler).
 */

import { createHash } from "node:crypto";
import {
  type DeclaredMailSend,
  type DeclaredMailSendResult,
  isPublicOperationBusyError,
  isPublicOperationError,
  type PageUrlStyle,
  type PluginContext,
  type PluginContextTier1,
  type PluginDefinition,
  type PluginImageCapabilities,
  type PluginInvocation,
  type PluginProvenance,
  type PublicOperationDef,
  publicOperationOf,
} from "@caelo-cms/plugin-sdk";
import {
  type DatabaseAdapter,
  joinHeldTransaction,
  type OperationRegistry,
  withCancellation,
} from "@caelo-cms/query-api";
import type { LiveBuildUrls, RenderImportView } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { bakedDataPageIds, bakedDataTrigger } from "./baked-data-pages.js";
import { type ExternalApproval, operatorHasPermission } from "./external-authorization.js";
import { refuseUnsignedMailLink } from "./mail/link.js";
import { refuseMailUnsubscribeCall } from "./mail-link-token.js";
import { runOperationHooks } from "./operation-hooks.js";
import { previewContext } from "./preview-context.js";
import type { PluginRowLocker } from "./private-storage.js";
import { refusePublicCall, VISITOR_MESSAGE_MAX, visitorSafeResult } from "./public-contract.js";
import { runDeclaredPublicOperation } from "./public-run-host.js";
import {
  emitPublicPluginOpEvent,
  isProjectionNotPublished,
  isPublicSideHost,
  unpublishedRegistryError,
} from "./published-state.js";
import type { PluginRenderFailure } from "./render-failures.js";
import { recordPluginError } from "./runtime-health.js";
import {
  SANDBOX_ANSWER_BYTES,
  SANDBOX_KIND,
  type SandboxKind,
  type SandboxKindCarrier,
} from "./sandbox-kind.js";
import { format2Tables } from "./tables/definition.js";
import { isTooManyTodayError } from "./tables/door.js";
import { consumeExternalToolApproval } from "./tool-approval-binding.js";
import type { AIProvider } from "./types.js";

/** Runtime registry of loaded Tier-1 plugins. Loader writes here at startup;
 *  dispatch reads. Disable removes the entry; re-enable adds it back. */
class LoadedPluginsRegistry {
  readonly #byId = new Map<string, LoadedPlugin>();
  readonly #bySlug = new Map<string, LoadedPlugin>();

  set(plugin: LoadedPlugin): void {
    this.#byId.set(plugin.pluginId, plugin);
    this.#bySlug.set(plugin.slug, plugin);
  }

  bySlug(slug: string): LoadedPlugin | undefined {
    return this.#bySlug.get(slug);
  }

  byId(id: string): LoadedPlugin | undefined {
    return this.#byId.get(id);
  }

  unload(slug: string): void {
    const p = this.#bySlug.get(slug);
    if (!p) return;
    this.#byId.delete(p.pluginId);
    this.#bySlug.delete(slug);
  }

  all(): ReadonlyArray<LoadedPlugin> {
    return [...this.#bySlug.values()];
  }

  reset(): void {
    this.#byId.clear();
    this.#bySlug.clear();
  }
}

export interface LoadedPlugin {
  readonly externalApproval?: ExternalApproval;
  readonly pluginId: string;
  readonly slug: string;
  readonly version: string;
  readonly tier: 1 | 2;
  /** #388 — the trust axis. `release-signed` = manifest carried a
   *  verified Ed25519 signature (disk-shipped core plugins; also the
   *  ephemeral-signed test path). `runtime-authored` = submitted at
   *  runtime, validator + Owner-activation gated, never signed.
   *  Provenance caps grantable capabilities; `tier` is its persisted
   *  encoding (derived trust, not a parallel interface). */
  readonly provenance: PluginProvenance;
  readonly definition: PluginDefinition<PluginContext> | PluginDefinition<PluginContextTier1>;
  /** Per-plugin actor row id — set as caelo.actor_id when the plugin's
   *  operations write through the Query API. */
  readonly pluginActorId: string;
}

export const loadedPlugins = new LoadedPluginsRegistry();

/**
 * Audit fix #2 — soft-disabled set. Disable doesn't unload the plugin's
 * spec from the host (so re-enable is fast), but tools / workers /
 * dispatch all respect this set. The `plugins.disable` op writes the
 * DB row + calls `setPluginDisabled(slug, true)`; `plugins.activate`
 * after disabled clears the flag. No process restart needed.
 */
const disabledSlugs = new Set<string>();

let toolSurfaceGeneration = 0;

/**
 * #1253 — a counter that moves whenever the plugin tools the AI can call
 * may have changed (a plugin's tools registered or removed, a plugin
 * disabled or re-enabled). A catalogue built from them is valid exactly
 * as long as this number stays the same, so it can be built once and
 * reused instead of rebuilt on every MCP request.
 */
export function pluginToolSurfaceGeneration(): number {
  return toolSurfaceGeneration;
}

/** Host-internal: the plugin tool surface changed ({@link pluginToolSurfaceGeneration}). */
export function bumpPluginToolSurfaceGeneration(): void {
  toolSurfaceGeneration += 1;
}

export function setPluginDisabled(slug: string, disabled: boolean): void {
  if (disabled) disabledSlugs.add(slug);
  else disabledSlugs.delete(slug);
  bumpPluginToolSurfaceGeneration();
}

export function isPluginDisabled(slug: string): boolean {
  return disabledSlugs.has(slug);
}

export function resetDisabledSet(): void {
  disabledSlugs.clear();
  bumpPluginToolSurfaceGeneration();
}

/** Bag of host machinery passed to the capability factory. Bootstrap
 *  injects these from the host process (apps/admin) so plugin-host stays
 *  free of upward circular imports on @caelo-cms/admin-core. */
export interface PluginHostInfra {
  /** #530 — the original bytes of a site media asset, by storage key. */
  readonly siteMediaBytes?: (storageKey: string) => Promise<Uint8Array>;
  /** Local image processing, with no provider or network access. */
  readonly imageTransform?: (input: {
    bytes: Uint8Array;
    width: number;
    height: number;
    quality: number;
  }) => Promise<{ bytes: Uint8Array; width: number; height: number }>;
  readonly imageProvider?: {
    describe(): Promise<{
      model: string;
      maxCostMicrocents: number;
      imageSizes: readonly string[];
      capabilities: PluginImageCapabilities;
    }>;
    generate(input: {
      model: string;
      prompt: string;
      imageSize: "1K" | "2K" | "4K";
      references: readonly { data: Uint8Array; mediaType: string }[];
      /** #528 — the image to change; references then guide the edit. */
      editSource?: { data: Uint8Array; mediaType: string };
      /** #528 — PNG marking where the edit may change the source. */
      mask?: { data: Uint8Array; mediaType: "image/png" };
    }): Promise<{
      bytes: Uint8Array;
      width: number;
      height: number;
      costMicrocents: number;
      durationMs: number;
    }>;
  };
  readonly adapter: DatabaseAdapter;
  /**
   * #1329 — the staging site's public database (cms_public_staging) as a
   * public-only adapter connected as admin_role: every load provisions a
   * plugin's public tables there too (public-schemas.ts). The admin process
   * always has one (apps/admin query.ts refuses to start without it);
   * tests and tooling that never touch the staging database leave it out.
   */
  readonly stagingAdapter?: DatabaseAdapter;
  readonly registry: OperationRegistry;
  /** Optional — only required if any active plugin requested `ai_provider`. */
  readonly aiProvider?: AIProvider;
  /** P12 PR1.3 — optional outbound email transport. When omitted,
   *  ctx.email.send falls back to a no-op stderr stub. */
  readonly emailTransport?: EmailTransport;
  /**
   * #1432 — what unsubscribe links need. Admin side: the live origin (null
   * without a base URL) and the key, from cms_admin. Gateway: the key as the
   * admin published it, and no origin, because a gateway only checks links.
   */
  readonly mailLinks?: () => Promise<{
    readonly origin: string | null;
    readonly key: string | null;
    /** Epic #1893 part C — the public database links of this side open in (the admin's: live). */
    readonly environment: "live" | "staging";
  }>;
  /** Epic #1893 part C — this side's sender of declared mails; absent where none is set up. */
  readonly mailSender?: DeclaredMailSender;
  /** Takes the chat lock for a plugin row written on a branch. Required
   *  for any chat-origin private-storage write; admin-core supplies it
   *  (it owns chat locks). A branch write without it fails loudly. */
  readonly lockPluginRow?: PluginRowLocker;
}

/** Outbound email transport. Implementations live in the host process
 *  (apps/admin) and may wrap nodemailer / Resend / SES. */
export interface EmailTransport {
  send(args: {
    to: string;
    subject: string;
    html: string;
    /** The text part; every declared mail has one (epic #1893 part C). */
    text?: string;
    replyTo?: string;
    /** Extra mail headers; only the host sets them (#1432, mail-queue.ts). */
    headers?: Readonly<Record<string, string>>;
    /** Cuts the send off (the gateway's bound inside a visitor's request). */
    signal?: AbortSignal;
  }): Promise<{ messageId: string }>;
}

/**
 * Epic #1893 part C — sends a plugin's declared mails (`ctx.email.send({
 * mail })`) on this side: the gateway for a visitor's call, the admin for
 * everything else (docs/dev/mail.md). Rendering, caps and the ledger are
 * the sender's; the plugin names the mail and the data.
 */
export interface DeclaredMailSender {
  send(
    plugin: LoadedPlugin,
    invocation: PluginInvocation,
    args: DeclaredMailSend,
  ): Promise<DeclaredMailSendResult>;
}

/** The capability factory is injected to break a circular import between
 *  dispatch + capabilities (capabilities call dispatch.runPluginOperation
 *  for `ctx.cms.call`-style cases). The loader sets this once at boot. */
let makeContext: ((opts: MakeContextOpts) => Promise<PluginContext | PluginContextTier1>) | null =
  null;

interface MakeContextOpts {
  readonly plugin: LoadedPlugin;
  readonly infra: PluginHostInfra;
  /** Who the call acts for and on which branch (CMS_REQUIREMENTS §14.7). */
  readonly invocation: PluginInvocation;
  /** Visitor-facing context if dispatched from the API gateway. */
  readonly visitorContext?: VisitorDispatchContext;
  /** #1332 — the declared contract of the visitor call being served; its
   *  `reads` / `writes` bound what `ctx.query` may touch. */
  readonly publicOperation?: PublicOperationDef;
  /** #1333 — see `MakePluginContextOpts.publicTarget`. */
  readonly publicTarget?: "live" | "staging";
  /** #1495 — see `MakePluginContextOpts.liveUrls`. */
  readonly liveUrls?: LiveBuildUrls;
  /** #1729 — see `MakePluginContextOpts.sandboxKind`. */
  readonly sandboxKind?: SandboxKind;
}

/**
 * What the gateway established about the request's captcha before
 * dispatching it (issue #634). A plugin's `ctx.captcha.requireProof` is
 * satisfied when the Owner turned the captcha off (`enforced: false`, the
 * /settings/gateway "Off" setting) or when the gateway verified and
 * consumed a proof for this very request (`proofVerified`). There is no
 * token a visitor can send to the plugin that stands in for either.
 */
export interface VisitorCaptchaVerdict {
  readonly enforced: boolean;
  readonly proofVerified: boolean;
}

/**
 * Per-request visitor context populated by the gateway. Optional
 * `sessionMutation` lets the auth plugin's `setSession()` mark the
 * response so the gateway emits a Set-Cookie. Mutated in-place; the
 * gateway reads it post-dispatch.
 */
export interface VisitorDispatchContext {
  /** The visitor id from the gateway's `__session` cookie, or null when the
   *  visitor has not consented to being recognised (#677) — the gateway
   *  then stores no id and the plugin sees `ctx.visitor.id === null`. */
  readonly visitorId: string | null;
  readonly sessionToken: string | null;
  /** The gateway's captcha verdict for this request; `ctx.captcha.requireProof` answers from it. */
  readonly captcha: VisitorCaptchaVerdict;
  /**
   * #1432 — a mail client's one-click POST (RFC 8058). It cannot solve a
   * proof-of-work, so the host-signed token takes the proof's place; only
   * the plugin's `mailUnsubscribe` operation can be reached this way.
   */
  readonly mailOneClick?: boolean;
  readonly sessionMutation?: {
    current:
      | { kind: "none" }
      | { kind: "set"; sessionToken: string; expiresAt: string }
      | { kind: "clear" };
  };
}

export function setContextFactory(
  fn: (opts: MakeContextOpts) => Promise<PluginContext | PluginContextTier1>,
): void {
  makeContext = fn;
}

export interface RunPluginOperationOpts {
  /** Host-only: a private preview gets storage reads and no effectful handles. */
  readonly readOnlyPreview?: boolean;
  /** Set only by the host after the matching tool approval has completed. */
  readonly approvedToolName?: string;
  /** The approved tool call, whose binding was recorded before asking the Owner. */
  readonly approvedToolCallId?: string;
  /** The chat the approval card was shown in; its binding is redeemed there only. */
  readonly approvedChatBranchId?: string;
  readonly pluginSlug: string;
  readonly operationName: string;
  readonly args: unknown;
  /** Override the plugin's own actor when needed (e.g. test fixtures).
   *  Production callers omit this — dispatch uses `loadedPlugins.bySlug(...).pluginActorId`. */
  readonly pluginActorId?: string;
  readonly visitorContext?: VisitorDispatchContext;
  /** Required: who the call acts for and on which branch. A call without
   *  it would silently act as "main, nobody" — the defect §14.7 closes. */
  readonly invocation: PluginInvocation;
  /**
   * #1333 — the public database `ctx.query` works on; live unless given.
   * `"staging"` is for a worker declared `publicDatabases: "each"` and
   * attaches no other handle (capabilities.ts).
   */
  readonly publicTarget?: "live" | "staging";
  /**
   * #1729 — what a plugin's call is for, when the origin alone does not
   * say it: a change-journal batch or a rebuild chunk. For a sandboxed
   * (runtime-installed) plugin it picks the slot pool and time budget
   * (sandbox-kind.ts); for every plugin it sets what the context's handles
   * allow (capabilities.ts: no public-table writes from journal work,
   * site-wide reads only from background work).
   */
  readonly sandboxKind?: SandboxKind;
  /**
   * #1729 — the largest answer this call may return, serialized: a render
   * point's own cap (render-points.ts). A sandboxed plugin's answer over
   * one wire line arrives in parts up to it; a shipped plugin's answer is
   * checked against the same number by the point. Default: one line (1 MB).
   */
  readonly maxAnswerBytes?: number;
  /**
   * #1843 — the caller's cancellation: when it aborts (the request ended,
   * the Stage was stopped, the audit was superseded), the plugin's running
   * SQL is cancelled down to the statement and it starts no new
   * transaction (query-api cancellation.ts). The call then fails.
   */
  readonly signal?: AbortSignal;
}

/** Epic #1893 — the origins a data import's apply call can have. */
const IMPORT_ORIGINS: ReadonlySet<PluginInvocation["origin"]> = new Set([
  "chat",
  "owner-panel",
  "approved",
  "system",
]);
const IMPORT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reject an invocation that contradicts itself, loudly: a visitor call
 * without a visitor context (or the reverse), a chat call without the
 * chat's branch, or a branch on a call that cannot have one.
 */
export function assertInvocationConsistent(
  invocation: PluginInvocation,
  visitorContext: VisitorDispatchContext | undefined,
): void {
  if (!invocation || typeof invocation.actorId !== "string" || invocation.actorId.length === 0) {
    throw new Error("PluginInvocationInvalid: an actorId is required");
  }
  if ((invocation.origin === "visitor") !== (visitorContext !== undefined)) {
    throw new Error(
      `PluginInvocationInvalid: origin "${invocation.origin}" ${visitorContext ? "with" : "without"} a visitor context`,
    );
  }
  if (invocation.origin === "chat" && !invocation.chatBranchId) {
    throw new Error("PluginInvocationInvalid: a chat invocation needs the chat's branch");
  }
  // #1843 — a feed call says which feed it belongs to, and nothing else
  // does: what its handles allow depends on it (a draft call writes no
  // collection), so a feed call without it is refused, never guessed.
  if ((invocation.origin === "feed") !== (invocation.feed !== undefined)) {
    throw new Error(
      invocation.origin === "feed"
        ? 'PluginInvocationInvalid: a content-feed call names its feed ("stage" or "draft")'
        : `PluginInvocationInvalid: origin "${invocation.origin}" names a content feed; only a content-feed call does`,
    );
  }
  // #1843 — a Stage's run binds collection writes to that Stage's index;
  // only a stage-feed call a Stage's build makes may name one.
  if (invocation.stageRunId && invocation.feed !== "stage") {
    throw new Error(
      `PluginInvocationInvalid: origin "${invocation.origin}"${invocation.feed ? ` (the ${invocation.feed} feed)` : ""} names a Stage run; only a stage-feed call of a Stage's build does`,
    );
  }
  // Epic #1893 — a data import's apply call writes the import's rows: only
  // an authoring call core makes for an import names one.
  if (
    invocation.importId !== undefined &&
    (!IMPORT_ORIGINS.has(invocation.origin) || !IMPORT_ID_RE.test(invocation.importId))
  ) {
    throw new Error(
      `PluginInvocationInvalid: origin "${invocation.origin}" names a data import; only the apply call of an import (a chat, the Owner's panel, an approved or a system call) names one, by the import's id`,
    );
  }
  if (invocation.origin === "batch" && (!invocation.batchRunId || invocation.stageRunId)) {
    throw new Error(
      "PluginInvocationInvalid: a batch invocation names its run (batchRunId) and no Stage run: its collection writes go to the next Stage",
    );
  }
  // A branch is allowed for a chat, a branch preview render, an approved
  // action whose approver cannot publish (it stays in the chat), and a
  // draft-feed call about changes on that branch (#1843; never a Stage's).
  if (
    invocation.chatBranchId &&
    invocation.origin !== "chat" &&
    invocation.origin !== "render" &&
    invocation.origin !== "approved" &&
    invocation.feed !== "draft"
  ) {
    throw new Error(
      `PluginInvocationInvalid: origin "${invocation.origin}" cannot carry a chat branch`,
    );
  }
}

/** Compiled tool input schemas, keyed by the declared JSON Schema object. */
const toolArgSchemas = new WeakMap<object, z.ZodType>();

/**
 * Why a tool call's arguments do not match the tool's declared input
 * schema, phrased so the AI can correct the call itself, or null when
 * they match.
 */
export function toolArgsProblem(
  tool: { readonly name: string; readonly inputJsonSchema: Record<string, unknown> },
  args: unknown,
): string | null {
  let schema = toolArgSchemas.get(tool.inputJsonSchema);
  if (!schema) {
    schema = z.fromJSONSchema(tool.inputJsonSchema);
    toolArgSchemas.set(tool.inputJsonSchema, schema);
  }
  const parsed = schema.safeParse(args);
  if (parsed.success) return null;
  const properties = (tool.inputJsonSchema.properties ?? {}) as Record<string, unknown>;
  const required = (tool.inputJsonSchema.required ?? []) as string[];
  const accepted = Object.keys(properties)
    .map((k) => (required.includes(k) ? `${k} (required)` : k))
    .join(", ");
  return `InvalidToolInput: "${tool.name}" was called with arguments that do not match its input schema:\n${z.prettifyError(parsed.error)}\nIt accepts: ${accepted || "no arguments"}. Call it again with exactly these field names.`;
}

export type RunPluginOperationResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly error: {
        readonly kind:
          | "PluginNotFound"
          | "PluginDisabled"
          | "OperationNotDeclared"
          | "OperationNotPublic"
          | "OperationFailed"
          // #635 — the admin has not published what this call needs into
          // cms_public yet: a loud 503, never an empty or "not found" answer.
          | "ProjectionNotPublished"
          // #1332 — a visitor call refused by its declared contract before
          // the handler ran: the body does not match `input`, or the
          // operation needs a proof-of-work bound to it that was not given.
          | "InvalidInput"
          | "CaptchaRequired"
          // #1332 — the handler refused the visitor with a
          // `PublicOperationError`; its message is meant for them.
          | "Rejected"
          // #1334 — the handler refused because the instance is at a
          // resource bound it guards (`PublicOperationBusyError`): a 503.
          | "Busy"
          // Epic #1893 (amendment 2) — a table's door is closed for the
          // day (`dailyCap`): a 429 the visitor's form words itself.
          | "TooManyToday";
        readonly message: string;
      };
    };

/**
 * Dispatch a plugin operation. Returns a Result; never throws.
 *
 * Caller must ensure the host's `bootstrap()` ran first (or, in tests,
 * `setHostInfra(...)` + `setContextFactory(...)` were both invoked).
 */
let cachedInfra: PluginHostInfra | null = null;
export function setHostInfra(infra: PluginHostInfra): void {
  cachedInfra = infra;
}

/** The bootstrapped adapter + registry, for host-internal passes that
 *  need to read core through the Query API (never raw SQL). Throws
 *  rather than returning null — every caller runs inside a render pass
 *  that a booted host is a precondition for. */
export function hostInfra(): PluginHostInfra {
  if (!cachedInfra) throw new Error("plugin host not bootstrapped");
  return cachedInfra;
}

let cachedSystemActorId: string | null = null;
export function setHostSystemActorId(actorId: string): void {
  cachedSystemActorId = actorId;
}

/** Actor the host itself reads core as. Host-internal passes are not
 *  acting for any plugin — attributing their reads to one would put a
 *  plugin's id on rows it never asked for. */
export function hostSystemActorId(): string {
  if (!cachedSystemActorId) throw new Error("plugin host not bootstrapped");
  return cachedSystemActorId;
}

/**
 * Which branch a render pass shows. The admin preview renders the chat's
 * branch; the static generator and live paths render main (`null`).
 * Required at every render call site so none can silently read main in a
 * branch preview (docs/branch-aware-plugin-storage.md §5).
 */
export interface RenderScope {
  readonly chatBranchId: string | null;
  /**
   * #1087 — set by a render that may show a degraded page (the editor
   * preview): a plugin whose call fails is reported here and its
   * contribution left out instead of failing the render. Builds leave it
   * unset and fail loudly. See render-failures.ts.
   */
  readonly onPluginFailure?: (failure: PluginRenderFailure) => void;
  /**
   * Set by the editor preview: the render is for the operator, never a
   * visitor, so plugin output meant only for editors (a module
   * deferral's `editorNotice`) may appear. Builds leave it unset.
   */
  readonly editorPreview?: boolean;
  /**
   * #1213 — one id per render pass, handed to every plugin call of the
   * pass as `invocation.renderId`, so a plugin can read its data once per
   * pass instead of once per composition point. Set it only on a scope
   * that lives for exactly one pass (the editor preview creates one per
   * render); a long-lived scope such as {@link MAIN_RENDER} leaves it out,
   * because a plugin would then reuse reads across passes. A build names
   * its pass with {@link buildPassId} instead: a render with a `renderId`
   * has the preview's time budget (`sandboxKindOf`).
   */
  readonly renderId?: string;
  /**
   * #1843 — one id per build, handed to every plugin call of it as
   * `invocation.buildPassId` (its render points and page batches), so a
   * plugin reads what does not depend on the page batch once per build.
   * `localBuildPluginServicesFor` sets it.
   */
  readonly buildPassId?: string;
  /**
   * #650 — the public origin a static build renders for (see
   * `PluginInvocation.siteBaseUrl`). Unset outside a build: core then
   * builds URLs on the stored site base URL.
   */
  readonly siteBaseUrl?: string;
  /**
   * Which imported rows the render shows (`PluginInvocation.importView`,
   * docs/data-imports.md): a build's own run, or `live` for a plugin-data
   * build. Unset outside a build.
   */
  readonly importView?: RenderImportView;
}

/** A render of the deployed site / live state: no branch. */
export const MAIN_RENDER: RenderScope = Object.freeze({ chatBranchId: null });

/**
 * `scope` as a pass of its own: a plugin's per-pass memo starts empty for
 * the calls made under it. The pass keeps its kind — an editor preview's
 * gets a new `renderId`, any other render (a build, a Stage audit, a link
 * migration) a new `buildPassId` — because the kind decides the time a
 * runtime-installed plugin has for the call (`sandboxKindOf`): a build's
 * call under a `renderId` had the preview's 5 s (#1843).
 */
export function ownPass(scope: RenderScope): RenderScope {
  const id = crypto.randomUUID();
  return scope.renderId ? { ...scope, renderId: id } : { ...scope, buildPassId: id };
}

/** The invocation a render-time plugin call runs under. */
export function renderInvocation(scope: RenderScope): PluginInvocation {
  return {
    origin: "render",
    actorId: hostSystemActorId(),
    ...(scope.chatBranchId ? { chatBranchId: scope.chatBranchId } : {}),
    ...(scope.renderId ? { renderId: scope.renderId } : {}),
    ...(scope.buildPassId ? { buildPassId: scope.buildPassId } : {}),
    ...(scope.siteBaseUrl ? { siteBaseUrl: scope.siteBaseUrl } : {}),
    ...(scope.importView ? { importView: scope.importView } : {}),
  };
}

/**
 * Run one plugin operation. A render-origin call (URL annotations, list
 * sources, public URLs, link partitions) runs inside whatever transaction
 * its caller holds — a page write composes paths mid-transaction — so its
 * broker calls (`ctx.cms.call`, plugin storage reads) JOIN that transaction
 * as savepoints, under the plugin's identity and branch gate, instead of
 * taking a second connection (#1254, query-api pool-guard.ts). They see the
 * holder's uncommitted writes, which is what a composition mid-write needs.
 */
/**
 * #1646 — the context a plugin's call gets on this host for `invocation`,
 * outside an operation dispatch: the batch job's remote broker answers each
 * SDK call the plugin made in the job on it (sandbox-runtime
 * `brokerSandboxCall`). The same factory and checks as a dispatched call.
 */
export async function makeInvocationContext(
  slug: string,
  invocation: PluginInvocation,
): Promise<PluginContext | PluginContextTier1> {
  const plugin = loadedPlugins.bySlug(slug);
  if (!plugin) throw new Error(`no loaded plugin with slug "${slug}"`);
  if (isPluginDisabled(slug)) throw new Error(`plugin "${slug}" is disabled`);
  if (!cachedInfra || !makeContext) {
    throw new Error("plugin host not bootstrapped — call bootstrap() before dispatch");
  }
  assertInvocationConsistent(invocation, undefined);
  return makeContext({ plugin, infra: cachedInfra, invocation });
}

export async function runPluginOperation(
  opts: RunPluginOperationOpts,
): Promise<RunPluginOperationResult> {
  if (opts.invocation.origin === "render") {
    return joinHeldTransaction(() => runPluginOperationNow(opts));
  }
  const result = await runPluginOperationNow(opts);
  // #1332 — a visitor reads only what was worded for them.
  return opts.visitorContext
    ? visitorSafeResult(result, `${opts.pluginSlug}.${opts.operationName}`)
    : result;
}

async function runPluginOperationNow(
  opts: RunPluginOperationOpts,
): Promise<RunPluginOperationResult> {
  if (
    opts.readOnlyPreview &&
    // A preview is an author reading their own plugin data: from the
    // panel (main) or in one of their chats (that chat's branch).
    (!["owner-panel", "chat"].includes(opts.invocation.origin) ||
      opts.visitorContext ||
      opts.operationName !== "preview")
  )
    return { ok: false, error: { kind: "OperationFailed", message: "Invalid preview context" } };
  const plugin = loadedPlugins.bySlug(opts.pluginSlug);
  if (!plugin) {
    const unpublished = unpublishedRegistryError();
    if (unpublished) {
      return { ok: false, error: { kind: "ProjectionNotPublished", message: unpublished.message } };
    }
    return {
      ok: false,
      error: {
        kind: "PluginNotFound",
        message: `no loaded plugin with slug "${opts.pluginSlug}"`,
      },
    };
  }
  if (isPluginDisabled(opts.pluginSlug)) {
    return {
      ok: false,
      error: {
        kind: "PluginDisabled",
        message: `plugin "${opts.pluginSlug}" is disabled — re-enable via /settings/plugins`,
      },
    };
  }
  // #1254 — a sandboxed (Tier-2) plugin answers over a subprocess round
  // trip; run at render time inside a held transaction, it would keep the
  // holder idle in transaction for as long as the sandbox takes. Its render
  // work belongs before the transaction or after the commit.
  if (
    opts.invocation.origin === "render" &&
    plugin.tier === 2 &&
    cachedInfra?.adapter.holdsTransaction("admin") === true
  ) {
    return {
      ok: false,
      error: {
        kind: "OperationFailed",
        message: `plugin "${opts.pluginSlug}" runs sandboxed and cannot answer "${opts.operationName}" inside a database transaction. The core caller must ask it before opening its transaction (or after the commit).`,
      },
    };
  }
  // #1340 — a visitor call runs the operation's declaration (core code),
  // never a plugin handler: `publicOperations` names no code operation.
  // A system caller (a seed, a test, a migration) may run a declaration
  // too: the same core code, on the system's context, its input checked
  // against the declared schema. No other origin reaches a public
  // operation except as a visitor.
  const declared =
    opts.visitorContext || opts.invocation.origin === "system"
      ? publicOperationOf(plugin.definition.publicOperations, opts.operationName)
      : undefined;
  const handler: ((ctx: PluginContext, args: unknown) => unknown) | undefined = declared
    ? (ctx, args) => {
        const tables = format2Tables(plugin.definition);
        if (opts.visitorContext)
          return runDeclaredPublicOperation(
            declared,
            ctx as PluginContextTier1,
            args,
            plugin.pluginId,
            { pluginId: plugin.pluginId, pluginSlug: opts.pluginSlug },
            tables,
          );
        const parsed = declared.input.safeParse(args);
        if (!parsed.success)
          throw new Error(`${opts.operationName}: the input does not match its declared schema`);
        return runDeclaredPublicOperation(
          declared,
          ctx as PluginContextTier1,
          parsed.data,
          plugin.pluginId,
          undefined,
          tables,
        );
      }
    : opts.visitorContext
      ? undefined
      : plugin.definition.operations[opts.operationName];
  if (!handler && !opts.visitorContext) {
    return {
      ok: false,
      error: {
        kind: "OperationNotDeclared",
        message: `plugin "${opts.pluginSlug}" does not declare operation "${opts.operationName}"`,
      },
    };
  }
  // Visitor-facing dispatch is DEFAULT DENY.
  //
  // A plugin's operations mix two audiences with no naming rule to tell
  // them apart — `submit` sits next to `moderate`, `subscribe` next to
  // `send_campaign`, `me` next to `apply_auth_config` — and every one of
  // them runs with whatever capabilities the plugin was granted. The
  // check lives HERE rather than at the gateway route so a second entry
  // point cannot be added later without it.
  let publicOperation: PublicOperationDef | undefined;
  let args = opts.args;
  if (opts.visitorContext) {
    publicOperation = publicOperationOf(plugin.definition.publicOperations, opts.operationName);
    if (!publicOperation) {
      return {
        ok: false,
        error: {
          kind: "OperationNotPublic",
          message: `operation "${opts.operationName}" of plugin "${opts.pluginSlug}" is not visitor-facing. Add it to the plugin's \`publicOperations\` if it genuinely is.`,
        },
      };
    }
    // #1432 — the unsubscribe operation takes only a token the host signed,
    // on every route. Checked here so that no entry point can skip it, and
    // first because a one-click call has no proof of its own.
    const unsubscribes = plugin.definition.mailUnsubscribe?.operation === opts.operationName;
    if (opts.visitorContext.mailOneClick && !unsubscribes) {
      return {
        ok: false,
        error: {
          kind: "OperationNotPublic",
          message: `operation "${opts.operationName}" of plugin "${opts.pluginSlug}" is not the plugin's mailUnsubscribe link`,
        },
      };
    }
    const unsigned = unsubscribes
      ? await refuseMailUnsubscribeCall(plugin, cachedInfra, args)
      : null;
    if (unsigned) return { ok: false, error: unsigned };
    // Epic #1893 part C — an operation a declared mail links to takes only
    // a token the host signed for it and this environment; it gets the
    // bare token (mail/link.ts).
    const linked = unsubscribes
      ? { ok: true as const, args }
      : await refuseUnsignedMailLink(plugin, cachedInfra, opts.operationName, args);
    if (!linked.ok) return { ok: false, error: linked.error };
    args = linked.args as typeof args;
    // #1332 — the declared contract runs before the handler: the captcha
    // the operation requires, then the visitor's input against its schema.
    const refused = refusePublicCall(
      publicOperation,
      opts.visitorContext.mailOneClick
        ? { enforced: false, proofVerified: false }
        : opts.visitorContext.captcha,
      args,
    );
    if (!refused.ok) return { ok: false, error: refused.error };
    args = refused.args;
  }
  if (!cachedInfra || !makeContext) {
    return {
      ok: false,
      error: {
        kind: "OperationFailed",
        message: "plugin host not bootstrapped — call bootstrap() before dispatch",
      },
    };
  }
  // A tool's `requiredPermission` binds the chat path to the permission
  // the plugin's owner panel requires: the human a chat call acts for (or
  // who approved a gated one) must hold it. Panel, worker and render calls
  // are authorised where they originate and are not re-checked here.
  const requiredPermission = plugin.definition.tools?.find(
    (t) => t.operationName === opts.operationName && t.requiredPermission,
  )?.requiredPermission;
  if (
    requiredPermission &&
    (opts.invocation.origin === "chat" || opts.invocation.origin === "approved")
  ) {
    const operator =
      opts.invocation.origin === "approved"
        ? opts.invocation.actorId
        : opts.invocation.operatorActorId;
    let allowed = false;
    try {
      allowed =
        operator !== undefined &&
        (await operatorHasPermission(
          cachedInfra,
          hostSystemActorId(),
          operator,
          requiredPermission,
        ));
    } catch (e) {
      // The check did not run (a busy pool, a database error): say so,
      // never "permission denied" for a permission the operator may hold.
      return {
        ok: false,
        error: {
          kind: "OperationFailed",
          message: `"${opts.operationName}" of plugin "${opts.pluginSlug}" did not run: ${e instanceof Error ? e.message : String(e)}. Nothing was changed; retry the call.`,
        },
      };
    }
    if (!allowed) {
      return {
        ok: false,
        error: {
          kind: "OperationFailed",
          message: `permission_denied: "${opts.operationName}" of plugin "${opts.pluginSlug}" needs the ${requiredPermission} permission for the person this chat acts for. Tell the operator an Owner has to do this.`,
        },
      };
    }
  }
  const tool = plugin.definition.tools?.find((t) => t.operationName === opts.operationName);
  // #644 — an AI tool call's arguments are checked against the tool's own
  // input schema before the handler runs, for every plugin. Handlers read
  // their args by cast, so a misnamed field (`pageId` for `variantPageId`)
  // used to reach them as `undefined` and surface far away as a broken SQL
  // statement. Panel, worker and render calls pass host-built args and are
  // not tool calls, so only the chat and approved paths are checked here;
  // an installed plugin's tools are checked on every path below.
  if (
    tool &&
    !plugin.externalApproval &&
    (opts.invocation.origin === "chat" || opts.invocation.origin === "approved")
  ) {
    const problem = toolArgsProblem(tool, opts.args);
    if (problem) return { ok: false, error: { kind: "OperationFailed", message: problem } };
  }
  if (plugin.externalApproval) {
    if (tool) {
      try {
        if (tool.approvalMode && opts.approvedToolName !== tool.name)
          throw new Error("ExternalToolApprovalRequired");
        const problem = toolArgsProblem(tool, opts.args);
        if (problem) throw new Error(problem);
        if (tool.approvalMode)
          await consumeExternalToolApproval({
            plugin,
            infra: cachedInfra,
            invocation: opts.invocation,
            toolName: tool.name,
            operationName: opts.operationName,
            toolCallId: opts.approvedToolCallId,
            chatBranchId: opts.approvedChatBranchId,
            args: opts.args,
          });
      } catch (error) {
        return { ok: false, error: { kind: "OperationFailed", message: (error as Error).message } };
      }
    }
  }
  let ctx: PluginContext | PluginContextTier1;
  try {
    assertInvocationConsistent(opts.invocation, opts.visitorContext);
    ctx = await makeContext({
      plugin,
      infra: cachedInfra,
      visitorContext: opts.visitorContext,
      invocation: opts.invocation,
      ...(publicOperation ? { publicOperation } : {}),
      ...(opts.publicTarget ? { publicTarget: opts.publicTarget } : {}),
      ...(opts.sandboxKind ? { sandboxKind: opts.sandboxKind } : {}),
    });
  } catch (e) {
    if (isProjectionNotPublished(e)) {
      return {
        ok: false,
        error: { kind: "ProjectionNotPublished", message: (e as Error).message },
      };
    }
    return {
      ok: false,
      error: {
        kind: "OperationFailed",
        message: `failed to build plugin context: ${(e as Error).message}`,
      },
    };
  }
  if (!handler) {
    // Unreachable: a visitor call without a declaration was refused above.
    return {
      ok: false,
      error: { kind: "OperationNotPublic", message: `"${opts.operationName}" has no declared run` },
    };
  }
  if (opts.sandboxKind || opts.maxAnswerBytes) {
    const marked: SandboxKindCarrier = {
      ...(opts.sandboxKind ? { [SANDBOX_KIND]: opts.sandboxKind } : {}),
      ...(opts.maxAnswerBytes ? { [SANDBOX_ANSWER_BYTES]: opts.maxAnswerBytes } : {}),
    };
    ctx = Object.assign({}, ctx, marked);
  }
  try {
    // #1843 — every transaction the handler's calls open stops with the caller.
    const handlerCtx = opts.readOnlyPreview ? previewContext(ctx) : (ctx as PluginContext);
    const value = await withCancellation(opts.signal, async () => handler(handlerCtx, args));
    if (opts.readOnlyPreview) return { ok: true, value };
    // #1212 — a render call only reads (its storage writes are refused,
    // capabilities.ts), and the preview makes several per view of a page:
    // an audit row each recorded nothing anyone acted on, in a transaction
    // of its own per call. A failing one still lands in the plugin's error
    // log below.
    if (opts.invocation.origin === "render") return { ok: true, value };
    // v0.2.16 — emit an audit_events row so plugin write ops (e.g.
    // `comments.moderate`) show in the operator's audit trail.
    // Best-effort: failure to audit doesn't fail the op.
    try {
      // #635 — on the public side (no cms_admin login) the record lands in
      // cms_public, where the admin reads it back only as untrusted hints.
      if (isPublicSideHost(cachedInfra)) {
        // #1338 — the admin reads these rows for one purpose only: the
        // re-bake hint of a declared baked-data trigger (#1155). Any other
        // call would be a write per visitor request that nobody reads, on
        // the database every environment shares.
        if (!bakedDataTrigger(plugin.definition.bakedData, opts.operationName)) {
          return { ok: true, value };
        }
        await emitPublicPluginOpEvent(cachedInfra, {
          pluginId: plugin.pluginId,
          actorId: plugin.pluginActorId,
          operation: `${plugin.slug}.${opts.operationName}`,
          inputHash: auditInputDigest(opts.args),
          entityId: extractEntityId(value),
          // #1155 — the page a declared baked-data trigger changed; the
          // admin reads it back as an untrusted hint, never as a fact.
          pageId:
            bakedDataPageIds(
              plugin.definition.bakedData,
              opts.operationName,
              { args: opts.args, result: value },
              { single: true },
            )[0] ?? null,
        });
        return { ok: true, value };
      }
      await emitPluginAuditRow(cachedInfra.adapter, {
        actorId: plugin.pluginActorId,
        operation: `${plugin.slug}.${opts.operationName}`,
        inputArgs: opts.args,
        entityId: extractEntityId(value),
        succeeded: true,
      });
    } catch {
      // Audit failure shouldn't surface to the visitor / caller.
    }
    // Epic #1893 — the admin's after-success work (re-bake marks, page data,
    // mails) is registered, never named here (operation-hooks.ts).
    await runOperationHooks({
      plugin,
      operation: opts.operationName,
      args: opts.args,
      result: value,
      infra: cachedInfra,
      systemActorId: hostSystemActorId(),
      invocation: opts.invocation,
    });
    return { ok: true, value };
  } catch (e) {
    if (
      !opts.readOnlyPreview &&
      opts.invocation.origin !== "render" &&
      !isPublicSideHost(cachedInfra)
    ) {
      try {
        await emitPluginAuditRow(cachedInfra.adapter, {
          actorId: plugin.pluginActorId,
          operation: `${plugin.slug}.${opts.operationName}`,
          inputArgs: opts.args,
          entityId: null,
          succeeded: false,
        });
      } catch (auditError) {
        // Best-effort: the caller gets the operation's own error either
        // way, but a missing failure row must not go unnoticed.
        console.error(
          `[plugin-host] failure audit row not recorded for ${plugin.slug}.${opts.operationName}: ${(auditError as Error).message}`,
        );
      }
    }
    if (isProjectionNotPublished(e)) {
      return {
        ok: false,
        error: { kind: "ProjectionNotPublished", message: (e as Error).message },
      };
    }
    // #1332 — the plugin refusing a visitor ("invalid credentials") is an
    // answer, not a fault: its own words go back, and it is not logged as
    // a plugin error.
    if (publicOperation && isPublicOperationBusyError(e)) {
      return {
        ok: false,
        error: { kind: "Busy", message: e.message.slice(0, VISITOR_MESSAGE_MAX) },
      };
    }
    if (publicOperation && isTooManyTodayError(e)) {
      return { ok: false, error: { kind: "TooManyToday", message: e.message } };
    }
    if (publicOperation && isPublicOperationError(e)) {
      return {
        ok: false,
        error: { kind: "Rejected", message: e.message.slice(0, VISITOR_MESSAGE_MAX) },
      };
    }
    // #1008 — every throw lands in the plugin's error log, so the Owner
    // and the AI see it under the plugin, not only in this caller's
    // result. The public side has no cms_admin login and only logs.
    if (!isPublicSideHost(cachedInfra)) {
      await recordPluginError({
        infra: cachedInfra,
        systemActorId: hostSystemActorId(),
        slug: plugin.slug,
        pluginId: plugin.pluginId,
        phase:
          opts.invocation.origin === "render"
            ? "render"
            : opts.invocation.origin === "worker"
              ? "worker"
              : "operation",
        error: new Error(`operation "${opts.operationName}" threw`, { cause: e }),
      });
    }
    return {
      ok: false,
      error: {
        kind: "OperationFailed",
        message: `plugin "${opts.pluginSlug}" operation "${opts.operationName}" threw: ${(e as Error).message}`,
      },
    };
  }
}

/** Field names whose values are redacted before the audit digest is taken. */
const SENSITIVE_KEY_RE =
  /pass(word|wd|phrase)?|secret|token|api[-_]?key|credential|private[-_]?key/i;

/**
 * `JSON.stringify` replacer that strips credential-shaped data before it can
 * reach the audit digest: sensitive-named fields are replaced with a fixed
 * placeholder, and prototype-polluting keys are dropped entirely. Using a
 * replacer (rather than a recursive clone) keeps the redaction on the
 * serialization path the digest actually consumes, so no value read from a
 * `*password*`/`*secret*`/token field flows into the hash
 * (CodeQL js/insufficient-password-hash). Deterministic for equal inputs.
 */
function redactingReplacer(key: string, value: unknown): unknown {
  if (key === "__proto__" || key === "constructor" || key === "prototype") return undefined;
  return SENSITIVE_KEY_RE.test(key) ? "[redacted]" : value;
}

/**
 * Audit integrity digest of a plugin op's input arguments. This is NOT a
 * password hash — it is a one-way fingerprint stored in
 * `audit_events.input_hash` so the operator can correlate and tamper-check
 * op calls. Sensitive-named fields are redacted on the serialization path
 * (see `redactingReplacer`), so the digest can never act as an offline
 * oracle for a secret and its input carries no credential-shaped data.
 * SHA-256 is the correct primitive for a deterministic integrity
 * fingerprint; a slow salted password KDF would be wrong here
 * (non-deterministic, defeats correlation).
 */
export function auditInputDigest(inputArgs: unknown): string {
  const json = JSON.stringify(inputArgs ?? null, redactingReplacer) ?? "null";
  return createHash("sha256").update(json).digest("hex");
}

/**
 * v0.2.16 — write an audit_events row for a plugin op. Mirrors the
 * shape `recordAudit` in admin-core uses, but runs raw SQL because
 * plugin-host is a peer of admin-core (no upward import). The row
 * lets the operator's audit trail see plugin write activity without
 * each plugin author needing to call recordAudit explicitly.
 */
async function emitPluginAuditRow(
  adapter: DatabaseAdapter,
  args: {
    actorId: string;
    operation: string;
    inputArgs: unknown;
    entityId: string | null;
    succeeded: boolean;
  },
): Promise<void> {
  const hash = auditInputDigest(args.inputArgs);
  await adapter.withAdminTransaction(
    {
      actorId: args.actorId,
      actorKind: "plugin",
      requestId: `plugin-op-audit-${args.operation}`,
    },
    async (tx) => {
      await tx.execute(sql`
        INSERT INTO audit_events (actor_id, operation, input_hash, succeeded, entity_id)
        VALUES (
          ${args.actorId}::uuid,
          ${args.operation},
          ${hash},
          ${args.succeeded},
          ${args.entityId === null ? null : sql`${args.entityId}::uuid`}
        )
      `);
    },
  );
}

/**
 * Extract a plausible entity id from a plugin op's return value. The
 * convention: handlers that affect a specific row return an object
 * with a field matching the table's primary key (`commentId`,
 * `ratingId`, `formSubmissionId`, …) OR a generic `id`. The audit
 * row's entity_id then names the row the op touched. Falls back to
 * null when the result doesn't look like one of these shapes.
 */
function extractEntityId(result: unknown): string | null {
  if (result === null || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  // Common per-table conventions first.
  for (const key of ["commentId", "ratingId", "formSubmissionId", "subscriberId", "campaignId"]) {
    const v = r[key];
    if (typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v)) return v;
  }
  // Generic fallback.
  if (typeof r.id === "string" && /^[0-9a-f-]{36}$/i.test(r.id)) return r.id;
  return null;
}

/**
 * P13 — invoke the plugin's `staticRender(ctx, {pageId, pageUrlStyle, lang})`
 * function via the same context factory used by ordinary ops. Returns
 * `null` when the plugin doesn't declare a staticRender. Used by the
 * static generator's plugin pass to bake plugin-emitted HTML at deploy.
 */
export async function runPluginStaticRender(opts: {
  pluginSlug: string;
  pageId: string;
  pageUrlStyle: PageUrlStyle;
  /** The page's document language (`<html lang>`), #1511. */
  lang: string;
  invocation: PluginInvocation;
  /** #1495 — a plugin-data build: page URLs come from the live build. */
  liveUrls?: LiveBuildUrls;
}): Promise<string | null> {
  const plugin = loadedPlugins.bySlug(opts.pluginSlug);
  if (!plugin) return null;
  const render = plugin.definition.staticRender;
  if (typeof render !== "function") return null;
  if (!cachedInfra || !makeContext) {
    throw new Error("plugin host not bootstrapped");
  }
  assertInvocationConsistent(opts.invocation, undefined);
  const ctx = await makeContext({
    plugin,
    infra: cachedInfra,
    invocation: opts.invocation,
    ...(opts.liveUrls ? { liveUrls: opts.liveUrls } : {}),
  });
  const out = await render(ctx as PluginContext, {
    pageId: opts.pageId,
    pageUrlStyle: opts.pageUrlStyle,
    lang: opts.lang,
  });
  return typeof out === "string" ? out : "";
}

/**
 * P13 perf-pass — invoke the plugin's `metaSignatureBatch(...)` to
 * resolve N page signatures in ONE call. Returns a Map keyed
 * by pageId. Empty Map when the plugin doesn't declare the batch
 * variant — caller falls back to per-page `runPluginMetaSignature`.
 */
export async function runPluginMetaSignatureBatch(opts: {
  pluginSlug: string;
  pageIds: ReadonlyArray<string>;
  invocation: PluginInvocation;
}): Promise<ReadonlyMap<string, string>> {
  const plugin = loadedPlugins.bySlug(opts.pluginSlug);
  if (!plugin) return new Map();
  const sig = (plugin.definition as { metaSignatureBatch?: unknown }).metaSignatureBatch;
  if (typeof sig !== "function") return new Map();
  if (!cachedInfra || !makeContext) {
    throw new Error("plugin host not bootstrapped");
  }
  assertInvocationConsistent(opts.invocation, undefined);
  const ctx = await makeContext({ plugin, infra: cachedInfra, invocation: opts.invocation });
  const out = await (
    sig as (
      c: unknown,
      a: { pageIds: ReadonlyArray<string> },
    ) => Promise<ReadonlyMap<string, string>> | ReadonlyMap<string, string>
  )(ctx, { pageIds: opts.pageIds });
  return out instanceof Map ? out : new Map();
}

/**
 * P13 audit fix #4 — invoke the plugin's `metaSignature(...)` to fold
 * its data-change signal into the static_bakes cache key. Returns the
 * plugin's own signature string (any shape — opaque to the cache).
 * Returns "" when the plugin doesn't declare metaSignature.
 */
export async function runPluginMetaSignature(opts: {
  pluginSlug: string;
  pageId: string;
  invocation: PluginInvocation;
}): Promise<string> {
  const plugin = loadedPlugins.bySlug(opts.pluginSlug);
  if (!plugin) return "";
  const sig = (plugin.definition as { metaSignature?: unknown }).metaSignature;
  if (typeof sig !== "function") return "";
  if (!cachedInfra || !makeContext) {
    throw new Error("plugin host not bootstrapped");
  }
  assertInvocationConsistent(opts.invocation, undefined);
  const ctx = await makeContext({ plugin, infra: cachedInfra, invocation: opts.invocation });
  const out = await (sig as (c: unknown, a: { pageId: string }) => Promise<string> | string)(ctx, {
    pageId: opts.pageId,
  });
  return typeof out === "string" ? out : "";
}
