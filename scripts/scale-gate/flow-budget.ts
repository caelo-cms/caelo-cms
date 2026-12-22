// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — the per-flow budget: what one flow may cost the database,
 * and what it may not grow with.
 *
 * `profile-flows.ts` measures each flow (an editor's page load, a preview,
 * an agent's edit turn, a Stage, …) on the seeded fixture at two sizes of
 * the same shape. This compares the two profiles with the recorded budgets
 * (`flow-budgets.json`) and fails when
 *
 * 1. a flow costs more than its budget at the small size (statements or
 *    buffers, beyond the noise measured for that flow);
 * 2. a flow reads a table whole that its budget does not name;
 * 3. a flow that must not follow the site (`growth: "flat"`) costs more at
 *    the large size than at the small one: more statements beyond the
 *    noise, or more than a quarter more buffers; or a flow that rebuilds
 *    pages (`growth: "pages"`) costs more, or far less, than the small
 *    size plus its recorded growth per added page;
 * 4. a flow listed as not flat yet (`notFlat: "FIXME(#n) …"`) is clearly
 *    flat now or adds more per page than recorded, or a flow is well
 *    below its budget: the list and the budgets only shrink, so a win is
 *    recorded and cannot be lost again unnoticed;
 * 5. a flat flow (not listed as not flat yet) ran an operation whose
 *    transaction wrote nothing and that is not declared `readOnly`
 *    (query-api operation.ts), unless it is one that writes on other calls
 *    ({@link WRITES_ON_OTHER_CALLS}): a declared read opens read-only and
 *    skips the projection-dirty check.
 *
 * There is no allowance beyond each flow's own noise: what lands in a
 * flow by chance (the plugin host's heartbeat, a cron worker's minute, an
 * MCP token's last-use renewal, what the pool's connections planned
 * before the flow) is kept out of the measurement by the profiler, not
 * allowed for here.
 *
 * What it does not hold: growth with the pending work. Both sizes are
 * seeded with the same open changes, so a read that follows the number of
 * pending changes is flat here.
 *
 *   bun scripts/scale-gate/flow-budget.ts --small flows-362.json \
 *     --large flows-3620.json [--budgets scripts/scale-gate/flow-budgets.json] [--record]
 *
 * `--record` writes the budgets file from profile pairs of the same code,
 * one pair per run of the job (`--small a/flows-362.json,b/flows-362.json
 * --large a/flows-3620.json,b/flows-3620.json`): the highest counts, and
 * each flow's noise measured from the spread between the runs. It keeps
 * every flow's `growth` and `notFlat`. Run it after a deliberate change,
 * from five runs or more, and review the diff like code.
 */

/** What the check reads of one measured flow (`FlowCost` of profile-flows.ts). */
export interface MeasuredFlow {
  readonly statements: number;
  readonly buffers: number;
  /** Tables the flow read whole (profile-flows.ts, `wholeReads`). */
  readonly wholeReads?: readonly string[];
  /**
   * Operations of the flow whose transaction wrote nothing and that are not
   * declared `readOnly` (profile-flows.ts, `undeclaredReads`); absent when
   * the profile did not record them.
   */
  readonly undeclaredReads?: readonly string[];
  readonly note?: string;
}

/**
 * Operations that write on other calls and wrote nothing in a flow, with
 * why they stay read-write. Rule 5 lets them pass; every other operation
 * a flat flow runs without writing must be declared `readOnly`.
 */
export const WRITES_ON_OTHER_CALLS: Readonly<Record<string, string>> = {
  "auth.resolve_session": "renews the session's last-seen time and expiry once it is old enough",
  "chat.observe_draft_reads": "records which draft states the chat read, when they are new",
  "mcp.begin_tool_call": "opens the MCP tool call's record",
  "mcp.finish_tool_call": "closes the MCP tool call's record",
  "deploy.list_runs": "settles a build run whose owner died (#1307)",
  "editor.read_parts": "runs deploy.list_runs, which settles a build run whose owner died",
  "pages_seo.get": "records the draft states an AI chat on the shared draft read (#1260)",
  "page_module_content.list_for_page":
    "records the draft states an AI chat on the shared draft read (#1260)",
  "page_module_content.list_for_pages":
    "records the draft states an AI chat on the shared draft read (#1260)",
  "collections.unstarted_runs":
    "fails the index releases that wait for a plugin that stopped re-checking the pages (#1843 review X13)",
  "job_capacity.admit": "starts the executions the CPU budget admits (#1776)",
  "job_capacity.sweep": "deletes the bookings of executions that ended (#1776)",
  "quality_audits.sweep_unstarted": "supersedes outdated audit runs",
  "scheduled_tasks.due":
    "registers task keys the due-table has not seen (an INSERT that may insert nothing)",
  "search_notify.claim": "claims the search engine notifications that are due",
  // FIXME(#1845) the plugin host's storage, grant and change-consumer calls:
  // PR #1845 rewrites them, and declares what of them only reads.
  "plugin_changes.check_mark": "FIXME(#1845) the plugin host's change consumers",
  "plugin_changes.poll": "FIXME(#1845) the plugin host's change consumers",
  "plugin_storage.list": "FIXME(#1845) the plugin host's private storage",
  "plugin_external.operator_has_permission": "FIXME(#1845) the plugin host's brokers",
};

/** One flow's budget. */
export interface FlowBudget {
  /** Top-level statements at the small size. */
  readonly statements: number;
  /** Buffers touched at the small size. */
  readonly buffers: number;
  /**
   * `flat`: the flow must cost the same at both sizes. `pages`: the flow
   * rebuilds pages and may grow with them, by `perPage`.
   */
  readonly growth: "flat" | "pages";
  /**
   * Statements and buffers one more page adds: required with `growth:
   * "pages"`, and recorded for a `notFlat` flow, so what it still follows
   * the site by cannot grow either.
   */
  readonly perPage?: { readonly statements: number; readonly buffers: number };
  /**
   * How far statements were off between runs of the same code, measured
   * for this flow (0.01 = 1 %). A flow whose statements repeat exactly
   * gets a small number and is held exactly.
   */
  readonly noise: number;
  /** The same for buffers; twice `noise` when not given. */
  readonly bufferNoise?: number;
  /**
   * The flow follows the site today although it must not: the issue that
   * fixes it. It is held to `perPage` instead of to "flat"; the check
   * fails once the flow is clearly flat, so the entry is removed.
   */
  readonly notFlat?: string;
  /**
   * Tables the flow may read whole, at each size. A table it reads whole
   * that is not listed fails the check by name.
   */
  readonly wholeReads?: { readonly small: readonly string[]; readonly large: readonly string[] };
  /**
   * Per table of `wholeReads` that needs one, why the flow may read it
   * whole and what ends that (a decision, kept by `--record`). A reason for
   * a table neither list names any more fails the check, so it is removed.
   */
  readonly wholeReadsWhy?: Readonly<Record<string, string>>;
}

/** The recorded budgets of a pair of sizes. */
export interface FlowBudgets {
  /** Page counts of the small and the large fixture. */
  readonly pages: readonly [number, number];
  readonly flows: Readonly<Record<string, FlowBudget>>;
}

/** The outcome of {@link checkFlowBudgets}. */
export interface FlowBudgetVerdict {
  /** One line per flow, for the job summary. */
  readonly report: readonly string[];
  /** What fails the gate. */
  readonly failures: readonly string[];
}

/**
 * What "flat" allows in buffers at ten times the pages: the same lookups
 * walk deeper indexes. Measured: up to 19 % more (a repeated preview),
 * most flows under 10 %. A flow above this follows the site.
 */
const FLAT_BUFFER_GROWTH = 1.25;

/**
 * A flow this many noise margins below what its budget expects must be
 * recorded: at the small size, and for a page-rebuilding flow at the large
 * one (a Stage that did a fraction of its work is not a pass).
 */
const RATCHET_MARGINS = 3;

/**
 * Compare the two profiles with the budgets. Every budgeted flow must be
 * in both profiles, and every profiled flow must have a budget.
 */
export function checkFlowBudgets(
  budgets: FlowBudgets,
  small: Readonly<Record<string, MeasuredFlow>>,
  large: Readonly<Record<string, MeasuredFlow>>,
): FlowBudgetVerdict {
  const report: string[] = [];
  const failures: string[] = [];
  const [pagesSmall, pagesLarge] = budgets.pages;
  const added = pagesLarge - pagesSmall;
  for (const name of Object.keys(small)) {
    if (!(name in budgets.flows)) {
      failures.push(`${name}: measured but has no budget (add it to flow-budgets.json)`);
    }
  }
  for (const [name, budget] of Object.entries(budgets.flows)) {
    const s = small[name];
    const l = large[name];
    if (!s || !l) {
      failures.push(`${name}: not measured at ${!s ? pagesSmall : pagesLarge} pages`);
      continue;
    }
    let failed = false;
    for (const [size, flow] of [
      [pagesSmall, s],
      [pagesLarge, l],
    ] as const) {
      if (flow.note?.startsWith("failed")) {
        failures.push(`${name}: failed at ${size} pages: ${flow.note}`);
        failed = true;
      }
    }
    // A failed flow did less than its work: its numbers say nothing.
    if (failed) continue;
    const noise = budget.noise;
    const bufferNoise = budget.bufferNoise ?? noise * 2;
    report.push(
      `${name}: statements ${s.statements} / ${l.statements} (budget ${budget.statements}), ` +
        `buffers ${s.buffers} / ${l.buffers} (budget ${budget.buffers})`,
    );
    // 1. The budget, at the small size.
    if (s.statements > budget.statements * (1 + noise)) {
      failures.push(
        `${name}: ${s.statements} statements at ${pagesSmall} pages, budget ${budget.statements}`,
      );
    }
    if (s.buffers > budget.buffers * (1 + bufferNoise)) {
      failures.push(
        `${name}: ${s.buffers} buffers at ${pagesSmall} pages, budget ${budget.buffers}`,
      );
    }
    if (s.statements < budget.statements * (1 - RATCHET_MARGINS * noise)) {
      failures.push(
        `${name}: ${s.statements} statements at ${pagesSmall} pages is well below the budget of ${budget.statements}: record the lower number (--record)`,
      );
    }
    // 2. Whole-table reads: none the budget does not name.
    for (const table of Object.keys(budget.wholeReadsWhy ?? {})) {
      if (!budget.wholeReads?.small.includes(table) && !budget.wholeReads?.large.includes(table))
        failures.push(
          `${name}: wholeReadsWhy names ${table}, which its wholeReads no longer list: remove the reason`,
        );
    }
    for (const [size, flow, allowed] of [
      [pagesSmall, s, budget.wholeReads?.small ?? []],
      [pagesLarge, l, budget.wholeReads?.large ?? []],
    ] as const) {
      const fresh = (flow.wholeReads ?? []).filter((t) => !allowed.includes(t));
      if (fresh.length > 0) {
        failures.push(
          `${name}: reads ${fresh.join(", ")} whole at ${size} pages, which it did not before`,
        );
      }
    }
    // 3. Growth with the site. The larger site may cost what the small one
    // does plus the recorded growth per added page.
    const holdPerPage = (per: NonNullable<FlowBudget["perPage"]>, lowerBound: boolean) => {
      const statements = s.statements + per.statements * added;
      const buffers = s.buffers + per.buffers * added;
      if (l.statements > statements * (1 + noise)) {
        failures.push(
          `${name}: ${l.statements} statements at ${pagesLarge} pages, budget ${s.statements} + ${per.statements} per added page`,
        );
      }
      if (l.buffers > buffers * (1 + bufferNoise)) {
        failures.push(
          `${name}: ${l.buffers} buffers at ${pagesLarge} pages, budget ${s.buffers} + ${per.buffers} per added page`,
        );
      }
      if (lowerBound && l.statements < statements * (1 - RATCHET_MARGINS * noise)) {
        failures.push(
          `${name}: ${l.statements} statements at ${pagesLarge} pages is well below ${s.statements} + ${per.statements} per added page: did it do its work? If so, record the lower number (--record)`,
        );
      }
    };
    if (budget.growth === "pages") {
      if (!budget.perPage) {
        failures.push(`${name}: growth "pages" needs perPage in its budget`);
        continue;
      }
      holdPerPage(budget.perPage, true);
      continue;
    }
    // "Flat" with all of its allowance, and with half of it: a flow leaves
    // the notFlat list only when it is flat with room to spare, so the
    // same numbers can never ask for the entry's removal in one run and
    // fail as growing in the next.
    const within = (share: number) =>
      l.statements <= s.statements * (1 + noise * share) &&
      l.buffers <= s.buffers * (1 + (FLAT_BUFFER_GROWTH - 1) * share) * (1 + bufferNoise * share);
    const grows = !within(1);
    if (budget.notFlat) {
      if (within(0.5)) {
        failures.push(
          `${name}: costs the same at ${pagesLarge} pages now: remove its notFlat entry (${budget.notFlat})`,
        );
      } else if (!budget.perPage) {
        failures.push(`${name}: a notFlat flow needs perPage in its budget (--record)`);
      } else {
        holdPerPage(budget.perPage, false);
      }
    } else if (grows) {
      failures.push(
        `${name}: grows with the site: statements ${s.statements} → ${l.statements}, buffers ${s.buffers} → ${l.buffers} from ${pagesSmall} to ${pagesLarge} pages`,
      );
    }
    // 5. Reads declared as such, at both sizes: the flat flows an editor
    // or an agent runs. A flow listed as not flat yet (a Stage that still
    // rebuilds every page) is held to its growth instead.
    for (const [size, flow] of budget.notFlat
      ? []
      : ([
          [pagesSmall, s],
          [pagesLarge, l],
        ] as const)) {
      if (flow.undeclaredReads === undefined) {
        failures.push(
          `${name}: the profile at ${size} pages does not say which operations wrote nothing: start the admin with CAELO_UNDECLARED_READS_FILE and pass the same file to profile-flows.ts as --undeclared-reads`,
        );
        continue;
      }
      const undeclared = flow.undeclaredReads.filter((op) => !(op in WRITES_ON_OTHER_CALLS));
      if (undeclared.length > 0) {
        failures.push(
          `${name}: ${undeclared.join(", ")} wrote nothing at ${size} pages and ${undeclared.length === 1 ? "is" : "are"} not declared readOnly: declare it (query-api operation.ts \`readOnly: true\`) after checking that no call of it writes, or name it in WRITES_ON_OTHER_CALLS with why it writes`,
        );
      }
    }
  }
  return { report, failures };
}

/** The profiles of one run of the job: the small and the large size. */
export interface ProfilePair {
  readonly small: Readonly<Record<string, MeasuredFlow>>;
  readonly large: Readonly<Record<string, MeasuredFlow>>;
}

/** Spread of `values` above their least: (max - min) / min, 0 for one value. */
function spread(values: readonly number[]): number {
  const least = Math.min(...values);
  return least > 0 ? (Math.max(...values) - least) / least : 0;
}

/** Rounded up to hundredths, at least `floor`. */
function noiseOf(measured: number, floor: number): number {
  return Math.max(floor, Math.ceil(measured * 100 - 1e-9) / 100);
}

/**
 * The budgets profile pairs of the same code record (one pair per run of
 * the job). Per flow: the highest count at the small size, every table a
 * run read whole at each size, and for a `pages` or `notFlat` flow the
 * highest growth per added page, rounded up. With two pairs or more, the
 * flow's `noise` and `bufferNoise` are measured: the spread of its counts
 * between the runs, at whichever size spreads more (at least 1 % for
 * statements, 2 % for buffers). So the bar is the highest count seen plus
 * the whole spread seen, and a flow that repeats exactly is held exactly.
 * With one pair the noise is kept from `previous`. What a flow may grow
 * with (`growth`), its `notFlat` reason and its `wholeReadsWhy` are decisions, kept from
 * `previous`; a flow new to the file starts flat.
 *
 * A whole read is a decision too: a table a run read whole at a size where
 * `previous` did not list it is recorded only when the flow's
 * `wholeReadsWhy` names it. Otherwise this throws, so a recording never
 * lets a new whole read in silently.
 */
export function recordFlowBudgets(
  previous: FlowBudgets | null,
  pages: readonly [number, number],
  pairs: readonly ProfilePair[],
): FlowBudgets {
  const first = pairs[0];
  if (!first) throw new Error("recordFlowBudgets needs at least one pair of profiles");
  const added = pages[1] - pages[0];
  const flows: Record<string, FlowBudget> = {};
  for (const name of Object.keys(first.small)) {
    const runs = pairs.flatMap((p) => {
      const s = p.small[name];
      const l = p.large[name];
      const failed = (f: MeasuredFlow | undefined) => !f || f.note?.startsWith("failed");
      return failed(s) || failed(l) ? [] : [{ s: s as MeasuredFlow, l: l as MeasuredFlow }];
    });
    if (runs.length === 0) throw new Error(`${name}: no pair of profiles measured it`);
    const was = previous?.flows[name];
    const growth = was?.growth ?? "flat";
    const perPage =
      growth === "pages" || was?.notFlat
        ? {
            statements:
              Math.ceil(
                Math.max(...runs.map((r) => (r.l.statements - r.s.statements) / added)) * 100,
              ) / 100,
            buffers:
              Math.ceil(Math.max(...runs.map((r) => (r.l.buffers - r.s.buffers) / added)) * 10) /
              10,
          }
        : undefined;
    const measured = runs.length >= 2;
    const noise = measured
      ? noiseOf(
          Math.max(
            spread(runs.map((r) => r.s.statements)),
            spread(runs.map((r) => r.l.statements)),
          ),
          0.01,
        )
      : (was?.noise ?? 0.01);
    const bufferNoise = measured
      ? noiseOf(
          Math.max(spread(runs.map((r) => r.s.buffers)), spread(runs.map((r) => r.l.buffers))),
          0.02,
        )
      : was?.bufferNoise;
    const wholeSmall = [...new Set(runs.flatMap((r) => r.s.wholeReads ?? []))].sort();
    const wholeLarge = [...new Set(runs.flatMap((r) => r.l.wholeReads ?? []))].sort();
    for (const [size, tables, listed] of [
      [pages[0], wholeSmall, was?.wholeReads?.small ?? []],
      [pages[1], wholeLarge, was?.wholeReads?.large ?? []],
    ] as const) {
      const fresh = tables.filter((t) => !listed.includes(t) && !was?.wholeReadsWhy?.[t]);
      if (fresh.length > 0) {
        throw new Error(
          `${name}: reads ${fresh.join(", ")} whole at ${size} pages, which the budget did not list. ` +
            `Remove the read, or add to the flow's wholeReadsWhy in the budgets file why it may read ` +
            `the table whole and what ends that, then record again.`,
        );
      }
    }
    flows[name] = {
      statements: Math.max(...runs.map((r) => r.s.statements)),
      buffers: Math.max(...runs.map((r) => r.s.buffers)),
      growth,
      ...(perPage ? { perPage } : {}),
      noise,
      ...(bufferNoise !== undefined ? { bufferNoise } : {}),
      ...(was?.notFlat ? { notFlat: was.notFlat } : {}),
      ...(wholeSmall.length + wholeLarge.length > 0
        ? { wholeReads: { small: wholeSmall, large: wholeLarge } }
        : {}),
      ...(was?.wholeReadsWhy ? { wholeReadsWhy: was.wholeReadsWhy } : {}),
    };
  }
  return { pages, flows };
}

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const smallPaths = arg("--small")?.split(",");
  const largePaths = arg("--large")?.split(",");
  if (!smallPaths || !largePaths || smallPaths.length !== largePaths.length) {
    throw new Error(
      "--small and --large (profile-flows.ts outputs; with --record, comma-separated lists of one pair per run)",
    );
  }
  const budgetsPath = arg("--budgets") ?? new URL("./flow-budgets.json", import.meta.url).pathname;
  const read = (path: string) => Bun.file(path).json() as Promise<Record<string, MeasuredFlow>>;
  const pairs: ProfilePair[] = [];
  for (const [i, smallPath] of smallPaths.entries()) {
    pairs.push({ small: await read(smallPath), large: await read(largePaths[i] as string) });
  }
  const budgetsFile = Bun.file(budgetsPath);
  const previous = (await budgetsFile.exists())
    ? ((await budgetsFile.json()) as FlowBudgets)
    : null;
  if (process.argv.includes("--record")) {
    const pagesArg = arg("--pages")?.split(",").map(Number);
    const pages =
      pagesArg && pagesArg.length === 2
        ? ([pagesArg[0] as number, pagesArg[1] as number] as const)
        : previous?.pages;
    if (!pages) throw new Error("--record needs --pages <small>,<large> the first time");
    const recorded = recordFlowBudgets(previous, pages, pairs);
    // The page pair on one line, as the formatter keeps it.
    const json = JSON.stringify(recorded, null, 2).replace(
      /"pages": \[\s+(\d+),\s+(\d+)\s+\]/,
      '"pages": [$1, $2]',
    );
    await Bun.write(budgetsPath, `${json}\n`);
    console.log(
      `[flow-budget] recorded ${Object.keys(recorded.flows).length} flows in ${budgetsPath}`,
    );
    return;
  }
  if (!previous) throw new Error(`${budgetsPath} does not exist: record it first (--record)`);
  const [pair, ...more] = pairs;
  if (!pair || more.length > 0) throw new Error("the check takes one pair of profiles");
  const verdict = checkFlowBudgets(previous, pair.small, pair.large);
  console.log(
    `[flow-budget] per flow at ${previous.pages[0]} / ${previous.pages[1]} pages:\n${verdict.report.join("\n")}`,
  );
  if (verdict.failures.length > 0) {
    console.error(
      `[flow-budget] ${verdict.failures.length} failure(s):\n${verdict.failures.join("\n")}`,
    );
    process.exit(1);
  }
  console.log("[flow-budget] every flow is within its budget");
}

if (import.meta.main) {
  await main();
  process.exit(0);
}
