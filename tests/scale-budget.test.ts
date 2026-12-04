import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ACK_READ_MS, idleVerdict, median, PR_READ_MS, SEND_ROUNDS, SEND_SETTLE_MS, settleBoundMs, settleState } from "../scripts/scale-budget.mjs";
import { NO_PROGRESS_CAP, SETTLE_MS } from "../shared/send-decision";
import { POLL_IDLE_MS } from "../shared/poll";

/**
 * scale-budgets-judge-the-typical-cost (2026-11-13): #152 failed CI on "Worker idle RSS peaked at 279 MB, over 240 MB"
 * while four local A/B runs of main and the branch sat at 212–234 idle; main alone swung 17 MB between runs. The idle
 * budget reads the window's median; the peak is reported; only the lifetime cap (VmHWM) is judged on one sample.
 */
const BUDGET = 240;
// 90 s at one sample per 500 ms, like the check's idle window.
const flat = (mb: number, n = 181) => Array.from({ length: n }, () => mb);

test("scale budget: one GC sawtooth spike over the idle budget passes on a median under it", () => {
  const series = flat(216); series[40] = 279; series[41] = 262;
  const v = idleVerdict(series, BUDGET);
  assert.equal(v.peakMb, 279);
  assert.equal(v.medianMb, 216);
  assert.equal(v.over, false);
});

test("scale budget: sustained growth over the idle budget fails", () => {
  // Climbs from 200 to 290 MB across the window: most of it sits over 240.
  const series = Array.from({ length: 181 }, (_, i) => 200 + i / 2);
  const v = idleVerdict(series, BUDGET);
  assert.ok(v.medianMb > BUDGET, `median ${v.medianMb}`);
  assert.equal(v.over, true);
  assert.equal(idleVerdict(flat(246), BUDGET).over, true);
});

test("scale budget: no budget judges nothing; the median of an even count is the middle pair's mean", () => {
  assert.equal(idleVerdict(flat(400), 0).over, false);
  assert.equal(median([1, 4, 2, 3]), 2.5);
  assert.equal(median([]), 0);
});

/** Polls 5 s apart from `fromS` to `toS` (seconds after the worker loaded the seed), open until `quietFromS`. */
const polls = (fromS: number, toS: number, quietFromS = Infinity) =>
  Array.from({ length: Math.floor((toS - fromS) / 5) + 1 }, (_, i) => fromS + i * 5).map(s => ({ atMs: s * 1000, open: s >= quietFromS ? 0 : 2 }));

test("scale settle: the bound is the seed's send schedule plus a margin, from the worker's own constants", () => {
  // The script can't import TypeScript, so it keeps copies; they must match the worker's.
  assert.equal(SEND_SETTLE_MS, SETTLE_MS);
  assert.equal(PR_READ_MS, POLL_IDLE_MS);
  assert.equal(SEND_ROUNDS, NO_PROGRESS_CAP);
  assert.equal(ACK_READ_MS, 2 * POLL_IDLE_MS);
  // 2 rounds × (read 120 s + settle 60 s) + a last read 120 s + margin 60 s.
  assert.equal(settleBoundMs(), 540_000);
});

test("scale settle: a run that settles at 301 s, inside its schedule, passes; one that never settles fails", () => {
  // 2026-11-13's runs: second sends at 141–218 s, the last acknowledged condition read at ~294 s, quiet polls at 296
  // and 301 s. The old literal 300 s bound failed the run whose second quiet poll landed at 301 s.
  const run = polls(56, 400, 296);
  const v = settleState(run, settleBoundMs());
  assert.equal(v.settled, true);
  assert.equal(v.atMs, 301_000);
  assert.equal(settleState(run, 300_000).settled, false, "the old 300 s bound fails this run");
  // A send loop that never settles still fails, at the bound rather than never.
  const never = settleState(polls(55, 700), settleBoundMs());
  assert.deepEqual(never, { settled: false, expired: true });
  // One quiet poll between busy ones isn't settled.
  assert.equal(settleState([{ atMs: 60_000, open: 0 }, { atMs: 65_000, open: 1 }, { atMs: 70_000, open: 0 }], settleBoundMs()).settled, false);
});

test("the busy window is judged on growth: last fifth's median over the first fifth's, one spike decides nothing", async () => {
  const { busyVerdict, BUSY_GROWTH_BUDGET_MB } = await import("../scripts/scale-budget.mjs");
  const flat = Array.from({ length: 360 }, (_, i) => 220 + (i % 7) + (i === 200 ? 80 : 0));
  assert.equal(busyVerdict(flat, BUSY_GROWTH_BUDGET_MB).over, false, "a sawtooth with a spike isn't growth");
  // 2026-11-13, beta.4 on a live-sized load: 259 → 311 MB over the window.
  const climbing = Array.from({ length: 360 }, (_, i) => 259 + Math.round(i * 52 / 360));
  const v = busyVerdict(climbing, BUSY_GROWTH_BUDGET_MB);
  assert.ok(v.over && v.growthMb > BUSY_GROWTH_BUDGET_MB, `a steady climb fails (grew ${v.growthMb} MB)`);
});

