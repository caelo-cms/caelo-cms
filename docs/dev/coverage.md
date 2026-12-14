# Coverage — the test-coverage gate

The coverage gate enforces CLAUDE.md §6 (*"Coverage gates in CI: unit ≥ 90%, integration ≥ 80% of declared Query API ops"*). Source: `scripts/coverage-check.ts` + `scripts/coverage-thresholds.json`.

In CI the suite is sharded. The tests run file by file against one database (the per-file reset of `scripts/test-preload.ts`), so one job cannot run them in parallel. Five `test` jobs (`Test shard <i>/5`) each start their own Postgres and run `bun run coverage:check --shard <i>/5`: their fifth of each tier, split by measured run time (below), writing raw data only (`coverage/shard-<i>/unit/lcov.info`, `…/op-coverage.jsonl`, artifact `coverage-shard-<i>`). The required `check` job (`Lint, Typecheck, Migrate, Test, License`) needs the shards and the `lint` job (lint, knip, madge, lockstep, typecheck, licenses), fails unless all of them passed, and runs `bun run coverage:check --merge coverage/shards`. That step unites the shards as one run would have measured them: for each source file the union of its lines, a line hit when any shard hit it, and the union of the exercised ops. Then it applies the floors and uploads the `coverage-report` artifact.

## How the shards are split

Each tier is split on its own: heaviest file first into the lightest shard, ties by path, so every shard computes the same split (`shardFiles`). A file weighs its **measured run time**: the mean over a few green CI runs, kept in `scripts/test-timings.json`. The split used to weigh file size, which says little about run time: the Stage files that build whole sites are small, and on 2026-12-09 they landed in one shard together, which ran 1,015 s of tests against 524 s for the same shard on main and was cancelled at its 20-minute bound. With main's files and four shards the measured split predicts 726 s of tests in every shard instead of 647 to 869 s. Runners still differ: on 2026-12-09 the same 726 s took 829 to 868 s on Azure runners and 519 s on an AWS one, so a four-shard job took 17 minutes; hence five shards (581 s each at mean speed). The query index gate splits the integration tier the same way (`scripts/query-index-gate/shard-files.ts`), in four shards under its own, longer bound.

A file without a measured time, usually a new one, weighs its size times the measured milliseconds per byte of its tier, and each shard logs how many such files it has. Refresh the timings when that number grows or a shard runs much longer than the others:

```bash
bun scripts/test-timings.ts refresh <run-id> [<run-id>...]   # green CI runs, ideally of main
```

On 2026-12-14 the timings were five days old (the 2026-12-09 runs), and the Stage files added since, weighed by their size, had piled up in shard 5: main's last four runs took 12.6 to 17.5 minutes for it against 9.3 to 15.5 for the others, and 7.2 to 14.6 minutes of tests in a run's lightest and heaviest shard. Refreshed from those four runs, the split predicts 11.0 to 11.1 minutes of tests in every shard. The heaviest file (`incremental-stage-plugins.integration.test.ts`, 148 to 215 s) is a third of a shard's share, so it does not need splitting to balance them.

The script reads the `Test shard <i>/<n>` job logs of each run through `gh` (every shard of the run must have passed). Under GitHub Actions, `bun test` opens a log group per file as the file starts and GitHub stamps every log line, so a file's time is the gap to the next file's header or to its tier's closing `Ran N tests` line, including its database reset and hooks. Commit the rewritten file on its own or with the change that made it stale.

A new commit on a pull request cancels the CI run of its older commit (the workflow's `concurrency` group, by the pull request's number), so a branch that pushes often holds one run's jobs, not one per push; a push to main is never cancelled (its group is the run itself). The jobs that must run after a failed job (`check`, `query-index-gate`) use `!cancelled()`, not `always()`: an `always()` job of a cancelled run still waits for a runner, and the newer run of its group stays pending until it ends. On 2026-12-14, before the group, 44 CI runs started between 00:31 and 12:54 UTC: 27 pull-request runs were superseded by a newer commit of their branch before they finished (13 were cancelled by hand, 7 ran to the end, 7 were still queued), five runs of one branch and four of another waited at once, a test shard waited up to 42 minutes for a runner (90th percentile 25), and the release run of v0.12.34 queued behind them (`scripts/ci-concurrency.test.ts` holds the groups). The Real-AI plan of a superseded commit skips when it finds that commit's CI cancelled ([`docs/internal/e2e-livedit.md`](../internal/e2e-livedit.md)).

