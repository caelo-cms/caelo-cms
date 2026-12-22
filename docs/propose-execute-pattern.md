# The propose/execute pattern

> **Update (Plan B, 2026-07): the operator now clicks Approve IN THE CHAT.**
> The AI-facing gate is the Vercel AI SDK's native tool-approval (CLAUDE.md
> §11.A + §12): a gated tool is marked `approvalMode:"user-approval"`, the SDK
> pauses the turn on a `tool-approval-request`, the operator approves on an
> inline card, and the turn resumes. **The propose/execute machinery described
> below is unchanged and still authoritative — it is now the internal apply +
> audit engine** a gated tool's `execute` chains after approval (propose →
> execute_proposal), not an AI-facing choreography. The `<domain>_pending_actions`
> tables + ops are NOT retired; the `/settings/<domain>/pending` queue is
> vestigial for the 25 uniform `makeProposeTool` domains (rows write+apply
> atomically) but retained for the bespoke gated tools (`propose_skill`,
> `propose_site_import`, `create_layout`, `tune_rate_limit`,
> `site_memory_propose`) that keep their own flows. To gate a new uniform
> domain, author it with `makeProposeTool` — the SDK approval wires up
> automatically (see `ai/tools/gated-tools.ts` + `chat-runner/index.ts`).

CLAUDE.md §11.A specifies this pattern: AI proposes a hard-to-revert
operation, the operator clicks Approve. This document explains how
it's wired across 13 domains in the Caelo codebase, and how to add a
new gated domain when the surface grows.

## Why

The operator's mandate is "AI should be able to do all operations
(no human-only tasks); important tasks need a 'Go' from the operator
through a button click."

The naive way to implement this is per-domain: each gated op grows a
"requires confirmation" flag. That fragments fast. The propose/execute
pattern abstracts the gate as TWO ops per gated action:

- `<domain>.propose_<action>(input)` — AI-callable. Computes a
  preview, persists a row in `<domain>_pending_actions` with
  `status='pending'`. Returns `{proposalId, preview}`.
- `<domain>.execute_proposal({proposalId})` — human-only. Reads the
  pending row, dispatches the underlying op (`<domain>.<action>`)
  with the queued payload, flips status to `applied`.

The operator approves at `/settings/<domain>/pending`. AI cannot
bypass — `execute_proposal`'s `actorScope` is `["human", "system"]`.

## Domains using the pattern

15 domains shipped:

