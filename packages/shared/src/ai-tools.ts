// SPDX-License-Identifier: MPL-2.0

/**
 * Zod schemas for the AI tools shipped in P5. Lives in @caelo-cms/shared so
 * the provider abstraction (which streams tool-call args from the LLM)
 * and the tool dispatcher (which validates + invokes the handler)
 * import from a single source.
 *
 * `.strict()` on every input — the LLM occasionally hallucinates fields
 * and we want a typed rejection at the Validator boundary, not silent
 * silent drops in the handler.
 */

import { z } from "zod";
import {
  contentInstanceCreateSchema,
  contentInstanceDeleteSchema,
  contentInstanceUpdateSchema,
  forkPlacementContentSchema,
  type ModuleField,
  moduleFieldSchema,
  newPageTypeSchema,
  pageShortTitleSchema,
  pageTypeSlugSchema,
  setPlacementContentSchema,
  slugSchema,
} from "./content.js";
import type { SourceLanguage } from "./escaped-line-breaks.js";
import { LIST_ITEM_ATTR_RE } from "./lists/item-attr.js";
import { pluginPreviewSelectionSchema } from "./plugin-preview.js";
import { MAIL_HTML_MAX_BYTES } from "./plugin-tables.js";
import { redirectTargetPathSchema } from "./redirect-target.js";
import {
  ogDescriptionSchema,
  ogTitleSchema,
  placementRefSchema,
  seoRobotsInputShape,
  seoTitleSchema,
} from "./seo.js";
import { decodeSourceTextTransport } from "./source-text-transport.js";

/**
 * v0.6.2 — `position` argument shared across the three `add_module_to_*`
 * tools. Accepts either the literal string `"top"` / `"bottom"` OR a
 * 0..1000 integer index.
 *
 * The integer branch is `z.preprocess`-wrapped to coerce digit-only
 * strings (`"0"`, `"42"`) to numbers before the int check. The AI
 * recurrently passes JSON-quoted numbers (`"0"`) even though the tool
 * description explicitly says to use bare integers; the coercion
 * removes that ergonomic gotcha while still rejecting non-numeric
 * strings (`"abc"` → still fails the int check cleanly).
 *
 * issue #106 (step-13 round-6) — an OUTER preprocess strips one layer of
 * surrounding matching quotes first. The model occasionally over-quotes the
 * literal: it emitted `position` as the JSON string `"\"bottom\""` (the
 * 8-char value including the quote characters), which matched neither union
 * branch and failed with a bare `Invalid input`. Unwrapping `"bottom"` →
 * `bottom` (and `"\"0\""` → `0`, which the integer branch then coerces) turns
 * that recurring first-call rejection into a clean accept. This is input
 * NORMALISATION at the boundary (decoding a malformed encoding of a value the
 * caller did supply), not a missing-data fallback — `undefined`/`null`/`""`
 * still fall through to a loud rejection, per CLAUDE.md §2.
 */
