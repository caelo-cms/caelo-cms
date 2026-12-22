// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #901 (#903, #906, #1049) — the intake's promise: one issue per
 * defect, no matter how many installs report it, how the AI words it or
 * names the tool, or whether it was captured automatically; issue state
 * flows back to the installs; nothing private reaches the public tracker.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { type BugIntakeReport, computeBugFingerprint } from "@caelo-cms/shared";
import type { IssueState, ReleaseInfo } from "./github.js";
import type { ClusterMatcher } from "./matcher.js";
import { IntakeRefusal, IntakeService, type IssueTracker } from "./service.js";
import { type ClusterSummary, MAX_CANDIDATES, MemoryStore } from "./store.js";

class FakeTracker implements IssueTracker {
  issues = new Map<number, IssueState & { title: string; body: string; labels: string[] }>();
  comments = new Map<number, string[]>();
  releasesList: ReleaseInfo[] = [];
  calls = { create: 0, update: 0, comment: 0 };
  failNextCreate = false;
  failNextUpdate = false;
  #next = 100;

  /** Every call that changes something on GitHub. */
  get writes() {
    return this.calls.create + this.calls.update + this.calls.comment;
  }

  async createIssue(i: { title: string; body: string; labels: string[] }) {
    this.calls.create++;
    if (this.failNextCreate) {
      this.failNextCreate = false;
      throw new Error("GitHub said no");
    }
    const number = this.#next++;
    const url = `https://github.com/caelo-cms/caelo-cms/issues/${number}`;
    this.issues.set(number, {
      ...i,
      number,
      url,
      state: "open",
      stateReason: null,
      closedAt: null,
    });
    return { number, url };
  }
  async updateIssue(n: number, patch: { body?: string; state?: "open" | "closed" }) {
    this.calls.update++;
    if (this.failNextUpdate) {
      this.failNextUpdate = false;
      throw new Error("GitHub said no");
    }
    const i = this.issues.get(n)!;
    if (patch.body !== undefined) i.body = patch.body;
    if (patch.state === "open")
      Object.assign(i, { state: "open", stateReason: "reopened", closedAt: null });
  }
  /** Set: every issue read runs it first, as a slow or failing GitHub does. */
  beforeGetIssue: ((n: number) => Promise<void>) | null = null;
  async getIssue(n: number) {
    if (this.beforeGetIssue) await this.beforeGetIssue(n);
    return structuredClone(this.issues.get(n)!);
  }
  async addComment(n: number, body: string) {
    this.calls.comment++;
    this.comments.set(n, [...(this.comments.get(n) ?? []), body]);
  }
  async recentCommentBodies(n: number) {
    return [...(this.comments.get(n) ?? [])].reverse();
  }
  async releases() {
    return this.releasesList;
  }
  close(n: number, reason: IssueState["stateReason"], closedAt: string, labels: string[] = []) {
    Object.assign(this.issues.get(n)!, { state: "closed", stateReason: reason, closedAt, labels });
  }
}

class FakeMatcher implements ClusterMatcher {
  answer: string | null = null;
  /** Set: every call throws it, as a revoked key or an outage does. */
  fail: Error | null = null;
  seen: number[] = [];
  async match(_r: BugIntakeReport, candidates: { id: string }[]) {
    this.seen.push(candidates.length);
    if (this.fail) throw this.fail;
    return this.answer;
  }
}

const INSTALL_A = "11111111-1111-4111-8111-111111111111";
const INSTALL_B = "22222222-2222-4222-8222-222222222222";
let n = 0;
const report = (over: Partial<BugIntakeReport> = {}): BugIntakeReport => ({
  protocolVersion: 1,
  reportId: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  caeloVersion: "0.10.55",
  fingerprint: "a".repeat(64),
  source: "auto",
  kind: "defect",
  severity: "degraded",
  blockedTask: false,
  suspectedTool: "build_page",
  title: "Tool build_page returned an error",
  whatHappened: "Page not found",
  expected: "The tool call should succeed.",
  evidence: 'Tool input: {"slug": "pricing"}',
  ...over,
});

let store: MemoryStore;
let tracker: FakeTracker;
let matcher: FakeMatcher;
let clock: Date;
const service = (
  threshold = 1,
  opts: { cap?: number; suggestionCap?: number; paused?: boolean; matcher?: ClusterMatcher } = {},
) =>
  new IntakeService({
    store,
    tracker,
    matcher: opts.matcher ?? matcher,
    issueThresholdInstalls: threshold,
    maxNewIssuesPerDay: opts.cap ?? 100,
    maxNewSuggestionsPerDay: opts.suggestionCap ?? 100,
    issuesPaused: opts.paused ?? false,
    now: () => clock,
  });

beforeEach(() => {
  store = new MemoryStore();
  tracker = new FakeTracker();
  matcher = new FakeMatcher();
  clock = new Date("2026-10-20T10:00:00Z");
});