| Domain | Propose ops | Permission to approve |
|---|---|---|
| `deploy` | `propose_promote`, `propose_rollback` | `deploy.trigger` |
| `layouts` | `propose_create`, `propose_update`, `propose_delete`, `propose_set_blocks` | `roles.manage` |
| `users` | `propose_create`, `propose_set_roles`, `propose_delete` | `roles.manage` |
| `roles` | `propose_create`, `propose_update_permissions`, `propose_delete` | `roles.manage` |
| `snapshots.revert_*` | `propose_revert_site`, `_page`, `_template`, `_module` | `roles.manage` |
| `email_config` | `propose_set` | `settings.write` |
| `ai_providers` | `propose_set`, `propose_clear_key` | `settings.write` |
| `mcp_tokens` | `propose_create`, `propose_revoke` | `settings.write` |
| `templates` | `propose_update`, `propose_delete` | `content.write` |
| `domains` | `propose_add`, `propose_remove` | `settings.write` |
| `static_files` (0625, approve on `/settings/static-files`, [dev/static-files.md](./dev/static-files.md)) | `propose_set`, `propose_delete` | `settings.write` |
| `redirects` (0643, targets on another domain; 0683, the AI's Go live now, `kind = 'go_live_now'` executed by `execute_go_live`; approve on `/settings/redirects`, [dev/redirects-and-settings-sync.md](./dev/redirects-and-settings-sync.md)) | `propose_external`, `propose_go_live` | `settings.write` (a target on another domain; going live at once also `deploy.trigger`) / `deploy.trigger` (Go live now) |
| `site_defaults` (SEO settings; approve on `/settings/seo`) | `propose_set_seo` | `roles.manage` |
| `gateway` | `propose_rate_limit` | `settings.write` |
| `owner_settings` (0235, 0241, 0244, 0251) | `propose_set_ai_budget`, `propose_set_ai_pricing`, `propose_set_gateway_settings`, `propose_set_translation_model`, `propose_set_plugin_ai_cost_cap`, `propose_rotate_gateway_cookie_secret`, `propose_set_staging_access`, `propose_rotate_staging_credentials`, `propose_set_staging_host`, `propose_set_security_headers` (0639, [dev/site-security-headers.md](./dev/site-security-headers.md)) — one table, `kind` discriminator | `settings.write` |
| `themes` (v0.11.0, #45; create reshaped by #112 — see [themes.md](./themes.md)) | `propose_create`, `propose_activate`, `propose_delete` | `roles.manage` |
| `quality_audits` (#553 — accept findings, single or #727 bulk groups across pages; publish over a failed check) | `propose_accept`, `propose_publish_anyway` | `content.write` (accept) / `deploy.trigger` (publish anyway), checked inside `execute_proposal` |

Plus three older proposal flows that share the spirit but predate
the unified shape: `site_memory_proposals`, `skill_proposals`,
`media_alt_proposals` — and the site-import flow, which queues on
`import_runs` itself (`status='proposed'` → `imports.execute_proposal`).

Import approval note (issue #297): approving an import proposal is
not just a status flip — the approval ARMS the run's cost ceiling
from the estimate the operator saw (`aiCostUsd.high ×
ESTIMATE_CEILING_SAFETY_FACTOR`, in the same transaction). When the
stored estimate is failed/unusable, `imports.execute_proposal`
REJECTS a budget-less approval and the approve UI collects an
explicit `ceiling` instead. General lesson for gated domains whose
preview contains a resource promise: the shown number is the
contract, so the execute op should bind it, not merely display it.

Theme activation note: approving a `propose_activate_theme` flips
the active row in the DB only — the production static build keeps
serving the previously-active theme's CSS until the Owner separately
approves a `propose_deploy_promote`. Same boundary other gated
domains respect (CMS_REQUIREMENTS §6).

## Per-domain table shape

Every gated domain has a `<domain>_pending_actions` table with:

```
id              uuid PRIMARY KEY DEFAULT gen_random_uuid()
kind            text NOT NULL CHECK (kind IN (...))   -- discriminator
proposed_by     uuid NOT NULL REFERENCES actors(id)
<entity>_id     uuid NULL REFERENCES <entity>(id) ON DELETE CASCADE  -- null for create
payload         jsonb NOT NULL                         -- AI-supplied input
preview         jsonb NOT NULL                         -- computed at propose time
status          text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'applied', 'rejected', 'superseded', 'cancelled'))
created_at      timestamptz NOT NULL DEFAULT now()
decided_at      timestamptz NULL
decided_by      uuid NULL REFERENCES actors(id)
decision_reason text NULL
applied_<entity>_id uuid NULL REFERENCES <entity>(id) ON DELETE SET NULL  -- post-apply backref

-- v0.2.35 additions
chat_session_id uuid NULL REFERENCES chat_sessions(id) ON DELETE SET NULL
payload_hash    text NULL  -- SHA-256 of canonicalized payload

-- Partial unique index for DB-level dedup
CREATE UNIQUE INDEX <table>_payload_hash_pending_uniq
  ON <table> (payload_hash) WHERE status = 'pending' AND payload_hash IS NOT NULL;

-- FORCE RLS with authenticated_scope policy
ALTER TABLE <table> ENABLE ROW LEVEL SECURITY;
ALTER TABLE <table> FORCE ROW LEVEL SECURITY;
CREATE POLICY <table>_authenticated_scope ON <table>
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);
```

## Per-domain op shape

Each domain has 5 ops + 1 AI tool wrapper per propose kind:

- `propose_<action>(input)` — `actorScope: ["human", "ai", "system"]`
- `execute_proposal({proposalId})` — `actorScope: ["human", "system"]`,
  wrapped in `requiresApproverPermission([...], defineOperation({...}))`
  (#589): the approving human must hold the permission the equivalent
  panel action requires. Anyone who can chat sees the in-chat Approve card,
  so the click alone authorises nothing; a refused approval leaves the
  proposal pending. An executor whose apply runs for minutes (an approved
  Publish live: `deploy.execute_proposal`, `quality_audits.execute_proposal`,
  #1225) is a step-wise op instead (`defineStepwiseOperation`, which
  `requiresApproverPermission` also wraps): it claims the row in one short
  step (`claimed_by_run_id` / `claimed_at`, so a second click is refused
  instead of publishing twice), runs the underlying op as its own op, and
  marks the row applied — or releases the claim — in a last short step.
- `reject_proposal({proposalId, reason?})` — `actorScope: ["human", "system"]`
- `list_pending({limit?})` — `actorScope: ["human", "ai", "system"]`

Plus the AI tool catalogue (registered in `ai/tools/index.ts`) has
one `propose_<action>` tool per action that wraps the op.

## Cross-cutting infrastructure

- **Cross-domain inbox** (`/settings/pending`, v0.2.36) consumes
  `pending_proposals.list` (one UNION ALL across all 15 pending
  tables) and renders a unified queue.
- **Bell badge** (`notifications.aggregate`) sums pending across
  every table; click drops onto `/settings/pending`.
- **AI context block** — chat-runner emits a `## Pending proposals`
  system-prompt section listing the AI's own pending rows so it
  doesn't re-propose what's queued (v0.2.32 + v0.2.38).
- **GC worker** (v0.2.37) sweeps `pending` rows older than 30 days
  to `superseded`. Bootstrapped from `apps/admin/src/hooks.server.ts`.
- **Cancel** — AI can withdraw its own pending row via
  `pending_proposals.cancel` / `cancel_proposal` tool (v0.2.37).
  Restricted to AI's own rows by `proposed_by` check.
- **Dedup** — partial unique index on `(payload_hash)` blocks
  duplicate proposals from racing past the soft `## Pending
  proposals` block (v0.2.35).
- **Chat origin** — `chat_session_id` on each row lets the unified
  inbox render "from chat: <title>" so the operator can trace which
  AI session generated a proposal.
- **Hand-off to an external agent** (`ops/mcp_approval_handoffs.ts`,
  #658) — a proposal queued over the Power-MCP hands its decision back
  to the agent that asked (`mcp.get_approval_outcome`). The outcome
  text names no place on its own: approvals act in very different places
  (the live site, an account, the authoring state the next Stage builds).
  An executor whose approval acts on the live site — a Publish live or
  rollback (`deploy`), publish anyway (`quality`), Go live now and an
  external redirect approved "now" (`redirects`) — records what it put
  live as `preview.appliedEffect` in the transaction that marks the row
  applied, and the hand-off passes it on as the outcome's detail (#1591:
  an approved promote used to read "in effect on the draft").

## Adding a new gated domain

1. **Migration**: create `<domain>_pending_actions` matching the
   shape above. Add the partial unique index + FORCE RLS policy.

2. **Op file** (`packages/admin-core/src/ops/<domain>_pending.ts`):
   define propose / execute / reject / list_pending ops. Use the
   shared helpers in `_propose-helpers.ts`:
   - `hashProposalPayload(input)` — payload_hash for dedup.
   - `resolveChatSessionId(tx, ctx.chatBranchId)` — chat origin.
   - `isDuplicatePendingError(e)` — duplicate-pending detection.
   - `parsePayload<T>(row.payload)` — bun-postgres jsonb parse.
   - `DUPLICATE_PROPOSAL_MESSAGE` — standard error string.

   Wrap the executor with `requiresApproverPermission([<permission>], …)`
   from `ops/_approver-permission.ts`, naming the permission the matching
   panel action already requires. The CI guard
   (`__tests__/gated-approver-permission.test.ts`) fails while a gated
   tool's executor declares none.

   For the row schema's `status` field, import the canonical enum from
   `@caelo-cms/shared` — do NOT re-type the literal (issue #20):
   - `proposalStatus` — the four-state Zod enum; use it directly.
   - `ProposalStatus` — the matching TS type for any hand-written
     interface / SQL-row cast.
   - List-filter ops that accept `"all"`:
     `z.enum([...PROPOSAL_STATUSES, "all"] as const)`.
   - Extra states (e.g. themes' `"cancelled"`):
     `z.enum([...PROPOSAL_STATUSES, "cancelled"] as const)`.
   - A subset (e.g. deploy has no `"superseded"`):
     `proposalStatus.exclude(["superseded"])`.
   A meta-test (`ops/__tests__/no-inline-status-enum.test.ts`) fails
   the build if the 4-tuple literal is re-inlined.

3. **Register** in `register.ts` alongside the existing entries.

4. **Owner UI route**: `apps/admin/src/routes/(authed)/settings/<domain>/pending/`
   with `+page.server.ts` (load + approve/reject actions; guard Approve with
   `requireApproverPermission(locals, registry, "<domain>.execute_proposal")`
   so the page checks exactly what the executor declares) and
   `+page.svelte` (per-row card with the preview + action buttons).
   Map the route in `apps/admin/.../settings/pending/+page.svelte`'s
   `queueRouteFor` so the unified inbox links correctly.

5. **Cross-domain plumbing**: add a stanza to
   `pending_proposals.list`'s UNION ALL query + the GC worker's
   `PENDING_TABLES` array, and to `readProposalDecisions` in
   `ops/mcp_approval_handoffs.ts` (the external agent's hand-off). If
   the new domain uses non-standard column names (like `decision_note`
   instead of `decision_reason`), add the dispatch case to the worker.
   If its approval acts on the live site, record what it put live as
   `preview.appliedEffect` when it marks the row applied, and select it
   there as the decision's detail (see "Hand-off to an external agent").

6. **AI tool**: add a `propose_<action>` entry to
   `ai/tools/propose-tools-batch.ts` via the `makeProposeTool`
   factory. Each tool description must include the TWO-STEP wording
   per CLAUDE.md §11.A.

7. **Test**: add a stanza to
   `__tests__/propose-execute.integration.test.ts` exercising the
   propose → execute_proposal → already-applied + reject + cancel
   invariants.

## Credential-handling shapes

Three sub-patterns for how secrets travel:

- **Server-generated, collected by the approver** (`users`,
  `mcp_tokens`; issue #971): execute_proposal creates the user / token
  WITHOUT a usable credential and records a `credential_handoffs` row
  for the human who approved. Its output carries only that reference
  (`credentialHandoff`) — never the secret, because in the chat the
  executor's output IS the AI's tool result, and over remote MCP that
  AI is a third party's. The approver collects the credential from the
  "One-time credentials" box (Live Edit chat, `/settings/users`,
  `/settings/mcp`): `credentials.issue` (human-only, RLS-bound to the
  approver) generates it then and returns it once — or, for a new user
  on an install with email, sends a set-password link instead. Nothing
  secret is stored. The gated tool declares `producesCredential`
  (`makeProposeTool`), which adds the "you never see it" contract to its
  description; `credential-free-ai-results.test.ts` fails when an
  executor's output schema grows a secret-shaped field or a handoff
  without that declaration.
- **Owner-supplies-at-approve** (`email_config`, `ai_providers`):
  AI proposes config WITHOUT the secret. The Owner UI's approve
  form takes a password input; the form action calls
  `execute_proposal({proposalId, secret})`. The secret never lands
  in the proposal payload. The in-chat Approve sends no secret, so
  `email_config.execute_proposal` refuses a proposal that needs one
  with the approve form's address and leaves the row pending (#1836).
- **No secret**: most domains. Plain propose → execute path.

The propose handler's pre-flight should reject payloads that
smuggle a secret-shaped field (e.g. `email_config.propose_set`
rejects `config.apiKey` even though the schema would tolerate it).

## Reference implementations

When in doubt, copy:

- `packages/admin-core/src/ops/user_pending.ts` — server-generated-secret shape (credential handoff, `ops/credential_handoffs.ts`).
- `packages/admin-core/src/ops/email_config_pending.ts` — Owner-supplies-secret shape.
- `packages/admin-core/src/ops/template_pending.ts` — no-secret shape with blast-radius preview.
- `packages/admin-core/src/ai/tools/propose-tools-batch.ts` — AI tool factory usage.

## v0.6.0 alternative — `needsApproval` predicate on the tool

For NEW gated tools where the per-domain `*_pending_actions` table
adds no value beyond the gate itself, the v0.6.0 W5 `needsApproval`
shape is simpler. The dispatcher persists to a single generic
`tool_approval_actions` table; the Owner approves via
`/settings/tool-approvals/pending`; the route handler dispatches the
tool with the persisted args.

```ts
// In packages/admin-core/src/ai/tools/<tool>.ts
export const myGatedTool: ToolDefinitionWithHandler<MyInput> = {
  name: "my_gated_tool",
  description: "...",
  schema: myInputSchema,
  inputSchema: { /* JSON Schema */ },
  needsApproval: (input) => input.affectedCount >= 5,
  // #589 — required: what the approving human must hold.
  approverPermissions: ["content.write"],
  buildApprovalPreview: (input) => ({
    op: "my_gated_tool",
    affectedCount: input.affectedCount,
    sample: input.ids.slice(0, 3),
  }),
  handler: async (ctx, input, toolCtx) => { /* normal */ },
};
```

**When to use which:**

| Choose | If you need |
|---|---|
| Per-domain propose/execute table | Domain-specific preview columns the queue page renders (snapshot id, slug, affected URLs); audit-history that survives separate from `audit_log`; multi-step credential handling (secret supplied at approve-time). |
| v0.6.0 `needsApproval` predicate | A simple "gate if N exceeds threshold" + opaque preview JSON; no domain-specific columns; no Owner-supplies-secret step. |

Both end up at the same canonical `Queued proposal <uuid>:` shape
that ChatPanel renders inline, so the AI/operator UX is identical;
the choice is about how much per-domain infrastructure the action
needs to carry.

The v0.6.0 reference implementation is `delete_pages_many` at
`packages/admin-core/src/ai/tools/bulk-pages-modules.ts` — gates at
`pageIds.length >= 5` via `needsApproval`, no per-domain table.
Approve route at `apps/admin/src/routes/(authed)/settings/tool-approvals/pending/+page.server.ts`.

**Constraints (read before adding `needsApproval` to a new tool):**

1. **Built-in tools only** — the approve route uses
   `createDefaultToolRegistry()` which does NOT fold in
   plugin tools. A plugin tool with `needsApproval` would queue
   but the Owner-side dispatch would 400 with "unknown tool". Lift
   by importing `pluginToolsRegistry` in the route.

2. **Owner-ctx dispatch** — the approved tool runs with the Owner's
   `locals.ctx` (`actorKind: "human"`), NOT the AI ctx that
   originally proposed. Tools whose `actorScope` excludes "human"
   (e.g., `["ai", "system"]`) would fail at approve-time. Every
   currently-shipped gated tool has `["human", "ai", "system"]`
   scope so this is not a live bug — but widen scope to include
   human before adding `needsApproval`.

3. **Live-commit semantics** — approved tools commit directly to
   main; `chatBranchId` is deliberately NOT propagated to the
   dispatcher. If you need branch-write semantics post-approval,
   extend the persisted row + route handler to carry the branch.