test("memory-returns-after-a-burst: the last gap's floor is judged against the run's own settled baseline", async () => {
  const { burstBaselineMb, burstReturnVerdict, BURST_RETURN_BUDGET_MB, BURST_RETURN_GROWTH_MB } = await import("../scripts/scale-budget.mjs");
  // Harness 2026-11-16, live-sized, 3-minute bursts: 2.1.0-beta.2's gaps 320-369 MB over a ~190 MB settled floor.
  const kept = [Array.from({ length: 36 }, (_, i) => 325 + (i % 5)), Array.from({ length: 36 }, (_, i) => 329 + (i % 4))];
  const returned = [Array.from({ length: 36 }, (_, i) => (i < 12 ? 316 : 197) + (i % 3)), Array.from({ length: 36 }, (_, i) => (i < 12 ? 318 : 199) + (i % 3))];
  const v = burstReturnVerdict(kept, { baselineMb: 190 });
  assert.ok(v.over && v.returnMb! > BURST_RETURN_GROWTH_MB, `memory held after the bursts fails (${v.floorMb} MB over a 190 MB baseline)`);
  assert.equal(burstReturnVerdict(returned, { baselineMb: 190 }).over, false, "a gap that settles a minute in passes on its floor");
  assert.equal(burstReturnVerdict([], { baselineMb: 190 }).over, false, "no cycles, no verdict");
  // A constant level the worker holds from its start (--retain-mb) moves the baseline and the gap alike: not a leak.
  assert.equal(burstReturnVerdict(returned.map(g => g.map(x => x + 40)), { baselineMb: 230 }).over, false);
  // A leak (--leak-mb-per-min 8, ~12 minutes from the baseline's settle to the last gap's floor) fails.
  assert.equal(burstReturnVerdict(returned.map(g => g.map(x => x + 96)), { baselineMb: 190 }).over, true);
  // No settle before the bursts: the floor against the old absolute level.
  assert.equal(burstReturnVerdict(kept).over, true); assert.equal(burstReturnVerdict(returned).over, false);
  assert.equal(burstReturnVerdict(returned, BURST_RETURN_BUDGET_MB).over, false, "the old numeric argument still reads as the absolute budget");
  assert.equal(burstBaselineMb([{ s: -321, after: 188 }, { s: -40, after: 192 }, { s: 174, after: 203 }]), 192, "the last settle before the first burst");
  assert.equal(burstBaselineMb([{ s: 174, after: 203 }]), null);
});

// burst-return-is-judged-against-the-run. 2026-11-27: the absolute 260 MB gate failed #360, a client-only PR, at 270 MB
// while the same server code read 219-271 across CI runs. Every scale-live run of 2026-11-23 to 27 (74, every runner
// CPU; tests/fixtures/ci-burst-return.txt: the pre-burst settled baseline, then the last gap's 5 s samples) passes the
// gate, with room, and the same runs shifted by the 2.1.0-beta.2 bug's retention fail.
test("burst-return-is-judged-against-the-run: every recorded CI run passes, and the same runs fail with memory kept", async () => {
  const { burstReturnVerdict, BURST_RETURN_GROWTH_MB } = await import("../scripts/scale-budget.mjs");
  const runs = (await readFile("tests/fixtures/ci-burst-return.txt", "utf8")).split("\n").filter(Boolean).map(l => { const [base, gap] = l.split(" "); return { baselineMb: Number(base), gap: gap!.split(",").map(Number) }; });
  assert.ok(runs.length >= 70, `${runs.length} recorded runs`);
  const verdicts = runs.map(r => burstReturnVerdict([r.gap], { baselineMb: r.baselineMb }));
  const worst = Math.max(...verdicts.map(v => v.returnMb!));
  assert.deepEqual(verdicts.filter(v => v.over).map(v => `${v.floorMb}/${v.baselineMb}`), [], "no recorded run fails");
  assert.ok(BURST_RETURN_GROWTH_MB - worst >= 15, `the worst run (+${worst} MB) is at least 15 MB inside the budget`);
  // The bug's retention (gaps held 130+ MB over the settled floor) fails every one of them.
  assert.ok(runs.every(r => burstReturnVerdict([r.gap.map(x => Math.max(x, r.baselineMb + 130))], { baselineMb: r.baselineMb }).over));
});

/**
 * scale-gate-never-reports-only (2026-11-13): the live-sized busy window (`test:scale:live`) reports its budgets until
 * their derived values land, so the memory fix could merge. The gate in `verify` keeps failing on every budget, and
 * the report-only run still runs in PR CI, so its numbers stay visible.
 */