describe("IntakeService", () => {
  it("files one issue on the first report and only counts repeats from other installs", async () => {
    const s = service();
    const first = await s.ingest(INSTALL_A, report());
    expect(first.status).toBe("open");
    expect(first.issueUrl).toContain("/issues/100");
    for (let i = 0; i < 5; i++) await s.ingest(INSTALL_A, report());
    const fromB = await s.ingest(INSTALL_B, report());
    expect(fromB.clusterId).toBe(first.clusterId);
    expect(tracker.calls.create).toBe(1);
    const c = (await store.getCluster(first.clusterId))!.value;
    expect(c.occurrences).toBe(7);
    expect(c.installHashes.length).toBe(2);
    // The new install refreshed the public body.
    expect(tracker.issues.get(100)?.body).toContain("| Installs reporting it | 2 |");
  });

  it("#1416 an issue from a CI run names it and does not count it as an install", async () => {
    const svc = service(2);
    const ciRun = {
      runUrl: "https://github.com/caelo-cms/caelo-cms/actions/runs/41651726318",
      branch: "fix/tool-refs",
      commit: "f8c546deb".padEnd(40, "0"),
    };
    await svc.ingest(INSTALL_A, report({ ciRun }));
    const body = () => tracker.issues.get(100)?.body ?? "";
    expect(tracker.calls.create).toBe(1);
    expect(body()).toContain(
      `| Filed by CI | [run 41651726318](${ciRun.runUrl}) on \`fix/tool-refs\`@\`f8c546deb\` |`,
    );
    expect(body()).toContain("| Installs reporting it | 0 |");

    // The same run again adds nothing; a real install is counted as before.
    await svc.ingest(INSTALL_A, report({ ciRun }));
    await svc.ingest(INSTALL_B, report());
    expect(body()).toContain("| Installs reporting it | 1 |");
    expect(body().match(/runs\/41651726318/g)).toHaveLength(1);
  });

  it("#1416 keeps the newest runs by id, and a branch cannot break the issue", async () => {
    const s = service();
    const run = (id: number, branch = "main") => ({
      runUrl: `https://github.com/caelo-cms/caelo-cms/actions/runs/${id}`,
      branch,
      commit: "a".repeat(40),
    });
    for (const id of [20, 21, 22, 23, 24]) await s.ingest(INSTALL_A, report({ ciRun: run(id) }));
    // A late report of an older run does not push a newer one out.
    await s.ingest(INSTALL_A, report({ ciRun: run(10) }));
    await s.ingest(INSTALL_A, report({ ciRun: run(30, "feat/a|b`c") }));
    const body = tracker.issues.get(100)?.body ?? "";
    expect(body).not.toContain("runs/10)");
    expect(body).not.toContain("runs/20)");
    expect(body).toContain("runs/21)");
    expect(body).toContain("`feat/a_b_c`");
  });

  it("#1416 an install's issue has no CI row", async () => {
    await service().ingest(INSTALL_A, report());
    expect(tracker.issues.get(100)?.body).not.toContain("Filed by CI");
  });

  it("waits for the configured number of installs before filing", async () => {
    const s = service(2);
    expect((await s.ingest(INSTALL_A, report())).issueUrl).toBeNull();
    expect((await s.ingest(INSTALL_B, report())).issueUrl).toContain("/issues/");
  });

  it("is idempotent for a retried report and refuses a report id from another install", async () => {
    const s = service();
    const r = report();
    await s.ingest(INSTALL_A, r);
    await s.ingest(INSTALL_A, r);
    const c = [...store.clusters.values()][0]!.value;
    expect(c.occurrences).toBe(1);
    await expect(s.ingest(INSTALL_B, r)).rejects.toBeInstanceOf(IntakeRefusal);
  });

  it("merges a differently worded AI report through the matcher; exact repeats skip it", async () => {
    const s = service();
    const a = await s.ingest(
      INSTALL_A,
      report({ source: "ai", fingerprint: "b".repeat(64), title: "Selector crop ignored" }),
    );
    matcher.answer = a.clusterId;
    const b = await s.ingest(
      INSTALL_B,
      report({ source: "ai", fingerprint: "c".repeat(64), title: "screenshot ignores selector" }),
    );
    expect(b.clusterId).toBe(a.clusterId);
    expect(tracker.calls.create).toBe(1);
    // The new wording is now a direct hit.
    expect(await store.clusterIdForFingerprint("defect", "c".repeat(64))).toBe(a.clusterId);

    // A repeat of a known fingerprint never asks the model.
    const calls = matcher.seen.length;
    await s.ingest(INSTALL_A, report({ source: "ai", fingerprint: "c".repeat(64) }));
    expect(matcher.seen.length).toBe(calls);
  });

  it("keeps evidence and personal data off the public issue", async () => {
    const s = service();
    await s.ingest(
      INSTALL_A,
      report({
        title: "Fails for @octocat see #1",
        whatHappened: "Mail jo@example.com about https://kunde.example.de",
        evidence: "SECRET-EVIDENCE",
      }),
    );
    const issue = tracker.issues.get(100)!;
    expect(issue.body).not.toContain("SECRET-EVIDENCE");
    expect(issue.body).not.toContain("jo@example.com");
    expect(issue.body).not.toContain("kunde.example.de");
    // Free text sits in a code fence, where GitHub resolves no @mention.
    expect(issue.body).toMatch(/```text\n[^`]*\[email\]/);
    expect(issue.labels).toEqual(["ai-detected", "severity:degraded"]);
    // The private store keeps the (redacted) evidence for maintainers.
    expect([...store.reports.values()][0]?.report.evidence).toBe("SECRET-EVIDENCE");
  });

  it("reports fixed with the first release after the close, and reopens a regression", async () => {
    const s = service();
    const first = await s.ingest(INSTALL_A, report({ caeloVersion: "0.10.55" }));
    tracker.close(100, "completed", "2026-10-21T00:00:00Z");
    tracker.releasesList = [
      { version: "0.11.1", publishedAt: "2026-11-01T00:00:00Z" },
      { version: "0.11.0", publishedAt: "2026-10-25T00:00:00Z" },
      { version: "0.10.56", publishedAt: "2026-10-19T00:00:00Z" },
    ];
    clock = new Date("2026-10-26T00:00:00Z");
    const [st] = await s.status([first.clusterId]);
    expect(st).toMatchObject({ status: "fixed", fixedInVersion: "0.11.0" });

    // An install still on the old version: fixed, update to get it.
    clock = new Date("2026-10-26T01:00:00Z");
    expect(await s.ingest(INSTALL_B, report({ caeloVersion: "0.10.55" }))).toMatchObject({
      status: "fixed",
      fixedInVersion: "0.11.0",
    });

    // From a version with the fix: it came back.
    clock = new Date("2026-10-27T00:00:00Z");
    const again = await s.ingest(INSTALL_A, report({ caeloVersion: "0.11.0" }));
    expect(again.status).toBe("regression");
    expect(tracker.issues.get(100)?.state).toBe("open");
    expect(tracker.comments.get(100)?.at(-1)).toContain("regression");
  });

  it("a report whose filing version is unknown never reopens a fixed issue (#1072)", async () => {
    const s = service();
    const first = await s.ingest(INSTALL_A, report({ caeloVersion: "0.10.55" }));
    tracker.close(100, "completed", "2026-10-21T00:00:00Z");
    tracker.releasesList = [{ version: "0.11.0", publishedAt: "2026-10-25T00:00:00Z" }];
    clock = new Date("2026-10-26T00:00:00Z");
    expect((await s.status([first.clusterId]))[0]).toMatchObject({ status: "fixed" });

    clock = new Date("2026-10-27T00:00:00Z");
    const again = await s.ingest(INSTALL_B, report({ caeloVersion: "unknown" }));
    expect(again.status).toBe("fixed");
    expect(tracker.issues.get(100)?.state).not.toBe("open");
  });

  it("refuses a fixed-in label that is no release version instead of reopening the issue", async () => {
    const s = service();
    const a = await s.ingest(INSTALL_A, report({ caeloVersion: "0.12.1" }));
    tracker.close(100, "completed", "2026-10-21T00:00:00Z", ["fixed-in:0.12"]);
    clock = new Date("2026-10-22T00:00:00Z");
    expect((await s.status([a.clusterId]))[0]).toMatchObject({
      status: "fixed",
      fixedInVersion: "0.12",
    });
    clock = new Date("2026-10-23T00:00:00Z");
    await expect(s.ingest(INSTALL_B, report({ caeloVersion: "0.12.5" }))).rejects.toThrow(
      'issue #100 is marked fixed in "0.12", which is not a release version',
    );
    expect(tracker.issues.get(100)?.state).not.toBe("open");
  });

  it("honours a fixed-in label and maps not-planned to wontfix", async () => {
    const s = service();
    const a = await s.ingest(INSTALL_A, report());
    tracker.close(100, "completed", "2026-10-21T00:00:00Z", ["fixed-in:v0.10.60"]);
    clock = new Date("2026-10-22T00:00:00Z");
    expect((await s.status([a.clusterId]))[0]?.fixedInVersion).toBe("0.10.60");

    const b = await s.ingest(INSTALL_A, report({ fingerprint: "e".repeat(64) }));
    tracker.close(101, "not_planned", "2026-10-22T00:00:00Z");
    clock = new Date("2026-10-23T00:00:00Z");
    expect((await s.status([b.clusterId]))[0]?.status).toBe("wontfix");
  });

  it("follows a maintainer's 'close as duplicate' to the original cluster", async () => {
    const s = service();
    const original = await s.ingest(INSTALL_A, report({ fingerprint: "1".repeat(64) }));
    const dup = await s.ingest(INSTALL_A, report({ fingerprint: "2".repeat(64) }));
    await tracker.addComment(101, "Duplicate of #100");
    tracker.close(101, "duplicate", "2026-10-21T00:00:00Z");
    clock = new Date("2026-10-22T00:00:00Z");
    const [st] = await s.status([dup.clusterId]);
    expect(st?.issueUrl).toBe(original.issueUrl);
    // Later reports of the duplicate's fingerprint count on the original.
    await s.ingest(INSTALL_B, report({ fingerprint: "2".repeat(64) }));
    expect((await store.getCluster(original.clusterId))?.value.installHashes.length).toBe(2);
  });

  it("comments once when a defect reaches an install milestone", async () => {
    const s = service();
    for (let i = 0; i < 10; i++) {
      await s.ingest(`33333333-3333-4333-8333-${String(i).padStart(12, "0")}`, report());
    }
    expect(tracker.comments.get(100)).toEqual(["Now reported from 10+ installs."]);
    await s.ingest(INSTALL_A, report());
    expect(tracker.comments.get(100)?.length).toBe(1);
  });

  it("caps new issues per UTC day, files the queued defect after the reset, and keeps updating existing issues", async () => {
    const s = service(1, { cap: 1 });
    const first = await s.ingest(INSTALL_A, report());
    expect(first.issueUrl).toContain("/issues/100");

    // Over today's cap: stored and counted, but no issue yet.
    const capped = await s.ingest(INSTALL_A, report({ fingerprint: "f".repeat(64) }));
    expect(capped.issueUrl).toBeNull();
    expect((await store.getCluster(capped.clusterId))?.value.occurrences).toBe(1);
    expect(await store.pendingIssueClusters("defect", 10)).toEqual([capped.clusterId]);
    expect(tracker.calls.create).toBe(1);

    // The cap is on new issues only: the existing one still gets its counters.
    const updates = tracker.calls.update;
    await s.ingest(INSTALL_B, report());
    expect(tracker.calls.update).toBe(updates + 1);
    expect(tracker.issues.get(100)?.body).toContain("| Installs reporting it | 2 |");
    await s.ingest(INSTALL_B, report({ fingerprint: "f".repeat(64) }));
    expect(tracker.calls.create).toBe(1);

    // Still the same UTC day, one second before midnight: nothing new.
    clock = new Date("2026-10-20T23:59:59Z");
    await s.status([first.clusterId]);
    expect(tracker.calls.create).toBe(1);

    // After the reset, any request files the queue, even one about another cluster.
    clock = new Date("2026-10-21T00:00:01Z");
    await s.status([first.clusterId]);
    expect(tracker.calls.create).toBe(2);
    const filed = (await store.getCluster(capped.clusterId))!.value;
    expect(filed.issueUrl).toContain("/issues/101");
    expect(tracker.issues.get(101)?.body).toContain("| Installs reporting it | 2 |");
    expect(await store.pendingIssueClusters("defect", 10)).toEqual([]);
    expect(store.issueSlots.get("defect:2026-10-21")).toBe(1);
  });

  it("files queued defects oldest first, a bounded batch per request", async () => {
    const s = service(1, { cap: 1 });
    await s.ingest(INSTALL_A, report({ fingerprint: "0".repeat(64) }));
    const queued: string[] = [];
    for (const [i, fp] of ["5", "6", "7", "8", "9"].entries()) {
      clock = new Date(`2026-10-20T1${i}:00:00Z`);
      queued.push((await s.ingest(INSTALL_A, report({ fingerprint: fp.repeat(64) }))).clusterId);
    }
    const big = service(1, { cap: 100 });
    clock = new Date("2026-10-21T08:00:00Z");
    await big.status([]);
    // Three per request, in arrival order.
    expect(await store.pendingIssueClusters("defect", 10)).toEqual(queued.slice(3));
    expect((await store.getCluster(queued[0]!))?.value.issueNumber).toBe(101);
    await big.status([]);
    expect(await store.pendingIssueClusters("defect", 10)).toEqual([]);
  });

  it("gives the slot back and keeps the defect queued when GitHub refuses the create", async () => {
    const s = service(1, { cap: 1 });
    tracker.failNextCreate = true;
    await expect(s.ingest(INSTALL_A, report())).rejects.toThrow("GitHub said no");
    expect(store.issueSlots.get("defect:2026-10-20")).toBe(0);
    expect(await store.pendingIssueClusters("defect", 10)).toHaveLength(1);
    // The next request retries it within the same day's budget.
    await s.status([]);
    expect(tracker.issues.get(100)).toBeDefined();
    expect(await store.pendingIssueClusters("defect", 10)).toEqual([]);
  });

  it("writes nothing to GitHub while paused, then catches up when unpaused", async () => {
    // An existing issue, closed as fixed in 0.10.60.
    const live = service();
    const a = await live.ingest(INSTALL_A, report());
    tracker.close(100, "completed", "2026-10-21T00:00:00Z", ["fixed-in:v0.10.60"]);
    clock = new Date("2026-10-22T00:00:00Z");
    await live.status([a.clusterId]);
    const before = tracker.writes;

    const paused = service(1, { paused: true });
    // New defect, a new install + version on the existing issue, and a
    // report from the fixed version that would normally reopen it.
    const fresh = await paused.ingest(INSTALL_A, report({ fingerprint: "9".repeat(64) }));
    const again = await paused.ingest(INSTALL_B, report({ caeloVersion: "0.10.61" }));
    await paused.status([a.clusterId, fresh.clusterId]);

    expect(tracker.writes).toBe(before);
    expect(fresh.issueUrl).toBeNull();
    expect(again.status).toBe("fixed");
    expect(tracker.issues.get(100)?.state).toBe("closed");
    // Reports were still accepted, counted and kept.
    expect(store.reports.size).toBe(3);
    expect((await store.getCluster(a.clusterId))?.value.installHashes.length).toBe(2);
    expect(await store.pendingIssueClusters("defect", 10)).toEqual([fresh.clusterId]);

    // Unpaused: the queued defect is filed, and the regression is caught on its next report.
    const resumed = service();
    clock = new Date("2026-10-22T01:00:00Z");
    expect((await resumed.ingest(INSTALL_B, report({ caeloVersion: "0.10.61" }))).status).toBe(
      "regression",
    );
    expect((await store.getCluster(fresh.clusterId))?.value.issueUrl).toContain("/issues/101");
  });

  it("pins the first key per install and refuses a different one", async () => {
    const s = service();
    await s.register(INSTALL_A, "key-1");
    await s.register(INSTALL_A, "key-1");
    await expect(s.register(INSTALL_A, "key-2")).rejects.toMatchObject({ status: 409 });
  });
});

