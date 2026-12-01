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
 *    recorded and cannot be lost again unnoticed.
 *
 * There is no allowance beyond each flow's own noise: what lands in a
 * flow by chance (the plugin host's heartbeat, a cron worker's minute) is
 * kept out of the measurement by the profiler, not allowed for here.
 *
 * What it does not hold: growth with the pending work. Both sizes are
 * seeded with the same open changes, so a read that follows the number of
 * pending changes is flat here.
 *
 *   bun scripts/scale-gate/flow-budget.ts --small flows-362.json \
 *     --large flows-3620.json [--budgets scripts/scale-gate/flow-budgets.json] [--record]
 *
 * `--record` writes the budgets file from the two profiles, keeping every
 * flow's `growth`, `noise` and `notFlat`: run it after a deliberate change
 * and review the diff like code.
 */

/** What the check reads of one measured flow (`FlowCost` of profile-flows.ts). */
export interface MeasuredFlow {
  readonly statements: number;
  readonly buffers: number;
  /** Tables the flow read whole (profile-flows.ts, `wholeReads`). */
  readonly wholeReads?: readonly string[];
  readonly note?: string;
}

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
  }
  return { report, failures };
}

/**
 * The budgets a pair of profiles record: each flow's numbers at the small
 * size, the tables it reads whole at each size, and for a `pages` or
 * `notFlat` flow its growth per added page, rounded up. What a flow may
 * grow with (`growth`), its noise and its `notFlat` reason are decisions,
 * kept from `previous`; a flow new to the file starts flat with 1 % noise.
 */
export function recordFlowBudgets(
  previous: FlowBudgets | null,
  pages: readonly [number, number],
  small: Readonly<Record<string, MeasuredFlow>>,
  large: Readonly<Record<string, MeasuredFlow>>,
): FlowBudgets {
  const flows: Record<string, FlowBudget> = {};
  for (const [name, s] of Object.entries(small)) {
    const l = large[name];
    const was = previous?.flows[name];
    const growth = was?.growth ?? "flat";
    const perPage =
      (growth === "pages" || was?.notFlat) && l
        ? {
            statements:
              Math.ceil(((l.statements - s.statements) / (pages[1] - pages[0])) * 100) / 100,
            buffers: Math.ceil(((l.buffers - s.buffers) / (pages[1] - pages[0])) * 10) / 10,
          }
        : undefined;
    const wholeSmall = [...(s.wholeReads ?? [])].sort();
    const wholeLarge = [...(l?.wholeReads ?? [])].sort();
    flows[name] = {
      statements: s.statements,
      buffers: s.buffers,
      growth,
      ...(perPage ? { perPage } : {}),
      noise: was?.noise ?? 0.01,
      ...(was?.bufferNoise !== undefined ? { bufferNoise: was.bufferNoise } : {}),
      ...(was?.notFlat ? { notFlat: was.notFlat } : {}),
      ...(wholeSmall.length + wholeLarge.length > 0
        ? { wholeReads: { small: wholeSmall, large: wholeLarge } }
        : {}),
    };
  }
  return { pages, flows };
}

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const smallPath = arg("--small");
  const largePath = arg("--large");
  if (!smallPath || !largePath) throw new Error("--small and --large (profile-flows.ts outputs)");
  const budgetsPath = arg("--budgets") ?? new URL("./flow-budgets.json", import.meta.url).pathname;
  const small = (await Bun.file(smallPath).json()) as Record<string, MeasuredFlow>;
  const large = (await Bun.file(largePath).json()) as Record<string, MeasuredFlow>;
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
    const recorded = recordFlowBudgets(previous, pages, small, large);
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
  const verdict = checkFlowBudgets(previous, small, large);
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