## Running it

```bash
bun run coverage:check   # the full gate (needs Postgres up for the integration tier)
bun run coverage:check --shard 2/5   # one CI shard's share, raw data only
bun run coverage:check --merge coverage   # unite coverage/shard-*/ and gate
bun run coverage         # raw `bun test --coverage` for a quick local look
```

The gate runs the suite in two passes and writes `coverage/coverage-summary.json` (and, in CI, a markdown table to the Actions job summary). It exits non-zero when either tier is below its floor.

## The two tiers and their metrics

Tests are split **by file suffix** — reusing the convention already in the repo, so nothing was renamed:

- **Unit tier** — every `*.test.ts` that is *not* `*.integration.test.ts`. Metric: **pooled lcov line coverage** (`Σ LH / Σ LF` across all records) from `bun test --coverage`. Bun's lcov already omits the test files themselves, so the denominator is source lines.
- **Integration tier** — `*.integration.test.ts`. Metric: **op-coverage** = (declared Query API ops exercised) ÷ (declared ops). This is §6's exact wording — *not* integration line coverage.

Name a new test `*.integration.test.ts` only if it touches Postgres; otherwise it's a unit test.

## How op-coverage is measured

The integration pass runs with `CAELO_OP_COVERAGE=1`. Under that flag — and **only** under it — `defineOperation` (`packages/query-api/src/operation.ts`) wraps each op's handler to append the op name to `coverage/op-coverage.jsonl` on first invocation. It is the one chokepoint common to both the `execute(registry, adapter, ctx, "name", …)` dispatch path and the direct `op.handler(...)` calls that many integration tests use, so every exercised op is captured regardless of how the test invokes it.

Because the integration pass runs under `bun test --isolate` (each file gets a fresh JS global for the per-file Postgres reset in `scripts/test-preload.ts`), an in-memory set would reset per file. The recorder therefore **appends** to the on-disk `.jsonl` (`O_APPEND`); the gate unions and de-dupes the lines. The declared-op denominator comes from `registerAdminOps(new OperationRegistry()).names()` — the same registry the runtime uses, so it can never drift from what ships.

When the flag is unset (production, plain `bun test`), `defineOperation` returns its argument unchanged — zero overhead, byte-for-byte identical behaviour.

## Floors, targets, and the ratchet

`scripts/coverage-thresholds.json` holds the enforced **floors** plus the §6 **targets**:

```json
{ "unitLinePct": 33, "integrationOpPct": 42, "target": { "unitLinePct": 90, "integrationOpPct": 80 } }
```

The 90/80 figures are the goal. What CI enforces is the floor, seeded *below* current coverage (baseline at introduction: unit 34.1%, integration 43.2% = 153/354 ops) with a downward margin so the gate is green at merge and a benign fluctuation can't red the build. The gate fails only when a tier drops **below its floor**.

**The ratchet:** when you add tests and coverage rises, raise the matching floor in the same PR — a deliberate one-line edit, never automatic. Lowering a floor needs an explicit justification in the PR description. Over time the floors climb toward the `target` block.

## Reading a failure

- **A tier below floor** — the step prints `FAIL <tier>: <measured>% (floor <floor>%)`. For the integration tier it also lists up to 25 declared ops that were never exercised; add an integration test for those (or, if the drop is intentional and justified, adjust the floor).
- **A failing test** — the gate propagates the underlying `bun test` exit code; fix the test first, coverage is moot until the suite is green.
- **`no … line-coverage data` / `declared op set is empty`** — the gate fails loud (CLAUDE.md §2) rather than reporting a fake 0%; it means the lcov wasn't produced or the op registry failed to load, not that coverage is zero.

The `coverage-report` artifact (lcov + `coverage-summary.json`) is uploaded even when the gate fails (`if: always()`), so you can inspect the numbers from the Actions run.

## What this gate does NOT do

- **Per-file thresholds** — codebase-level only for v1.
- **E2E / Playwright coverage** — structurally harder against the real stack; out of scope.
- **Auto-ratcheting** — floors never rise automatically; raising one is a human PR edit.