/**
 * A stand-in for the model that recognises a defect by its error signal,
 * whatever the wording or tool name, and answers like the real matcher
 * would: a high-confidence id only for an offered candidate of the same
 * defect. It takes a few milliseconds, as a model call does, so reports
 * that are not serialised would overlap.
 */
class DefectMatcher implements ClusterMatcher {
  offered: ClusterSummary[][] = [];
  constructor(readonly signals: RegExp[]) {}
  #defect(text: string): number {
    return this.signals.findIndex((s) => s.test(text));
  }
  async match(r: BugIntakeReport, candidates: ClusterSummary[]) {
    this.offered.push(structuredClone(candidates));
    await new Promise((done) => setTimeout(done, 5));
    const defect = this.#defect(`${r.title}\n${r.whatHappened}`);
    if (defect === -1) return null;
    return (
      candidates.find((c) => this.#defect(`${c.title}\n${c.whatHappened}`) === defect)?.id ?? null
    );
  }
}

const FIREBASE_400 =
  'Firebase Hosting API 400 INVALID_ARGUMENT: "updateMask=expireTime" is not a valid field for this channel.';
const TBT_FLIP =
  "Lighthouse Total Blocking Time flips between 0 ms and 400 ms on unchanged pages, so the performance score jumps by 20 points between runs.";