function stripSurroundingQuotes(v: unknown): unknown {
  if (typeof v !== "string") return v;
  // Only when BOTH ends are the same quote char and there is at least one
  // inner character — so a bare `"bottom"` / `"0"` is untouched and an empty
  // `""` is not collapsed into a match here.
  const m = v.match(/^(["'])([\s\S]+)\1$/);
  return m ? m[2] : v;
}
/**
 * An AI tool argument holding source text (html / css / js): the given
 * string schema, with whole-value transport encodings decoded first — a
 * CDATA envelope, a JSON string literal, HTML-escaped markup (see
 * `decodeSourceTextTransport`). Every AI authoring surface for module,
 * template and layout source uses it, so one encoding habit of the model
 * is handled in one place instead of refused per tool.
 *
 * @param schema - the string schema (length caps, min) the decoded value must satisfy.
 * @param language - the grammar of the value (`html`, `css`, `js`).
 */
export function sourceTextArg<T extends z.ZodType<string>>(schema: T, language: SourceLanguage) {
  return z.preprocess((value) => decodeSourceTextTransport(value, language), schema);
}

export const positionInputSchema = z.preprocess(
  stripSurroundingQuotes,
  z.union([
    z.enum(["top", "bottom"]),
    z.preprocess(
      (v) => (typeof v === "string" && /^\d+$/.test(v) ? Number.parseInt(v, 10) : v),
      z.number().int().min(0).max(1000),
    ),
  ]),
);

export const siteMemoryProposeToolInput = z
  .object({
    slot: z.enum(["purpose", "brand-voice", "tone", "banned-phrases", "instructions", "glossary"]),
    body: z.string().min(1).max(4000),
    rationale: z.string().min(1).max(1000),
  })
  .strict();

/**
 * Progressive-disclosure skill loading. The `## Skills` system-prompt block
 * lists each active skill's slug + description; when a task matches one or
 * more, the model calls `load_skill({slugs})` to pull their full instructions
 * into the conversation (they persist as a tool result for the rest of the
 * chat, so each skill loads at most once).
 *
 * Takes a LIST, not a single slug, per CLAUDE.md §11: a load is a routine
 * operation and every routine operation ships in bulk form, with n=1 as its
 * smallest case rather than a separate singular tool. Loading three skills was
 * three provider round-trips whose only output was one tool call each.
 *
 * Capped at LOAD_SKILL_MAX_SLUGS as a bound on garbage input, not on
 * judgement. It used to be 5 on the theory that wanting more meant matching
 * the index too loosely; building a site from nothing legitimately engages
 * six (bootstrap-site, compose-page, design-quality, brand-voice-guard,
 * theme-branding, templates-layouts — e2e-livedit runs 39924624682 and
 * 40018333047), and the description tells the model to pass EVERY skill it
 * needs in one call, so the cap split one correct call into a refusal and a
 * retry.
 */
export const LOAD_SKILL_MAX_SLUGS = 20;
export const loadSkillToolInput = z
  .object({
    slugs: z
      .array(
        z
          .string()
          .min(1)
          .max(120)
          .regex(/^[a-z0-9-]+$/, "lowercase letters/digits/hyphens"),
      )
      .min(1)
      .max(LOAD_SKILL_MAX_SLUGS),
  })
  .strict();
export type LoadSkillToolInput = z.infer<typeof loadSkillToolInput>;

/**
 * The set of tools shipped in P5. Other phases extend by adding a new
 * entry; the dispatcher walks this map at registration time.
 */
/**
 * The ONE `add_module` input — consolidates add_module_to_{page,layout,template}
 * (audit #2). `target` picks the destination; `targetRef` is a slug OR a uuid
 * (resolved server-side — a slug is friendlier for the AI to hold than a uuid).
 * Same two modes as before: `moduleId` reuses an existing module (now for ALL
 * three targets — layout used to be mint-only), or the authoring fields mint a
 * new one (raw html is fine — moduleize turns it into a proper module). Exactly
 * one mode, enforced by the shared superRefine.
 */
export const addModuleToolInput = z
  .object({
    target: z.enum(["page", "layout", "template"]),
    /** Page: id or URL path. Layout / template: slug or id. Resolved server-side. */
    // A page path can run to ~390 chars (6 levels x 64-char slugs).
    targetRef: z.string().min(1).max(500),
    blockName: z.string().min(1).max(80),
    position: positionInputSchema,
    /** Reuse an existing module by id (any target). Mutually exclusive with the
     *  authoring fields. */
    moduleId: z.string().uuid().optional(),
    displayName: z.string().min(1).max(128).optional(),
    description: z.string().max(1000).optional(),
    kind: z.enum(["chrome", "hero", "content", "cta", "utility"]).optional(),
    type: slugSchema.optional(),
    html: sourceTextArg(z.string().min(1).max(50_000), "html").optional(),
    css: sourceTextArg(z.string().max(50_000), "css").optional(),
    js: sourceTextArg(z.string().max(50_000), "js").optional(),
    fields: z.array(moduleFieldSchema).max(64).optional(),
    bindThemeLiterals: z.boolean().optional(),
    /**
     * The placement's initial content, applied IN THE SAME CALL (2026-07
     * — a freshly minted module must never land empty and wait for a
     * second round-trip). ONE rule for every target: content goes in
     * `values`. target='page': fills the placement's content_instance.
     * target='template': every fanned-out placement gets these values.
     * target='layout': chrome has no content_instance, so the handler
     * stores the values as the minted module's `fields[].default` —
     * which requires explicit `fields` (moduleize field names are
     * unknowable up front) and is rejected for `moduleId` reuse (a
     * shared module renders its stored defaults; update_modules_many
     * changes them).
     */
    values: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.target === "layout" && input.values !== undefined) {
      if (input.moduleId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Reusing a module on a layout renders the module's STORED field defaults — `values` has nothing to bind to. Drop `values` (the chrome shows the module as-is), or change the shared copy via update_modules_many.",
        });
      } else if (input.fields === undefined || input.fields.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "target='layout' with `values` needs explicit `fields` — chrome stores the values as field defaults, so the field names must be declared in this call (raw-HTML field inference can't know your value keys).",
        });
      } else {
        const known = new Set(input.fields.map((f) => f.name));
        const unknown = Object.keys(input.values).filter((k) => !known.has(k));
        if (unknown.length > 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `\`values\` keys [${unknown.join(", ")}] match no declared field — declared: [${[...known].join(", ")}].`,
          });
        }
      }
    }
    // `moduleId` is PLACEMENT-ONLY (see the buildPageModuleSchema note): a
    // placement that CAN succeed must not fail over an extra authoring field
    // (§1A/§11), so we do NOT reject a moduleId call that also carries authoring
    // fields. Those fields are not applied here; the tool HANDLER surfaces an
    // INFO for any ignored field whose value DIFFERS from the module's stored
    // one, pointing at update_modules_many — so a dropped change is never silent (§2).
    if (input.moduleId !== undefined) return;
    if (input.displayName === undefined || input.html === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Pass either `moduleId` (place an existing module from list_modules) " +
          "or `displayName` + `html` (mint a new module).",
      });
    }
    // 2026-07 — a freshly minted module must carry its initial copy IN
    // THIS call, via `values` on every target (`fields[].default` also
    // satisfies it — that's where layout values land anyway). Without
    // either, the placement rendered EMPTY until a second round-trip —
    // the exact two-step build_page was created to kill. Only enforced
    // when the caller authored explicit fields; the raw-HTML path goes
    // through moduleize, which enforces defaults itself.
    // A `list` field bound to a shared list the module fixes (`list`), or
    // fed by a source, already has its content: requiring a default there
    // refused the very footer-bound-to-the-menu call the manage-menu skill
    // prescribes (PR #1121 e2e-livedit run 40297574140).
    const carriesContent = (f: ModuleField): boolean =>
      ("default" in f && f.default !== undefined) ||
      (f.kind === "list" && (f.bind === "source" || (f.bind === "shared" && f.list !== undefined)));
    if (
      input.fields !== undefined &&
      input.fields.length > 0 &&
      input.values === undefined &&
      !input.fields.some(carriesContent)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "A minted module needs its initial content IN THIS CALL: pass `values` " +
          "({fieldName: value, …}) for this placement, or give the fields `default`s. " +
          'A list field bound to a site list carries its content through `list` ({kind:"list", bind:"shared", list:"caelo:list/<id>"} — create the list first with upsert_lists_many). ' +
          "Without either, the module renders empty placeholders until a second call.",
      });
    }
  });
export type AddModuleToolInput = z.infer<typeof addModuleToolInput>;

/**
 * v0.2.16 — `add_plugin_to_page` AI tool. Inserts a plugin's
 * `<div data-caelo-plugin>` placeholder into a page's block via a
 * synthetic module. The placeholder is what the static-generator's
 * plugin pass (apps/static-generator/src/plugin-pass.ts) replaces
 * with the plugin's `staticRender` output at deploy time, and what
 * the plugin's Web Component hydrates against on the client. The
 * tool resolves `plugin-host`'s in-memory registry to confirm the
 * plugin is loaded + active before creating the module.
 */
export const addPluginToPageToolInput = z
  .object({
    pageId: z.string().uuid(),
    pluginSlug: z.string().min(1).max(80),
    blockName: z.string().min(1).max(80),
    /** "top" | "bottom" | a 0-based integer index. */
    position: positionInputSchema,
  })
  .strict();

// ─── v0.12.0 — content_instances + placement AI tools ─────────────────

/**
 * `list_content_instances` — browse the content library. The `placementCount`
 * returned per row is a blast-radius affordance: the AI can decide whether
 * to edit a shared instance (propagates everywhere) or fork it first.
 */
export const listContentInstancesToolInput = z
  .object({
    moduleId: z.string().uuid().optional(),
    slug: z.string().min(1).max(64).optional(),
    /** Free-text matches against displayName + slug. Case-insensitive substring. */
    search: z.string().min(1).max(128).optional(),
    /** Narrow to "instances referenced from this page" for chat-runner planning. */
    pageId: z.string().uuid().optional(),
  })
  .strict();

export const getContentInstanceToolInput = z
  .object({
    id: z.string().uuid(),
  })
  .strict();

/** Issue #1387 — the re-read a draft conflict on a plugin row names. */
export const getPluginDraftRowsToolInput = z
  .object({
    rowIds: z.array(z.string().uuid()).min(1).max(100),
  })
  .strict();

export const createContentInstanceToolInput = contentInstanceCreateSchema;
export const setContentInstanceValuesToolInput = contentInstanceUpdateSchema;
export const deleteContentInstanceToolInput = contentInstanceDeleteSchema;
export const setPlacementContentToolInput = setPlacementContentSchema;
export const forkPlacementContentToolInput = forkPlacementContentSchema;