test("scale gate: test:scale fails on its budgets; test:scale:live reports them and runs in PR CI", async () => {
  const { readFile } = await import("node:fs/promises");
  const pkg = JSON.parse(await readFile("package.json", "utf8")) as { scripts: Record<string, string> };
  const gate = pkg.scripts["test:scale"]!, live = pkg.scripts["test:scale:live"]!;
  assert.ok(pkg.scripts.verify!.includes("npm run test:scale &&"), "verify runs the gate");
  assert.ok(!gate.includes("--budgets-report-only"), "the gate fails on its budgets");
  for (const flag of ["--cpu-budget 3", "--request-budget 2"]) {
    assert.ok(gate.includes(flag), `test:scale keeps ${flag}`);
    assert.ok(live.includes(flag), `test:scale:live reports ${flag}`);
  }
  assert.ok(gate.includes("--rss-budget realistic"), "test:scale's peak budget is the derived REALISTIC_PEAK_BUDGET_MB, not a typed-in number");
  assert.ok(live.includes("--rss-budget 300"), "test:scale:live reports its peak against 300 MB");
  assert.ok(gate.includes("--idle-rss-budget realistic"), "test:scale's idle budget is the derived REALISTIC_IDLE_BUDGET_MB, not a typed-in number");
  assert.ok(live.includes("--live-sized") && live.includes("--busy 180"), "test:scale:live is the live-sized busy window");
  // Its own job (scale-live), so the ~20-minute run goes alongside verify instead of after it.
  const job = (await readFile(".github/workflows/ci.yml", "utf8")).split(/^  scale-live:$/m)[1] ?? "";
  assert.match(job, /^\s+- run: npm run test:scale:live$/m, "ci.yml runs test:scale:live in the scale-live job");
});

/**
 * realistic-idle-budget-matches-ci (2026-11-13): test:scale's idle budget is CI's median plus IDLE_SPREAD_SDS standard
 * deviations of CI's own readings. #174 read 243 over the old 240 on a PR that changed no product code: the budget sat
 * inside the runner's noise. The constants must match the readings they came from (tests/fixtures/ci-idle-rss.txt, in
 * the order CI read them).
 */
test("scale budget: the realistic idle budget is computed from its named terms, which match CI's readings", async () => {
  const { readFile } = await import("node:fs/promises");
  const b = await import("../scripts/scale-budget.mjs");
  assert.equal(b.REALISTIC_IDLE_BUDGET_MB, b.CI_IDLE_P50_MB + b.IDLE_SPREAD_SDS * b.CI_IDLE_SD_MB, "the total is the sum of its terms");
  assert.match(await readFile("scripts/scale-budget.mjs", "utf8"), /REALISTIC_IDLE_BUDGET_MB = CI_IDLE_P50_MB \+ IDLE_SPREAD_SDS \* CI_IDLE_SD_MB;/, "computed, not typed in");
  assert.equal(b.idleBudgetMb("realistic"), b.REALISTIC_IDLE_BUDGET_MB);
  const xs = (await readFile("tests/fixtures/ci-idle-rss.txt", "utf8")).split("\n").filter(Boolean).map(Number);
  assert.ok(xs.length >= b.MIN_READINGS && xs.every(Number.isFinite), `at least ${b.MIN_READINGS} CI readings, numbers only`);
  const mean = xs.reduce((n, x) => n + x, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((n, x) => n + (x - mean) ** 2, 0) / xs.length);
  assert.ok(Math.abs(median(xs) - b.CI_IDLE_P50_MB) <= 1, `CI_IDLE_P50_MB ${b.CI_IDLE_P50_MB} vs the readings' median ${median(xs)}`);
  assert.ok(Math.abs(sd - b.CI_IDLE_SD_MB) <= 1, `CI_IDLE_SD_MB ${b.CI_IDLE_SD_MB} vs the readings' ${sd.toFixed(2)}`);
  const rate = (step: number) => b.stepFailRate(xs, step, 1, b.REALISTIC_IDLE_BUDGET_MB);
  assert.equal(rate(0), 0, "every reading it came from passes");
  // scale-retain.cjs's 20 MB (half V8 heap, half native) is the synthetic regression the gate must catch.
  assert.ok(rate(20) >= 0.75, `a +20 MB step fails most runs: ${rate(20).toFixed(2)}`);
  assert.ok(rate(25) >= 0.9, `a +25 MB step fails (nearly) every run: ${rate(25).toFixed(2)}`);
});

/**
 * idle-budget-follows-main (2026-12-02): the idle budget was derived once (2026-11-25, median 217), then main's level
 * stepped to 222 (2026-11-28, the scale seed's Progress runs) and 230 (2026-11-30, agent cards), each step under the
 * noise of one PR's run, so each passed. Main then sat one standard deviation under the budget and PRs that changed no
 * runtime code failed it by chance (#424 237, #435 238, #462 236). A budget whose median no longer describes main is
 * stale: idleDriftVerdict judges main's latest DRIFT_WINDOW readings (CI's scale-drift job, on every push to main),
 * so a step fails loudly on main the day it lands, where its commits are, and is fixed or re-derived there.
 */
