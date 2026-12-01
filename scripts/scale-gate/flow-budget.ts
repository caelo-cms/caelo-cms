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
 *    buffers, beyond the noise recorded for the flow);
 * 2. a flow that must not follow the site (`growth: "flat"`) costs more at
 *    the large size than at the small one, beyond the noise; or a flow
 *    that rebuilds pages (`growth: "pages"`) adds more statements or
 *    buffers per added page than its budget allows;
 * 3. a flow listed as not flat yet (`notFlat: "FIXME(#n) …"`) is flat now
 *    or adds more per page than recorded, or a flow is well below its
 *    budget: the list and the budgets only shrink, so a win is recorded
 *    and cannot be lost again unnoticed.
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
   * rebuilds pages and may grow with them, by at most `perPage`.
   */
  readonly growth: "flat" | "pages";
  /**
   * Statements and buffers one more page may add: required with `growth:
   * "pages"`, and recorded for a `notFlat` flow, so what it still follows
   * the site by cannot grow either.
   */
  readonly perPage?: { readonly statements: number; readonly buffers: number };
  /**
   * How far statements may be off between two runs of the same code
   * (0.05 = 5 %). Buffers get twice that: a B-tree level, a page split.
   */
  readonly noise: number;
  /**
   * The flow follows the site today although it must not: the issue that
   * fixes it. It is held to `perPage` instead of to "flat"; the check
   * fails once the flow is flat, so the entry is removed.
   */
  readonly notFlat?: string;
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

/** Buffers one statement may touch on top of the noise (a deeper B-tree). */
const BUFFERS_PER_STATEMENT_SLACK = 2;

/**
 * What the plugin host's timed work may add to any flow. Every admin
 * request starts with it (`pluginHostRequestStart`): the throttled sync of
 * the plugin rows, the runtime heartbeat once it is 30 s old (7 statements
 * measured) and a change-consumer retry that came due (a plugin storage
 * call, 13). It lands in whichever flow is running when it is due, so it
 * is an absolute allowance, not a share of the flow: the largest
 * difference between six runs of the same code was 22 statements.
 */
const HOST_TIMED = { statements: 30, buffers: 150 } as const;

/** A flow well below its budget must be recorded: this many noise margins. */
const RATCHET_MARGINS = 3;

function over(value: number, bar: number, noise: number, slack = 0): boolean {
  return value > bar * (1 + noise) + slack;
}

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
    for (const [size, flow] of [
      [pagesSmall, s],
      [pagesLarge, l],
    ] as const) {
      if (flow.note?.startsWith("failed")) {
        failures.push(`${name}: failed at ${size} pages: ${flow.note}`);
      }
    }
    const bufferNoise = budget.noise * 2;
    const slack = BUFFERS_PER_STATEMENT_SLACK * budget.statements + HOST_TIMED.buffers;
    report.push(
      `${name}: statements ${s.statements} / ${l.statements} (budget ${budget.statements}), ` +
        `buffers ${s.buffers} / ${l.buffers} (budget ${budget.buffers})`,
    );
    // 1. The budget, at the small size.
    if (over(s.statements, budget.statements, budget.noise, HOST_TIMED.statements)) {
      failures.push(
        `${name}: ${s.statements} statements at ${pagesSmall} pages, budget ${budget.statements}`,
      );
    }
    if (over(s.buffers, budget.buffers, bufferNoise, slack)) {
      failures.push(
        `${name}: ${s.buffers} buffers at ${pagesSmall} pages, budget ${budget.buffers}`,
      );
    }
    if (s.statements < budget.statements * (1 - RATCHET_MARGINS * budget.noise)) {
      failures.push(
        `${name}: ${s.statements} statements at ${pagesSmall} pages is well below the budget of ${budget.statements}: record the lower number (--record)`,
      );
    }
    // 2. Growth with the site.
    // The larger site may cost what the small one does plus the recorded
    // growth per added page, with the flow's noise on the whole.
    const holdPerPage = (per: NonNullable<FlowBudget["perPage"]>) => {
      const statements = s.statements + per.statements * added;
      const buffers = s.buffers + per.buffers * added;
      if (over(l.statements, statements, budget.noise, HOST_TIMED.statements)) {
        failures.push(
          `${name}: ${l.statements} statements at ${pagesLarge} pages, budget ${s.statements} + ${per.statements} per added page`,
        );
      }
      if (over(l.buffers, buffers, bufferNoise, slack)) {
        failures.push(
          `${name}: ${l.buffers} buffers at ${pagesLarge} pages, budget ${s.buffers} + ${per.buffers} per added page`,
        );
      }
    };
    if (budget.growth === "pages") {
      if (!budget.perPage) {
        failures.push(`${name}: growth "pages" needs perPage in its budget`);
        continue;
      }
      holdPerPage(budget.perPage);
      continue;
    }
    const grows =
      over(l.statements, s.statements, budget.noise, HOST_TIMED.statements) ||
      over(l.buffers, s.buffers, bufferNoise, slack);
    if (budget.notFlat) {
      // 3. The list only shrinks, and what is on it does not grow.
      if (!grows) {
        failures.push(
          `${name}: costs the same at ${pagesLarge} pages now: remove its notFlat entry (${budget.notFlat})`,
        );
      } else if (!budget.perPage) {
        failures.push(`${name}: a notFlat flow needs perPage in its budget (--record)`);
      } else {
        holdPerPage(budget.perPage);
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
 * size, and for a `pages` or `notFlat` flow its growth per added page,
 * rounded up. What
 * a flow may grow with (`growth`), its noise and its `notFlat` reason are
 * decisions, kept from `previous`; a flow new to the file starts flat with
 * 5 % noise.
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
    flows[name] = {
      statements: s.statements,
      buffers: s.buffers,
      growth,
      ...(perPage ? { perPage } : {}),
      noise: was?.noise ?? 0.05,
      ...(was?.notFlat ? { notFlat: was.notFlat } : {}),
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