/** A report as an install sends it, fingerprint computed the install's way. */
async function sent(
  over: Pick<BugIntakeReport, "source" | "suspectedTool" | "title" | "whatHappened">,
): Promise<BugIntakeReport> {
  return report({ ...over, fingerprint: await computeBugFingerprint(over) });
}

describe("IntakeService matching over one candidate pool (#1049)", () => {
  const INSTALL_C = "44444444-4444-4444-8444-444444444444";
  const INSTALL_D = "55555555-5555-4555-8555-555555555555";
  let defects: DefectMatcher;
  beforeEach(() => {
    defects = new DefectMatcher([/updateMask=expireTime/, /Total Blocking Time/]);
  });

  it("files the six live reports of two defects (issue #1049's table) as two clusters", async () => {
    const s = service(1, { matcher: defects });
    const r1037 = await s.ingest(
      INSTALL_A,
      await sent({
        source: "auto",
        suspectedTool: "stage_changes",
        title: "Tool stage_changes returned an error",
        whatHappened: FIREBASE_400,
      }),
    );
    const r1039 = await s.ingest(
      INSTALL_B,
      await sent({
        source: "ai",
        suspectedTool: "stage_changes",
        title: "Staging fails: Firebase refuses the channel's expireTime update",
        whatHappened: `stage_changes failed. ${FIREBASE_400}`,
      }),
    );
    // #1047 and #1048 came from one install about a second apart.
    const [r1047, r1048] = await Promise.all([
      s.ingest(
        INSTALL_C,
        await sent({
          source: "ai",
          suspectedTool: "stage_changes (Firebase Hosting staging channel promotion)",
          title: "Promoting the staging channel fails with a 400",
          whatHappened: `The staging channel could not be promoted: ${FIREBASE_400}`,
        }),
      ),
      s.ingest(
        INSTALL_C,
        await sent({
          source: "ai",
          suspectedTool: "stage_changes (static-publisher-firebase selectStagingPreview)",
          title: "selectStagingPreview sends an invalid update mask",
          whatHappened: `selectStagingPreview patched the channel and got: ${FIREBASE_400}`,
        }),
      ),
    ]);
    const r1043 = await s.ingest(
      INSTALL_A,
      await sent({
        source: "ai",
        suspectedTool: "quality audit (Lighthouse runner)",
        title: "Quality audit performance score is unstable",
        whatHappened: TBT_FLIP,
      }),
    );
    const r1046 = await s.ingest(
      INSTALL_D,
      await sent({
        source: "ai",
        suspectedTool: "get_quality_audit / Lighthouse runner, site web fonts",
        title: "Lighthouse TBT differs between identical audits (web fonts?)",
        whatHappened: `Suspect the site web fonts. ${TBT_FLIP}`,
      }),
    );

    const firebase = new Set([r1037, r1039, r1047, r1048].map((r) => r.clusterId));
    const tbt = new Set([r1043, r1046].map((r) => r.clusterId));
    expect(firebase.size).toBe(1);
    expect(tbt.size).toBe(1);
    expect(firebase).not.toEqual(tbt);
    expect(store.clusters.size).toBe(2);
    expect(tracker.calls.create).toBe(2);
  });

  it("joins an AI report to the auto cluster of the same error, and an auto capture to an AI cluster", async () => {
    const s = service(1, { matcher: defects });
    const auto = await s.ingest(
      INSTALL_A,
      await sent({
        source: "auto",
        suspectedTool: "stage_changes",
        title: "Tool stage_changes returned an error",
        whatHappened: FIREBASE_400,
      }),
    );
    const followUp = await s.ingest(
      INSTALL_A,
      await sent({
        source: "ai",
        suspectedTool: "stage_changes",
        title: "Stage fails on the expireTime update",
        whatHappened: FIREBASE_400,
      }),
    );
    expect(followUp.clusterId).toBe(auto.clusterId);
    // The matcher was told the candidate is an automatic capture, and of which tool.
    expect(defects.offered.at(-1)).toEqual([
      expect.objectContaining({
        id: auto.clusterId,
        source: "auto",
        suspectedTool: "stage_changes",
      }),
    ]);

    // The other direction: the AI reported first, the auto capture of the error follows.
    const ai = await s.ingest(
      INSTALL_B,
      await sent({
        source: "ai",
        suspectedTool: "quality audit (Lighthouse runner)",
        title: "Performance score unstable",
        whatHappened: TBT_FLIP,
      }),
    );
    const capture = await s.ingest(
      INSTALL_B,
      await sent({
        source: "auto",
        suspectedTool: "get_quality_audit",
        title: "Tool get_quality_audit returned an error",
        whatHappened: TBT_FLIP,
      }),
    );
    expect(capture.clusterId).toBe(ai.clusterId);
    expect(store.clusters.size).toBe(2);
    expect(tracker.calls.create).toBe(2);
  });

  it("ends two back-to-back reports of one new defect from one install in one cluster", async () => {
    const s = service(1, { matcher: defects });
    const variants = [
      { tool: "stage_changes", title: "Stage fails with a 400" },
      { tool: "stage_changes (Firebase)", title: "Firebase refuses the update mask" },
    ];
    const results = await Promise.all(
      variants.map(async (v) =>
        s.ingest(
          INSTALL_C,
          await sent({
            source: "ai",
            suspectedTool: v.tool,
            title: v.title,
            whatHappened: FIREBASE_400,
          }),
        ),
      ),
    );
    expect(results[0]?.clusterId).toBe(results[1]!.clusterId);
    expect(store.clusters.size).toBe(1);
    // The second report was matched against the cluster the first one created.
    expect(defects.offered.map((o) => o.length)).toEqual([0, 1]);
  });

  it("keeps the pool bounded and newest first, and moves a matched cluster to the front", async () => {
    const s = service(1, { matcher: defects });
    const ids: string[] = [];
    for (let i = 0; i < MAX_CANDIDATES + 5; i++) {
      const r = await s.ingest(
        INSTALL_A,
        await sent({
          source: "ai",
          suspectedTool: `tool_${i}`,
          title: `Defect number ${i}`,
          whatHappened: `Symptom ${i}`,
        }),
      );
      ids.push(r.clusterId);
    }
    const pool = await store.candidates("defect");
    expect(pool.length).toBe(MAX_CANDIDATES);
    expect(pool.map((c) => c.id)).toEqual(ids.slice(-MAX_CANDIDATES).reverse());
    expect(Math.max(...defects.offered.map((o) => o.length))).toBe(MAX_CANDIDATES);

    // A cluster still in the pool that gains a new wording is the newest again.
    const old = ids[10]!;
    const stub: ClusterMatcher = { match: async () => old };
    const joined = await service(1, { matcher: stub }).ingest(
      INSTALL_B,
      await sent({ source: "ai", suspectedTool: "tool_10", title: "Reworded", whatHappened: "x" }),
    );
    expect(joined.clusterId).toBe(old);
    expect((await store.candidates("defect"))[0]?.id).toBe(old);
    expect((await store.candidates("defect")).length).toBe(MAX_CANDIDATES);
  });

  it("offers clusters stored before the pool existed, leaving merged ones out", async () => {
    // A store from before #1049: clusters, no pool yet.
    const base = (await service().ingest(INSTALL_A, report())).clusterId;
    const record = (await store.getCluster(base))!.value;
    store.pools.defect = null;
    await store.putCluster(
      {
        ...record,
        id: "c_auto_old",
        source: "auto",
        whatHappened: FIREBASE_400,
        lastSeen: "2026-10-23T09:00:00Z",
      },
      null,
    );
    await store.putCluster({ ...record, id: "c_merged", mergedInto: base }, null);
    const r = await service(1, { matcher: defects }).ingest(
      INSTALL_B,
      await sent({
        source: "ai",
        suspectedTool: "stage_changes (Firebase Hosting staging channel promotion)",
        title: "Promotion fails",
        whatHappened: FIREBASE_400,
      }),
    );
    expect(r.clusterId).toBe("c_auto_old");
    expect(defects.offered[0]?.map((c) => c.id).sort()).toEqual([base, "c_auto_old"].sort());
  });
});