test("scale budget: the idle budget's median must describe main's latest readings", async () => {
  const { readFile } = await import("node:fs/promises");
  const b = await import("../scripts/scale-budget.mjs");
  const now = (await readFile("tests/fixtures/ci-idle-rss.txt", "utf8")).split("\n").filter(Boolean).map(Number);
  // 2026-11-25's fixture: main's 36 readings behind the 217 budget.
  const before = [213, 220, 223, 219, 215, 221, 216, 215, 211, 220, 214, 217, 212, 225, 218, 211, 217, 216, 215, 217, 211, 214, 221, 221, 219, 211, 215, 219, 221, 216, 223, 217, 217, 214, 217, 199];
  const stale = b.idleDriftVerdict(now, { p50Mb: 217 });
  assert.equal(stale.over, true, `main at ${stale.medianMb} against a 217 budget is drift: ${JSON.stringify(stale)}`);
  assert.equal(stale.shiftMb, stale.medianMb - 217);
  assert.equal(b.idleDriftVerdict(before, { p50Mb: 217 }).over, false, "the readings a budget came from never drift from it");
  // Noise never trips it: every run of DRIFT_WINDOW consecutive readings of the fixture, against today's constants.
  for (let i = 0; i + b.DRIFT_WINDOW <= now.length; i++) {
    const v = b.idleDriftVerdict(now.slice(0, i + b.DRIFT_WINDOW));
    assert.equal(v.over, false, `readings ${i}..${i + b.DRIFT_WINDOW}: ${JSON.stringify(v)}`);
  }
  // A step as big as the one that went unnoticed (+7 MB) trips it once it fills the window; a drop does too (a loose budget hides regressions).
  assert.equal(b.idleDriftVerdict([...now, ...now.slice(-b.DRIFT_WINDOW).map(x => x + 7)]).over, true, "+7 MB");
  assert.equal(b.idleDriftVerdict([...now, ...now.slice(-b.DRIFT_WINDOW).map(x => x - 7)]).over, true, "-7 MB");
  assert.equal(b.idleDriftVerdict(now.slice(0, b.DRIFT_WINDOW - 1).map(x => x + 30)).over, false, "fewer than a window's readings judge nothing");
  assert.ok(b.DRIFT_LIMIT_MB < b.REALISTIC_IDLE_BUDGET_MB - b.CI_IDLE_P50_MB, "drift is caught well before main reaches the budget");
});

test("scale budget: CI's scale-diag lines read back as readings, in log order", async () => {
  const b = await import("../scripts/scale-budget.mjs");
  const diag = (idle: number, peak: number) => `2026-12-01T18:51:32.4098836Z scale-diag ${JSON.stringify({ peakMb: 471, coldPeaksMb: [peak], judgedPeakMb: peak, idleMedianMb: idle, runner: { model: "AMD EPYC 7763 64-Core Processor", arenas: 2 } })}`;
  const log = ["2026-12-01T18:44:00.0266148Z ✔ scale budget: something", diag(228, 317), "2026-12-01T18:51:33Z     idleMedianRssMb: 228,", "scale-diag {not json", diag(231, 320)].join("\n");
  assert.deepEqual(b.scaleDiagReadings(log), [{ idleMb: 228, peakMb: 317, cpu: "AMD EPYC 7763 64-Core Processor" }, { idleMb: 231, peakMb: 320, cpu: "AMD EPYC 7763 64-Core Processor" }]);
  assert.deepEqual(b.scaleDiagReadings(""), []);
});