export type AddPluginToPageToolInput = z.infer<typeof addPluginToPageToolInput>;
export type ListContentInstancesToolInput = z.infer<typeof listContentInstancesToolInput>;
export type GetContentInstanceToolInput = z.infer<typeof getContentInstanceToolInput>;
export type CreateContentInstanceToolInput = z.infer<typeof createContentInstanceToolInput>;
export type SetContentInstanceValuesToolInput = z.infer<typeof setContentInstanceValuesToolInput>;
export type DeleteContentInstanceToolInput = z.infer<typeof deleteContentInstanceToolInput>;
export type SetPlacementContentToolInput = z.infer<typeof setPlacementContentToolInput>;
export type ForkPlacementContentToolInput = z.infer<typeof forkPlacementContentToolInput>;

/** Chat ops input shapes — used by the SvelteKit form actions. */
export const chatCreateSessionInput = z
  .object({
    title: z.string().min(1).max(200).optional(),
    /** P6.7.4 — bind the new chat to one page (live-edit surface). */
    pageId: z.string().uuid().optional(),
    /** P6.7.4 — bind the new chat to one template (template editor). */
    templateId: z.string().uuid().optional(),
    /** P10.5 — when set, this is an ephemeral subagent session; sidebar filters it out. */
    subagentRole: z.string().min(1).max(120).optional(),
    /**
     * P10.5 — parent chat session id. Issue #620: a subagent session takes
     * its parent's branch binding and its writes count as the parent's.
     */
    parentChatSessionId: z.string().uuid().nullable().optional(),
    /**
     * Issue #620 — bind to an ISOLATED branch instead of the site's shared
     * draft: an explicit experiment ("try a redesign") or a site migration.
     */
    isolation: z.enum(["experiment", "migration"]).optional(),
    /**
     * Issue #1253 — the session is an external agent's (one chat per
     * agent): the client app it works for ("Claude Code", a token's label).
     * The chat list groups such chats per client, and Live Edit never picks
     * one as the operator's own chat.
     */
    agentClient: z.string().min(1).max(200).optional(),
  })
  .strict();

/** Raster image types understood by all supported chat providers. */
export const CHAT_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
/** Limit originals before upload so every accepted attachment can reach the provider. */
export const CHAT_MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/**
 * issue #190 — an operator-attached image riding a user chat message.
 * References a media_assets row (the upload endpoint owns validation
 * + storage); image/* only in v1 so the provider mapping is always an
 * image part.
 */
export const chatAttachmentSchema = z
  .object({
    /** Set for an operator upload — a `media_assets` row. */
    assetId: z.string().uuid().optional(),
    /**
     * Set for an AI-produced chat image — an object-store key under
     * `CHAT_IMAGE_PREFIX`. Deliberately not a media asset: see the prefix's
     * doc comment. Exactly one of `assetId` / `storageKey` is present.
     */
    storageKey: z.string().min(1).max(512).optional(),
    mime: z.enum(CHAT_IMAGE_MIMES),
    alt: z.string().max(2048).optional(),
  })
  .strict()
  .refine((a) => (a.assetId === undefined) !== (a.storageKey === undefined), {
    message: "exactly one of assetId (operator upload) or storageKey (chat image) must be set",
  });
export type ChatAttachment = z.infer<typeof chatAttachmentSchema>;

/** issue #190 — attachments-per-message cap; bounds provider payload size. */
export const CHAT_MAX_ATTACHMENTS = 4;

/**
 * An element reference riding a chat message. `selector` is empty for a
 * module picked from the composer's module dropdown. `selectedText` and
 * `context` come from a right-click / text selection in the live-edit
 * preview (#916): what the operator selected and the text of the block
 * around it, so the AI knows exactly what was meant. `blockName` /
 * `position` / `field` (#917) — plus `item` / `key` for an entry of a
 * local list field (epic #1107) — name the placement field the text
 * comes from when the preview marked it, so the AI can address it in
 * `set_page_module_content_many` without inspecting the page first.
 * `listItem` is the `data-caelo-list-item` of the list entry the element
 * sits in (epic #1107, `docs/lists.md` §13): the chip then names that
 * entry — of a shared list, or of a module's own list — not just the
 * module around it.
 */
export const chatChipSchema = z
  .object({
    moduleId: z.string().uuid(),
    selector: z.string().max(500),
    label: z.string().min(1).max(200),
    selectedText: z.string().min(1).max(2000).optional(),
    context: z.string().min(1).max(500).optional(),
    blockName: z.string().min(1).max(80).optional(),
    position: z.number().int().nonnegative().optional(),
    field: z.string().min(1).max(200).optional(),
    item: z.string().uuid().optional(),
    key: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/)
      .optional(),
    listItem: z.string().max(200).regex(LIST_ITEM_ATTR_RE).optional(),
  })
  .strict();
export type ChatChip = z.infer<typeof chatChipSchema>;

/** Cap on chips per message; bounds the persisted user-message size. */
export const CHAT_MAX_CHIPS = 20;