/**
 * #1192 — AI suggestions (a missing capability, a feature idea, a docs gap)
 * are their own kind end to end: own title prefix and label, no severity,
 * own daily slots and queue, and never a cluster shared with a defect.
 * The suggestion below is modelled on #1129, one of the six filed as
 * defects on 2026-10-26.
 */
describe("IntakeService suggestions (#1192)", () => {
  const suggestion = (over: Partial<BugIntakeReport> = {}) =>
    report({
      kind: "suggestion",
      source: "ai",
      severity: null,
      fingerprint: "5".repeat(64),
      suspectedTool: "list_pages",
      title: "No aggregated overview of page quality",
      whatHappened:
        "Checking quality across the site needed one get_page_quality call per page; nothing lists every page's findings at once.",
      expected: "An aggregated overview of quality findings across all pages.",
      ...over,
    });

  it("files a suggestion as [ai-suggested] with the ai-suggested label and no severity, from its own slots", async () => {
    const s = service();
    const r = await s.ingest(INSTALL_A, suggestion());
    expect(r.issueUrl).toContain("/issues/100");
    const issue = tracker.issues.get(100)!;
    expect(issue.title).toBe("[ai-suggested] No aggregated overview of page quality");
    expect(issue.labels).toEqual(["ai-suggested"]);
    expect(issue.body).not.toContain("Severity");
    expect(issue.body).toContain("### What was missing");
    expect(issue.body).toContain("close this issue as **not planned**");
    const c = (await store.getCluster(r.clusterId))!.value;
    expect(c).toMatchObject({ kind: "suggestion", severity: null });
    expect(store.issueSlots.get("suggestion:2026-10-20")).toBe(1);
    expect(store.issueSlots.get("defect:2026-10-20")).toBeUndefined();

    // A defect keeps its own look.
    await s.ingest(INSTALL_A, report());
    expect(tracker.issues.get(101)).toMatchObject({
      title: "[ai-detected] Tool build_page returned an error",
      labels: ["ai-detected", "severity:degraded"],
    });
  });

  it("leaves defects unaffected when the suggestion slots are used up", async () => {
    const s = service(1, { cap: 5, suggestionCap: 1 });
    await s.ingest(INSTALL_A, suggestion());
    const queued = await s.ingest(INSTALL_A, suggestion({ fingerprint: "6".repeat(64) }));
    expect(queued.issueUrl).toBeNull();
    expect(await store.pendingIssueClusters("suggestion", 10)).toEqual([queued.clusterId]);

    const defect = await s.ingest(INSTALL_A, report());
    expect(defect.issueUrl).not.toBeNull();
    expect(await store.pendingIssueClusters("defect", 10)).toEqual([]);
    expect(store.issueSlots.get("defect:2026-10-20")).toBe(1);
    expect(store.issueSlots.get("suggestion:2026-10-20")).toBe(1);

    // The queued suggestion waits for the next day's suggestion slots.
    clock = new Date("2026-10-21T00:00:01Z");
    await s.status([]);
    expect((await store.getCluster(queued.clusterId))?.value.issueUrl).not.toBeNull();
  });

  it("leaves suggestions unaffected when the defect slots are used up", async () => {
    const s = service(1, { cap: 1, suggestionCap: 5 });
    await s.ingest(INSTALL_A, report());
    const queued = await s.ingest(INSTALL_A, report({ fingerprint: "f".repeat(64) }));
    expect(queued.issueUrl).toBeNull();

    const idea = await s.ingest(INSTALL_A, suggestion());
    expect(idea.issueUrl).not.toBeNull();
    expect(await store.pendingIssueClusters("suggestion", 10)).toEqual([]);
    expect(await store.pendingIssueClusters("defect", 10)).toEqual([queued.clusterId]);
  });

  it("drains each kind's queue on its own; the kill switch holds both", async () => {
    const paused = service(1, { paused: true });
    const d = await paused.ingest(INSTALL_A, report());
    const i1 = await paused.ingest(INSTALL_A, suggestion());
    const i2 = await paused.ingest(INSTALL_A, suggestion({ fingerprint: "6".repeat(64) }));
    expect(tracker.writes).toBe(0);
    expect(await store.pendingIssueClusters("defect", 10)).toEqual([d.clusterId]);
    expect(await store.pendingIssueClusters("suggestion", 10)).toEqual([
      i1.clusterId,
      i2.clusterId,
    ]);

    // Unpaused with one suggestion slot: the full suggestion cap does not
    // stop the queued defect from being filed.
    const resumed = service(1, { cap: 5, suggestionCap: 1 });
    await resumed.status([]);
    expect((await store.getCluster(d.clusterId))?.value.issueUrl).not.toBeNull();
    expect((await store.getCluster(i1.clusterId))?.value.issueUrl).not.toBeNull();
    expect((await store.getCluster(i2.clusterId))?.value.issueUrl).toBeNull();
    expect(await store.pendingIssueClusters("suggestion", 10)).toEqual([i2.clusterId]);
  });

  it("only queues suggestions when their cap is 0", async () => {
    const s = service(1, { suggestionCap: 0 });
    const r = await s.ingest(INSTALL_A, suggestion());
    expect(r.issueUrl).toBeNull();
    expect(tracker.calls.create).toBe(0);
    expect(await store.pendingIssueClusters("suggestion", 10)).toEqual([r.clusterId]);
  });

  it("ends a suggestion and a defect with similar text, even the same fingerprint, in two clusters", async () => {
    // A matcher that merges anything with this wording, whatever its kind:
    // only the service's partition can keep the two apart.
    const sameText = new DefectMatcher([/aggregated overview/i]);
    const s = service(1, { matcher: sameText });
    const text = {
      source: "ai" as const,
      suspectedTool: "list_pages",
      title: "No aggregated overview of page quality",
      whatHappened: "get_page_quality has to be called per page for an aggregated overview",
    };
    const defect = await s.ingest(
      INSTALL_A,
      report({ ...text, fingerprint: "7".repeat(64), expected: "list_pages returns quality" }),
    );
    const idea = await s.ingest(
      INSTALL_B,
      suggestion({ ...text, fingerprint: "8".repeat(64), expected: "An aggregated overview" }),
    );
    // The defect's exact fingerprint, sent as a suggestion.
    const sameFp = await s.ingest(INSTALL_B, suggestion({ ...text, fingerprint: "7".repeat(64) }));
    expect(idea.clusterId).not.toBe(defect.clusterId);
    expect(sameFp.clusterId).toBe(idea.clusterId);
    expect(sameText.offered.flat().every((c) => c.kind === "suggestion")).toBe(true);
    expect((await store.getCluster(defect.clusterId))?.value.kind).toBe("defect");
    expect((await store.getCluster(idea.clusterId))?.value.kind).toBe("suggestion");
    expect(tracker.calls.create).toBe(2);

    // No matcher hit at all: one fingerprint opens one cluster per kind.
    const exact = await service().ingest(
      INSTALL_A,
      suggestion({ ...text, fingerprint: "9".repeat(64) }),
    );
    const exactDefect = await service().ingest(
      INSTALL_A,
      report({ ...text, fingerprint: "9".repeat(64) }),
    );
    expect(exact.clusterId).not.toBe(exactDefect.clusterId);
    expect(exact.clusterId.startsWith("c_s")).toBe(true);
  });
});