/** CI's scale-drift job runs the drift check on every push to main, after verify, with read access to Actions logs only. */
test("ci.yml checks main's idle drift after every push to main", async () => {
  const { readFile } = await import("node:fs/promises");
  const job = (await readFile(".github/workflows/ci.yml", "utf8")).split(/^  scale-drift:$/m)[1]?.split(/^  \S/m)[0] ?? "";
  assert.match(job, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(job, /needs: verify/);
  assert.match(job, /actions: read/);
  assert.match(job, /- run: node scripts\/scale-readings\.mjs --drift$/m);
});

test("scale budget: the realistic peak budget is computed from its named terms, which match CI's readings", async () => {
  const { readFile } = await import("node:fs/promises");
  const b = await import("../scripts/scale-budget.mjs");
  assert.equal(b.REALISTIC_PEAK_BUDGET_MB, b.CI_PEAK_P50_MB + b.SPREAD_SDS * b.CI_PEAK_MEDIAN_SD_MB, "the total is the sum of its terms");
  assert.match(await readFile("scripts/scale-budget.mjs", "utf8"), /REALISTIC_PEAK_BUDGET_MB = CI_PEAK_P50_MB \+ SPREAD_SDS \* CI_PEAK_MEDIAN_SD_MB;/, "computed, not typed in");
  assert.equal(b.peakBudgetMb("realistic"), b.REALISTIC_PEAK_BUDGET_MB);
  assert.equal(b.peakBudgetMb("300"), 300); assert.equal(b.peakBudgetMb(undefined), 0);
  assert.throws(() => b.peakBudgetMb("roomy"), /Unknown peak budget/);
  const xs = (await readFile("tests/fixtures/ci-peak-rss.txt", "utf8")).split("\n").filter(Boolean).map(Number).sort((x, y) => x - y);
  assert.ok(xs.length >= b.MIN_READINGS && xs.every(Number.isFinite), `at least ${b.MIN_READINGS} CI readings, numbers only`);
  const mean = xs.reduce((n, x) => n + x, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((n, x) => n + (x - mean) ** 2, 0) / xs.length);
  assert.ok(Math.abs(median(xs) - b.CI_PEAK_P50_MB) <= 1, `CI_PEAK_P50_MB ${b.CI_PEAK_P50_MB} vs the readings' median ${median(xs)}`);
  assert.ok(Math.abs(sd - b.CI_PEAK_SD_MB) <= 1, `CI_PEAK_SD_MB ${b.CI_PEAK_SD_MB} vs the readings' ${sd.toFixed(2)}`);
  assert.ok(xs.every(x => x <= b.ONE_START_PEAK_MB), "every reading it came from is within one start's limit");
  assert.ok(Math.abs(b.medianSpreadMb(xs, 1) - sd) < 0.01, "one start's spread is the readings' own");
  assert.ok(Math.abs(b.medianSpreadMb(xs, b.PEAK_COLD_STARTS) - b.CI_PEAK_MEDIAN_SD_MB) <= 0.3, `CI_PEAK_MEDIAN_SD_MB ${b.CI_PEAK_MEDIAN_SD_MB} vs the fixture's ${b.medianSpreadMb(xs, b.PEAK_COLD_STARTS).toFixed(2)}`);
  const rate = (step: number) => b.stepFailRate(xs, step, b.PEAK_COLD_STARTS, b.REALISTIC_PEAK_BUDGET_MB);
  const once = (step: number) => b.stepFailRate(xs, step, 1, b.CI_PEAK_P50_MB + b.SPREAD_SDS * b.CI_PEAK_SD_MB);
  assert.ok(rate(0) < 0.001, `the readings themselves (nearly) never fail: ${rate(0)}`);
  assert.ok(rate(18) > 0.95 && rate(20) > 0.99, `a +18-20 MB step fails (nearly) every run: ${rate(18).toFixed(2)}, ${rate(20).toFixed(2)}`);
  for (const step of [12, 15, 18]) assert.ok(rate(step) > 2 * once(step), `+${step} MB fails more than twice as often as one start did`);
});

/**
 * peak-is-judged-on-several-cold-starts (2026-11-30): CI's peak gate judged one start's VmHWM, and one start is allocator
 * luck (one run's five starts read 314-324 MB). It never failed at a steady level, but caught a real +13 MB step in 7 of
 * 58 runs, so a regression looked like a flake and passed on rerun. The median of five starts: one bad start decides
 * nothing, a step moves every start.
 */
test("scale budget: the peak is the median of several cold starts, so one start decides nothing and a step fails", async () => {
  const b = await import("../scripts/scale-budget.mjs");
  const budget = b.REALISTIC_PEAK_BUDGET_MB;
  assert.ok(b.PEAK_COLD_STARTS >= 5 && b.PEAK_COLD_STARTS % 2 === 1, "an odd count, at least five");
  const steady = [320, 317, 316, 316, 315]; // #445's own five starts, 2026-11-30
  assert.equal(b.peakVerdict(steady, budget).over, false);
  assert.equal(b.peakVerdict([320, 317, 345, 316, 315], budget).over, false, "one outlier start passes (one start alone read 345 > 338.1)");
  assert.equal(b.peakVerdict([320, 340, 345, 316, 315], budget).over, false, "two outliers still pass");
  const step = steady.map(x => x + 15);
  assert.equal(b.peakVerdict(step, budget).over, true, "a +15 MB step moves every start and fails");
  assert.deepEqual(b.peakVerdict(step, budget).peaksMb, step, "every start is reported");
  assert.equal(b.peakVerdict(step, 0).over, false, "budget 0 reports only");
  // The script judges coldPeaks, never the lifetime VmHWM alone.
  const src = await (await import("node:fs/promises")).readFile("scripts/scale-check.mjs", "utf8");
  assert.match(src, /worker\?\.coldPeaks\.over/);
  assert.doesNotMatch(src, /lifetimePeakRssMb > budget\.rssMb/);
});

/** seed-dates-are-ages (2026-11-30): fixed dates in the seed aged a day per day, so the measured cold start moved with the calendar. */
test("scale seed: every date is an age from the run, none is a fixed day", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const f of ["scripts/scale-check.mjs", "scripts/scale-github.mjs", "scripts/scale-seed.ts", "scripts/scale-progress.mjs"]) {
    const code = (await readFile(f, "utf8")).split("\n").filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    assert.doesNotMatch(code, /["'`]20\d\d-\d\d-\d\d/, `${f} seeds a fixed date`);
  }
});

test("the idle window starts drained: no awake agent running and no timeline read for a tick plus a margin", async () => {
  const { DRAIN_BOUND_MS, DRAIN_QUIET_MS, drainState, ENGINE_TICK_MS } = await import("../scripts/scale-budget.mjs");
  const { TICK_MS } = await import("../shared/poll");
  assert.equal(ENGINE_TICK_MS, TICK_MS, "the script's copy of the engine tick");
  assert.ok(DRAIN_QUIET_MS > TICK_MS, "a whole tick's rescan fits in the quiet span");
  const at = (s: number, running: number, reads: number) => ({ atMs: s * 1000, running, reads });
  // 2026-11-14: turns still running and their reads landing in the idle window scattered CI's idle rate 5.3–8.7/min.
  assert.deepEqual(drainState([at(2, 2, 10), at(4, 1, 12), at(6, 0, 13)]), { settled: false, expired: false }, "reads just moved");
  const quiet = [at(2, 0, 13), at(10, 0, 13), at(20, 0, 14), at(30, 0, 14), at(40, 0, 14)];
  assert.deepEqual(drainState(quiet), { settled: true, expired: false, atMs: 40_000 }, "quiet from the last read at 20 s");
  assert.equal(drainState([at(2, 1, 1), at(30, 1, 1)]).settled, false, "a running agent is never drained, however quiet");
  assert.deepEqual(drainState([at(2, 1, 1), at(DRAIN_BOUND_MS / 1000 + 2, 1, 1)]), { settled: false, expired: true, atMs: DRAIN_BOUND_MS + 2_000 }, "bounded");
  // The busy window's dirty directory re-read (6 requests, 4 a minute in a 90 s window) lands before the idle window.
  const relist = (s: number, relisted: boolean) => ({ ...at(s, 0, 13), relisted });
  assert.equal(drainState([relist(2, false), relist(30, false), relist(50, false)]).settled, false, "quiet, but the due re-read hasn't happened");
  assert.deepEqual(drainState([relist(2, false), relist(30, false), relist(62, true)]), { settled: true, expired: false, atMs: 62_000 });
});

test("plain test:scale drains after its send phase too: nothing running, no timeline read and no directory re-read for a re-read's whole wait", async () => {
  const { DIRTY_REFRESH_MS: script, DRAIN_BOUND_MS, DRAIN_QUIET_MS, ENGINE_TICK_MS, SEND_DRAIN_QUIET_MS, drainPlan, drainState } = await import("../scripts/scale-budget.mjs");
  const { DIRTY_REFRESH_MS } = await import("../server/directory");
  assert.equal(script, DIRTY_REFRESH_MS, "the script's copy of the directory's dirty re-read wait");
  // 2026-11-16 (#211, local): a 7th send late in the send phase; its turn, turn-end reads and the directory re-read after
  // them landed in the idle window: 5.3 requests a minute against 2. Only --busy drained before the idle window.
  assert.deepEqual(drainPlan({ busyMs: 180_000 }), { quietMs: DRAIN_QUIET_MS, awaitRelist: true }, "the busy window keeps its drain");
  assert.deepEqual(drainPlan({ busyMs: 0 }), { quietMs: SEND_DRAIN_QUIET_MS, awaitRelist: false }, "the send phase drains too");
  // Without the busy window's known re-read, quiet must outlast one: a dirty directory re-reads within DIRTY_REFRESH_MS
  // of its last read, on the next tick.
  assert.ok(SEND_DRAIN_QUIET_MS >= DIRTY_REFRESH_MS + ENGINE_TICK_MS, "quiet outlasts a due re-read");
  assert.ok(SEND_DRAIN_QUIET_MS < DRAIN_BOUND_MS, "and fits inside the bound");
  const q = SEND_DRAIN_QUIET_MS / 1000;
  const at = (s: number, running: number, reads: number, lists: number) => ({ atMs: s * 1000, running, reads, lists });
  assert.deepEqual(drainState([at(2, 0, 5, 3), at(q + 2, 0, 5, 3)], drainPlan({ busyMs: 0 })), { settled: true, expired: false, atMs: (q + 2) * 1000 }, "quiet from the start");
  assert.equal(drainState([at(2, 0, 5, 3), at(60, 0, 5, 4), at(q + 2, 0, 5, 4)], drainPlan({ busyMs: 0 })).settled, false, "a directory re-read is activity: quiet restarts from it");
  assert.equal(drainState([at(2, 0, 5, 3), at(60, 0, 5, 4), at(q + 60, 0, 5, 4)], drainPlan({ busyMs: 0 })).settled, true);
  const src = await (await import("node:fs/promises")).readFile("scripts/scale-check.mjs", "utf8");
  assert.ok(!/if \(BUSY_MS > 0\) \{\s*const from = Date\.now\(\); const polls/.test(src), "scale-check drains whether or not it ran a busy window");
  assert.match(src, /drainPlan\(\{ busyMs: BUSY_MS \}\)/, "with the plan for the phase it ran");
});

/**
 * scale-runner-facts (2026-11-23): the peak gate failed on runner noise (#284, #285, #286, #287, then the 2.4.0-beta.3
 * publish twice at 345 and 330 MB) while local runs of the same trees read ~300. The difference was glibc's malloc
 * arenas: CI ran the daemon without the live host's MALLOC_* lines, local runs inherited them from Paseo's env. On ten
 * CI runners, back to back on each, plain read 312-335 MB (9-12 arenas), the live env 299-312 (1-6 arenas).
 * test:scale now always runs the daemon with the live env, and its budgets come from readings taken with it.
 */
test("scale-runner-facts: test:scale runs the daemon with the live host's allocator env, whatever the caller's shell has", async () => {
  const { readFile } = await import("node:fs/promises");
  const b = await import("../scripts/scale-budget.mjs") as Record<string, unknown>;
  assert.deepEqual(b.LIVE_MALLOC_ENV, { MALLOC_ARENA_MAX: "2", MALLOC_MMAP_THRESHOLD_: "131072", MALLOC_TRIM_THRESHOLD_: "131072" }, "the three lines in Paseo's env file on the live host");
  const src = await readFile("scripts/scale-check.mjs", "utf8");
  assert.match(src, /const env = harnessEnv\(root, \{[^\n]*set: \{ \.\.\.LIVE_MALLOC_ENV,/, "the daemon's env sets them (set wins over the inherited shell)");
  const { resolve } = await import("node:path");
  const { harnessEnv } = await import(resolve("scripts/harness-env.mjs"));
  const env = harnessEnv("/tmp/scale-env-check", { set: { ...(b.LIVE_MALLOC_ENV as object) }, base: { PATH: "/usr/bin", MALLOC_ARENA_MAX: "8" } });
  assert.equal(env.MALLOC_ARENA_MAX, "2", "a shell's own value doesn't leak into the measured worker");
  // The run says what it ran on: the runner, the worker's arenas and the peak's anonymous/file split.
  assert.match(src, /console\.log\(`scale-diag \$\{JSON\.stringify\(/);
  assert.match(src, /arenas/);
  assert.match(src, /peakSplit/);
});

test("scale-runner-facts: --retain-mb holds a synthetic regression in the plugin process only, half heap and half native", async () => {
  const { execFileSync } = await import("node:child_process");
  const run = (argv: string) => JSON.parse(execFileSync(process.execPath, ["--require", "./scripts/scale-retain.cjs", "-e",
    "console.log(JSON.stringify({ held: (globalThis.__scaleRetained || []).length, heapMb: process.memoryUsage().heapUsed / 1048576 }))", argv],
    { env: { ...process.env, SCALE_RETAIN_MB: "20", NODE_OPTIONS: "" }, encoding: "utf8" }));
  const plugin = run("plugin-process"); const other = run("daemon");
  assert.equal(plugin.held, 20, "20 one-MB blocks"); assert.ok(plugin.heapMb >= 10, `half on V8's heap: ${plugin.heapMb}`);
  assert.equal(other.held, 0, "the daemon and agents hold nothing extra");
});

test("pagedReplyVerdict: a panel read over its page budget is named; under it passes", async () => {
  const { pagedReplyVerdict, PAGED_REPLY_BUDGET_BYTES } = await import("../scripts/scale-budget.mjs");
  const ok = pagedReplyVerdict([{ method: "follow.get", label: "big", bytes: 1000 }, { method: "follow.activity", label: "p1", bytes: 20_000 }]);
  assert.deepEqual(ok.over, []);
  const bad = pagedReplyVerdict([{ method: "follow.get", label: "big", bytes: PAGED_REPLY_BUDGET_BYTES["follow.get"] + 1 }]);
  assert.equal(bad.over.length, 1);
  assert.match(bad.over[0], /follow\.get big/);
});

test("the scale check holds workspace_status to the agent tools' own TOOL_BUDGET", async () => {
  const { PAGED_REPLY_BUDGET_BYTES } = await import("../scripts/scale-budget.mjs");
  const { TOOL_BUDGET } = await import("../shared/paged");
  assert.equal(PAGED_REPLY_BUDGET_BYTES["follow.agent-status"], TOOL_BUDGET);
});

test("read-stamps-never-count: the idle feed budget passes a stamps push a minute and fails whole-workspace churn", async () => {
  const { feedIdleVerdict, FEED_IDLE_BUDGET_KB } = await import("../scripts/scale-budget.mjs");
  // After the fix, live-sized seed: one stamps-only push (~40 KB) a minute.
  const quiet = feedIdleVerdict([{ bytes: 40_000, full: false }, { bytes: 40_000, full: false }], 90_000);
  assert.equal(quiet.over, false, `${quiet.kbPerMin} KB a minute`);
  // 2026-11-27 before it: 342 KB every ~15 s plus 2 MB about once a minute.
  const churn = feedIdleVerdict([...Array.from({ length: 6 }, () => ({ bytes: 342_000, full: false })), { bytes: 2_000_000, full: false }], 90_000);
  assert.equal(churn.over, true); assert.ok(churn.kbPerMin > 10 * FEED_IDLE_BUDGET_KB);
  assert.equal(feedIdleVerdict([{ bytes: 2_000_000, full: true }], 90_000).over, false, "a full answer (a resubscribe) isn't idle churn");
});

test("read-stamps-never-count: on a host without plugin subscriptions the list poll's first full answer counts as answered, its stamps apart", async () => {
  const { feedIdleVerdict, listPollEvent } = await import("../scripts/scale-budget.mjs");
  const entry = { id: "w1", title: "One", prs: [] };
  const stamps = { w1: { "example/app#1": ["2026-11-27T12:00:00.000Z"] } };
  // 2026-11-27 CI (Paseo 0.15.2): the window's first poll is the full list, then diffs carrying stamps alone.
  const polls = [{ revision: 1, full: true, workspaces: [entry], removed: [], reads: stamps }, ...Array.from({ length: 5 }, (_, i) => ({ revision: 1, full: false, workspaces: [], removed: [], reads: i ? {} : stamps }))].map(listPollEvent);
  assert.deepEqual(polls[0]!.full, true); assert.ok(polls[1]!.readsBytes > 2, "stamps are reported apart");
  const quiet = feedIdleVerdict(polls, 90_000);
  assert.equal(quiet.fullPushes, 1, "the first full answer is an answer"); assert.equal(quiet.pushes, 5); assert.equal(quiet.over, false);
  assert.ok(quiet.kbPerMin < 1, `stamps never count as resent entries (${quiet.kbPerMin} KB a minute)`);
  // A poll that resends the 153-PR workspace every 15 s is churn.
  const big = { ...entry, prs: Array.from({ length: 153 }, (_, i) => ({ key: `example/app#${i}`, snapshot: { title: "x".repeat(1000) } })) };
  const churn = feedIdleVerdict([polls[0]!, ...Array.from({ length: 6 }, () => listPollEvent({ full: false, workspaces: [big], removed: [] }))], 90_000);
  assert.equal(churn.over, true);
  assert.equal(feedIdleVerdict([], 90_000).fullPushes, 0, "no answer at all is still caught");
});

/**
 * readings-count-every-attempt (2026-12-04): the fixture a budget is derived from read only each run's latest attempt,
 * so a re-run that passed hid the attempt that failed (#492: 248 failed, its re-run read 236). Every attempt counts,
 * and probe/* branches (deliberate regressions) never do.
 */
test("scale budget: CI readings count every attempt of a run, never probe branches", async () => {
  const b = await import("../scripts/scale-budget.mjs");
  assert.deepEqual(b.runAttempts({ run_attempt: 3 }), [1, 2, 3], "a re-run's earlier attempts are read too");
  assert.deepEqual(b.runAttempts({ run_attempt: 1 }), [1]);
  assert.deepEqual(b.runAttempts({}), [1]);
  assert.equal(b.isProbeBranch("probe/scale-retain-20"), true);
  assert.equal(b.isProbeBranch("main"), false);
  assert.equal(b.isProbeBranch("fix/probe-names"), false);
  const src = await (await import("node:fs/promises")).readFile("scripts/scale-readings.mjs", "utf8");
  assert.match(src, /runAttempts\(run\)/, "scale-readings reads every attempt");
  assert.doesNotMatch(src, /attempts\/\$\{run\.run_attempt\}/, "not only the latest attempt");
});

/** idle-reading-names-its-settles: the scale-diag line says where the worker's settles fell around the idle window. */
test("scale budget: settles around the idle window, in seconds from its start", async () => {
  const b = await import("../scripts/scale-budget.mjs");
  const window = { from: 100_000, to: 190_000 };
  const settles = [{ at: 280_000, beforeMb: 233, afterMb: 193 }, { at: 40_000, beforeMb: 250, afterMb: 205 }, { at: 160_400, beforeMb: 231, afterMb: 192 }];
  assert.deepEqual(b.settlesAround(settles, window), [{ s: -60, dropMb: 45 }, { s: 60, dropMb: 39 }], "after the window is left out; before is negative");
  assert.deepEqual(b.settlesAround(undefined, window), []);
  assert.deepEqual(b.settlesAround(settles, null), []);
});