export const chatSendMessageInput = z
  .object({
    chatSessionId: z.string().uuid(),
    // Optional as of Plan B: a resume turn (see `resumeApproval`) carries no
    // operator content — it re-runs the paused gated turn. A refine below
    // requires exactly one of content / resumeApproval.
    content: z.string().min(1).max(8000).optional(),
    previewSelection: pluginPreviewSelectionSchema.optional(),
    /** Element-reference chips appended to the message. */
    chips: z.array(chatChipSchema).max(CHAT_MAX_CHIPS).default([]),
    /** issue #190 — operator-attached images (see chatAttachmentSchema). */
    attachments: z.array(chatAttachmentSchema).max(CHAT_MAX_ATTACHMENTS).default([]),
    /**
     * issue #29 — provenance of this turn. 'system' marks an auto-injected
     * message the operator did NOT type (crawl-completion nudge, post-
     * approval continuation): the model still receives it as a user turn,
     * but the UI renders it as a muted status note instead of "You:".
     * Omitted / undefined = operator-authored.
     */
    origin: z.enum(["operator", "system"]).optional(),
    /**
     * P6.7.3 — the active /edit page id, threaded so the chat-runner can
     * compose a Current-page volatile chunk in the system prompt and so
     * tools that operate on a page (add_module target='page') know the target
     * without a chip. Optional because the standalone chat editor at
     * /content/chat doesn't have a page context.
     */
    activePageId: z.string().uuid().optional(),
    /**
     * Plan B (SDK approval gate) — production resume of a paused gated turn.
     * When set, this is NOT a new operator message: the runner appends the
     * SDK tool-approval-response (the Owner's in-chat Approve/Reject) to the
     * paused turn's history and re-runs so the SDK either executes the gated
     * tool (approved) or lets the model react to the denial. `approvalId` is
     * the SDK id surfaced on the tool-approval-request ClientEvent.
     */
    resumeApproval: z
      .object({
        approvalId: z.string().min(1).max(200),
        approved: z.boolean(),
        reason: z.string().max(2000).optional(),
      })
      .strict()
      .optional(),
    /**
     * Issue #658 — a caelo_chat turn resuming ITS paused turn once the
     * operator decided every approval card of it (in the Live Edit chat).
     * The runner claims the recorded decisions (chat_turn_approvals) and
     * appends them as SDK tool-approval-responses. Only the external
     * agent's own call sets this; the Live Edit chat never does.
     */
    resumeDecidedApprovals: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.content !== undefined ||
      d.resumeApproval !== undefined ||
      d.resumeDecidedApprovals === true,
    { message: "content, resumeApproval or resumeDecidedApprovals is required" },
  );

export const chatRenameSessionInput = z
  .object({
    chatSessionId: z.string().uuid(),
    title: z.string().min(1).max(200),
  })
  .strict();

export const chatPublishInput = z
  .object({
    chatSessionId: z.string().uuid(),
    /**
     * Optional partial-publish filter (P5.2 #5). When present, only
     * entities listed here are merged into main; the rest stay on the
     * branch for a later publish. Empty array means "publish nothing"
     * and is rejected; omit the field to publish everything.
     */
    entities: z
      .array(
        z
          .object({
            // v0.9.0 — "layout" joined the enum so the Stage picker can
            // include/exclude it.
            kind: z.enum([
              "module",
              "template",
              "page",
              "pageLayout",
              "pageModuleContent",
              "layout",
              // Epic #1107 — shared lists, list types, page types.
              "listType",
              "list",
              "pageType",
              // v0.11.0 (#45) — themes primitive joins the publish/Stage
              // surface so chat-branched theme edits replay into live
              // on chat.publish.
              "theme",
              // A plugin private-storage row written on the branch.
              "pluginRow",
            ]),
            entityId: z.string().uuid(),
          })
          .strict(),
      )
      .min(1)
      .optional(),
  })
  .strict();

export const aiMemorySetInput = z
  .object({
    slot: z.enum(["purpose", "brand-voice", "tone", "banned-phrases", "instructions", "glossary"]),
    body: z.string().max(4000),
  })
  .strict();

export const aiMemoryReviewInput = z
  .object({
    proposalId: z.string().uuid(),
    decision: z.enum(["accept", "reject"]),
  })
  .strict();

export const aiProvidersSetInput = z
  .object({
    name: z.enum(["anthropic", "openai", "google", "local-openai-compat"]),
    displayName: z.string().min(1).max(100),
    config: z.record(z.string(), z.unknown()).default({}),
    isActive: z.boolean().default(true),
    /**
     * Optional plaintext API key. When present the op encrypts it with the
     * project KEK and persists ciphertext + IV + KEK fingerprint. When
     * absent the existing stored key (if any) is preserved untouched —
     * lets the Owner edit displayName / model / baseUrl without re-pasting.
     * Audit logs `apiKeyChanged: boolean`, never the value.
     */
    apiKey: z.string().min(1).max(500).optional(),
  })
  .strict();

/**
 * Input for `ai_providers.clear_key` — Owner-only NULLs the encrypted
 * triplet so the resolver falls back to the env-var path for that
 * provider (or returns null if no env is set, which surfaces the
 * "configure AI provider" UI banner).
 */
export const aiProvidersClearKeyInput = z
  .object({
    name: z.enum(["anthropic", "openai", "google", "local-openai-compat"]),
  })
  .strict();

/**
 * P6.7.5 — page-lifecycle tools. Three identifiers, three independent
 * tools so the AI never silently substitutes one for another.
 */
const slugInputSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters/digits/hyphens, leading non-hyphen");

/**
 * P18 AI-completeness — `create_template` AI tool input. Wraps
 * `templates.create` (widened to AI in this pass per CLAUDE.md §11
 * default-AI-allowed scope). `layoutId` is optional; the op resolves to
 * `site_defaults.default_layout_id` when omitted.
 */
export const createTemplateToolInput = z
  .object({
    slug: slugInputSchema,
    displayName: z.string().min(1).max(256),
    html: sourceTextArg(z.string().min(1).max(2_000_000), "html"),
    css: sourceTextArg(z.string().max(2_000_000), "css").default(""),
    layoutId: z.string().uuid().optional(),
    /** #1276 — exactly one of: the existing page type this template serves… */
    pageType: pageTypeSlugSchema.optional(),
    /** …or a new page type created with this template as its default. */
    newPageType: newPageTypeSchema.optional(),
    // Optional block-set metadata, symmetric with create_layout. Omit to
    // auto-derive blocks from <caelo-slot> tags; pass to set displayName /
    // position (each name must match a slot). Enforced op-side in
    // templates.create (loud reject on a slot-less block).
    blocks: z
      .array(
        z.object({
          name: z.string().min(1).max(80),
          displayName: z.string().min(1).max(200),
          position: z.number().int().min(0).max(1000),
        }),
      )
      .optional(),
  })
  .strict();

/**
 * The ONE remove-module input — `target` picks page vs layout, `targetRef` is a
 * slug OR a uuid (resolved server-side). Mirrors `add_module` so placement and
 * un-placement share one shape. (No `template` target: there is no
 * remove_module_from_template, matching the add-side history.)
 */
export const removeModuleFromToolInput = z
  .object({
    target: z.enum(["page", "layout"]),
    // A page path can run to ~390 chars (6 levels x 64-char slugs).
    targetRef: z.string().min(1).max(500),
    moduleId: z.string().uuid(),
    /**
     * #1663 — which placement of `moduleId` to remove when the target holds
     * it more than once: its block and 0-based position there (the same
     * address `set_placement_content` and `move_module` take). Needed only
     * then; the refusal names the placements.
     */
    blockName: z.string().min(1).max(80).optional(),
    position: z.preprocess(
      (v) => (typeof v === "string" && /^\d+$/.test(v) ? Number.parseInt(v, 10) : v),
      z.number().int().min(0).max(1000).optional(),
    ),
    /**
     * #1663 — remove EVERY placement of the module on the target (only in
     * `blockName` when given). Without it a module placed twice is refused,
     * because removing them all silently took the other placement's content
     * with it.
     */
    allPlacements: z.boolean().optional(),
  })
  .strict();
export type RemoveModuleFromToolInput = z.infer<typeof removeModuleFromToolInput>;

// v0.11.0 (#45) — theme edits are `set_theme_tokens` (loose-name patch) /
// `propose_create_theme` (gated mint) / `propose_activate_theme` (gated
// flip) — see packages/admin-core/src/ai/tools/{update-theme-tokens,get-theme,…}.ts.

export const setTemplateLayoutToolInput = z
  .object({
    templateId: z.string().uuid(),
    layoutSlug: slugInputSchema,
  })
  .strict();

export const createLayoutToolInput = z
  .object({
    slug: slugInputSchema,
    displayName: z.string().min(1).max(200),
    html: sourceTextArg(z.string().min(1).max(50_000), "html"),
    css: sourceTextArg(z.string().max(50_000), "css").optional(),
    blocks: z
      .array(
        z
          .object({
            name: z.string().min(1).max(80),
            displayName: z.string().min(1).max(200),
            position: z.number().int().min(0).max(1000),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();

/** #1276 — the default layout only: there is no default template or page type. */
export const setSiteDefaultsToolInput = z
  .object({
    defaultLayoutSlug: slugInputSchema,
  })
  .strict();

/**
 * P6.7.7 — content-ops follow-ups: clone a page, swap a page's
 * template, reorder modules within a block, move a module across
 * blocks. All wrap existing or new ops; the tool layer captures the
 * user-facing intent (which the system prompt steers the AI toward).
 */
export const duplicatePageToolInput = z
  .object({
    sourcePageId: z.string().uuid(),
    newSlug: slugInputSchema,
    newTitle: z.string().min(1).max(256).optional(),
    /** #1142 — the copy's breadcrumb label; omitted = newTitle when given, else the source's. */
    newShortTitle: pageShortTitleSchema.optional(),
    targetTemplateId: z.string().uuid().optional(),
    /** #1276 — the copy's page type (slug); omitted = the source's. */
    pageType: pageTypeSlugSchema.optional(),
    /** Where the copy sits: a parent page id, or null for the top level.
     *  Omitted = next to the source (same parent). */
    newParentPageId: z.string().uuid().nullable().optional(),
  })
  .strict();

export const repointPageTemplateToolInput = z
  .object({
    pageId: z.string().uuid(),
    newTemplateId: z.string().uuid(),
    /**
     * `drop` discards modules in blocks that don't exist on the new
     * template. `preserve-as-block` reroutes them to a named block on
     * the new template (must exist). The AI should ASK the user when
     * the diff would drop modules; only pass `drop` after explicit
     * confirmation.
     */
    orphanDisposition: z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("drop") }).strict(),
        z.object({ kind: z.literal("preserve-as-block"), blockName: slugInputSchema }).strict(),
      ])
      .default({ kind: "drop" }),
  })
  .strict();

/**
 * `move_module` position: `top` | `bottom` | a 0-based index in the target
 * block, plus `up` / `down` (one slot within the module's CURRENT block).
 * Same quote-stripping + numeric-string coercion as `positionInputSchema`.
 */
export const movePositionInputSchema = z.preprocess(
  stripSurroundingQuotes,
  z.union([
    z.enum(["top", "bottom", "up", "down"]),
    z.preprocess(
      (v) => (typeof v === "string" && /^\d+$/.test(v) ? Number.parseInt(v, 10) : v),
      z.number().int().min(0).max(1000),
    ),
  ]),
);

/**
 * `move_module` — moves a placement to `toBlockName` (omitted = the block it
 * is in now, i.e. a reorder) at `position`. `up` / `down` only make sense
 * inside the current block; the handler refuses them with another block.
 */
export const moveModuleToolInput = z
  .object({
    pageId: z.string().uuid(),
    moduleId: z.string().uuid(),
    /**
     * #1195 — which placement of `moduleId` to move when the page holds it
     * more than once: its block and 0-based position there. Needed only
     * then; the error names the placements.
     */
    fromBlockName: z.string().min(1).max(80).optional(),
    fromPosition: z.preprocess(
      (v) => (typeof v === "string" && /^\d+$/.test(v) ? Number.parseInt(v, 10) : v),
      z.number().int().min(0).max(1000).optional(),
    ),
    toBlockName: z.string().min(1).max(80).optional(),
    position: movePositionInputSchema,
  })
  .strict();

/**
 * P7 — `find_media`. Searches the media library by alt-text /
 * filename / mime. Each row carries the media UUID (what
 * `set_theme_asset` / `set_media_alt_many` require) plus a pre-resolved
 * variant URL. The AI's only media-inventory surface — the `## Media`
 * system-prompt block was removed by the context diet (#300), so every
 * asset lookup ("an image of a sunlit office") goes through this tool.
 */
export const findMediaToolInput = z
  .object({
    query: z.string().max(256).optional(),
    mime: z
      .enum([
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/avif",
        "image/gif",
        "image/svg+xml",
        "image/x-icon",
        "application/pdf",
        "video/mp4",
      ])
      .optional(),
    limit: z.number().int().min(1).max(50).default(15),
  })
  .strict();
export type FindMediaToolInput = z.infer<typeof findMediaToolInput>;

/**
 * run #10 D4 — `regenerate_media_variants`. Recovery tool for a media
 * variant a page names but the asset lacks (#1600: a Stage records it,
 * Publish live and production builds refuse it): re-runs
 * the image pipeline for the named assets (or every asset with an
 * incomplete ladder) and reports per-asset what was added or why
 * nothing could be.
 */
export const regenerateMediaVariantsToolInput = z
  .object({
    assetIds: z.array(z.string().uuid()).min(1).max(100).optional(),
    allMissing: z.boolean().default(false),
  })
  .strict()
  .refine((v) => (v.assetIds !== undefined) !== v.allMissing, {
    message: "pass either assetIds or allMissing: true (exactly one)",
  });
export type RegenerateMediaVariantsToolInput = z.infer<typeof regenerateMediaVariantsToolInput>;

/**
 * P7 — one item of `set_media_alt_many`. AI may improve a11y on an existing asset
 * without a human round-trip (e.g. when the editor uploaded an image
 * with the default alt and the AI reads its content). Updates only
 * the alt field on `media_assets`.
 */
export const setMediaAltToolInput = z
  .object({
    assetId: z.string().uuid(),
    alt: z.string().max(2048),
  })
  .strict();
export type SetMediaAltToolInput = z.infer<typeof setMediaAltToolInput>;

/**
 * 0184 — `set_home_page`. AI designates a page as the site homepage.
 * Records `site_defaults.home_page_id`; the page keeps its own slug but
 * resolves to `/`.
 */
export const setHomePageToolInput = z.object({ pageId: z.string().uuid() }).strict();
export type SetHomePageToolInput = z.infer<typeof setHomePageToolInput>;

/**
 * 0284 (#802) — `set_not_found_page`. AI designates the page the static
 * build ships as `/404.html` (shown for unknown URLs, status 404);
 * `pageId: null` clears the designation.
 */
export const setNotFoundPageToolInput = z.object({ pageId: z.string().uuid().nullable() }).strict();
export type SetNotFoundPageToolInput = z.infer<typeof setNotFoundPageToolInput>;

/**
 * 0181 — one item of `set_media_source_many`. AI records an asset's provenance (source
 * kind + origin detail) and licence when known. All fields but the
 * assetId are optional; the op COALESCEs so omitted fields stay
 * unchanged.
 */
export const setMediaSourceToolInput = z
  .object({
    assetId: z.string().uuid(),
    sourceKind: z.enum(["upload", "ai_generated", "imported", "external"]).optional(),
    sourceDetail: z.string().max(2048).optional(),
    license: z.string().max(200).optional(),
  })
  .strict();
export type SetMediaSourceToolInput = z.infer<typeof setMediaSourceToolInput>;

/**
 * P8 — one item of `set_page_seo_many`. Manual / panel writes to the per-page SEO
 * sidecar. AI calls this only on explicit user intent
 * ("set the home meta description to ..."). Doesn't bump fingerprints
 * (autofilled_at / optimized_at).
 */
export const setPageSeoToolInput = z
  .object({
    pageId: z.string().uuid(),
    seoTitle: seoTitleSchema.optional(),
    metaDescription: z.string().max(320).optional(),
    ogTitle: ogTitleSchema.optional(),
    ogDescription: ogDescriptionSchema.optional(),
    ogImageAssetId: z.string().uuid().nullable().optional(),
    canonicalUrl: z.string().max(2048).nullable().optional(),
    noindex: z.boolean().optional(),
    ...seoRobotsInputShape,
    nosnippetPlacements: z.array(placementRefSchema).max(64).optional(),
    changefreq: z
      .enum(["always", "hourly", "daily", "weekly", "monthly", "yearly", "never"])
      .optional(),
    priority: z.number().min(0).max(1).optional(),
  })
  .strict();
export type SetPageSeoToolInput = z.infer<typeof setPageSeoToolInput>;

/**
 * P8 — one item of `autofill_page_seo_many`.
 * Fill-once. Refuses when the page's SEO was already autofilled. The AI
 * calls it before a page's first Stage; staging and production builds
 * refuse pages without a meta description (deploy/missing-seo.ts).
 */
export const autofillPageSeoToolInput = z
  .object({
    pageId: z.string().uuid(),
    metaDescription: z.string().trim().min(1).max(320),
    ogImageAssetId: z.string().uuid().nullable().optional(),
    seoTitle: seoTitleSchema.pipe(z.string().min(1)).optional(),
    ogTitle: ogTitleSchema.pipe(z.string().min(1)).optional(),
    ogDescription: ogDescriptionSchema.pipe(z.string().min(1)).optional(),
  })
  .strict();
export type AutofillPageSeoToolInput = z.infer<typeof autofillPageSeoToolInput>;

/**
 * P8 AI-first review pass — bulk variants. Per CLAUDE.md §11, bulk
 * tools save round-trips when the AI knows it has N changes to make
 * in a single turn. The handlers run inside one transaction so the
 * batch is all-or-nothing.
 */
/**
 * #1550 — when a redirect the AI saves goes live: `next_publish` (Staged:
 * staging serves it at once, the live site with the next Publish live),
 * `later` (a Draft, served nowhere), `now` (Staged, plus a Go live now
 * proposal the operator approves on its card; live once approved).
 */
export const redirectGoLiveToolSchema = z.enum(["next_publish", "later", "now"]);

export const findRedirectsToolInput = z
  .object({
    query: z.string().max(500).optional(),
    statusCode: z
      .union([z.literal(301), z.literal(302), z.literal(307), z.literal(308), z.literal(410)])
      .optional(),
    limit: z.number().int().min(1).max(200).default(50),
  })
  .strict();
export type FindRedirectsToolInput = z.infer<typeof findRedirectsToolInput>;

export const bulkCreateRedirectsToolInput = z
  .object({
    items: z
      .array(
        z
          .object({
            fromPath: z.string().min(1).max(500),
            toPath: redirectTargetPathSchema,
            statusCode: z
              .union([
                z.literal(301),
                z.literal(302),
                z.literal(307),
                z.literal(308),
                z.literal(410),
              ])
              .default(301),
          })
          .strict(),
      )
      .min(1)
      .max(500),
    upsert: z.boolean().default(false),
    /** #1550 — when the saved rules go live (see {@link redirectGoLiveToolSchema}). */
    goLive: redirectGoLiveToolSchema.default("next_publish"),
  })
  .strict();
export type BulkCreateRedirectsToolInput = z.infer<typeof bulkCreateRedirectsToolInput>;

/**
 * v0.9.13 — Singular + bulk status-flip AI tool inputs.
 *
 * Wraps the `pages.set_status` and `pages.set_status_many` ops. Drafts
 * are LIVE-EDIT ONLY; Stage and Production deploys filter to
 * `status='published'`. Use the bulk form for "publish all drafts" or
 * any N>1 flip — saves N round-trips + N snapshot writes + N audit rows.
 */
export const setPagesStatusManyToolInput = z
  .object({
    pageIds: z.array(z.string().uuid()).min(1).max(200),
    status: z.enum(["draft", "published"]),
  })
  .strict();
export type SetPagesStatusManyToolInput = z.infer<typeof setPagesStatusManyToolInput>;

export const bulkDeleteRedirectsToolInput = z
  .object({
    redirectIds: z.array(z.string().uuid()).max(500).optional(),
    fromPaths: z.array(z.string().min(1).max(500)).max(500).optional(),
    matches: z.string().min(1).max(500).optional(),
    /** #1550 — when the removals go live (see {@link redirectGoLiveToolSchema}). */
    goLive: redirectGoLiveToolSchema.default("next_publish"),
  })
  .strict();
export type BulkDeleteRedirectsToolInput = z.infer<typeof bulkDeleteRedirectsToolInput>;

export const bulkOptimizeSeoToolInput = z
  .object({
    items: z
      .array(
        z
          .object({
            pageId: z.string().uuid(),
            metaDescription: z.string().min(1).max(320).optional(),
            seoTitle: seoTitleSchema.optional(),
            ogTitle: ogTitleSchema.optional(),
            ogDescription: ogDescriptionSchema.optional(),
            ogImageAssetId: z.string().uuid().nullable().optional(),
          })
          .strict()
          .refine(
            (u) =>
              u.metaDescription !== undefined ||
              u.seoTitle !== undefined ||
              u.ogTitle !== undefined ||
              u.ogDescription !== undefined,
            "each item rewrites at least one of `metaDescription`, `seoTitle`, `ogTitle`, `ogDescription`",
          ),
      )
      .min(1)
      .max(200),
    context: z.string().max(4000).optional(),
  })
  .strict();
export type BulkOptimizeSeoToolInput = z.infer<typeof bulkOptimizeSeoToolInput>;

export type SiteMemoryProposeToolInput = z.infer<typeof siteMemoryProposeToolInput>;
export type CreateTemplateToolInput = z.infer<typeof createTemplateToolInput>;
// v0.10.22 — `UpdateThemeToolInput` removed alongside `update_theme` tool.
export type ChatCreateSessionInput = z.infer<typeof chatCreateSessionInput>;
export type ChatSendMessageInput = z.infer<typeof chatSendMessageInput>;
export type ChatRenameSessionInput = z.infer<typeof chatRenameSessionInput>;
export type ChatPublishInput = z.infer<typeof chatPublishInput>;
export type AiMemorySetInput = z.infer<typeof aiMemorySetInput>;
export type AiMemoryReviewInput = z.infer<typeof aiMemoryReviewInput>;
export type AiProvidersSetInput = z.infer<typeof aiProvidersSetInput>;
export type AiProvidersClearKeyInput = z.infer<typeof aiProvidersClearKeyInput>;
export type SetTemplateLayoutToolInput = z.infer<typeof setTemplateLayoutToolInput>;
export type CreateLayoutToolInput = z.infer<typeof createLayoutToolInput>;
export type SetSiteDefaultsToolInput = z.infer<typeof setSiteDefaultsToolInput>;
export type DuplicatePageToolInput = z.infer<typeof duplicatePageToolInput>;
export type RepointPageTemplateToolInput = z.infer<typeof repointPageTemplateToolInput>;
export type MoveModuleToolInput = z.infer<typeof moveModuleToolInput>;
// v0.10.22 — `SetNavMenuToolInput` removed alongside `set_nav_menu` tool.

/**
 * P10A — `propose_skill`. AI drafts a new skill body (or revision) and
 * queues it for Owner review. Per CLAUDE.md §2: skills augment the AI's
 * own system prompt, so site-wide activation requires explicit Owner
 * confirmation. The proposal lands in skill_proposals; Owner accepts
 * (creates `skills` row at status='awaiting_activation') and then
 * activates separately.
 */
export const proposeSkillToolInput = z
  .object({
    slug: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[a-z0-9-]+$/, "lowercase letters/digits/hyphens"),
    displayName: z.string().min(1).max(200),
    description: z.string().max(1000).default(""),
    body: z.string().min(1).max(20000),
    rationale: z.string().min(1).max(1000),
    allowlistedTools: z.array(z.string().min(1).max(120)).default([]),
    hints: z
      .object({
        keywords: z.array(z.string().min(1).max(80)).default([]),
        chipTrigger: z.boolean().default(false),
        alwaysOn: z.boolean().default(false),
      })
      .strict()
      .default({ keywords: [], chipTrigger: false, alwaysOn: false }),
  })
  .strict();
export type ProposeSkillToolInput = z.infer<typeof proposeSkillToolInput>;

/**
 * P11 — `submit_plugin`. AI submits a Tier 2 plugin for validation +
 * Owner approval. CLAUDE.md §2 invariant: AI submits, human Owner
 * activates. Tier 1 plugins ship via human PR + signed release; the AI
 * tool surface cannot promote — the manifest field `tier` is forced
 * to 2 by the handler.
 */
export const submitPluginToolInput = z
  .object({
    slug: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[a-z][a-z0-9-]*$/, "lowercase, dash-separated"),
    version: z
      .string()
      .min(1)
      .max(40)
      .regex(/^\d+\.\d+\.\d+(-[a-z0-9.]+)?$/, "semver"),
    /** Manifest object as written by the plugin author. Tier-1 fields
     *  (`requestedCapabilities`, `workers`, `tools`) and `tier: 1`
     *  are rejected by the validator. */
    manifest: z.record(z.string(), z.unknown()),
    /** Full source code of the plugin's compiled JS module. */
    source: z.string().min(1).max(200_000),
  })
  .strict();