describe("IntakeService while the matcher is down (2026-11-23: a revoked key)", () => {
  const outage = new Error("invalid x-api-key");
  const later = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  const ai = (fp: string, title: string) =>
    report({ source: "ai", fingerprint: fp.repeat(64), title, whatHappened: title });

  it("accepts the report, files nothing and asks the matcher again only after a minute", async () => {
    const s = service();
    matcher.fail = outage;
    const first = await s.ingest(INSTALL_A, ai("b", "Selector crop ignored"));
    // Accepted (no refusal, so the install stops retrying) on a stand-in.
    expect(first).toMatchObject({ status: "open", issueUrl: null });
    expect(first.clusterId.startsWith("c_m")).toBe(true);
    const standIn = (await store.getCluster(first.clusterId))!.value;
    expect(standIn).toMatchObject({ awaitingMatch: true, occurrences: 0, fingerprints: [] });
    expect(await store.candidates("defect")).toEqual([]);
    expect(await store.clusterIdForFingerprint("defect", "b".repeat(64))).toBeNull();
    expect(tracker.calls.create).toBe(0);

    const asked = matcher.seen.length;
    await s.ingest(INSTALL_B, ai("c", "Crop selector has no effect"));
    expect(matcher.seen.length).toBe(asked);
    expect([...store.deferred.keys()].length).toBe(2);

    // A minute later it is asked once more; still failing, nothing moves.
    later(61_000);
    await s.ingest(INSTALL_B, ai("d", "Another report"));
    expect(matcher.seen.length).toBe(asked + 1);
    expect([...store.deferred.keys()].length).toBe(3);
    expect(tracker.calls.create).toBe(0);
  });

  it("counts an exact repeat of a known defect at once: it needs no matcher", async () => {
    const s = service();
    const known = await s.ingest(INSTALL_A, ai("b", "Selector crop ignored"));
    matcher.fail = outage;
    const repeat = await s.ingest(INSTALL_B, ai("b", "Selector crop ignored"));
    expect(repeat.clusterId).toBe(known.clusterId);
    expect((await store.getCluster(known.clusterId))!.value.installHashes.length).toBe(2);
    expect([...store.deferred.keys()]).toEqual([]);
  });

  it("matches the deferred reports oldest first once it answers; each stand-in follows its cluster", async () => {
    const s = service();
    matcher.fail = outage;
    const a = await s.ingest(INSTALL_A, ai("b", "Selector crop ignored"));
    const b = await s.ingest(INSTALL_B, ai("c", "Stage fails on a missing site text"));
    matcher.fail = null;
    later(61_000);

    // A status refresh is enough: it matches the queue before it answers.
    const [sa, sb] = await s.status([a.clusterId, b.clusterId]);
    expect(sa).toMatchObject({ clusterId: a.clusterId, status: "open" });
    expect(sa!.issueUrl).toContain("/issues/100");
    expect(sb!.issueUrl).toContain("/issues/101");
    expect([...store.deferred.keys()]).toEqual([]);

    const real = await store.clusterIdForFingerprint("defect", "b".repeat(64));
    expect((await store.getCluster(a.clusterId))!.value).toMatchObject({
      mergedInto: real,
      awaitingMatch: false,
    });
    expect((await store.getCluster(real!))!.value).toMatchObject({
      occurrences: 1,
      title: "Selector crop ignored",
    });
    // The real clusters are candidates; the stand-ins never were.
    expect((await store.candidates("defect")).map((c) => c.id).sort()).toEqual(
      [real, await store.clusterIdForFingerprint("defect", "c".repeat(64))].sort(),
    );
  });

  it("puts a deferred report the matcher places into that cluster, without a second issue", async () => {
    const s = service();
    const known = await s.ingest(INSTALL_A, ai("b", "Selector crop ignored"));
    matcher.fail = outage;
    const d = await s.ingest(INSTALL_B, ai("c", "screenshot ignores selector"));
    matcher.fail = null;
    matcher.answer = known.clusterId;
    later(61_000);

    const [after] = await s.status([d.clusterId]);
    expect(after).toMatchObject({ clusterId: d.clusterId, issueUrl: known.issueUrl });
    expect(tracker.calls.create).toBe(1);
    const c = (await store.getCluster(known.clusterId))!.value;
    expect(c.installHashes.length).toBe(2);
    expect(c.occurrences).toBe(2);
    expect(await store.clusterIdForFingerprint("defect", "c".repeat(64))).toBe(known.clusterId);
  });

  it("matches the queue before a new report, so the new one can join a deferred defect", async () => {
    const s = service();
    matcher.fail = outage;
    await s.ingest(INSTALL_A, ai("b", "Selector crop ignored"));
    matcher.fail = null;
    later(61_000);
    await s.ingest(INSTALL_B, ai("c", "screenshot ignores selector"));
    // The deferred report was matched first (empty pool), then the new one
    // saw the cluster it made.
    expect(matcher.seen.slice(-2)).toEqual([0, 1]);
  });

  it("keeps a report retried during the outage to one stand-in and one count", async () => {
    const s = service();
    matcher.fail = outage;
    const r = ai("b", "Selector crop ignored");
    const first = await s.ingest(INSTALL_A, r);
    const retry = await s.ingest(INSTALL_A, r);
    expect(retry.clusterId).toBe(first.clusterId);
    expect([...store.deferred.keys()]).toEqual([r.reportId]);
    matcher.fail = null;
    later(61_000);
    await s.status([first.clusterId]);
    const real = await store.clusterIdForFingerprint("defect", "b".repeat(64));
    expect((await store.getCluster(real!))!.value.occurrences).toBe(1);
    // A retry after the match answers with the real cluster's state.
    expect((await s.ingest(INSTALL_A, r)).issueUrl).toContain("/issues/100");
  });

  it("gives a retried report its lost queue entry back (Codex on #1714)", async () => {
    const s = service();
    matcher.fail = outage;
    const r = ai("b", "Selector crop ignored");
    // The report is stored, then the queue write fails: the install gets an
    // error and retries.
    const deferReport = store.deferReport.bind(store);
    store.deferReport = async () => {
      throw new Error("Firestore unavailable");
    };
    await expect(s.ingest(INSTALL_A, r)).rejects.toThrow("Firestore unavailable");
    expect([...store.deferred.keys()]).toEqual([]);
    store.deferReport = deferReport;
    await s.ingest(INSTALL_A, r);
    expect([...store.deferred.keys()]).toEqual([r.reportId]);

    matcher.fail = null;
    later(61_000);
    const [after] = await s.status([(await store.getReport(r.reportId))!.clusterId]);
    expect(after!.issueUrl).toContain("/issues/100");
  });

  it("counts a deferred report once when a later step of its matching fails (Codex on #1714)", async () => {
    const s = service();
    matcher.fail = outage;
    const d = await s.ingest(INSTALL_A, ai("b", "Selector crop ignored"));
    matcher.fail = null;
    later(61_000);
    // Counted, then GitHub refuses the issue: the report stays queued.
    tracker.failNextCreate = true;
    await s.status([d.clusterId]);
    expect([...store.deferred.keys()].length).toBe(1);
    const real = (await store.clusterIdForFingerprint("defect", "b".repeat(64)))!;
    expect((await store.getCluster(real))!.value.occurrences).toBe(1);

    const [after] = await s.status([d.clusterId]);
    expect(after!.issueUrl).toContain("/issues/");
    expect([...store.deferred.keys()]).toEqual([]);
    expect((await store.getCluster(real))!.value.occurrences).toBe(1);
    expect(tracker.issues.size).toBe(1);
  });

  it("starts no deferred report past its time budget, so the install's answer comes in time (Codex on #1714)", async () => {
    const slow = new FakeMatcher();
    const s = service(1, { matcher: slow });
    slow.fail = outage;
    for (const fp of ["b", "c", "d", "e", "f"]) await s.ingest(INSTALL_A, ai(fp, `Defect ${fp}`));
    expect([...store.deferred.keys()].length).toBe(5);
    slow.fail = null;
    later(61_000);
    // Each model call takes 1.5 s: two fit the 2.5 s budget, the rest wait.
    const match = slow.match.bind(slow);
    slow.match = async (r, c) => {
      later(1_500);
      return match(r, c);
    };
    await s.status([]);
    expect([...store.deferred.keys()].length).toBe(3);
    await s.status([]);
    await s.status([]);
    expect([...store.deferred.keys()].length).toBe(0);
  });

  it("refreshes the issue again when that edit failed for a counted deferred report (Codex on #1714)", async () => {
    const s = service();
    const known = await s.ingest(INSTALL_A, ai("b", "Selector crop ignored"));
    matcher.fail = outage;
    const d = await s.ingest(INSTALL_B, ai("c", "screenshot ignores selector"));
    matcher.fail = null;
    matcher.answer = known.clusterId;
    later(61_000);
    // Counted (a second install), then the body refresh fails.
    tracker.failNextUpdate = true;
    await s.status([d.clusterId]);
    expect([...store.deferred.keys()].length).toBe(1);
    expect(tracker.issues.get(100)?.body).toContain("| Installs reporting it | 1 |");

    await s.status([d.clusterId]);
    expect([...store.deferred.keys()]).toEqual([]);
    expect(tracker.issues.get(100)?.body).toContain("| Installs reporting it | 2 |");
    expect((await store.getCluster(known.clusterId))!.value.occurrences).toBe(2);
  });
});

