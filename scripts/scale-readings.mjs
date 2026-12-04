#!/usr/bin/env node
// CI's test:scale readings (idle-budget-follows-main): each verify job's `scale-diag` line, read back from GitHub
// Actions logs with the gh CLI. Plain node and gh, no npm install, so CI's scale-drift job runs it on a bare checkout.
//
//   node scripts/scale-readings.mjs --drift
//     main's latest DRIFT_WINDOW readings against CI_IDLE_P50_MB (idleDriftVerdict); exits 1 when main drifted.
//   node scripts/scale-readings.mjs --since 2026-11-30T05:38:00Z [--branch main|all] [--limit 200] [--write]
//     every reading since then, with its commit, and the median and standard deviation a budget would take; --write
//     puts the idle medians, in CI's order, in tests/fixtures/ci-idle-rss.txt (then set CI_IDLE_P50_MB/CI_IDLE_SD_MB).
//
// Re-deriving (scripts/scale-budget.mjs): from readings at main's current level only (start --since after the step),
// at least MIN_READINGS of them. Main's own runs count; so do PR runs (--branch all: every branch but probe/*, whose
// runs are deliberate regressions). Every attempt of a run is read (runAttempts): a re-run hides the attempt it replaced.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { CI_IDLE_P50_MB, CI_IDLE_SD_MB, DRIFT_WINDOW, MIN_READINGS, idleDriftVerdict, isProbeBranch, median, runAttempts, scaleDiagReadings } from "./scale-budget.mjs";

const exec = promisify(execFile);
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const DRIFT = process.argv.includes("--drift");
const branch = arg("branch", "main");
const since = arg("since", null);
const limit = Number(arg("limit", DRIFT ? String(DRIFT_WINDOW + 10) : "200"));

const gh = async (...args) => (await exec("gh", args, { maxBuffer: 256 * 1024 * 1024 })).stdout;
const repo = process.env.GITHUB_REPOSITORY || JSON.parse(await gh("repo", "view", "--json", "nameWithOwner")).nameWithOwner;

/** The CI workflow's runs on the branch (or every branch but probes, --branch all), newest first (push runs for main: what main itself read). */
async function runs() {
  const out = []; let page = 1;
  while (out.length < limit) {
    const query = `repos/${repo}/actions/workflows/ci.yml/runs?${branch === "all" ? "" : `branch=${encodeURIComponent(branch)}&`}per_page=100&page=${page}${branch === "main" ? "&event=push" : ""}${since ? `&created=${encodeURIComponent(`>=${since}`)}` : ""}`;
    const got = JSON.parse(await gh("api", query)).workflow_runs ?? [];
    out.push(...got.filter(r => r.status === "completed" && !isProbeBranch(r.head_branch)));
    if (got.length < 100) break; page++;
  }
  return out.slice(0, limit);
}

/** One run's readings: each attempt's verify job's scale-diag lines (none for an attempt whose verify never got that far). */
async function readings(run) {
  const out = [];
  for (const attempt of runAttempts(run)) {
    const jobs = JSON.parse(await gh("api", `repos/${repo}/actions/runs/${run.id}/attempts/${attempt}/jobs`)).jobs ?? [];
    const verify = jobs.find(j => j.name === "verify");
    if (!verify) continue;
    const log = await gh("api", "--allow-escape-sequences", `repos/${repo}/actions/jobs/${verify.id}/logs`).catch(() => "");
    out.push(...scaleDiagReadings(log).map(r => ({ ...r, at: verify.started_at ?? run.created_at, sha: run.head_sha.slice(0, 8), run: run.id, attempt })));
  }
  return out;
}

const all = [];
for (const run of await runs()) all.push(...await readings(run));
all.sort((a, b) => a.at.localeCompare(b.at));
const idle = all.map(r => r.idleMb);

if (DRIFT) {
  const v = idleDriftVerdict(idle);
  const shown = all.slice(-DRIFT_WINDOW);
  for (const r of shown) console.log(`${r.at} ${r.sha} idle ${r.idleMb} MB${r.cpu ? ` (${r.cpu})` : ""}`);
  console.log(`main's last ${v.readings} test:scale idle medians: median ${v.medianMb} MB, CI_IDLE_P50_MB ${v.p50Mb} (${v.shiftMb >= 0 ? "+" : ""}${v.shiftMb}, limit ±${v.limitMb})`);
  if (v.over) {
    const way = v.shiftMb > 0 ? "up" : "down";
    console.error(`::error::main's test:scale idle level moved ${way} ${Math.abs(v.shiftMb)} MB from the budget's median (idle-budget-follows-main). The step is in the commits above. Find what ${v.shiftMb > 0 ? "grew and fix it" : "shrank"}, or, when it is an intended cost, re-derive: node scripts/scale-readings.mjs --since <after the step> --write, then CI_IDLE_P50_MB/CI_IDLE_SD_MB in scripts/scale-budget.mjs.`);
    process.exitCode = 1;
  }
} else {
  for (const r of all) console.log(`${r.at} ${r.sha} idle ${r.idleMb} MB peak ${r.peakMb ?? "-"} MB${r.cpu ? ` (${r.cpu})` : ""}`);
  const mean = idle.reduce((n, x) => n + x, 0) / (idle.length || 1);
  const sd = Math.sqrt(idle.reduce((n, x) => n + (x - mean) ** 2, 0) / (idle.length || 1));
  console.log(`${idle.length} readings: median ${median(idle)} MB, SD ${sd.toFixed(2)} (now CI_IDLE_P50_MB ${CI_IDLE_P50_MB}, CI_IDLE_SD_MB ${CI_IDLE_SD_MB})`);
  if (idle.length < MIN_READINGS) console.error(`fewer than MIN_READINGS (${MIN_READINGS}): not enough to derive a budget from`);
  if (process.argv.includes("--write")) {
    if (idle.length < MIN_READINGS) process.exitCode = 1;
    else { await writeFile("tests/fixtures/ci-idle-rss.txt", idle.join("\n") + "\n"); console.log("wrote tests/fixtures/ci-idle-rss.txt"); }
  }
}