export type SubmitPluginToolInput = z.infer<typeof submitPluginToolInput>;

/**
 * v0.6.0 W4 — composite workflow tool. Bootstraps a fresh install in
 * one tool call: creates a default layout (header/content/footer), a
 * default template (single `content` block), and pins both via
 * `site_defaults.set`. Replaces the 4-5 step bootstrap dance the AI
 * currently has to orchestrate via the bootstrap-site skill.
 *
 * Every field is optional + has a sensible default — the AI can call
 * with `{}` on the smallest case and get a working scaffold.
 */
export const bootstrapSiteScaffoldToolInput = z
  .object({
    /** Slug for the new layout. Defaults to `site-default`. */
    layoutSlug: z.string().min(1).max(120).optional(),
    /** Display name for the new layout. Defaults to `Site default`. */
    layoutDisplayName: z.string().min(1).max(256).optional(),
    /** Block names for the layout. Defaults to header/content/footer.
     * The `content` block is REQUIRED (where the template renders);
     * the validator inserts it if missing. */
    layoutBlocks: z
      .array(
        z.object({
          name: z
            .string()
            .min(1)
            .max(64)
            .regex(/^[a-z][a-z0-9-]*$/),
          displayName: z.string().min(1).max(128),
        }),
      )
      .max(8)
      .optional(),
    /** Slug for the new template. Defaults to `home`. */
    templateSlug: z.string().min(1).max(120).optional(),
    /** Display name for the new template. Defaults to `Home template`. */
    templateDisplayName: z.string().min(1).max(256).optional(),
    /**
     * #1276 — the page type the new template serves (every template has
     * one). An existing slug joins that type; else the type is created
     * with the template. Defaults to the `home` page type.
     */
    templatePageType: newPageTypeSchema.optional(),
    /** Whether to pin the new layout as the site's default layout. Defaults to true. */
    setAsDefaults: z.boolean().optional(),
  })
  .strict();