describe("IntakeService status of many clusters (2026-11-26: every refresh timed out)", () => {
  // An install asks about up to 100 clusters at once and waits 10 s. One
  // after another, the issue syncs took up to 53 s in production.
  const CLUSTERS = 100;

  /** `CLUSTERS` clusters with an issue each, the first created the stalest. */
  async function manyClusters(s: IntakeService): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < CLUSTERS; i++) {
      clock = new Date(clock.getTime() + 1_000);
      const info = await s.ingest(
        INSTALL_A,
        report({
          fingerprint: i.toString(16).padStart(2, "0").padEnd(64, "0"),
          title: `Defect ${i}`,
        }),
      );
      ids.push(info.clusterId);
    }
    // Every issue is due for a re-read, and every one was closed as fixed.
    clock = new Date(clock.getTime() + 10 * 60_000);
    for (const n of tracker.issues.keys()) tracker.close(n, "completed", clock.toISOString());
    return ids;
  }

  /**
   * Each issue read takes one simulated second, and reads in flight together
   * end together, as parallel requests to GitHub do. Counts the reads.
   */
  function slowGitHub() {
    const reads = { inFlight: 0, most: 0, total: 0 };
    tracker.beforeGetIssue = async () => {
      const start = clock.getTime();
      reads.inFlight++;
      reads.total++;
      reads.most = Math.max(reads.most, reads.inFlight);
      await Bun.sleep(1);
      clock = new Date(Math.max(clock.getTime(), start + 1_000));
      reads.inFlight--;
    };
    return reads;
  }

  it("syncs in parallel, the stalest first, and answers every cluster within the install's wait", async () => {
    const s = service();
    const ids = await manyClusters(s);
    const reads = slowGitHub();
    const started = clock.getTime();

    const answer = await s.status(ids);

    expect(clock.getTime() - started).toBeLessThan(10_000);
    expect(reads.most).toBeGreaterThan(1);
    expect(reads.most).toBeLessThanOrEqual(8);
    expect(answer.map((c) => c.clusterId)).toEqual(ids);
    const fixed = answer.filter((c) => c.status === "fixed").map((c) => c.clusterId);
    expect(fixed.length).toBe(reads.total);
    // The deadline left some for the next request, and those are the newest.
    expect(fixed.length).toBeLessThan(CLUSTERS);
    expect(fixed).toEqual(ids.slice(0, fixed.length));
    expect(answer.slice(fixed.length).every((c) => c.status === "open")).toBe(true);

    // The next request starts with the clusters this one had no time for.
    const next = await s.status(ids);
    const fixedNext = next.filter((c) => c.status === "fixed").map((c) => c.clusterId);
    expect(fixedNext).toEqual(ids.slice(0, fixedNext.length));
    expect(fixedNext.length).toBeGreaterThan(fixed.length);
  });

  it("answers with the state on record for an issue it cannot read", async () => {
    const s = service();
    const ids = await manyClusters(s);
    const unreadable = (await store.getCluster(ids[3]!))!.value.issueNumber;
    tracker.beforeGetIssue = async (n) => {
      if (n === unreadable) throw new Error("GitHub: 404 Not Found");
    };

    const answer = await s.status(ids);

    expect(answer.map((c) => c.clusterId)).toEqual(ids);
    expect(answer[3]?.status).toBe("open");
    expect(answer.filter((c) => c.status === "fixed").length).toBe(CLUSTERS - 1);
  });
});