export type BootstrapSiteScaffoldToolInput = z.infer<typeof bootstrapSiteScaffoldToolInput>;

/**
 * v0.6.0 W4 (deferred) — composite revert. Undoes every snapshot tagged
 * with the given chat's branch_id. Per-entity revert ops handle the
 * fan-out; this composite groups them so a single AI tool call wipes
 * everything in a chat instead of N tool calls per touched entity.
 *
 * Bounded: when the chat touched more than `maxEntities` entities, the
 * tool refuses and asks the operator to use the per-entity revert UI;
 * keeps the AI from accidentally reverting a wide-ranging chat in one
 * click.
 */
export const revertChatChangesToolInput = z
  .object({
    chatSessionId: z.string().uuid(),
    /** Safety cap — when the chat's branch touched more than this many
     * entities, the composite refuses. Default 20. Set higher
     * explicitly when the user really wants a wide revert. */
    maxEntities: z.number().int().min(1).max(500).optional(),
  })
  .strict();
export type RevertChatChangesToolInput = z.infer<typeof revertChatChangesToolInput>;

// ─── Epic #1893 — module templates (part B) and mails (part C) ─────────

/** A plugin's slug, as the manifest allows it. */
const pluginSlugArg = z
  .string()
  .min(1)
  .max(55)
  .regex(/^[a-z][a-z0-9-]*$/)
  .describe("The plugin's slug (`list_plugins`).");

/** A declared mail's name (snake_case, as the manifest declares it). */
const mailNameArg = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/)
  .describe("The mail's name as `get_mail_design` lists it.");

/** Sample or test values for a mail's `row.*` and `values.*` placeholders. */
const mailSampleValues = z
  .record(z.string().max(64), z.string().max(2000))
  .describe(
    "Text for the mail's `row.<column>` and `values.<name>` placeholders, keyed `row.<column>` / `values.<name>`. Omitted ones get sample text.",
  );

/**
 * `insert_module_template` — copy a plugin's module template into the
 * module library and, with `target`, place it in the same call (op
 * `modules.insert_from_plugin_template`). The copy is the site's own
 * module from then on; a newer template version is offered, never forced.
 */
export const insertModuleTemplateToolInput = z
  .object({
    plugin: pluginSlugArg,
    template: z
      .string()
      .min(1)
      .max(64)
      .describe("The template's name as `list_module_templates` lists it."),
    displayName: z.string().min(1).max(128).describe("The new module's name in the library."),
    target: z
      .enum(["page", "layout", "template"])
      .optional()
      .describe("Where to place the module. Omit to only add it to the library."),
    targetRef: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe("Required with `target`. Page: id or URL path. Layout or template: slug or id."),
    blockName: z.string().min(1).max(80).optional().describe("Required with `target`."),
    position: positionInputSchema.optional(),
    values: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Initial content of the placement's fields, by field name."),
  })
  .strict()
  .superRefine((input, ctx) => {
    const placed = [input.targetRef, input.blockName, input.position, input.values].some(
      (v) => v !== undefined,
    );
    if (input.target === undefined) {
      if (placed) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "`targetRef`, `blockName`, `position` and `values` place the module: name the `target` too, or drop them to only add the module to the library.",
        });
      }
      return;
    }
    for (const key of ["targetRef", "blockName"] as const) {
      if (input[key] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `\`${key}\` is required when \`target\` is set.`,
        });
      }
    }
  });
export type InsertModuleTemplateToolInput = z.infer<typeof insertModuleTemplateToolInput>;

/** `list_module_templates` — the active plugins' module templates. */
export const listModuleTemplatesToolInput = z
  .object({
    plugin: pluginSlugArg.optional(),
    search: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Matches a template's name and description, case-insensitive."),
  })
  .strict();
export type ListModuleTemplatesToolInput = z.infer<typeof listModuleTemplatesToolInput>;

/** `get_mail_design` — the theme's mail frame and every declared mail's template. */
export const getMailDesignToolInput = z.object({ plugin: pluginSlugArg.optional() }).strict();
export type GetMailDesignToolInput = z.infer<typeof getMailDesignToolInput>;

/**
 * `set_mail_frame` — the active theme's mail frame (`themes.mail_frame`),
 * draft state like every theme change.
 */
export const setMailFrameToolInput = z
  .object({
    html: sourceTextArg(z.string().min(1).max(MAIL_HTML_MAX_BYTES), "html")
      .nullable()
      .describe(
        "The frame's HTML around every mail, with inline styles only. null resets to the neutral default frame.",
      ),
  })
  .strict();
export type SetMailFrameToolInput = z.infer<typeof setMailFrameToolInput>;

/** One mail template change: the site's own version, or back to the plugin's. */
const mailTemplateItem = z
  .object({
    plugin: pluginSlugArg,
    mail: mailNameArg,
    reset: z
      .boolean()
      .optional()
      .describe("true: drop the site's version and use the plugin's again. Send nothing else."),
    subject: z.string().min(1).max(200).optional().describe("Required unless `reset`."),
    text: z
      .array(z.string().max(4000))
      .min(1)
      .max(50)
      .optional()
      .describe("The plain-text body, one paragraph per entry. Required unless `reset`."),
    html: sourceTextArg(z.string().min(1).max(MAIL_HTML_MAX_BYTES), "html")
      .optional()
      .describe("The HTML body (inside the frame). Omit for a text-only mail."),
  })
  .strict()
  .superRefine((item, ctx) => {
    const content = [item.subject, item.text, item.html].some((v) => v !== undefined);
    if (item.reset === true) {
      if (content) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "`reset: true` takes no `subject`, `text` or `html`: send either a reset or a template.",
        });
      }
      return;
    }
    for (const key of ["subject", "text"] as const) {
      if (item[key] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `\`${key}\` is required unless \`reset: true\`.`,
        });
      }
    }
  });

/** `set_mail_templates_many` — set or reset several mail templates in one call. */
export const setMailTemplatesManyToolInput = z
  .object({ items: z.array(mailTemplateItem).min(1).max(32) })
  .strict()
  .refine((v) => new Set(v.items.map((i) => `${i.plugin}/${i.mail}`)).size === v.items.length, {
    message: "each plugin mail may appear only once",
    path: ["items"],
  });
export type SetMailTemplatesManyToolInput = z.infer<typeof setMailTemplatesManyToolInput>;

/** One declared mail, with optional text for its placeholders. */
const mailWithValuesShape = {
  plugin: pluginSlugArg,
  mail: mailNameArg,
  values: mailSampleValues.optional(),
};

/** `preview_mail` — one mail rendered in its frame with sample data, plus the rule findings. */
export const previewMailToolInput = z.object(mailWithValuesShape).strict();
export type PreviewMailToolInput = z.infer<typeof previewMailToolInput>;

/** `send_test_mail` — one mail to the acting human, its subject marked [Test]. */
export const sendTestMailToolInput = z.object(mailWithValuesShape).strict();
export type SendTestMailToolInput = z.infer<typeof sendTestMailToolInput>;

/**
 * `propose_set_gateway_mail` — the non-secret settings of one gateway's
 * mail (sender and caps), through the owner-settings approval gate. The
 * key itself is pasted by a human in Settings → Email.
 */
export const proposeSetGatewayMailToolInput = z
  .object({
    environment: z.enum(["live", "staging"]),
    fromAddress: z.string().email().max(254).optional().describe("The sender address."),
    fromName: z.string().min(1).max(120).optional().describe("The sender name."),
    perRecipientPerDay: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Mails one visitor address gets within 24 hours."),
    sitePerHour: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .optional()
      .describe("Mails this gateway sends per hour, all recipients together."),
    teamPerHour: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe("Team notifications per hour; beyond it the team gets one summary."),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 1, {
    message: "name at least one setting to change besides `environment`",
  });
export type ProposeSetGatewayMailToolInput = z.infer<typeof proposeSetGatewayMailToolInput>;
