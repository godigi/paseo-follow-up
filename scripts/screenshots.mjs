// Re-shoots every README image from the current UI: `npm run shots` (through ~/paseo-harness/tools/harness-slot).
// Usage: node scripts/screenshots.mjs [--out <dir>] [--only home,panel,...] [--scheme dark|light] [--scale <n>]
//                                     [--whats-new-changelog <CHANGELOG.md>] [--whats-new-all] [--notes-review]
//                                     [--whats-new-review] [--keep]
//                                     [--as-version <X.Y.Z>]
// `--as-version` installs the packed plugin under that version, so Home and the panel read "vX.Y.Z" (stable notes
// and README images never show an rc). The notes shots set their own scale: notes-home 2x, notes-panel 3x.
//
// One isolated daemon (temp HOME and PASEO_HOME, the packed plugin, the fixture provider from
// scripts/fixture-provider.ts, the web UI, a fake `gh` and a fake `mcpproxy` for Linear on PATH), seeded through Follow-up's own RPCs and fixture agents
// with synthetic data only: example/app, made-up people (Dana, Ravi) and Linear-style keys (APP-142, WEB-17).
// Each shot is written as follow-up-<shot>.png.
//
// Deterministic: fixed seed data, and fixed clocks. The daemon and the plugin worker run with a Date preload that reads
// a shifted clock from a file, so everything is created at fixed times after BASE; the browser's clock is frozen with
// Playwright's page.clock. Ages and times don't drift between runs. Every wait is on a real UI state, not a sleep.
//
// Theme: dark for desktop product shots (Paseo's default), light for the phone shot. `--scheme` overrides both.
// Size (aim: under ~300 KB each): deviceScaleFactor 2, then pngquant (lossy palette) or oxipng when one is on PATH.
// Without either, desktop shots use deviceScaleFactor 1.25 instead (the phone shot stays at 2) and keep Playwright's
// own PNG. `--scale <n>` sets the desktop factor.
//
// Needs PLAYWRIGHT_CORE (a playwright-core directory) and CHROMIUM (a Chromium or headless-shell binary), and the
// Paseo CLI 0.15.x on PATH (harness-slot puts it first).
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { openSync, existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { assertNoRealNames } from "./real-names.mjs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tsImport } from "tsx/esm/api";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createPaseoApi } from "@getpaseo/client";
import { harness, spawnDaemon } from "./harness.mjs";
import { fontWeightProblem } from "./font-weights.mjs";
import { PROVIDER_TOOLS, daemonCrashes, harnessEnv, harnessConfig } from "./harness-env.mjs";
import { fakeGithub } from "./fake-github.mjs";
// shared/onboarding.ts imports without extensions, which plain node can't load: read its step list as text.
const ONBOARDING_STEPS = JSON.parse((await fs.readFile(new URL("../shared/onboarding.ts", import.meta.url), "utf8")).match(/ONBOARDING_STEPS = (\[[^\]]*\])/)[1]);
import { openHome as openHomeAt, homeRow, homeUrl } from "./ui-home.mjs";
import { launchBrowser } from "./harness-browser.mjs";

const exec = promisify(execFile);
const argv = process.argv.slice(2);
const arg = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
// What's new reinstalls the plugin as the CHANGELOG's newest stable, so it goes last: every other shot shows the version under test.
const SHOTS = ["setup", "home", "sidebar", "panel", "questions", "pill", "pr-sheet", "phone", "linked-items", "notes-home", "notes-panel", "tasks", "tasks-sheet", "tasks-phone", "whats-new"];
/** Opt-in review sets, never part of the README run: they seed extra workspaces of their own. */
const REVIEW_SHOTS = ["question-block", "needs-you-chips", "closed-settled", "cards", "badges", "spinner-phase", "enter-send", "chat-section", "own-sort", "sidebar-search", "sidebar-filter-key", "menu-bounds", "outside-runs", "tasks-view", "settings-tabs", "dictation", "local-titles", "shortcut", "search-focus", "split", "rowchips", "needs-you-states", "own-answer", "dock-in-view", "keyboard-room", "search-wrap", "strip-wrap", "done-brief", "pick-notes", "review-mode", "deploy-check", "feeds", "put-in-chat", "sending", "pr-link", "merge-click", "reviewers-click", "catch-up", "icon", "home-keys", "more-context", "dismiss", "layout-search", "pr-scale", "paged-lists", "pr-stats-settings", "morning-brief", "older-briefs", "new", "pr-stats", "pr-stats-off", "archive", "paste-images", "attach-images", "compass", "compass-suggest", "compass-readers", "batch-churn", "scheduled-tasks", "your-questions", "now-line", "peek", "steps-md", "chat-images", "pr-now", "panel-folds", "optimistic-answers", "workspace-view", "side-panel", "question-links", "gallery", "frames", "onboarding", "setup-popup", "setup-twice", "advanced", "chat-questions", "progress", "slash-commands", "first-frame", "dialog-fit", "agent-card", "feature-switches", "md-list", "notes-after-update", "i18n", "instant-remove", "who-merges", "restart", "view-r", "daily-brief", "copy-workspace", "running-needs", "config-options", "needs-you-rows", "chore-cards"];
/** Pasted images and their Add image button share one harness setup (an Overseer and the fixture provider taking images). */
const PASTE_LIKE = only => only.includes("paste-images") || only.includes("attach-images");
const only = arg("--only") ? arg("--only").split(",").map(s => s.trim()).filter(Boolean) : SHOTS;
for (const name of only) if (![...SHOTS, ...REVIEW_SHOTS].includes(name)) fail(`unknown shot "${name}" (known: ${[...SHOTS, ...REVIEW_SHOTS].join(", ")})`);
const scheme = arg("--scheme");
if (scheme && !["dark", "light"].includes(scheme)) fail("--scheme is dark or light");
const out = resolve(arg("--out", "docs/screenshots"));
const changelogArg = arg("--whats-new-changelog");
const keep = argv.includes("--keep");
const asVersion = arg("--as-version");
if (asVersion && !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(asVersion)) fail("--as-version is a version like 2.0.0");
const log = (...a) => console.log("[shots]", ...a);
/**
 * `--only onboarding --variant <v>`: a stranger's first run, setup's every step from a packed tarball on a fresh
 * PASEO_HOME with no mcpproxy (no Linear, Slack or Compass sources). One variant per run, because what the host has
 * (gh, providers) is fixed when the daemon starts. `gh`: the fake signed-in gh, or none on PATH at all. `providers`:
 * which Paseo providers can run (`claude` and `codex` are stand-in binaries Paseo finds on PATH; `fixture` is the
 * plugin provider, standing in for any other provider such as an ACP one).
 */
const ONBOARDING_VARIANTS = {
  "no-gh": { gh: false, providers: ["claude"] },
  "claude": { gh: true, providers: ["claude"] },
  "codex": { gh: true, providers: ["codex"] },
  "other": { gh: true, providers: ["fixture"] },
  "none": { gh: false, providers: [] },
  // Codex as a new user has it: Follow-up's hooks in its hooks.json, not yet approved in /hooks (the "Codex hooks" row),
  // and the same host once they are. The stand-in answers hooks/list from that hooks.json, as Codex's app server does.
  "codex-hooks-off": { gh: true, providers: ["codex"], codexTrust: "untrusted" },
  "codex-hooks-on": { gh: true, providers: ["codex"], codexTrust: "trusted" },
};
/** `--onboarding-steps checks,...`: shoot only these steps (the rest still count for the step numbers). */
const onboardingSteps = arg("--onboarding-steps")?.split(",").map(s => s.trim()).filter(Boolean) ?? null;
const variantName = arg("--variant", "no-gh");
const variant = only.includes("onboarding") ? ONBOARDING_VARIANTS[variantName] ?? fail(`unknown --variant "${variantName}" (known: ${Object.keys(ONBOARDING_VARIANTS).join(", ")})`) : null;
/**
 * A Codex stand-in whose app server answers `hooks/list` (server/codex-hooks.ts) from $CODEX_HOME/hooks.json, every
 * hook with `trust` as its status, and every other request (Paseo's provider probe) with an empty result. No model.
 */
function codexHooksStandIn(trust) {
  return `#!${process.execPath}
const { readFileSync } = require("node:fs"); const { join } = require("node:path");
const arg = process.argv[2];
if (arg === "--version" || arg === "-v") { console.log("codex-cli 1.0.0 (stand-in)"); process.exit(0); }
if (arg !== "app-server") { process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); return; }
const file = join(process.env.CODEX_HOME || join(process.env.HOME, ".codex"), "hooks.json");
const list = () => { let groups = {}; try { groups = JSON.parse(readFileSync(file, "utf8")).hooks || {}; } catch {}
  return Object.entries(groups).flatMap(([event, gs]) => (gs || []).flatMap((g, gi) => (g.hooks || []).map((h, hi) => ({ key: file + ":" + event + ":" + gi + ":" + hi, eventName: event[0].toLowerCase() + event.slice(1), command: h.command, enabled: true, trustStatus: ${JSON.stringify(trust)} })))); };
let buf = ""; process.stdin.setEncoding("utf8");
process.stdin.on("data", c => { buf += c; let i; while ((i = buf.indexOf("\\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); let m; try { m = JSON.parse(line); } catch { continue; }
  if (m.id === undefined) continue;
  // hooks/list from the hooks.json; Paseo's own probes (initialize, model/list, config reads…) get an empty answer.
  const result = m.method === "hooks/list" ? { data: [{ hooks: list() }] } : /\\/list$/.test(m.method || "") ? { data: [] } : {};
  process.stdout.write(JSON.stringify({ id: m.id, result }) + "\\n"); } });
process.stdin.on("end", () => process.exit(0));
`;
}
function fail(message) { console.error(`screenshots: ${message}`); process.exit(1); }

// ---------- preflight ----------
if (!process.env.PLAYWRIGHT_CORE || !existsSync(join(process.env.PLAYWRIGHT_CORE, "package.json"))) fail("set PLAYWRIGHT_CORE to a playwright-core directory (e.g. ~/paseo-switcher/node_modules/playwright-core)");
if (!process.env.CHROMIUM || !existsSync(process.env.CHROMIUM)) fail("set CHROMIUM to a Chromium or chrome-headless-shell binary");
const paseoVersion = await exec("paseo", ["--version"], { timeout: 30000 }).then(r => r.stdout.trim(), () => null);
// The sidebar shot and --sidebar-review need sidebar views, which arrive in Paseo 0.16 (HARNESS_PASEO=0.16 runs the
// global CLI, 0.16 or later); every other shot stays on 0.15.x.
const paseo016 = /(^|\D)0\.1[6-9]\.\d+/.test(paseoVersion ?? "");
if (only.includes("sidebar") && only.some(n => n !== "sidebar")) fail("shoot --only sidebar on its own, with HARNESS_PASEO=0.16");
if (only.includes("sidebar") && !paseo016) fail(`the sidebar shot needs the Paseo CLI 0.16.x (found ${paseoVersion ?? "none"}); run with HARNESS_PASEO=0.16`);
if (only.includes("feeds") && only.length > 1) fail("run --only feeds on its own (npm run test:feeds)");
/** 0.15 and every later minor (0.18.1 is the harness CLI today): a new Paseo minor must not fail these shots by its number alone. */
const PASEO_015_OR_LATER = /(^|\D)0\.(1[5-9]|[2-9]\d)\.\d+/;
const paseoOk = only.includes("needs-you-chips") ? PASEO_015_OR_LATER : only.includes("chat-section") ? /(^|\D)0\.1[5-9]\.\d+/ : only.includes("menu-bounds") || only.includes("outside-runs") || only.includes("settings-tabs") || only.includes("new") || only.includes("onboarding") || PASTE_LIKE(only) || only.includes("gallery") || only.includes("i18n") || only.includes("search-focus") || only.includes("frames") || only.includes("your-questions") || only.includes("chat-questions") || only.includes("peek") || (only.includes("dialog-fit") && !only.includes("pr-stats-settings")) || (only.includes("keyboard-room") || only.includes("enter-send")) || argv.includes("--parity-review") ? PASEO_015_OR_LATER : only.includes("badges") || only.includes("spinner-phase") ? /(^|\D)0\.1[7-9]\.\d+/ : only.includes("own-sort") || only.includes("restart") || only.includes("notes-after-update") || only.includes("cards") || only.includes("instant-remove") || only.includes("feature-switches") || only.includes("side-panel") || only.includes("agent-card") || only.includes("view-r") || only.includes("copy-workspace") || only.includes("running-needs") || only.includes("config-options") || only.includes("needs-you-rows") || only.includes("chore-cards") || only.includes("sidebar-search") || only.includes("sidebar-filter-key") ? /(^|\D)0\.1[6-9]\.\d+/ : only.includes("progress") ? /(^|\D)0\.1[5-9]\.\d+/ : only.includes("sidebar") || only.includes("feeds") || only.includes("put-in-chat") || argv.includes("--sidebar-review") || argv.includes("--overseer-review") || argv.includes("--keys-review") || argv.includes("--rank-review") || argv.includes("--sortfoot-review") || argv.includes("--secsearch-review") || argv.includes("--github-wait-review") ? /(^|\D)0\.1[56]\.\d+/ : /(^|\D)0\.15\.\d+/;
if (!paseoVersion || !paseoOk.test(paseoVersion)) fail(`needs the Paseo CLI 0.15.x on PATH (found ${paseoVersion ?? "none"}); run through harness-slot or put ~/paseo-harness/cli/0.15.4/bin first`);
if (changelogArg && !existsSync(changelogArg)) fail(`--whats-new-changelog: no file at ${changelogArg}`);
const optimiser = await findOptimiser();
await harness();
const desktopScale = Number(arg("--scale", optimiser ? 2 : 1.25));
if (!(desktopScale >= 1 && desktopScale <= 3)) fail("--scale is between 1 and 3");

// ---------- fixed clock ----------
/** Every seeded record is created at a fixed offset after BASE (fake time), and the browser shows BASE + VIEW. */
const BASE = Date.parse("2026-03-04T09:00:00.000Z");
const VIEW = 3 * 3600_000;
const at = minutes => BASE + minutes * 60_000;
const CLOCK_PRELOAD = `
const fs = require("node:fs"); const file = process.env.FOLLOW_SHOTS_CLOCK; const RealDate = Date; const realNow = RealDate.now.bind(RealDate);
// The clock file is {fake, real, rate}: "now" is fake + (real time since real) * rate.
let clock = { fake: realNow(), real: realNow(), rate: 1 };
const read = () => { try { clock = JSON.parse(fs.readFileSync(file, "utf8")); } catch {} }; read();
setInterval(read, 100).unref();
const now = () => Math.round(clock.fake + (realNow() - clock.real) * clock.rate);
class ShiftedDate extends RealDate { constructor(...a) { if (a.length) super(...a); else super(now()); } static now() { return now(); } }
globalThis.Date = ShiftedDate;
// The resource governor reads host-wide pressure, CPU and Paseo's cgroup memory. On a shared VM those move at random:
// they pause polling and print a live "Paseo memory · CPU" meter on Home. This isolated daemon can't read them, which
// the governor treats as unknown (never "over budget") and Home shows no meter.
const fsp = require("node:fs/promises"); const readFile = fsp.readFile;
const hidden = path => { if (typeof path !== "string") return false; const leaf = path.split("/").pop(); return path.startsWith("/proc/pressure/") || path === "/proc/stat" || path.startsWith("/sys/fs/cgroup/") && (leaf.startsWith("memory.") || leaf.startsWith("cpu.")); };
// The sending review set alone gives the governor a fake cgroup (FOLLOW_SHOTS_CGROUP: {high, current}), so Home can
// show the auto-send hold on cue; every other shot keeps it unreadable.
const fakeCgroup = path => { const f = process.env.FOLLOW_SHOTS_CGROUP; if (!f || typeof path !== "string" || !path.startsWith("/sys/fs/cgroup/")) return null;
  let v; try { v = JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; }
  const leaf = path.split("/").pop(); return leaf === "memory.high" ? String(v.high) : leaf === "memory.current" ? String(v.current) : leaf === "memory.stat" ? "" : null; };
fsp.readFile = function (path, ...rest) { const fake = fakeCgroup(path); if (fake !== null) return Promise.resolve(fake); return hidden(path) ? Promise.reject(Object.assign(new Error("ENOENT: hidden by scripts/screenshots.mjs"), { code: "ENOENT" })) : readFile.call(this, path, ...rest); };
// Paseo colours a project's avatar from a hash of its server id and project id. The server id is fixed through
// PASEO_SERVER_ID; project and workspace ids come from a counter here, so the avatar is the same colour every run.
const crypto = require("node:crypto"); const randomBytes = crypto.randomBytes; let idCount = 0;
crypto.randomBytes = function (size, ...rest) {
  if (rest.length || !String(new Error().stack).includes("workspace-registry-model")) return randomBytes.call(this, size, ...rest);
  const bytes = Buffer.alloc(size); crypto.createHash("sha256").update("follow-up-shots:" + idCount++).digest().copy(bytes); return bytes;
};
require("node:module").syncBuiltinESMExports();
`;

// ---------- fixture data (synthetic only: this is a public repo) ----------
const ok = name => ({ name, status: "COMPLETED", conclusion: "SUCCESS" });
const failed = name => ({ name, status: "COMPLETED", conclusion: "FAILURE" });
const running = name => ({ name, status: "IN_PROGRESS", conclusion: null });
/** What the fake `gh` answers, by PR number (numbers are unique across example/app and example/web). */
function pulls() {
  return {
    141: { title: "Add the retry schedule table", state: "MERGED", author: "dana", checks: [ok("test"), ok("lint")] },
    142: { title: "Retry failed charges with exponential backoff", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [failed("test"), ok("lint"), ok("typecheck")] },
    143: { title: "Send the dunning email after the last retry", state: "OPEN", author: "dana", base: "branch-142", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint"), ok("typecheck")] },
    // merge-click only: a three-PR stack, every PR approved and green, so one click merges all three.
    250: { title: "Add the export filter model", state: "OPEN", author: "dana", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
    251: { title: "Filter exports by date range", state: "OPEN", author: "dana", base: "branch-250", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
    252: { title: "Show export filters in the admin page", state: "OPEN", author: "dana", base: "branch-251", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
    // reviewers-click only: five open PRs per workspace, none with reviewers yet.
    ...Object.fromEntries(REVIEWERS_CLICK_STATES.flatMap(w => w.prs.map(([n, title]) => [n, { title, state: "OPEN", author: "dana", checks: [ok("test"), ok("lint")] }]))),
    // who-merges: an approved PR in a registry repository the developer can only read (its maintainers merge), and one in example/app.
    290: { repo: "acme/plugin-registry", title: "List the acme-exports plugin", state: "OPEN", author: "dana", approved: true, reviewed: ["registry-bot"], checks: [ok("test"), ok("lint")] },
    291: { title: "Export invoices as CSV", state: "OPEN", author: "dana", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
    _readOnly: ["acme/plugin-registry"],
    255: { title: "Attach PDF receipts to invoice emails", state: "OPEN", author: "dana", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
    256: { title: "Send a weekly invoice digest", state: "OPEN", author: "dana", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
    151: { repo: "example/web", title: "Saved search filters", state: "OPEN", author: "dana", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
    247: { title: "Checkout button copy", state: "OPEN", author: "dana", conflict: true, threads: 1, reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    248: { title: "Refund reason codes", state: "OPEN", author: "dana", conflict: true, reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    // sending only (invariant 133): Tax rates' repair runs on its own while Coupon codes' waits for a free turn.
    244: { title: "Read tax rates from the rates table", state: "OPEN", author: "dana", conflict: true, reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    245: { title: "One coupon code per checkout", state: "OPEN", author: "dana", conflict: true, reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    160: { title: "Welcome email template", state: "OPEN", author: "dana", conflict: true, threads: 2, reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    // progress only: Acme checkout coupons' PR, approved and green, so Follow-up's pill has its own item (Merge #260).
    260: { title: "Show coupon errors at checkout", state: "OPEN", author: "alice", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
    170: { title: "APP-160: Sign webhook payloads", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    181: { repo: "example/web", title: "Dark mode color tokens", state: "MERGED", author: "dana", checks: [ok("test"), ok("lint")] },
    // The README lead shot's other groups (2.0.x): Waiting, Fixing, Later.
    188: { title: "Render invoices as PDF", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [failed("test"), ok("lint"), ok("e2e")] },
    191: { title: "Team invite links", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [running("test"), ok("lint")] },
    195: { title: "Add the SAML provider", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    196: { title: "SSO login button", state: "OPEN", author: "dana", base: "branch-195", checks: [ok("test"), ok("lint")] },
    205: { repo: "example/web", title: "Saved dashboard views", state: "OPEN", author: "dana", conflict: true, changes: ["ravi"], threads: 1, checks: [ok("test"), ok("lint")] },
    212: { repo: "example/web", title: "Usage dashboard charts", state: "OPEN", author: "dana", draft: true, checks: [ok("test"), ok("lint")] },
    218: { repo: "example/web", title: "Push notification settings", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    224: { repo: "example/web", title: "Import contacts from CSV", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    246: { title: "Export the audit log as CSV", state: "OPEN", author: "dana", checks: [running("test"), ok("lint")] },
    240: { title: "Stream large invoice exports", state: "MERGED", author: "dana", checks: [ok("test"), ok("lint")] },
    232: { title: "Usage alert thresholds", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    // needs-you-states' person item: a stale CHANGES_REQUESTED, no open threads, nothing left in the code.
    262: { title: "Retry failed invoice webhooks", state: "OPEN", author: "dana", changes: ["ravi"], checks: [ok("test"), ok("lint")] },
    // batch-churn only: a review that keeps moving (#270; batchChurnShots adds threads and replies) and a PR that later
    // gets a conflict (#271). `replies`: a thread's last comment time, by index (default 08:30).
    270: { title: "Sign outgoing webhook payloads", state: "OPEN", author: "dana", changes: ["sam"], threads: 2, checks: [ok("test"), ok("lint")] },
    271: { title: "Document webhook signature checks", state: "OPEN", author: "dana", reviewers: ["sam"], checks: [ok("test"), ok("lint")] },
    // closed-settled only (closed-prs-are-settled): an all-closed workspace and one with merged, closed and open PRs.
    ...(only.includes("closed-settled") ? {
      301: { title: "Parse the legacy CSV importer format", state: "CLOSED", author: "dana", checks: [ok("test"), ok("lint")] },
      302: { title: "Map legacy importer columns", state: "CLOSED", author: "dana", base: "branch-301", checks: [ok("test"), ok("lint")] },
      303: { title: "Import legacy files in the background", state: "CLOSED", author: "dana", base: "branch-302", checks: [ok("test"), ok("lint")] },
      304: { title: "Cache rate lookups in memory", state: "CLOSED", author: "dana", checks: [ok("test"), ok("lint")] },
      305: { title: "Expire cached rates hourly", state: "CLOSED", author: "dana", base: "branch-304", checks: [ok("test"), ok("lint")] },
      311: { title: "Add the ledger export schema", state: "MERGED", author: "dana", checks: [ok("test"), ok("lint")] },
      312: { title: "Write ledger rows to CSV", state: "MERGED", author: "dana", base: "branch-311", checks: [ok("test"), ok("lint")] },
      313: { title: "Zip large ledger exports", state: "CLOSED", author: "dana", base: "branch-312", checks: [ok("test"), ok("lint")] },
      314: { title: "Email the export link when ready", state: "OPEN", author: "dana", base: "branch-312", reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
      315: { title: "Try a streaming batch writer", state: "CLOSED", author: "dana", checks: [ok("test"), ok("lint")] },
      316: { title: "Benchmark the batch writer", state: "CLOSED", author: "dana", base: "branch-315", checks: [ok("test"), ok("lint")] },
    } : {}),
    // view-r only (the new workspace view, ported from proto/view-v3-r's view-v3 seed): two stacks. Checkout retries:
    // merged, approved (Merge waits), failing required check (the repair), draft. Guest receipts: in review, and a
    // conflict. And one PR outside a stack whose only failure is an optional check (e2e (visual)), for Add to repairs.
    ...(only.includes("view-r") || only.includes("needs-you-rows") ? {
      2141: { repo: "acme/storefront", title: "Retry policy for declined card payments", state: "MERGED", author: "dana", checks: [ok("test"), ok("lint")] },
      2142: { repo: "acme/storefront", title: "Idempotency keys for payment retries", state: "OPEN", author: "dana", base: "branch-2141", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
      2143: { repo: "acme/storefront", title: "Show retry progress on the order page", state: "OPEN", author: "dana", base: "branch-2142", reviewers: ["ravi"], checks: [failed("unit (checkout)"), ok("lint")] },
      2144: { repo: "acme/storefront", title: "Retry scheduler and spike alerts", state: "OPEN", author: "dana", base: "branch-2143", draft: true, checks: [running("test"), ok("lint")] },
      2151: { repo: "acme/storefront", title: "Send the guest receipt after the retry settles", state: "OPEN", author: "dana", reviewers: ["kofi"], checks: [ok("test"), ok("lint")] },
      2152: { repo: "acme/storefront", title: "Retry line on the guest receipt", state: "OPEN", author: "dana", base: "branch-2151", conflict: true, reviewers: ["kofi"], checks: [ok("test"), ok("lint")] },
      2160: { repo: "acme/storefront", title: "Log decline codes at info level", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [ok("test"), ok("lint"), failed("e2e (visual)")] },
    } : {}),
    // question-links only (checks-say-what-they-are-doing): an upstream fork PR whose required checks never start.
    // running-needs only (running-and-needs-you-are-separate): a PR ready to merge while its agent works, and one in review.
    ...(only.includes("running-needs") ? {
      377: { title: "ACME-418: Partial refunds on split invoices", state: "OPEN", author: "dana", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
      383: { title: "ACME-431: Retry webhook deliveries with jitter", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    } : {}),
    // needs-you-rows only (one-ask-reads-the-same-everywhere): a PR an ask names, a merged PR whose Done check is asked
    // again, six conflicts from before Auto-send was on, a conflict beside a review ask, an approved PR under a running agent.
    ...(only.includes("needs-you-rows") ? {
      461: { title: "ACME-510: Send payment reminders three days before the due date", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
      462: { title: "ACME-514: Expire unused coupon codes after 90 days", state: "MERGED", author: "dana", checks: [ok("test"), ok("lint")] },
      ...Object.fromEntries([["Archive old carts nightly", 471], ["Rename the plan tiers", 472], ["Cache shipping quotes", 473], ["Gift card balance page", 474], ["Order notes in the admin", 475], ["Bulk price edits", 476]].map(([title, n]) => [n, { title, state: "OPEN", author: "dana", conflict: true, reviewers: ["ravi"], checks: [ok("test"), ok("lint")] }])),
      477: { title: "ACME-522: Render invoice PDFs with the new letterhead", state: "OPEN", author: "dana", conflict: true, reviewers: ["kofi"], checks: [ok("test"), ok("lint")] },
      478: { title: "ACME-526: Split shipments across warehouses", state: "OPEN", author: "dana", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
      341: { title: "Pause trials when a card is declined", state: "OPEN", author: "dana", approved: true, reviewed: ["ravi"], checks: [ok("test"), ok("lint")] },
      479: { title: "ACME-530: Reminder email schedule", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [ok("test"), ok("lint")] },
    } : {}),
    // chore-cards only (plain-words-are-drawn-never-stored): three merged PRs whose Done checks go three ways, and three
    // conflicts whose repairs end stuck, with a person, or paused.
    ...(only.includes("chore-cards") ? Object.fromEntries([[351, "Add the invoice export", "MERGED"], [352, "Expire old share links", "MERGED"], [353, "Rename the billing plans", "MERGED"],
      [354, "Move receipts to the new store", "OPEN"], [355, "Retry failed webhooks", "OPEN"], [356, "Archive stale carts", "OPEN"]]
      .map(([n, title, state]) => [n, { title, state, author: "dana", ...(state === "OPEN" ? { conflict: true, reviewers: ["ravi"] } : {}), checks: [ok("test"), ok("lint")] }])) : {}),
    ...(only.includes("question-links") ? { 8811: { title: "Cap retries for forked builds", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [] } } : {}),
    ...(only.includes("pr-now") ? Object.fromEntries([8801, 8802, 8803, 8804].map(number => [number, { repo: number > 8802 ? "acme/widgets" : "example/app", title: number % 2 ? "Review the retry cap" : "Check the retry cap", state: "OPEN", author: "dana", reviewers: ["ravi"], checks: [number % 2 ? ok("test") : running("test"), ok("lint")] }])) : {}),
  };
}
/**
 * pr-scale only (pr-scale-lists-batch-not-throw): one 120-PR stack in example/app (#1001 at the bottom, #1120 on top),
 * twice the 50-item cap that failed on 2026-11-22, plus three short stacks in example/web. Made-up titles; a few PRs
 * carry failing checks, review threads or an approval so the rail isn't one colour.
 */
const PR_SCALE = { bottom: 1001, size: 120 };
const PR_SCALE_TOP = PR_SCALE.bottom + PR_SCALE.size - 1;
const PR_SCALE_WEB = [{ stack: "Settings redesign", numbers: [1201, 1202, 1203] }, { stack: "Search chips", numbers: [1211, 1212] }, { stack: "Footer links", numbers: [1221] }];
function prScalePulls() {
  const areas = ["ledger entries", "journal lines", "account balances", "currency rates", "posting rules", "period close", "audit trail", "reconciliation", "invoice links", "payout batches"];
  const verbs = ["Move", "Index", "Validate", "Backfill", "Split", "Rename", "Cache", "Test", "Document", "Stream"];
  const out = {};
  for (let i = 0; i < PR_SCALE.size; i++) {
    const n = PR_SCALE.bottom + i;
    out[n] = { title: `${verbs[i % verbs.length]} ${areas[Math.floor(i / verbs.length) % areas.length]} (step ${i + 1} of ${PR_SCALE.size})`, state: "OPEN", author: "dana",
      ...(i ? { base: `branch-${n - 1}` } : {}), ...(i < 3 ? { approved: true, reviewed: ["ravi"] } : { reviewers: ["ravi"] }),
      ...(i % 37 === 36 ? { threads: 1 } : {}), checks: [i % 29 === 28 ? failed("test") : i === PR_SCALE.size - 1 ? running("test") : ok("test"), ok("lint")] };
  }
  const webTitles = { 1201: "Settings page layout grid", 1202: "Move notification toggles", 1203: "Settings search box", 1211: "Filter chips component", 1212: "Chips in the search bar", 1221: "Footer links to the status page" };
  for (const { numbers } of PR_SCALE_WEB) numbers.forEach((n, i) => { out[n] = { repo: "example/web", title: webTitles[n], state: "OPEN", author: "dana", reviewers: ["ravi"], ...(i ? { base: `branch-${numbers[i - 1]}` } : {}), checks: [ok("test"), ok("lint")] }; });
  return out;
}
/** A fake `gh`: GraphQL PR reads from the fixture file, `[]` for everything else (branch rules, auth). fakeGithub serves it over HTTP. */
function fakeGh(file) {
  return `#!/usr/bin/env node
const d = JSON.parse(require("fs").readFileSync(${JSON.stringify(file)}, "utf8"));
// gh pr merge: succeed after a beat, so the merge-click shots can catch "Merging…", and leave the PR merged, as GitHub does.
if (process.argv[2] === "pr" && process.argv[3] === "merge") setTimeout(() => {
  const n = Number(process.argv[4]);
  if (d[n] && !process.argv.includes("--auto") && !process.argv.includes("--disable-auto")) { d[n].state = "MERGED"; d[n].mergedAt = new Date().toISOString(); require("fs").writeFileSync(${JSON.stringify(file)}, JSON.stringify(d)); }
  process.exit(0);
}, 6000);
// gh api POST …/requested_reviewers (reviewers-click): GitHub answers after a beat, so the shots catch "Requesting…",
// then the PR shows the reviewers. Five run at once, so each re-reads the file and adds only its own PR's reviewers.
else if (process.argv[2] === "api" && process.argv.includes("POST") && /pulls\\/\\d+\\/requested_reviewers$/.test(process.argv.find(a => a.includes("requested_reviewers")) || "")) setTimeout(() => {
  const n = Number(/pulls\\/(\\d+)\\//.exec(process.argv.find(a => a.includes("requested_reviewers")))[1]);
  const now = JSON.parse(require("fs").readFileSync(${JSON.stringify(file)}, "utf8"));
  if (now[n]) { now[n].reviewers = process.argv.filter(a => a.startsWith("reviewers[]=")).map(a => a.slice(12)); require("fs").writeFileSync(${JSON.stringify(file)}, JSON.stringify(now)); }
  console.log("{}"); process.exit(0);
}, 3500);
else {
if (process.argv[3] !== "graphql") { console.log("[]"); process.exit(0); }
const query = process.argv.find(a => a.startsWith("query=")) || "";
const repository = { defaultBranchRef: { name: "main", branchProtectionRule: { requiredStatusCheckContexts: ["test", "lint"] } }, squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: false, autoMergeAllowed: true, viewerDefaultMergeMethod: "SQUASH", mergeQueue: null };
// who-merges: the developer can only read the repositories in _readOnly (GH_REPO is the repository asked about).
repository.viewerPermission = (d._readOnly ?? []).includes(process.env.GH_REPO) ? "READ" : "WRITE";
const user = login => ({ __typename: "User", login });
for (const m of query.matchAll(/(p\\d+):pullRequest\\(number:(\\d+)\\)/g)) {
  const n = Number(m[2]); const p = d[n];
  if (!p) { repository[m[1]] = null; continue; }
  const base = p.base ?? "main";
  repository[m[1]] = { number: n, title: p.title, url: "https://github.com/" + (p.repo ?? "example/app") + "/pull/" + n, state: p.state, headRefName: "branch-" + n, headRefOid: "0f3c9a" + n, baseRefName: base,
    isDraft: !!p.draft, mergeable: p.conflict ? "CONFLICTING" : "MERGEABLE", mergeStateStatus: p.conflict ? "DIRTY" : p.draft ? "DRAFT" : "CLEAN", reviewDecision: p.changes ? "CHANGES_REQUESTED" : p.approved ? "APPROVED" : "REVIEW_REQUIRED",
    mergedAt: p.state === "MERGED" ? p.mergedAt ?? "2026-03-04T08:00:00Z" : null, mergeCommit: p.state === "MERGED" ? { oid: "9a1b2c" + n } : null, isInMergeQueue: false, autoMergeRequest: null,
    author: { login: p.author },
    reviewRequests: { pageInfo: { hasNextPage: false }, nodes: (p.reviewers ?? []).map(l => ({ requestedReviewer: user(l) })) },
    latestReviews: { pageInfo: { hasNextPage: false }, nodes: [...(p.reviewed ?? []).map(l => ({ state: "APPROVED", author: user(l) })), ...(p.changes ?? []).map(l => ({ state: "CHANGES_REQUESTED", author: user(l) }))] },
    baseRef: { branchProtectionRule: base === "main" ? { requiredStatusCheckContexts: ["test", "lint"] } : null, associatedPullRequests: { nodes: base === "main" ? [] : [{ number: Number(base.slice(7)), headRefName: base, state: d[Number(base.slice(7))]?.state ?? "OPEN", headRepository: { nameWithOwner: p.repo ?? "example/app" } }] } },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: Array.from({ length: p.threads ?? 0 }, (_, i) => ({ id: "thread-" + n + "-" + i, isResolved: false, comments: { nodes: [{ updatedAt: (p.replies && p.replies[i]) || "2026-03-04T08:30:00Z" }] } })) },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: p.checks ?? [] } } } }] } };
}
// pr-stats-settings: the opt-in sheet's estimate (search issueCount + repository id, with GitHub's rateLimit).
const stats = query.includes("search(") ? { search: { issueCount: d._statsSearch ?? 0 }, rateLimit: d._rate ?? { cost: 1, remaining: 4800, resetAt: new Date(Date.now() + 3600000).toISOString(), limit: 5000 } } : {};
if (stats.search) repository.id = "R_kgDOexample";
// --github-wait-review: the fixture's _rate is GitHub's rateLimit answer (a budget under Follow-up's reserve).
console.log(JSON.stringify({ data: { ...(d._rate ? { rateLimit: d._rate } : {}), repository, ...stats } }));
}
`;
}

/**
 * A fake `claude` for Rename title with AI's review shots (--rename-review): it answers only the rename prompt, as
 * `claude -p --output-format json` does, and the mode file picks the state: ready, slow (still suggesting) or fail.
 */
/**
 * A fake `claude` for the Ask shots only: Ask's plan call gets one read of the fictional tracker, its items call two
 * items from that read. Anything else fails at once, as an unlogged-in CLI does.
 */
/** Compass's extraction (fictional): the notes a fast model would make from dana's message, quoting it word for word. */
function fakeCompassClaude() {
  return `#!/usr/bin/env node
if (!process.argv.some(a => a.startsWith("You read messages for one developer"))) { process.stderr.write("not logged in"); process.exit(1); }
let input = ""; process.stdin.on("data", d => input += d); process.stdin.on("end", () => {
  // A doc place (Compass PR 5): its new blocks come as [d1], [d2]…; the "!" line is the urgent one.
  const doc = /\\[(d\\d+)\\][^\\n]*\\n?[^\\[]*renewal deck/.exec(input);
  if (doc) {
    const value = { notes: [{ item: doc[1], what: "The acme renewal deck", keys: [], kind: "customer", strength: "high", untilWords: null, until: null, quote: "renewal deck for acme" }], retracts: [], nothing: false };
    process.stdout.write(JSON.stringify({ result: JSON.stringify(value), total_cost_usd: 0.0002, usage: { input_tokens: 400, output_tokens: 40 } }));
    return;
  }
  const item = (/\\[(m\\d+)\\] dana[^\\n]*\\n?[^\\[]*APP-142 retries/.exec(input) || /\\[(m\\d+)\\] dana/.exec(input) || [])[1] || "m2";
  const value = { notes: [
    { item, what: "APP-142 retries before the acme demo", keys: ["APP-142"], kind: "issue", strength: "high", untilWords: "Thursday", until: null, quote: "APP-142 retries are really important, the acme demo is Thursday" },
    { item, what: "Search filters", keys: [], kind: "feature", strength: "low", untilWords: "next week", until: null, quote: "Search filters can wait until next week" },
  ], retracts: [], nothing: false };
  process.stdout.write(JSON.stringify({ result: JSON.stringify(value), total_cost_usd: 0.0003, usage: { input_tokens: 700, output_tokens: 90 } }));
});
`;
}

function fakeAskClaude() {
  return `#!/usr/bin/env node
const plan = process.argv.some(a => a.startsWith("You plan read-only lookups"));
const items = process.argv.some(a => a.startsWith("You turn read-only lookup results"));
const compass = process.argv.some(a => a.startsWith("You read messages for one developer"));
if (!plan && !items && !compass) { process.stderr.write("not logged in"); process.exit(1); }
let input = ""; process.stdin.on("data", d => input += d); process.stdin.on("end", () => {
  const value = compass ? { notes: [], retracts: [], nothing: true } : plan ? { calls: [{ tool: "search_tickets", args: { query: "waiting on me", limit: "10" } }] }
    : { items: [
      { title: "T-7: review the retry limits for soft declines", why: "Waiting on your review, due tomorrow", url: "https://tracker.example/T-7", due: "2026-03-03" },
      { title: "T-12: bob asked about the refund export", why: "A question waiting on you since yesterday", url: "https://tracker.example/T-12", due: null },
    ] };
  process.stdout.write(JSON.stringify({ result: JSON.stringify(value), total_cost_usd: 0.0004, usage: { input_tokens: 900, output_tokens: 80 } }));
});
`;
}

function fakeClaude(modeFile) {
  return `#!/usr/bin/env node
const fs = require("node:fs");
// Anything but the rename job (its own system prompt) fails at once, as an unlogged-in CLI does, without reading stdin.
if (!process.argv.some(a => a.startsWith("You name software workspaces"))) { process.stderr.write("not logged in"); process.exit(1); }
let input = ""; process.stdin.on("data", d => input += d); process.stdin.on("end", () => {
  const mode = (() => { try { return fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim(); } catch { return "ready"; } })();
  if (mode === "fail") { process.stdout.write(JSON.stringify({ is_error: true, subtype: "error_during_execution" })); process.exit(0); }
  const name = mode === "repair" ? '\"Add UNLINKED-99 backoff for soft card declines in billing after failures.\"' : mode === "unusable" ? "feat/retry-backoff" : "Add APP-142 backoff for soft card declines";
  const reply = () => process.stdout.write(JSON.stringify({ result: JSON.stringify({ name }), total_cost_usd: 0.0004, usage: { input_tokens: 420, output_tokens: 14 } }));
  if (mode === "slow") setTimeout(reply, 20000); else reply();
});
`;
}

/**
 * What the fake `mcpproxy` knows of Linear. Linked items only show a Linear key once Linear confirms it, and the worker
 * asks through `mcpproxy call tool-read` for the server whose tools look like Linear's; these answer it. Any other key is "not found",
 * so keys extracted from the other workspaces' goals are rejected and never render (whenever the linked loop runs).
 */
function linearIssues() {
  return {
    "APP-142": { title: "Retry failed charges with exponential backoff", status: "In Progress" },
    "APP-139": { title: "Customers charged twice after a gateway timeout", status: "Done" },
    "APP-151": { title: "Dunning email copy for failed renewals", status: "Todo" },
  };
}
/**
 * New's list (`--only new`): the developer's open issues, newest update first, as Linear's list_issues answers them
 * (issues[], hasNextPage, cursor). Fictional keys and titles; `minute` is after BASE.
 */
function newIssues() {
  const issue = (key, title, status, statusType, minute, description = "") => ({ id: key, title, url: "https://linear.app/example/issue/" + key, gitBranchName: `dana/${key.toLowerCase()}-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32).replace(/-+$/, "")}`,
    status, statusType, team: key.startsWith("APP") ? "App" : key.startsWith("WEB") ? "Web" : "Ops", updatedAt: new Date(at(minute)).toISOString(), priority: { value: 2, name: "High" }, assignee: "Dana", description });
  return [
    issue("APP-151", "Dunning email copy for failed renewals", "Todo", "unstarted", 175, "The dunning email after the last retry still says \"your card was declined\". Rewrite it for failed renewals and link the billing page."),
    issue("APP-142", "Retry failed charges with exponential backoff", "In Progress", "started", 160, "Charges that fail with a network error are retried once. Retry up to 4 times with backoff."),
    issue("WEB-31", "Invoice PDF rounds VAT wrong for CHF totals", "In Progress", "started", 120, "CHF totals round VAT per line instead of per invoice."),
    issue("OPS-12", "Rotate the staging database password", "Todo", "unstarted", 90, "Rotate it and update the deploy secret."),
    issue("APP-163", "Rate-limit webhook retries per endpoint", "Todo", "unstarted", 30, "One slow endpoint holds every retry."),
    // Taken by a tracked PR's title, not a link (Webhook signing's #170 "APP-160: …"): New folds it with APP-142.
    issue("APP-160", "Sign webhook payloads", "In Review", "started", 60, "Sign every webhook payload with the endpoint's secret."),
  ];
}
/**
 * A fake `mcpproxy` with fictional servers (found by their tools, as on a real host): an issue tracker, a chat, a
 * calendar and a database with no recipe. Linear's get_issue and list_teams come from the fixture file;
 * `sources-fixture.json` beside it can change a server's state (a sign-in needed, turned off) for the Sources renders.
 */
function fakeMcpproxy(file, listFile) {
  return `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const issues = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8"));
let list = []; try { list = JSON.parse(fs.readFileSync(${JSON.stringify(listFile)}, "utf8")); } catch {}
let mode = "ok"; try { mode = fs.readFileSync(${JSON.stringify(file + ".mode")}, "utf8").trim(); } catch {}
const flag = name => (process.argv.find(a => a.startsWith("--" + name + "=")) || "").slice(name.length + 3);
const qualified = flag("tool-name"); const tool = qualified.slice(qualified.indexOf(":") + 1); let args = {}; try { args = JSON.parse(flag("json_args") || "{}"); } catch {}
const reply = (text, isError = false) => { console.log(JSON.stringify({ content: [{ type: "text", text }], isError })); process.exit(0); };
let over = {}; try { over = JSON.parse(fs.readFileSync(path.join(path.dirname(${JSON.stringify(file)}), "sources-fixture.json"), "utf8")); } catch {}
const t = (server_name, name, props, description = "") => ({ server_name, name, description, annotations: { readOnlyHint: true }, schema: { type: "object", properties: Object.fromEntries(props.map(p => [p, { type: "string" }])) } });
if (process.argv[2] === "tools" && process.argv[3] === "list") {
  console.log(JSON.stringify([
    t("issues", "list_issues", ["assignee", "state", "orderBy", "limit", "fields", "cursor", "query"]), t("issues", "get_issue", ["id", "fields"]), t("issues", "get_user", ["query"]), t("issues", "list_teams", []),
    t("team-chat", "search_public_and_private", ["keywords", "filters", "natural_language_query", "sort", "sort_dir", "limit", "include_context", "response_format"], "Search messages. Current logged in user's user_id is UALICE0001."),
    t("team-chat", "search_users", ["keywords", "natural_language_query", "limit", "response_format"]), t("team-chat", "search_channels", ["keywords", "natural_language_query", "limit", "channel_types", "response_format"]),
    t("calendar", "list-events", ["timeMin", "timeMax", "timeZone"], "List the user's events."),
    t("warehouse", "run_query", ["sql"]), t("warehouse", "list_tables", []),
    // An Ask source (no recipe fits): a ticket tracker, shown only in the Ask shots (over.ask).
    ...(over.ask ? [t("tracker", "search_tickets", ["query", "limit"], "Search tickets."), t("tracker", "get_ticket", ["id"], "One ticket.")] : []),
    ...(over.mail ? [t("mailbox", "search_emails", ["query", "limit"], "Search the user's email inbox.")] : []),
    // Compass (--only compass): the chat's history read, by conversation id and oldest time.
    ...(over.compass ? [t("team-chat", "read_channel", ["channel_id", "oldest", "limit", "cursor", "response_format"], "Reads a conversation's messages, newest first.")] : []),
    // Compass's doc places (--only compass-readers): a docs server found by its read and search tools.
    ...(over.docs ? [t("notes", "notes-fetch", ["id"], "Fetch a page or doc by its id."), t("notes", "notes-search", ["query"], "Search pages and docs in the workspace.")] : []),
  ]));
  process.exit(0);
}
if (process.argv[2] === "upstream" && process.argv[3] === "list") {
  const up = name => ({ name, enabled: true, connected: true, authenticated: true, oauth: null, quarantined: false, tool_count: 4, health: { level: "healthy", summary: "Connected", action: null }, ...(over.upstreams || {})[name] });
  console.log(JSON.stringify(["issues", "team-chat", "calendar", "warehouse", "notes", ...(over.mail ? ["mailbox"] : []), ...(over.ask ? ["tracker"] : [])].map(up)));
  process.exit(0);
}
// The morning sweep, only for the Sources shots (over.linear): an empty queue, so the card reads Linear as fine. Other
// shots seed their queue and must not have it replaced by a sweep.
if (over.linear && tool === "list_issues") reply(JSON.stringify({ issues: [], hasNextPage: false }));
if (over.linear && tool === "get_user") reply(JSON.stringify({ id: "user-alice", name: "alice" }));
if (tool === "list_teams") reply(JSON.stringify({ teams: [{ key: "APP", name: "App" }, { key: "WEB", name: "Web" }] }));
// New's list (--only new): the fixture list, filtered by the search words; .mode makes Linear down or absent.
if (mode === "missing") { console.error("server linear not found"); process.exit(1); }
if (mode === "error") { console.error("Linear API timed out"); process.exit(1); }
if (tool === "list_issues") {
  const q = (args.query || "").toLowerCase();
  const found = q ? list.filter(i => (i.id + " " + i.title).toLowerCase().includes(q)) : list;
  reply(JSON.stringify({ issues: found, hasNextPage: false, cursor: null }));
}
if (tool === "get_issue") {
  const listed = list.find(i => i.id === args.id);
  if (listed) reply(JSON.stringify(listed));
  const i = issues[args.id];
  reply(i ? JSON.stringify({ id: args.id, identifier: args.id, title: i.title, status: i.status, url: "https://linear.app/example/issue/" + args.id }) : "Issue not found");
}
// Settings → Morning brief's chat search (fictional): the reply chat-fixture.json says, the pickers' fixed results.
if (/search_public_and_private$/.test(tool)) {
  let chat = {}; try { chat = JSON.parse(require("fs").readFileSync(require("path").join(require("path").dirname(${JSON.stringify(file)}), "chat-fixture.json"), "utf8")); } catch {}
  if (chat.error) { console.error("Command failed: chat search timed out"); process.exit(1); }
  reply(JSON.stringify({ results: chat.messages || "No results found.", pagination_info: "" }));
}
// Compass's history read (fictional): what dana (product) said in her DM with alice, the developer.
if (tool === "read_channel") {
  const ago = h => new Date(Date.now() - h * 3600_000);
  const m = (name, id, h, text) => "=== Message from " + name + " (" + id + ") at " + ago(h).toISOString().replace("T", " ").slice(0, 19) + " UTC === \\nMessage TS: " + (ago(h).getTime() / 1000).toFixed(6) + "\\n" + text;
  reply(JSON.stringify({ messages: "Channel: DM (DDANA00001)\\n\\n" + [
    m("alice", "UALICE0001", 1, "on it"),
    m("dana", "UDANA00001", 2, "APP-142 retries are really important, the acme demo is Thursday. Search filters can wait until next week."),
    m("dana", "UDANA00001", 26, "This week's plan: <https://claude.ai/artifact/0a1b2c3d-week-plan?share=K|roadmap>"),
  ].join("\\n\\n"), pagination_info: "" }));
}
// The Ask shots' tracker (fictional): two tickets waiting on the developer.
if (tool === "search_tickets") reply(JSON.stringify({ tickets: [
  { id: "T-7", title: "Review the retry limits for soft declines", status: "Waiting on alice", url: "https://tracker.example/T-7", due: "2026-03-03" },
  { id: "T-12", title: "Answer bob's question on the refund export", status: "Waiting on alice", url: "https://tracker.example/T-12" },
] }));
if (/search_users$/.test(tool)) reply(JSON.stringify({ results: "1. **alice** (UALICE0001)\\n2. **alicia** (UALICIA001)" }));
if (/search_channels$/.test(tool)) reply(JSON.stringify({ results: "- #planning (CPLAN00001)\\n- #plans-archive (CPLAN00002)\\n- #product-planning (CPLAN00003)" }));
// Compass's calendar place (over.calendar): the next days' meetings, one about tracked work, one that isn't.
if (/list-events$/.test(tool)) reply(JSON.stringify({ events: over.calendar ? [
  { summary: "acme demo: APP-142 retries", start: { dateTime: new Date(Date.now() + 2 * 86400_000).toISOString() }, attendees: [{ email: "dana@example.com" }, { email: "alice@example.com", self: true }, { email: "ops@acme.example" }] },
  { summary: "Team lunch", start: { dateTime: new Date(Date.now() + 86400_000).toISOString() }, attendees: [{ email: "dana@example.com" }, { email: "alice@example.com", self: true }] },
] : [] }));
if (tool === "notes-search") reply(JSON.stringify({ results: [{ id: "page-now", title: "Now", url: "https://notes.example/page-now" }, { id: "page-roadmap", title: "Q4 roadmap", url: "https://notes.example/page-roadmap" }] }));
if (tool === "notes-fetch") reply(JSON.stringify({ markdown: "# This week\\n\\n- ! renewal deck for acme\\n\\n# Later\\n\\nclean up the backlog" }));
reply("not available in the screenshot fixture", true);
`;
}

const msg = text => ({ item: { type: "assistant_message", text } });
const think = text => ({ item: { type: "reasoning", text } });
const bash = (command, output) => ({ item: { type: "tool_call", callId: `call-${command.length}-${output.length}`, name: "Bash", status: "completed", error: null, detail: { type: "shell", command, output } } });
const rpc = (name, input) => ({ rpc: name, input });

/**
 * The synthetic workspaces, oldest first. `minute` is when (after BASE) the workspace and its turn are created; the
 * browser shows BASE + VIEW. `prompt` is the developer's message; `steps` is the fixture agent's turn.
 */
const WORKSPACES = [
  { key: "theme", project: "web", after: "signoff", title: "Dark mode tokens", minute: 0, prompt: "WEB-9: move the dashboard to the new color tokens and ship it.",
    steps: [rpc("follow.enroll", { goal: "WEB-9 Dark mode color tokens" }), rpc("follow.register-pr", { repo: "example/web", number: 181, stack: "Dark mode tokens" }),
      bash("pnpm test --filter dashboard", "pass 128"), msg("Shipped in example/web#181. The dashboard uses the new tokens in both themes.")],
    done: "Dark mode tokens shipped in #181 and checked in both themes" },
  { key: "webhooks", project: "app", title: "Webhook signing", minute: 25, prompt: "APP-160: sign outgoing webhook payloads with HMAC and document the header.",
    steps: [rpc("follow.enroll", { goal: "APP-160 Sign webhook payloads" }), rpc("follow.register-pr", { repo: "example/app", number: 170, stack: "Webhook signing" }),
      bash("pnpm test webhooks", "pass 36"), msg("Opened example/app#170 and asked Ravi for review. The signature header is documented in docs/webhooks.md."),
      rpc("follow.needs-you", { kind: "review", ask: "Read the signature header docs in #170 before it merges" })] },
  { key: "email", project: "app", title: "Onboarding email", minute: 50, prompt: "APP-155: add the welcome email template and send it after sign-up.",
    steps: [rpc("follow.enroll", { goal: "APP-155 Welcome email after sign-up" }), rpc("follow.register-pr", { repo: "example/app", number: 160, stack: "Onboarding email" }),
      msg("Opened example/app#160 with the welcome template.")] },
  { key: "search", project: "web", title: "Search filters", minute: 80, prompt: "WEB-17: saved search filters. Run the staging migration when the PR is green.",
    steps: [rpc("follow.enroll", { goal: "WEB-17 Saved search filters" }), rpc("follow.register-pr", { repo: "example/web", number: 151, stack: "Search filters" }),
      bash("pnpm test search", "pass 54"), msg("The filters save and load, and tests pass. The new column needs migration 0042 on staging first."),
      { permission: { name: "Bash", title: "Run the staging migration", input: { command: "pnpm db:migrate --env staging --to 0042" } } }],
    waitFor: "permission" },
  { key: "audit", project: "web", title: "Audit log export", minute: 120, prompt: "WEB-21: export the audit log as CSV, streamed, with a date range.",
    steps: [rpc("follow.enroll", { goal: "WEB-21 Audit log CSV export" }), think("Stream rows so large ranges don't buffer in memory."), bash("pnpm test audit", "pass 12"), { hold: true }],
    waitFor: "running" },
  { key: "billing", project: "app", title: "Billing retries", minute: 140, prompt: "APP-142: retry failed charges with exponential backoff, then send the dunning email after the last retry.",
    steps: [
      rpc("follow.enroll", { goal: "APP-142 Retry failed charges with backoff and send the dunning email" }),
      rpc("follow.register-pr", { repo: "example/app", number: 141, stack: "Billing retries" }),
      rpc("follow.register-pr", { repo: "example/app", number: 142, stack: "Billing retries" }),
      rpc("follow.register-pr", { repo: "example/app", number: 143, stack: "Billing retries", parentNumber: 142 }),
      rpc("follow.obligation", { title: "Check retries in staging after the deploy", status: "waiting", afterPrs: ["example/app#143"] }),
      rpc("follow.obligation", { title: "Watch the dunning email rate for a day after the deploy", status: "waiting", afterPrs: ["example/app#143"] }),
      // Linked items: a spec (the agent's `spec` card; set_spec retired in 2.6) and what the agent linked, each with why (Linear keys are confirmed by the fake mcpproxy).
      rpc("follow.show", { id: "spec", title: "Charge retry spec", blocks: [{ type: "text", md: "Retry soft declines 3 times with backoff (1 h, 6 h, 24 h), then send the dunning email once." }, { type: "files", items: [{ url: "https://example.com/docs/billing/retry-spec", label: "Charge retry spec" }] }] }),
      rpc("follow.link-item", { ref: "APP-142", why: "The issue this workspace delivers" }),
      rpc("follow.link-item", { ref: "APP-139", why: "Retries must not double-charge; this was the last time they did" }),
      rpc("follow.link-item", { ref: "https://example.slack.com/archives/C0BILLING1/p1772614800000100", title: "#billing: which declines are soft?", why: "Where support asked for declined-card retries" }),
      rpc("follow.link-item", { ref: "https://example.com/docs/billing/retries", title: "Retry notes", why: "The backoff schedule and its limits" }),
      bash("pnpm test billing", "pass 87"),
      rpc("follow.ask-question", { title: "fail with card_declined retry", question: "Should charges that fail with card_declined retry, or only network failures?",
        options: [{ letter: "A", label: "Only network failures", consequence: "Today's behavior. Declined cards go straight to the dunning email." },
          { letter: "B", label: "Retry card_declined once after 24 hours", consequence: "Recovers some soft declines for one extra charge attempt per invoice." },
          { letter: "C", label: "Retry every failure with the same backoff", consequence: "Highest recovery, but card networks can flag repeated declines." }],
        recommend: "A", background: "card_declined is about 30% of failed charges. Soft declines often clear within a day; hard declines don't.",
        links: [{ path: "docs/billing/retries.md", label: "Retry notes" }], pr: "example/app#142" }),
      msg("The backoff is in example/app#142 and the dunning email in #143. Q1 asks whether declined cards should retry."),
      rpc("follow.needs-you", { kind: "decision", ask: "Pick whether declined cards retry", questions: ["Q1"] }),
      { gate: "billing" },
    ], worked: 4 },
  // The README lead shot's other groups: Waiting (signed off, PRs out), Later (snoozed), Fixing (a repair batch sent and
  // the agent on it). `after` runs once every PR snapshot is in.
  { key: "usage", project: "web", after: "signoff", title: "Usage dashboard", minute: 8, prompt: "WEB-30: charts for the usage dashboard. Keep the PR a draft until the design review.",
    steps: [rpc("follow.enroll", { goal: "WEB-30 Usage dashboard charts" }), rpc("follow.register-pr", { repo: "example/web", number: 212, stack: "Usage dashboard" }),
      msg("Opened example/web#212 as a draft until the design review.")] },
  { key: "invites", project: "app", after: "signoff", title: "Team invites", minute: 15, prompt: "APP-171: invite links for teams, valid for 7 days.",
    steps: [rpc("follow.enroll", { goal: "APP-171 Team invite links" }), rpc("follow.register-pr", { repo: "example/app", number: 191, stack: "Team invites" }),
      bash("pnpm test invites", "pass 41"), msg("Opened example/app#191. CI is running.")] },
  { key: "sso", project: "app", after: "signoff", title: "SSO login", minute: 35, prompt: "APP-176: SAML single sign-on. The provider first, then the login button.",
    steps: [rpc("follow.enroll", { goal: "APP-176 SAML single sign-on" }), rpc("follow.register-pr", { repo: "example/app", number: 195, stack: "SSO login" }),
      rpc("follow.register-pr", { repo: "example/app", number: 196, stack: "SSO login", parentNumber: 195 }),
      rpc("follow.obligation", { title: "Try the login on staging after the deploy", status: "waiting", afterPrs: ["example/app#196"] }),
      // A declared wait absorbs a finish that states no ask (in-flight-reads-waiting), so the row never flags: wait for
      // the turn only. Waiting on the flag raced the wait's refresh and timed out once it lost.
      msg("Opened example/app#195 and #196 for review.")], flag: false },
  { key: "push", project: "web", after: "snooze", title: "Push settings", minute: 60, prompt: "WEB-34: let people pick which push notifications they get.",
    steps: [rpc("follow.enroll", { goal: "WEB-34 Push notification settings" }), rpc("follow.register-pr", { repo: "example/web", number: 218, stack: "Push settings" }),
      rpc("follow.ask-question", { title: "Default for new accounts?", question: "Should new accounts start with every push notification on, or only mentions?",
        options: [{ letter: "A", label: "Only mentions", consequence: "Quiet by default; people opt in to the rest." }, { letter: "B", label: "Everything on", consequence: "Nothing missed, but more people turn push off entirely." }],
        recommend: "A", pr: "example/web#218" }),
      msg("example/web#218 is up. Q1 asks the default for new accounts."),
      rpc("follow.needs-you", { kind: "decision", ask: "Pick the default for new accounts", questions: ["Q1"] })] },
  { key: "csv", project: "web", title: "Contact import", minute: 95, prompt: "WEB-38: import contacts from a CSV, with a preview before saving.",
    steps: [rpc("follow.enroll", { goal: "WEB-38 Import contacts from CSV" }), rpc("follow.register-pr", { repo: "example/web", number: 224, stack: "Contact import" }),
      rpc("follow.ask-question", { title: "When a CSV row matches an existing contact", question: "When a CSV row matches an existing contact by email, should it update that contact or be skipped?",
        options: [{ letter: "A", label: "Update the existing contact", consequence: "The CSV wins; old values are overwritten." }, { letter: "B", label: "Skip the row", consequence: "Existing contacts never change; the preview lists what was skipped." }],
        recommend: "B", pr: "example/web#224" }),
      msg("The preview works in example/web#224. Q1 asks what to do with duplicates.")] },
  { key: "invoices", project: "app", after: "fix", title: "Invoice PDFs", minute: 105, prompt: "APP-182: render invoices as PDF and attach them to the receipt email.",
    steps: [rpc("follow.enroll", { goal: "APP-182 Invoice PDFs on the receipt email" }), rpc("follow.register-pr", { repo: "example/app", number: 188, stack: "Invoice PDFs" }),
      // The deploy frame's task: Invoice PDFs shows a repair going back to its agent and a task that waits on the deploy.
      rpc("follow.obligation", { title: "Send a test receipt from staging after the deploy", status: "waiting", afterPrs: ["example/app#188"] }),
      msg("Opened example/app#188.")] },
  { key: "views", project: "web", after: "fix", title: "Saved views", minute: 112, prompt: "WEB-41: save dashboard layouts as named views.",
    steps: [rpc("follow.enroll", { goal: "WEB-41 Saved dashboard views" }), rpc("follow.register-pr", { repo: "example/web", number: 205, stack: "Saved views" }),
      msg("Opened example/web#205.")] },
].sort((a, b) => a.minute - b.minute);

/**
 * sending only (Q51): an agent still mid-turn whose PR has a conflict and a thread, so its tasks wait in Sending for
 * the turn to end; Send now queues them for its end (Q96 = A). Saved views and Invoice PDFs are out with their agents; Onboarding email's tasks
 * wait on the developer (Needs you).
 */
const SENDING_STATES = [
  { key: "sd-busy", title: "Checkout copy", minute: 146, prompt: "APP-188: tighten the checkout button copy and keep the old string for the A/B test.", flag: false, waitFor: "running",
    steps: [rpc("follow.enroll", { goal: "APP-188 Checkout button copy" }), rpc("follow.register-pr", { repo: "example/app", number: 247, stack: "Checkout copy" }),
      think("Keep the old string behind the experiment flag."), bash("pnpm test checkout", "pass 18"), { hold: true }] },
  // Q96 = A: the main agent waits on a permission prompt, so its repair says so and offers Send now.
  { key: "sd-perm", title: "Refund reasons", minute: 148, prompt: "APP-190: add reason codes to refunds and backfill the old ones.", flag: false, waitFor: "permission",
    steps: [rpc("follow.enroll", { goal: "APP-190 Refund reason codes" }), rpc("follow.register-pr", { repo: "example/app", number: 248, stack: "Refund reasons" }),
      msg("Opened example/app#248. The backfill needs a one-off script on staging."),
      { permission: { name: "Bash", title: "Run the refund backfill on staging", input: { command: "pnpm refunds:backfill --env staging" } } }] },
  // Invariant 133: with Repairs at once at 1, Tax rates' agent works on the repair Auto-send sent (its turn held open),
  // so Coupon codes' repair waits for that turn.
  { key: "sd-hold", title: "Tax rates", minute: 149, prompt: "APP-192: read tax rates from the new rates table.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-192 Tax rates table" }), rpc("follow.register-pr", { repo: "example/app", number: 244, stack: "Tax rates" }), msg("Opened example/app#244.")] },
  { key: "sd-limit", title: "Coupon codes", minute: 152, prompt: "APP-194: let customers apply one coupon code at checkout.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-194 Coupon codes" }), rpc("follow.register-pr", { repo: "example/app", number: 245, stack: "Coupon codes" }), msg("Opened example/app#245.")] },
];

/**
 * batch-churn only (a-changed-review-updates-never-cancels): one workspace whose review keeps moving. batchChurnShots
 * drives it through the churn, the agent's "already on it" and the healed records an older release left.
 */
const BATCH_CHURN_STATES = [
  { key: "bc-review", title: "Webhook signatures", minute: 160, prompt: "APP-205: sign outgoing webhook payloads and document how receivers check them.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-205 Signed webhooks" }), rpc("follow.register-pr", { repo: "example/app", number: 270, stack: "Webhook signatures" }),
      rpc("follow.register-pr", { repo: "example/app", number: 271, stack: "Webhook docs" }), msg("Opened example/app#270 and #271. Sam is reviewing #270.")] },
];

/**
 * needs-you-states only (an-open-question-renders-once-per-surface, task asks): one workspace per Needs you state.
 * Billing retries above is the brief pointing at its own question.
 */
const ask = (title, question, options, recommend = "A") => rpc("follow.ask-question", { title, question, options: options.map((label, i) => ({ letter: "ABC"[i], label })), recommend });
const NEEDS_YOU_STATES = [
  { key: "ny-other", title: "Invoice exports", minute: 150, prompt: "APP-171: export invoices as a spreadsheet from the billing page.",
    steps: [rpc("follow.enroll", { goal: "APP-171 Invoice exports" }),
      ask("Export format", "Which format should the invoice export use?", ["CSV", "XLSX"]),
      msg("The export runs. Q1 asks which format; the bucket for large exports needs your approval."),
      rpc("follow.needs-you", { kind: "action", ask: "Approve the staging export bucket", context: "Large exports stream to a private bucket. It needs an owner's approval in the cloud console before the first run." })] },
  { key: "ny-two", title: "Rate limits", minute: 156, prompt: "APP-176: rate-limit the public API per API key.",
    steps: [rpc("follow.enroll", { goal: "APP-176 Rate-limit the public API" }),
      ask("Limit scope", "Should the limit apply per tenant or per API key?", ["Per tenant", "Per API key"]),
      ask("Over-limit response", "What should a request over the limit get?", ["429 with Retry-After", "Queue it for up to 5 seconds"]),
      msg("The limiter is in place behind a flag. Two choices decide how it behaves."),
      rpc("follow.needs-you", { kind: "decision", ask: "Pick how the rate limit applies", questions: ["Q1", "Q2"], context: "Both choices change what customers see when they hit the limit, so they go out together." })] },
  { key: "ny-lone", title: "Locale fallback", minute: 162, prompt: "WEB-30: fall back to the base language when a regional translation is missing.", flag: false,
    steps: [rpc("follow.enroll", { goal: "WEB-30 Locale fallback" }),
      ask("Missing keys", "When a key is missing in both the regional and the base language, what should show?", ["The English text", "The key itself"]),
      msg("The fallback chain is wired; Q1 is open.")] },
  { key: "ny-answered", title: "Receipt emails", minute: 168, prompt: "APP-180: send a receipt email after each successful charge.",
    steps: [rpc("follow.enroll", { goal: "APP-180 Receipt emails" }),
      ask("Receipt sender", "Which address should receipts come from?", ["billing@", "no-reply@"]),
      msg("The receipt template is ready. Q1 asks which sender."),
      rpc("follow.needs-you", { kind: "decision", ask: "Pick the receipt sender", questions: ["Q1"] })], answer: { questionId: "Q1", choice: "A" } },
  { key: "ny-tasks", title: "Usage alerts", minute: 174, prompt: "APP-185: email workspace admins when usage passes 80% of the plan.",
    steps: [rpc("follow.enroll", { goal: "APP-185 Usage alerts" }),
      rpc("follow.register-pr", { repo: "example/app", number: 232, stack: "Usage alerts" }),
      rpc("follow.obligation", { title: "Pick who gets usage alerts", status: "blocked", ask: "Should usage alerts go to the workspace owner only, or to every admin?", enable_follow_up: false }),
      rpc("follow.obligation", { title: "Wire alert thresholds", status: "blocked", evidence: "Waits for #232's review before the thresholds move to config", enable_follow_up: false }),
      rpc("follow.obligation", { title: "Check alert emails in staging", status: "waiting", afterPrs: ["example/app#232"] }),
      // due-by-fact: a task with no PRs says its re-check date (3 days out by default), and one past it reads Due.
      rpc("follow.obligation", { title: "Watch the next nightly usage roll-up", status: "pending" }),
      rpc("follow.obligation", { title: "Confirm the usage export with billing", status: "waiting", recheck: "2026-01-01", evidence: "Ask billing whether the CSV matches their ledger, then close this with their reply." }),
      // tasks-are-the-agent-s: one due task with the agent's note, and finished ones (they live in Activity).
      rpc("follow.obligation", { title: "Backfill alert history for existing plans", status: "pending", recheck: "2026-02-28", evidence: "Run the backfill once billing confirms the plan list; it takes about ten minutes." }),
      rpc("follow.obligation", { title: "Add the usage alert email template", status: "done", evidence: "The template is live in staging." }),
      rpc("follow.obligation", { title: "Drop the old usage banner", status: "waived", evidence: "Superseded by the alert emails." }),
      msg("Thresholds are in #232. One task needs your call on who gets the alerts.")], flag: false },
  // one-ask-one-item: a task blocked on something the developer does and reports back, and the turn's Action brief
  // about it: one Done card, carrying the brief's context, never a brief beside a "write the decision" card.
  { key: "ny-action", title: "Export layouts", minute: 186, prompt: "WEB-44: ship the export layout the design lead picks.",
    steps: [rpc("follow.enroll", { goal: "WEB-44 Export layouts" }),
      rpc("follow.obligation", { title: "Get alice's pick of the export layout", status: "blocked", ask: "Share the layout preview with alice and tell me when they've picked; I read the choice from the page.", enable_follow_up: false }),
      msg("Both layouts are on the preview page; the export ships whichever alice picks."),
      rpc("follow.needs-you", { kind: "action", ask: "Still needed: alice's pick on the layout preview", context: "Both layouts are built. Share the preview with alice; once they pick, the export ships that layout." })] },
  { key: "ny-person", title: "Webhook retries", minute: 180, prompt: "APP-195: retry failed invoice webhooks with backoff.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-195 Retry failed invoice webhooks" }),
      rpc("follow.register-pr", { repo: "example/app", number: 262, stack: "Webhook retries" }),
      msg("Retries with backoff are in #262.")] },
];

/**
 * scheduled-tasks only (a-scheduled-task-arrives-once-at-its-time): a workspace waiting on things Follow-up can't see,
 * each task with its own check-back time: one still to send, one sent and one that couldn't go (the start-up edit in
 * scheduledShots marks those two, as the worker would have).
 */
const SCHEDULED_STATES = [
  { key: "sc-registry", title: "Registry publish", minute: 178, prompt: "PKG-31: publish 1.4.0 and confirm the CDN serves it.", flag: false,
    steps: [rpc("follow.enroll", { goal: "PKG-31 Publish 1.4.0" }),
      rpc("follow.obligation", { title: "Recheck the CDN serves 1.4.0", status: "waiting", evidence: "Published 1.4.0 to the registry; the CDN usually lags 30-60 minutes.", trigger: { event: "at", inMinutes: 45 } }),
      rpc("follow.obligation", { title: "Tell the docs team 1.4.0 is out", status: "pending", trigger: { event: "at", inMinutes: 120 } }),
      rpc("follow.obligation", { title: "Rerun the smoke test on the mirror", status: "waiting", trigger: { event: "at", inMinutes: 240 } }),
      msg("1.4.0 is on the registry. I'll check the CDN at the scheduled time.")] },
];

/**
 * now-line only (the-line-takes-its-first-source): two running agents that stated what they're working on through
 * sync_workspace's milestone, one with its steps before and after ("2 of 4") and one without. The default set already
 * has the other two states: Invoice PDFs works on the repair Follow-up sent (after: "fix"), and Audit log export runs
 * without having stated anything.
 */
const NOW_LINE_STATES = [
  { key: "nl-steps", project: "app", title: "Charge retries", minute: 150, prompt: "APP-171: cap the gap between charge retries so a flaky gateway can't double-charge.", waitFor: "running",
    steps: [rpc("follow.enroll", { goal: "APP-171 Cap the retry gap" }),
      rpc("follow.sync", { summary: "Goal set; starting on the cap.", milestone: { now: "Capping the retry gap", done: ["Reading the gateway logs"], next: ["Shipping the fix", "Verifying in staging"] } }),
      think("Cap the gap at 45 s and test the boundary."), bash("pnpm test retry-policy", "pass 22"), { hold: true }] },
  { key: "nl-plain", project: "web", title: "Release train", minute: 155, prompt: "WEB-50: tag the beta and publish it.", waitFor: "running",
    steps: [rpc("follow.enroll", { goal: "WEB-50 Publish the beta" }), rpc("follow.sync", { summary: "Tagging the beta.", milestone: { now: "Releasing the beta" } }),
      bash("pnpm release --tag beta", "tagged v3.2.0-beta.1"), { hold: true }] },
];

/**
 * running-needs only (invariant 240, running-and-needs-you-are-separate): a workspace whose main agent's ask is open
 * while it and a second root agent run; a tracked workspace whose PR is ready to merge while its agent runs; an idle
 * Needs-you row; a plain Working row; and a Waiting row (signed off, its PR in review). Fictional data only.
 */
const RUNNING_NEEDS_STATES = [
  // Its turn ends with the review ask (the flag), then the second agent's message starts it again (runningNeedsShots).
  { key: "rn-busy", project: "app", title: "acme-refunds", minute: 150, prompt: "ACME-412: refund a single line of an invoice and record why.",
    // No tool step in this turn: an edit or command turn draws Follow-up's bookkeeping reminder, whose reply (no ask)
    // would replace the review brief, and a running agent outlives a finish that asked nothing.
    steps: [rpc("follow.enroll", { goal: "ACME-412 Line-item refunds" }),
      msg("Line-item refunds work behind a flag. The reason list needs your review before customers see it."),
      rpc("follow.needs-you", { kind: "review", ask: "Check the refund reason list before customers see it", context: "Seven reasons, from Damaged to Changed my mind; support asked for the list to stay short." })],
    helpers: [{ title: "Refund emails", prompt: "Write the refund confirmation email for line-item refunds.", waitFor: "running",
      steps: [think("One template, the refunded line and its reason at the top."), bash("pnpm test emails/refund", "pass 8"), { hold: true }] }] },
  { key: "rn-merge", project: "app", title: "acme-invoices", minute: 156, prompt: "ACME-418: partial refunds on split invoices, then backfill the old ones.", waitFor: "running", flag: false,
    steps: [rpc("follow.enroll", { goal: "ACME-418 Partial refunds on split invoices" }), rpc("follow.register-pr", { repo: "example/app", number: 377, stack: "Split invoices" }),
      think("#377 is approved; backfilling the 2025 invoices meanwhile."), bash("pnpm backfill:invoices --dry-run", "1,204 invoices to update"), { hold: true }] },
  { key: "rn-idle", project: "web", title: "acme-tax-rates", minute: 162, prompt: "ACME-425: show tax-inclusive prices for EU shoppers.",
    steps: [rpc("follow.enroll", { goal: "ACME-425 Tax-inclusive EU prices" }),
      ask("Rounding", "Round tax-inclusive prices per line or on the total?", ["Per line", "On the total"]),
      msg("Prices include VAT behind a flag. Q1 decides the rounding."),
      rpc("follow.needs-you", { kind: "decision", ask: "Pick how tax-inclusive prices round", questions: ["Q1"] })] },
  { key: "rn-working", project: "web", title: "acme-search", minute: 168, prompt: "ACME-429: typo-tolerant product search.", waitFor: "running", flag: false,
    steps: [rpc("follow.enroll", { goal: "ACME-429 Typo-tolerant search" }), think("Try edit distance 1 for short words, 2 past six letters."), bash("pnpm test search", "pass 41"), { hold: true }] },
  { key: "rn-waiting", project: "app", title: "acme-webhooks", minute: 174, prompt: "ACME-431: retry failed webhook deliveries with jitter.", after: "signoff",
    steps: [rpc("follow.enroll", { goal: "ACME-431 Webhook retries with jitter" }), rpc("follow.register-pr", { repo: "example/app", number: 383, stack: "Webhook retries" }),
      bash("pnpm test webhooks", "pass 19"), msg("Opened example/app#383; it waits on Ravi's review.")] },
];

/**
 * needs-you-rows only (invariant 249, one-ask-reads-the-same-everywhere; PR #498's seven items): an ask naming its own
 * PR (#461) beside that PR's chip; a question in the ops project, which Display's Project filter (app and web) hides; a
 * merged PR whose Done check is asked again (needsYouRowsShots); six workspaces whose conflicts predate Auto-send (the
 * fresh-install backlog); a decision brief over Q1 beside Q2; a review ask beside a conflict repair, and another
 * agent's note in the chat; an approved PR under a running agent; an open Action brief. Every name and number is invented.
 */
/**
 * chore-cards only (invariant 252, plain-words-are-drawn-never-stored): one workspace per chore card, reached the way a
 * user would reach it: a Done check waiting, one the agent couldn't confirm, one answered without a declaration, a
 * repair only a person can move, a stuck repair, and a pause after the developer's Stop. Every name is invented.
 */
const CHORE_STATES = [["cc-waiting", "Invoice export", 351], ["cc-blocked", "Share link expiry", 352], ["cc-settled", "Plan names", 353], ["cc-person", "Receipt storage", 354], ["cc-paused", "Webhook retries", 355], ["cc-stuck", "Cart cleanup", 356]]
  .map(([key, title, number], i) => ({ key, project: i % 2 ? "web" : "app", title, minute: 200 + i * 3, prompt: `${title}: finish #${number}.`, flag: false, after: "signoff",
    steps: [rpc("follow.enroll", { goal: title }), rpc("follow.register-pr", { repo: "example/app", number, stack: title }), msg(`Opened #${number} for ${title.toLowerCase()}.`)] }));
const NEEDS_YOU_ROWS_BACKLOG = [["acme-cart-cleanup", "Archive old carts nightly", 471], ["acme-plan-names", "Rename the plan tiers", 472], ["acme-shipping-quotes", "Cache shipping quotes", 473],
  ["acme-gift-cards", "Gift card balance page", 474], ["acme-order-notes", "Order notes in the admin", 475], ["acme-bulk-prices", "Bulk price edits", 476]];
const NEEDS_YOU_ROWS_STATES = [
  { key: "nr-chip", project: "app", title: "acme-payment-reminders", minute: 200, prompt: "ACME-510: remind customers three days before an invoice is due.",
    steps: [rpc("follow.enroll", { goal: "ACME-510 Payment reminders" }), rpc("follow.register-pr", { repo: "example/app", number: 461, stack: "Payment reminders" }),
      ask("Ship #461 now or wait for the reminder fix?", "Ship #461 now or wait for the reminder fix? The fix moves the send time to the customer's morning.", ["Ship #461 now", "Wait for the fix"]),
      msg("#461 is in review. Q1 decides whether it ships before the send-time fix.")] },
  { key: "nr-bg", project: "ops", title: "acme-nightly-export", minute: 203, prompt: "Run the nightly order export and tell me if anything needs a call.",
    steps: [rpc("follow.enroll", { goal: "Nightly order export" }), ask("Export window", "Run the nightly export at 02:00 or 04:00 UTC?", ["02:00 UTC", "04:00 UTC"]), msg("The export is ready; Q1 picks its window.")] },
  { key: "nr-finish", project: "app", title: "acme-coupon-expiry", minute: 206, prompt: "ACME-514: expire unused coupon codes after 90 days.", flag: false,
    steps: [rpc("follow.enroll", { goal: "ACME-514 Expire unused coupons" }), rpc("follow.register-pr", { repo: "example/app", number: 462, stack: "Coupon expiry" }),
      msg("#462 is merged; unused codes now expire after 90 days.")] },
  ...NEEDS_YOU_ROWS_BACKLOG.map(([title, goal, number], i) => ({ key: `nr-bl-${i + 1}`, project: i % 2 ? "web" : "app", title, minute: 209 + i * 2, prompt: `${goal}.`, after: "signoff", flag: false,
    steps: [rpc("follow.enroll", { goal }), rpc("follow.register-pr", { repo: "example/app", number, stack: goal }), msg(`Opened #${number}.`)] })),
  { key: "nr-decision", project: "web", title: "acme-shipping-rules", minute: 224, prompt: "ACME-518: free shipping rules per region.",
    steps: [rpc("follow.enroll", { goal: "ACME-518 Free shipping by region" }),
      ask("Free shipping threshold", "Free shipping from 50 EUR in every EU country, or per country?", ["One EU threshold", "Per country"]),
      ask("Islands", "Do the Canary Islands get free shipping?", ["Yes", "No"]),
      msg("Rules are in behind a flag. Q1 sets the threshold; Q2 is the islands."),
      rpc("follow.needs-you", { kind: "decision", ask: "Pick the free shipping threshold", questions: ["Q1"] })] },
  { key: "nr-review", project: "app", title: "acme-invoice-pdf", minute: 228, prompt: "ACME-522: render invoice PDFs with the new letterhead.",
    steps: [rpc("follow.enroll", { goal: "ACME-522 Invoice PDF letterhead" }), rpc("follow.register-pr", { repo: "example/app", number: 477, stack: "Invoice letterhead" }),
      msg("#477 renders the new letterhead. A sample PDF is in the PR."),
      rpc("follow.needs-you", { kind: "review", ask: "Check the letterhead on a sample invoice PDF", context: "Logo top left, the address block under it; finance asked for the VAT number in the footer." })],
    helpers: [{ title: "Letterhead assets", prompt: "Export the new logo as SVG and PNG for the invoice PDF.", steps: [bash("pnpm assets:export logo", "logo.svg, logo@2x.png"), msg("Logo files exported.")] }] },
  { key: "nr-merge", project: "web", title: "acme-split-shipments", minute: 232, prompt: "ACME-526: split shipments across warehouses, then backfill open orders.", waitFor: "running", flag: false,
    steps: [rpc("follow.enroll", { goal: "ACME-526 Split shipments" }), rpc("follow.register-pr", { repo: "example/app", number: 478, stack: "Split shipments" }),
      think("#478 is approved; backfilling open orders meanwhile."), bash("pnpm backfill:shipments --dry-run", "318 orders to split"), { hold: true }] },
  { key: "nr-action", project: "app", title: "acme-reminder-emails", minute: 236, prompt: "ACME-530: the reminder email schedule.",
    steps: [rpc("follow.enroll", { goal: "ACME-530 Reminder email schedule" }), rpc("follow.register-pr", { repo: "example/app", number: 479, stack: "Reminder schedule" }),
      msg("#479 moves reminders to 09:00 in the customer's time zone."),
      rpc("follow.needs-you", { kind: "action", ask: "Check the reminder emails in production after #479", context: "Send yourself a test reminder from the admin once #479 deploys; it should arrive at 09:00 your time." })] },
  // An approved, green PR and an Action that names it, the main agent's turn over: Merge, Ready to finish and the Action.
  { key: "nr-trial", project: "app", title: "Trial pauses", minute: 240, prompt: "APP-254: pause a trial when its card is declined instead of cancelling it.",
    steps: [rpc("follow.enroll", { goal: "APP-254 Trial pauses" }), rpc("follow.register-pr", { repo: "example/app", number: 341, stack: "Trial pauses" }),
      msg("Opened example/app#341; Ravi approved it and checks are green."),
      rpc("follow.needs-you", { kind: "action", ask: "Merge #341 so declined trials pause from tomorrow", links: [{ label: "PR", pr: "example/app#341" }] })] },

];

/**
 * progress only (docs/progress.md): workspaces whose
 * main agents keep a run in Progress (installed beside Follow-up; its file is written by seedProgress, in Progress's own
 * format). Fictional data only (Acme shop).
 */
const PROGRESS_STATES = [
  { key: "pg-coupons", project: "app", flag: false, title: "Acme checkout coupons", minute: 161, prompt: "Acme shop checkout: coupon codes at checkout. Keep the run in Progress.",
    steps: [rpc("follow.enroll", { goal: "Acme shop checkout: coupon codes" }), rpc("follow.register-pr", { repo: "example/app", number: 260, stack: "Checkout coupons" }),
      // A milestone left from before the run: the run's ticket and count win while the run is open (walk 11).
      rpc("follow.sync", { summary: "Coupon model done.", milestone: { now: "Wiring the coupon API", done: ["Coupon model"], next: ["Checkout UI", "Emails"] } }),
      msg("Tickets 01 and 02 are done and Ticket 03 is underway. Open in Progress: Q1, coupons on sale items; I'm holding the pricing part until you answer. Ticket 04 is blocked: the sandbox gateway rejects every test card.")] },
  { key: "pg-emails", project: "app", flag: false, title: "Acme order emails", minute: 163, prompt: "Acme shop: order confirmation and receipt emails. Keep the run in Progress.", waitFor: "running",
    steps: [rpc("follow.enroll", { goal: "Acme shop: order emails" }), think("Receipt template next: totals, tax lines, the coupon line."), bash("pnpm test emails", "pass 31"), { hold: true }] },
  { key: "pg-search", project: "app", title: "Acme search filters", minute: 165, prompt: "Acme shop: search filters for size, color and price. Keep the run in Progress.",
    steps: [rpc("follow.enroll", { goal: "Acme shop: search filters" }), msg("The Progress run is finished: all four tickets are done.")] },
  { key: "pg-address", project: "app", flag: false, title: "Acme address book", minute: 167, prompt: "Acme shop: saved addresses for returning customers. Keep the run in Progress.",
    steps: [rpc("follow.enroll", { goal: "Acme shop: saved addresses" }), msg("Open in Progress: Q1, which address autocomplete to use. I'm working on the address list meanwhile.")] },
  { key: "pg-returns", project: "app", flag: false, title: "Acme returns", minute: 168, prompt: "Acme shop: returns and refunds. Keep the run in Progress.",
    steps: [rpc("follow.enroll", { goal: "Acme shop: returns" }), msg("Open in Progress: Q1, who pays return shipping. I'm on the return labels meanwhile.")] },
  { key: "pg-gift", project: "app", flag: false, title: "Acme gift cards", minute: 169, prompt: "Acme shop: gift cards at checkout. Keep the run in Progress.",
    steps: [rpc("follow.enroll", { goal: "Acme shop: gift cards" }), msg("Four open questions in Progress, Q1 to Q4: gift card amounts for each region. Working on the balance page meanwhile.")] },
];

/**
 * Progress's own lines (v1, stamped with the Paseo workspace like Progress 1.17), for the folder the fixture's app
 * project shares. `write(key, ws)` adds a workspace's run right after it is created, before its agent's turn, as the
 * agent's own progress_* calls would; `finish` writes Progress's answer queue and settings mirror.
 */
/**
 * Scrolls setup's step to its end and keeps it there: the step's rows load late (the checks, the helper models) and
 * grow or re-render it, so scroll until two reads in a row sit at the bottom of a height that stopped changing.
 */
async function scrollStepToEnd(page) {
  // The scroller is the step's own: the nearest scrolling ancestor of its last line ("Settings → Chats & display"), so
  // it is found the same way in the desktop dialog and in Paseo's phone sheet (which is no [role="dialog"]).
  // scrollTop, never el.scrollTo(0, y): React Native Web replaces a ScrollView node's scrollTo with its own
  // scrollTo({ x, y }), so scrollTo(0, y) reads as no position and scrolls to the top. Every setup-end frame before
  // this was taken at the top for that reason.
  const scrollTo = end => page.evaluate(end => {
    const last = [...document.querySelectorAll("*")].filter(e => e.childElementCount === 0 && e.textContent.includes("Settings → Chats & display") && e.getClientRects().length).at(-1);
    if (!last) throw new Error("scrollStepToEnd: the step's last line isn't showing");
    let el = last.parentElement;
    while (el && !(el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
    if (!el) throw new Error("scrollStepToEnd: setup's step has nothing to scroll");
    if (end) el.scrollTop = el.scrollHeight;
    return { h: el.scrollHeight, bottom: Math.round(el.scrollTop + el.clientHeight) };
  }, end);
  for (let i = 0; i < 12; i++) {
    const at = await scrollTo(true);
    await page.waitForTimeout(400);
    const again = await scrollTo(false);
    if (again.h === at.h && again.bottom >= again.h - 2) break;
  }
  // The capture blurs focus; keep it where it is so the popup's focus handling has nothing to move.
  page.keepFocus = true;
  await page.waitForTimeout(800);
  const end = await scrollTo(false);
  if (end.bottom < end.h - 2) throw new Error(`scrollStepToEnd: the step is at ${end.bottom}px of ${end.h}px, not its end`);
}

async function progressSeeder({ home, root }) {
  const { createHash } = await import("node:crypto");
  const real = await fs.realpath(root);
  const state = join(home, ".local", "state", "paseo-progress");
  const dir = join(state, `${real.split("/").pop()}-${createHash("sha1").update(real).digest("hex").slice(0, 8)}`);
  await fs.mkdir(dir, { recursive: true });
  const ids = {};
  const out = async (key, minute, type, fields = {}) => { const w = ids[key]; await fs.appendFile(join(dir, "progress.jsonl"), JSON.stringify({ v: 1, ts: new Date(at(minute)).toISOString(), by: w.agentId, ws: w.workspaceId, type, ...fields }) + "\n"); };
  const tickets = async (key, minute, list) => { for (const [i, [id, title, status, est = 45]] of list.entries()) await out(key, minute + i * 0.1, "ticket.add", { id, title, estimateMin: est, ...(status ? { status } : {}) }); };
  const RUNS = {
    // Acme checkout coupons: 6 tickets, 2 done, Ticket 03 working, Ticket 04 blocked, Q1 open, two deliverables.
    "pg-coupons": async m => {
      await out("pg-coupons", m, "run.start", { title: "Checkout coupons", subtitle: "Coupon codes, the coupon field, payment retries" });
      await tickets("pg-coupons", m + 0.1, [["T01", "Ticket 01: Coupon model", "done"], ["T02", "Ticket 02: Coupon API", "done"], ["T03", "Ticket 03: Coupon field", "working"], ["T04", "Ticket 04: Payment retries", "working", 20], ["T05", "Ticket 05: Coupon emails"], ["T06", "Ticket 06: Accessibility pass"]]);
      await out("pg-coupons", m + 0.8, "deliverable.add", { id: "D1", title: "Checkout report", path: "docs/checkout-report.md", ticket: "T02", kind: "report" });
      await out("pg-coupons", m + 0.9, "deliverable.add", { id: "D2", title: "Coupon field mock", path: "docs/coupon-field.png", ticket: "T03", kind: "screenshot" });
      await out("pg-coupons", m + 1, "ticket.update", { id: "T04", status: "blocked", note: "The sandbox payment gateway rejects every test card since this morning." });
      await out("pg-coupons", m + 1.2, "question.ask", { id: "Q1", title: "Coupons on sale items", question: "Should a coupon apply to items that are already on sale?", mode: "work-around", ticket: "T03", recommend: "A",
        options: [{ letter: "A", label: "Never stack", consequence: "Simplest; matches the coupon rules doc" }, { letter: "B", label: "Stack, capped at 30% off", consequence: "Needs a cap check at payment" }] });
    },
    // Acme order emails: 4 tickets, 1 done, Ticket 02 working, the agent mid-turn.
    "pg-emails": async m => { await out("pg-emails", m, "run.start", { title: "Order emails" }); await tickets("pg-emails", m + 0.1, [["T01", "Ticket 01: Confirmation email", "done"], ["T02", "Ticket 02: Receipt template", "working"], ["T03", "Ticket 03: Shipping updates"], ["T04", "Ticket 04: Plain-text versions"]]); },
    // Acme search filters: finished.
    "pg-search": async m => {
      await out("pg-search", m, "run.start", { title: "Search filters" });
      await tickets("pg-search", m + 0.1, [["T01", "Ticket 01: Size filter", "done"], ["T02", "Ticket 02: Color filter", "done"], ["T03", "Ticket 03: Price range", "done"], ["T04", "Ticket 04: Filter chips", "done"]]);
      await out("pg-search", m + 0.8, "run.finish", { outcome: "All four filters ship behind the search flag." });
    },
    // Acme address book: Q1, answered in Progress's own pill (finish writes answers.json).
    "pg-address": async m => {
      await out("pg-address", m, "run.start", { title: "Saved addresses" });
      await tickets("pg-address", m + 0.1, [["T01", "Ticket 01: Address list", "working"], ["T02", "Ticket 02: Address autocomplete"], ["T03", "Ticket 03: Default address"]]);
      await out("pg-address", m + 0.5, "question.ask", { id: "Q1", title: "Address autocomplete", question: "Which address autocomplete should saved addresses use?", mode: "work-around", ticket: "T02", recommend: "A",
        options: [{ letter: "A", label: "Browser autofill only", consequence: "No new vendor; weaker on mobile" }, { letter: "B", label: "Acme Maps autocomplete", consequence: "Better entry; a new API key and cost" }] });
    },
    // Acme returns: one open Progress question and nothing else, so the chat's card names it.
    "pg-returns": async m => {
      await out("pg-returns", m, "run.start", { title: "Returns" });
      await tickets("pg-returns", m + 0.1, [["T01", "Ticket 01: Return reasons", "done"], ["T02", "Ticket 02: Return labels", "working"], ["T03", "Ticket 03: Refund emails"]]);
      await out("pg-returns", m + 0.5, "question.ask", { id: "Q1", title: "Who pays return shipping", question: "Who pays for return shipping on a change of mind?", mode: "work-around", ticket: "T02", recommend: "A",
        options: [{ letter: "A", label: "The customer", consequence: "Deducted from the refund" }, { letter: "B", label: "The shop", consequence: "A free label in every return" }] });
    },
    // Acme gift cards: four open questions, one per answer-flow render.
    "pg-gift": async m => {
      await out("pg-gift", m, "run.start", { title: "Gift cards" });
      await tickets("pg-gift", m + 0.1, [["T01", "Ticket 01: Gift card amounts", "working"], ["T02", "Ticket 02: Balance page"], ["T03", "Ticket 03: Redeem at checkout"]]);
      for (const [i, region] of ["North America", "Europe", "Asia Pacific", "Latin America"].entries()) await out("pg-gift", m + 0.5 + i * 0.1, "question.ask", { id: `Q${i + 1}`, title: `Gift card amounts in ${region}`, question: `Which fixed amounts should gift cards offer in ${region}?`, mode: "work-around", ticket: "T01", recommend: "A",
        options: [{ letter: "A", label: "Three amounts: 25, 50, 100", consequence: "Matches the store's current cards" }, { letter: "B", label: "Any amount from 10 to 500", consequence: "Needs an amount field and limits" }] });
    },
  };
  return {
    dir,
    write: async (key, ws, minute) => { ids[key] = ws; await RUNS[key]?.(minute); },
    append: (key, minute, type, fields) => out(key, minute, type, fields),
    finish: async () => {
      const address = ids["pg-address"];
      await fs.writeFile(join(state, "answers.json"), JSON.stringify(address ? [{ root: real, workspaceId: address.workspaceId, questionId: "Q1", askedAt: new Date(at(PROGRESS_STATES.find(s => s.key === "pg-address").minute + 1)).toISOString(), answer: { choice: "A" }, state: "sent" }] : []) + "\n");
      await fs.writeFile(join(state, "settings.json"), JSON.stringify({ questionMode: "work-around" }) + "\n");
    },
  };
}

/**
 * The Progress renders (`--only progress`): every state of the design, desktop and 390x844, light and dark, named
 * <state>-<desktop|phone>-<light|dark>. Each phone shot fails when the page scrolls sideways.
 */
async function progressShots({ shoot: shootAll, call, seeded, progress, cli }) {
  // `--progress-from <state>`: skip the page work before that state (the server steps between still run), to re-shoot
  // the scene's tail without its first 20 minutes.
  let skipping = !!arg("--progress-from");
  const startAt = state => { if (skipping && state === arg("--progress-from")) skipping = false; return !skipping; };
  const shoot = (name, ...rest) => startAt(name.replace(/-(desktop|phone)-(light|dark)$/, "")) ? shootAll(name, ...rest) : undefined;
  const TALL = { width: DESKTOP.width, height: 1000 };
  const spec = key => PROGRESS_STATES.find(s => s.key === key);
  const wsOf = key => seeded.workspaces.find(w => w.key === key);
  const vis = (page, text) => page.getByText(text).filter({ visible: true }).first();
  // A line that may sit below the fold: wait for it in the page, then scroll it to the middle.
  const reveal = async (page, text, block = "center") => { const el = page.getByText(text).last(); await el.waitFor({ state: "attached", timeout: 60_000 }); await el.evaluate((n, b) => n.scrollIntoView({ block: b }), block); await page.waitForTimeout(400); };
  const noSideways = async (page, name) => { const w = await page.evaluate(() => document.documentElement.scrollWidth); if (w > PHONE.width) throw new Error(`${name} scrolls sideways (${w}px)`); };
  const each = async (state, drive, { tall = false } = {}) => {
    if (!startAt(state)) return;
    for (const theme of ["light", "dark"]) for (const device of ["desktop", "phone"]) {
      const name = `${state}-${device}-${theme}`;
      await shoot(name, device === "phone" ? PHONE : tall ? TALL : DESKTOP, theme, async page => {
        await drive(page, device === "phone");
        if (device === "phone") await noSideways(page, name);
        await page.waitForTimeout(500);
      });
    }
  };
  const refresh = async () => { await call("follow.refresh", {}); await new Promise(r => setTimeout(r, 1500)); };
  // The daemon's clock crawls (setDaemonClock), so time-gated reads (the owner's plugin row, once a minute) step it.
  const stepClock = async ms => { const c = JSON.parse(await fs.readFile(clockFile, "utf8")); await setDaemonClock(Math.round(c.fake + (Date.now() - c.real) * c.rate) + ms); };
  const home = async (page, phone) => { await openHome(page); if (phone) await page.setViewportSize(PHONE); };
  const selectRow = async (page, phone, title) => {
    await home(page, phone);
    await (await homeRow(page, title)).click();
    await page.waitForTimeout(800);
  };
  // The workspace view: on desktop the chat's Follow-up tab beside it; on a phone Home's row opens it.
  const view = async (page, phone, key, wait) => {
    if (phone) { await selectRow(page, true, spec(key).title); }
    else { await page.setViewportSize(TALL); await openChat(page, spec(key).title, spec(key).prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); }
    if (wait) await reveal(page, wait);
  };
  await refresh();

  // The first time: Home's notice line, then Got it (once per host).
  await each("notice", async (page, phone) => { await home(page, phone); await vis(page, /^Progress runs show here now/).waitFor({ timeout: 60_000 }); });
  // Got it always runs (even under --progress-from), so later Home shots never carry the notice.
  await shootAll("progress-gotit-scratch", DESKTOP, "light", async page => { await openHome(page); await vis(page, "Got it").click(); await vis(page, /^Progress runs show here now/).waitFor({ state: "hidden" }); });

  // Home: every workspace's run on its agent line, Progress Q1 in Needs you.
  await each("home", async (page, phone) => { await home(page, phone); await page.getByText(/Ticket 02: Receipt template/).first().waitFor({ state: "attached", timeout: 60_000 }); });
  // An idle agent waiting on a Progress question, selected on Home.
  await each("idle-waiting", async (page, phone) => { await selectRow(page, phone, spec("pg-coupons").title); await reveal(page, /waiting on your answer to Progress Q1/i, "nearest"); });
  // The workspace view: agent line, Needs you with Progress Q1, the stuck item, the outputs card.
  await each("workspace", async (page, phone) => { await view(page, phone, "pg-coupons", /Stuck · Ticket 04/); }, { tall: true });
  // Catch up's Progress card.
  await each("catch-up", async (page, phone) => {
    await home(page, phone);
    await page.getByRole("button", { name: /^Catch up on \d+ asks? that need you/ }).filter({ visible: true }).first().click();
    for (let i = 0; i < 20 && !await vis(page, /Should a coupon apply to items that are already on sale/).isVisible().catch(() => false); i++) { if (phone) await page.getByRole("button", { name: /^Skip (?!workspace)/ }).filter({ visible: true }).last().click(); else await page.keyboard.press("j"); await page.waitForTimeout(600); }
    await vis(page, /Should a coupon apply to items that are already on sale/).waitFor({ timeout: 10_000 });
  });
  // Answered in Progress: Address book's Q1, out of the count.
  await each("answered-in-progress", async (page, phone) => { await view(page, phone, "pg-address", /Q1 answered in Progress/); }, { tall: true });
  // Settings → Agents: the switch and the Questions line.
  await each("settings", async (page, phone) => { if (phone) await page.setViewportSize(PHONE); await openSettingsAt(page, "agents"); await vis(page, "Show Progress runs").waitFor({ timeout: 60_000 }); await vis(page, "Show Progress runs").evaluate(el => el.scrollIntoView({ block: "center" })); });
  // The chat: both pills, Follow-up's not listing Progress Q1; the brief card says whose question it waits on.
  await each("chat", async (page, phone) => {
    await openChat(page, spec("pg-returns").title, spec("pg-returns").prompt);
    if (phone) await page.setViewportSize(PHONE);
    await reveal(page, /Waiting on your answer to Progress Q1/);
    { const v = page.viewportSize(); await page.mouse.move(v.width - 4, Math.round(v.height / 2)); await page.waitForTimeout(600); }
  });
  await each("chat-pill", async (page, phone) => {
    await openChat(page, spec("pg-coupons").title, spec("pg-coupons").prompt);
    if (phone) await page.setViewportSize(PHONE);
    await page.getByRole("button", { name: /^Follow-up · / }).filter({ visible: true }).first().click();
    await page.waitForTimeout(1200);
  });
  // A finished run: "Progress run finished · 4 of 4 done" until the next turn; on Home's Finished row, said once.
  await each("finished", async (page, phone) => { await selectRow(page, phone, spec("pg-search").title); await reveal(page, /Progress run finished/i); });
  await each("finished-row", async (page, phone) => {
    await home(page, phone); await vis(page, /Progress run · 4 of 4 done/).waitFor({ timeout: 60_000 });
    if (await page.getByText(/^Progress run finished/).filter({ visible: true }).count()) throw new Error("Finished said twice on Home's row");
  });
  // Activity: the run's start and finish rows.
  await each("activity", async (page, phone) => { await view(page, phone, "pg-search"); await reveal(page, /^Activity$/, "start"); const more = page.getByText(/^Show all \d+$/).filter({ visible: true }).last(); if (await more.isVisible().catch(() => false)) await more.click(); await reveal(page, /Progress: Search filters finished/); }, { tall: true });
  // Remove on a stuck item: hidden in Follow-up only, and the toast says Progress still shows it open.
  await shoot("remove-stuck-desktop-light", TALL, "light", async page => {
    await view(page, false, "pg-coupons", /Stuck · Ticket 04/);
    await vis(page, /Stuck · Ticket 04/).hover();
    await page.getByRole("button", { name: /^Remove Stuck · Ticket 04/ }).filter({ visible: true }).first().click();
    await page.getByText("Remove", { exact: true }).filter({ visible: true }).last().click();
    await vis(page, /Progress still shows it open/).waitFor({ timeout: 20_000 });
  });
  await call("follow.dismiss", { workspaceId: wsOf("pg-coupons").workspaceId, key: "stuck:blocked:T04", undo: true }).catch(() => null);
  // An answer sent from Follow-up that Progress still shows open after the agent's next turn comes back once.
  await call("follow.answer-question", { workspaceId: wsOf("pg-returns").workspaceId, questionId: "Progress Q1", choice: "A", action: "send" });
  let back = null;
  for (let i = 0; i < 30 && !back?.comeback; i++) { await stepClock(5_000); await refresh(); back = (await call("follow.get", { workspaceId: wsOf("pg-returns").workspaceId }))?.workspace?.outsideAnswers?.[0] ?? null; }
  if (back?.comeback) await each("comeback", async (page, phone) => { await view(page, phone, "pg-returns", /Progress still shows it open/); }, { tall: true });
  else console.log(`[shots] comeback not shot: no comeback after the send (${JSON.stringify(back?.answer?.delivery ?? null)})`);
  // Progress disabled: its own pill is gone from the chat, so Follow-up's pill lists Progress Q1 (read within a minute).
  await cli("plugin", "disable", "progress");
  await stepClock(61_000);
  let ownerOn;
  for (let i = 0; i < 20 && ownerOn !== false; i++) { await refresh(); ownerOn = (await call("follow.get", { workspaceId: wsOf("pg-coupons").workspaceId }))?.workspace?.outsideRun?.ownerOn; if (ownerOn !== false) await new Promise(r => setTimeout(r, 1500)); }
  if (ownerOn !== false) throw new Error(`Progress disabled, but the run still reads ownerOn=${ownerOn}; plugin ls: ${JSON.stringify((await cli("plugin", "ls")))}`);
  await each("chat-pill-owner-off", async (page, phone) => {
    await openChat(page, spec("pg-coupons").title, spec("pg-coupons").prompt);
    if (phone) await page.setViewportSize(PHONE);
    await page.getByRole("button", { name: /^Follow-up · / }).filter({ visible: true }).first().click();
    // The popover's own stepper (the brief card above also names Q1): its first option.
    await vis(page, "Never stack").waitFor({ timeout: 30_000 });
  });
  await cli("plugin", "enable", "progress");
  await stepClock(61_000); await refresh();

  // Answering a Progress question in Follow-up: Sending (the toast; the row leaves Needs you at once), then gone for
  // good once the agent records it in Progress. Each width sends its own question, so each shows the real Sending.
  let n = 0;
  for (const theme of ["light", "dark"]) for (const device of ["desktop", "phone"]) {
    n++;
    const q = `Gift card amounts in ${["North America", "Europe", "Asia Pacific", "Latin America"][n - 1]}`;
    await shoot(`answer-sending-${device}-${theme}`, device === "phone" ? PHONE : TALL, theme, async page => {
      await view(page, device === "phone", "pg-gift", q);
      const opt = vis(page, "Three amounts: 25, 50, 100");
      if (!(await opt.isVisible().catch(() => false))) { await vis(page, q).click(); await page.waitForTimeout(500); }
      await opt.click();
      await page.getByRole("button", { name: /^Send/ }).filter({ visible: true }).first().click();
      await vis(page, /^Sending/).waitFor({ timeout: 20_000 });
      if (device === "phone") await noSideways(page, "answer-sending");
    });
    // The agent records it the way Progress does (question.answer), and Follow-up's next read drops the ask.
    await progress.append("pg-gift", 175 + n, "question.answer", { id: `Q${n}`, choice: "A" });
    await refresh();
    await shoot(`answer-gone-${device}-${theme}`, device === "phone" ? PHONE : TALL, theme, async page => {
      await view(page, device === "phone", "pg-gift");
      await page.waitForTimeout(1500);
      if (await vis(page, q).isVisible().catch(() => false)) throw new Error(`${q} still shows after the agent recorded it`);
      if (device === "phone") await noSideways(page, "answer-gone");
    });
  }

  // Off: Settings → Agents → Show Progress runs off. Every Progress line and item leaves; Progress is untouched.
  await call("follow.set-outside-runs", { progress: false });
  await refresh(); await refresh();
  await each("off", async (page, phone) => { await home(page, phone); await vis(page, "Acme checkout coupons").waitFor({ timeout: 60_000 }); await page.waitForTimeout(1000); if (await vis(page, /Ticket 03: Coupon field/).isVisible().catch(() => false)) throw new Error("off still shows the run"); });
  await each("off-settings", async (page, phone) => { if (phone) await page.setViewportSize(PHONE); await openSettingsAt(page, "agents"); await vis(page, "Show Progress runs").waitFor({ timeout: 60_000 }); await vis(page, "Show Progress runs").evaluate(el => el.scrollIntoView({ block: "center" })); });
  // Unknown format: a line from a newer Progress turns the reader off and says so (last: it latches for the worker).
  await call("follow.set-outside-runs", { progress: true });
  await progress.append("pg-coupons", 179, "ticker.set", { text: "x" });
  await fs.appendFile(join(progress.dir, "progress.jsonl"), JSON.stringify({ v: 2, ts: new Date(at(179.5)).toISOString(), type: "run.start", title: "Newer format" }) + "\n");
  await refresh(); await refresh();
  await each("unknown-format", async (page, phone) => { if (phone) await page.setViewportSize(PHONE); await openSettingsAt(page, "agents"); await vis(page, /file format changed, so Follow-up stopped showing Progress runs/).waitFor({ timeout: 60_000 }); await vis(page, "Show Progress runs").evaluate(el => el.scrollIntoView({ block: "center" })); });
  await each("unknown-format-notice", async (page, phone) => { await home(page, phone); await vis(page, /^Follow-up stopped showing Progress runs/).waitFor({ timeout: 60_000 }); });
}

/**
 * peek only (a-peek-is-bounded-and-never-wakes): agents whose turn the peek shows. A live run with a running step, a
 * waiting permission, and a finished turn with a failed step. Fictional repositories only.
 */
const tool = (name, detail, status = "completed") => ({ item: { type: "tool_call", callId: `call-${name}-${JSON.stringify(detail).length}-${status}`, name, status, error: status === "failed" ? { message: "exit 1" } : null, detail } });
/**
 * Recent steps with Markdown (`--only steps-md`): an agent reply in the Markdown agents write (inline code, bold, a
 * list, a link, a code block with a long line, a quote) and a developer message with inline code, so the shots show
 * it formatted, wrapped inside the step and never wider than the view.
 */
const STEPS_MD_STATES = [
  { key: "md-reply", project: "app", title: "Retry queue backoff", minute: 163, prompt: "APP-220: make `RetryQueue` back off **exponentially** and rebase on `main` when done.",
    steps: [rpc("follow.enroll", { goal: "APP-220 Exponential backoff in the retry queue" }), rpc("follow.register-pr", { repo: "example/app", number: 271, stack: "Retry backoff" }),
      bash("pnpm test retry-queue", "pass 18"),
      // Agent text outside the Chat section (agent-text-renders-its-markdown): a question's title and body, a task
      // done with its note, all with inline code and bold around code.
      ask("Default for `maxBackoffMs`", "Which cap should **`maxBackoffMs`** default to? Both keep `RetryQueue` under the gateway's limit.", ["`30_000` ms", "`60_000` ms"]),
      rpc("follow.obligation", { title: "Cap `RetryQueue` at `maxBackoffMs`", status: "done", evidence: "Ran **`pnpm test retry-queue`**: 18 pass, the cap holds." }),
      msg([
        "Rebased `feat/retry-backoff` onto `main` and pushed. **Checks are green** on example/app#271.",
        "",
        "What changed:",
        "- **`retry-backoff`** ships behind the `BACKOFF_V2` flag",
        "- `RetryQueue` now backs off *exponentially*: 1 s, 2 s, 4 s, capped at `maxBackoffMs`",
        "- New test for the cap: [retry-queue.test.ts](https://github.com/example/app/blob/main/src/billing/retry-queue.test.ts)",
        "",
        "```sh",
        "pnpm test retry-queue --reporter=dot --runInBand --testNamePattern='caps the gap between retries at maxBackoffMs'",
        "```",
        "",
        "> Dana asked for the cap in review.",
      ].join("\n"))] },
];
/**
 * A question with a numbered list (`--only md-list`, rich-text-caller-style-is-the-outer-box): the question card draws
 * RichText with `flex: 1`, and each item's words must start right after its number, nested bullets the same.
 */
const MD_LIST_STATES = [
  { key: "md-list", project: "app", title: "Ledger table move", minute: 199, prompt: "APP-231: move the ledger tables to the new cluster.",
    steps: [rpc("follow.enroll", { goal: "APP-231 Move the ledger tables" }),
      ask("Migration order", [
        "Which order should the move run in? Both keep writes up the whole time.",
        "",
        "1. Move the `acme-billing` tables first",
        "   - the invoice index rebuilds overnight",
        "   - reads stay on the old replica until it's done",
        "2. Move `acme-ledger` next",
        "   - its jobs pause for about ten minutes",
        "3. Switch the writers last",
      ].join("\n"), ["This order", "Ledger first"]),
      msg("The move plan is ready. One call on the order."),
      rpc("follow.needs-you", { kind: "decision", ask: "Pick the order of the ledger move", questions: ["Q1"] })] },
];
/**
 * Images in agent text (`--only chat-images`, an-image-in-text-is-never-its-link): the developer's message carries an
 * attached screenshot as Paseo writes it (`![Image](file://…/paseo-attachments-…/<sha256>.png)`, a real PNG the run
 * writes where Paseo would, in the OS temp dir, and removes at the end: `writeAttachmentFixture`), and the agent's reply names a remote image and an attachment
 * Paseo already cleared, so the shots show the thumbnail and both chips. `{{ATTACH}}` and `{{GONE}}` are filled in once
 * the root exists. Fictional data only.
 */
const CHAT_IMG_STATES = [
  { key: "img-msg", project: "app", title: "Checkout button overlap", minute: 164, prompt: "APP-231: the Pay button overlaps the total on narrow screens, see the screenshot.\n\n![Image]({{ATTACH}})",
    steps: [rpc("follow.enroll", { goal: "APP-231 Pay button overlaps the total" }), bash("pnpm test checkout-layout", "pass 9"), msg([
      "Fixed: the total now wraps above **Pay** below 380 px. Here is the design note it follows:",
      "",
      "![the checkout spacing spec](https://example.com/acme/checkout-spacing.png)",
      "",
      "The earlier screenshot from yesterday's run was cleared: ![Image]({{GONE}})",
    ].join("\n"))] },
];
const PEEK_STATES = [
  { key: "pk-live", project: "app", title: "Retry cap", minute: 160, prompt: "APP-212: cap the gap between charge retries in example/app.", waitFor: "running",
    steps: [rpc("follow.enroll", { goal: "APP-212 Cap the retry gap" }), rpc("follow.sync", { summary: "Capping the gap.", milestone: { now: "Capping the retry gap", next: ["Verifying in staging"] } }),
      think("The gap comes from the gateway's backoff; cap it at 45 s."), tool("Read", { type: "read", filePath: "src/billing/retry-policy.ts" }), tool("Grep", { type: "search", query: "maxBackoff" }),
      tool("Edit", { type: "edit", filePath: "src/billing/retry-policy.ts" }), bash("pnpm test retry-policy", "pass 22"), msg("The cap holds in unit tests. Running the gateway suite next."),
      tool("Bash", { type: "shell", command: "pnpm test gateway --runInBand --reporter=dot" }, "running"), { hold: true }] },
  { key: "pk-perm", project: "web", title: "Widget build", minute: 161, prompt: "WEB-61: rebuild the widgets bundle for acme/widgets.", waitFor: "permission",
    steps: [rpc("follow.enroll", { goal: "WEB-61 Rebuild the widgets bundle" }), rpc("follow.sync", { summary: "Rebuilding.", milestone: { now: "Rebuilding the bundle" } }),
      tool("Read", { type: "read", filePath: "packages/widgets/package.json" }), { permission: { kind: "tool", name: "Bash", title: "Run a command", input: { command: "rm -rf packages/widgets/dist && pnpm --filter @acme/widgets build" } } }] },
  { key: "pk-done", project: "app", title: "Flaky test", minute: 162, prompt: "APP-215: fix the flaky invoice test in example/app.",
    steps: [rpc("follow.enroll", { goal: "APP-215 Fix the flaky invoice test" }), rpc("follow.sync", { summary: "Fixed.", milestone: { now: "Fixing the flaky test" } }),
      tool("Bash", { type: "shell", command: "pnpm test invoices" }, "failed"), think("The test races the timer."), tool("Edit", { type: "edit", filePath: "src/invoices/invoice.test.ts" }),
      bash("pnpm test invoices", "pass 31"), msg("Fixed: the test now waits for the timer instead of racing it. 31 tests pass.")] },
];

/**
 * The Chat section (`--only chat-section`, invariant 135): one agent with an earlier turn and a long current one (a long
 * message from the developer, fourteen steps, a long reply), for the body's steady height, scrolling, Show more and
 * Show earlier messages. `earlier` turns are sent and finished first.
 */
const RS_LONG_ASK = "REF-88: the refunds export times out for acme-north on the first of the month.\n\nWhat I know so far: the export job pages through refunds 500 at a time, and each page re-reads the whole customer row, so a big account makes thousands of extra reads. Last month it took 41 minutes and the gateway cut it at 30. Support has asked twice.\n\nPlease: (1) make the page size a setting with 2,000 as the default, (2) read each customer once per export instead of once per page, (3) add a test that a 20,000-refund account finishes, and (4) don't change the CSV columns, finance imports them by position. If the gateway timeout itself needs raising, ask me first rather than changing it.";
const RS_LONG_REPLY = "Done, the export no longer times out on big accounts.\n\nWhat changed:\n- The page size is now `export_page_size` in settings, default 2,000.\n- Each customer is read once per export and kept for the run, instead of once per page. On the acme-north fixture that is 12 reads instead of 9,400.\n- New test: a 20,000-refund account finishes in 38 s locally.\n- The CSV columns and their order are unchanged; I diffed a full export before and after and only the timestamps moved.\n\nI didn't touch the gateway timeout. With these changes the job fits well inside 30 minutes, so I don't think it needs raising.\n\nOne thing to check: the nightly reconciliation reads the same export. It still passes here, but it runs against staging data, so it is worth a look after the first real run on the 1st.";
const RS_STATES = [
  { key: "rs-long", project: "app", title: "Refund export", minute: 170, prompt: RS_LONG_ASK,
    earlier: [{ prompt: "REF-87: look at why the refunds export is slow before we change anything.", steps: [rpc("follow.enroll", { goal: "REF-88 Refund export finishes" }),
      tool("Read", { type: "read", filePath: "src/exports/refunds.ts" }), tool("Grep", { type: "search", query: "loadCustomer" }), msg("Each page re-reads the customer row: 9,400 reads for acme-north. Fix next.")] }],
    steps: [rpc("follow.sync", { summary: "Fixing the export.", milestone: { now: "Fixing the refunds export" } }), think("Page size first, then the customer cache."),
      tool("Read", { type: "read", filePath: "src/exports/refunds.ts" }), tool("Read", { type: "read", filePath: "src/settings/schema.ts" }), tool("Grep", { type: "search", query: "pageSize" }),
      tool("Edit", { type: "edit", filePath: "src/settings/schema.ts" }), tool("Edit", { type: "edit", filePath: "src/exports/refunds.ts" }), bash("pnpm test exports", "pass 18"),
      msg("Page size is a setting now. Next, read each customer once."), think("A per-run map keyed by customer id."), tool("Edit", { type: "edit", filePath: "src/exports/customer-cache.ts" }),
      tool("Edit", { type: "edit", filePath: "src/exports/refunds.test.ts" }), bash("pnpm test exports --runInBand", "pass 19"), bash("pnpm export:diff acme-north", "columns identical"), msg(RS_LONG_REPLY)] },
];

/**
 * The agent card's one header line (`--only agent-card`, invariant 135): one agent working with stated steps, one idle,
 * and a workspace with a main agent plus a contributor (`helpers`: more root agents in the same workspace, created after
 * the main agent's turn). Fictional data only.
 */
const AC_STATES = [
  { key: "ac-solo", project: "app", title: "Charge retries", minute: 171, prompt: "APP-171: cap the gap between charge retries so a flaky gateway can't double-charge.", waitFor: "running",
    steps: [rpc("follow.enroll", { goal: "APP-171 Cap the retry gap" }),
      rpc("follow.sync", { summary: "Starting on the cap.", milestone: { now: "Capping the retry gap", done: ["Reading the gateway logs"], next: ["Shipping the fix", "Verifying in staging"] } }),
      think("Cap the gap at 45 s and test the boundary."), bash("pnpm test retry-policy", "pass 22"), { hold: true }] },
  { key: "ac-quiet", project: "web", title: "Footer links", minute: 173, prompt: "WEB-61: the footer's legal links 404 on the German site.",
    steps: [rpc("follow.enroll", { goal: "WEB-61 Footer links work" }), tool("Grep", { type: "search", query: "legalLinks" }), tool("Edit", { type: "edit", filePath: "src/footer/links.ts" }),
      bash("pnpm test footer", "pass 9"), msg("Fixed: the German footer now links /de/impressum and /de/datenschutz. 9 tests pass.")] },
  { key: "ac-crew", project: "app", title: "Ledger export", minute: 175, prompt: "APP-190: add a monthly ledger export for acme-north's finance team.",
    steps: [rpc("follow.enroll", { goal: "APP-190 Monthly ledger export" }), tool("Read", { type: "read", filePath: "src/exports/ledger.ts" }),
      msg("The export's shape is done. A second agent is writing the fixture data while I wire the schedule.")],
    helpers: [{ title: "Ledger fixtures", prompt: "Write fixture data for the ledger export: three months, two currencies.", waitFor: "running",
      steps: [rpc("follow.sync", { summary: "Writing fixtures.", milestone: { now: "Writing the ledger fixtures" } }), tool("Edit", { type: "edit", filePath: "tests/fixtures/ledger.json" }), { hold: true }] }] },
];

/** PR fallback review: own and other repositories, in review and checking (invariant 128). */
const PR_NOW_STATES = [8801, 8802, 8803, 8804].map((number, i) => ({
  key: `pr-now-${number}`, project: "app", title: ["Review retry cap", "Check retry cap", "Review widget retry", "Check widget retry"][i],
  minute: 150 + i, prompt: `Follow the retry change ${number}.`, flag: false, waitFor: "running",
  steps: [rpc("follow.enroll", { goal: "Ship the retry cap" }),
    rpc("follow.register-pr", { repo: number > 8802 ? "acme/widgets" : "example/app", number, stack: "Retry cap" }), think("Following the open PR while its checks and review proceed."), bash("git status --short", "clean"), { hold: true }],
}));

/**
 * question-links only (one-answer-flow-for-every-question, checks-say-what-they-are-doing): a needs_you that points at
 * three questions with the agent's note and links (the timeline card shows them as the panel does), one whose card a
 * newer card replaced ("Show original"), and an upstream fork PR whose required checks never started.
 */
const QL_PAGE = { label: "Sidebar design page", url: "https://claude.ai/artifact/acme-sidebar-design" };
const qlAsk = (title, question, background, links, options) => rpc("follow.ask-question", { title, question, background, links, options: options.map((label, i) => ({ letter: "ABC"[i], label })), recommend: "A" });
const QL_STATES = [
  { key: "ql-sidebar", title: "Sidebar redesign", minute: 190, prompt: "WEB-61: redesign the workspace sidebar.",
    steps: [rpc("follow.enroll", { goal: "WEB-61 Sidebar redesign" }),
      qlAsk("Sidebar density", "Which density should the sidebar ship with? Both are on the design page (page below).", "My review adds: the compact rows fit 14 workspaces on a laptop; the roomy ones fit 9.", [QL_PAGE], ["Compact", "Roomy"]),
      qlAsk("Badge placement", "Where should the Needs you badge sit on a row?", "My review adds: the right edge lines up with the time column.", [QL_PAGE, { label: "Badge spec", url: "https://example.com/acme/badge-spec" }], ["Right edge", "Before the title"]),
      qlAsk("Archived rows", "Should archived workspaces stay in the sidebar, folded at the bottom?", "My review adds: folding keeps search working on them.", [QL_PAGE], ["Fold them", "Hide them"]),
      msg("The sidebar redesign is drafted. Three calls decide how it ships."),
      rpc("follow.needs-you", { kind: "decision", ask: "Three calls on the sidebar redesign", questions: ["Q1", "Q2", "Q3"] })] },
  { key: "ql-replaced", title: "Sidebar copy", minute: 192, prompt: "WEB-62: rewrite the sidebar's empty states.",
    steps: [rpc("follow.enroll", { goal: "WEB-62 Sidebar copy" }),
      qlAsk("Empty state tone", "Which tone should the empty sidebar use? The drafts are on the design page (page below).", "My review adds: the plain draft tested better with new users.", [QL_PAGE], ["Plain", "Playful"]),
      msg("Two drafts of the empty state are up."),
      rpc("follow.needs-you", { kind: "decision", ask: "Pick the empty state's tone", questions: ["Q1"] })] },
  { key: "ql-fork", title: "Forked build retries", minute: 194, flag: false, prompt: "Upstream the retry cap for forked builds.",
    steps: [rpc("follow.enroll", { goal: "Upstream the retry cap" }),
      rpc("follow.register-pr", { repo: "example/app", number: 8811, stack: "Retry cap" }),
      msg("Opened #8811 upstream from the fork.")] },
];

/**
 * The one question block (`--only question-block`, invariant 206): a long question with five options, a link in its text
 * and one beside it, and a long note; the same question in the side panel, the 1440 tab, the chat and a 390 phone.
 * `--question-block-before` names the shots `before-qb-*` for the same flow on the code before the change.
 */
const QB_PAGE = { label: "Checkout retry design", url: "https://example.com/acme/checkout-retry-design" };
const QB_DOC = { label: "Card network retry rules", url: "https://example.com/acme/network-retry-rules" };
const QB_QUESTION = `How should checkout retry a declined card? The flows and their numbers are on the design page: ${QB_PAGE.url}. Which one do I build first?`;
const QB_NOTE = "Last month 4.1% of card payments were soft declines (insufficient funds, issuer timeouts). Our processor allows up to 15 retries in 30 days per card, but the card networks fine merchants who retry a hard decline even once. Support saw 212 tickets about double charges after manual retries, and most came from customers who pressed Pay again while the first attempt was still pending. The design page has the timings for each flow and the copy the shopper sees.";
const QB_OPTIONS = [
  { label: "Retry soft declines once after a day", consequence: "Recovers about half of soft declines with no extra fees; the shopper waits a day for the order to confirm." },
  { label: "Retry with backoff up to four times", consequence: "Recovers the most, about 70%, but needs the idempotency backfill first and two more alerts." },
  { label: "Ask the shopper to pick another card", consequence: "No automatic retries at all; the checkout shows a clear message and keeps the cart for a week." },
  { label: "Retry only for returning customers", consequence: "Limits the risk to accounts with a payment history; new shoppers see the message from C." },
  { label: "Ship the message now, retries later", consequence: "The shopper sees what happened today; retries land in a second PR after the backfill." },
];
const qbAsk = (title, question) => rpc("follow.ask-question", { title, question, background: QB_NOTE, links: [QB_PAGE, QB_DOC], options: QB_OPTIONS.map((o, i) => ({ letter: "ABCDE"[i], ...o })), recommend: "A" });
const QB_STATES = [
  { key: "qb-long", title: "Checkout card retries", minute: 198, prompt: "ACME-520: retry declined cards at checkout.",
    steps: [rpc("follow.enroll", { goal: "ACME-520 Retry declined cards at checkout" }),
      qbAsk("Which retry flow do I build first?", QB_QUESTION),
      msg("The retry flows are drafted. One call decides which ships first."),
      rpc("follow.needs-you", { kind: "decision", ask: "Which retry flow do I build first?", questions: ["Q1"] })] },
  { key: "qb-stop", title: "Refund emails", minute: 199, prompt: "ACME-521: email the shopper when a refund lands.",
    steps: [rpc("follow.enroll", { goal: "ACME-521 Refund emails" }), msg("Drafting the refund email.")] },
];

/** pick-notes only (task 32deeb27): decision cards with no tracked question, one decision and two. */
const PICK_NOTES = [
  { key: "pn-one", title: "Export encoding", minute: 176, prompt: "APP-190: export invoices as a spreadsheet finance can open.",
    steps: [rpc("follow.enroll", { goal: "APP-190 Spreadsheet invoice export" }),
      msg("The export writes a spreadsheet. One call on the encoding."),
      rpc("follow.needs-you", { kind: "decision", ask: "Which encoding should the export use?", decisions: [{ question: "Which encoding should the export use?", recommend: 0,
        options: [{ label: "UTF-8", consequence: "Every spreadsheet app opens it; Excel needs the BOM to guess right." }, { label: "Latin-1", consequence: "Matches the legacy importer, loses non-Latin names." }] }] })] },
  { key: "pn-two", title: "Export delivery", minute: 178, prompt: "APP-191: deliver large invoice exports without blocking the page.",
    steps: [rpc("follow.enroll", { goal: "APP-191 Large invoice exports" }),
      msg("Large exports run in the background now. Two calls decide the format and where it lands."),
      rpc("follow.needs-you", { kind: "decision", ask: "Two calls on the invoice export", decisions: [
        { question: "Which encoding should the export use?", recommend: 0, options: [{ label: "UTF-8", consequence: "Every spreadsheet app opens it." }, { label: "Latin-1", consequence: "Matches the legacy importer." }] },
        { question: "Where should the export land?", recommend: 0, options: [{ label: "The reports bucket" }, { label: "A download link in the email" }] }] })] },
];

/** pr-scale's workspace: the agent registers all of them, each stack chained through parentNumber. */
const PR_SCALE_STATES = [
  { key: "ps-ledger", title: "Ledger rewrite", minute: 182, flag: false, prompt: "APP-300: rewrite the ledger as a stack of small PRs, one table at a time.",
    steps: [rpc("follow.enroll", { goal: "APP-300 Ledger rewrite" }),
      ...Array.from({ length: PR_SCALE.size }, (_, i) => rpc("follow.register-pr", { repo: "example/app", number: PR_SCALE.bottom + i, stack: "Ledger rewrite", ...(i ? { parentNumber: PR_SCALE.bottom + i - 1 } : {}) })),
      ...PR_SCALE_WEB.flatMap(({ stack, numbers }) => numbers.map((n, i) => rpc("follow.register-pr", { repo: "example/web", number: n, stack, ...(i ? { parentNumber: numbers[i - 1] } : {}) }))),
      msg(`Opened example/app#${PR_SCALE.bottom} through #${PR_SCALE_TOP} as one stack, and three small stacks in example/web.`)] },
];

/**
 * paged-lists only (every list pages, pr-scale-lists-batch-not-throw): a busy workspace's history. The agent asks
 * PAGED_QUESTIONS questions and answers each in chat (two timeline rows each), finishes PAGED_TASKS_DONE tasks and
 * keeps PAGED_TASKS_OPEN open, so Activity, its Questions tab and the Tasks card each run to several pages.
 */
const PAGED_QUESTIONS = 140, PAGED_TASKS_DONE = 60, PAGED_TASKS_OPEN = 40;
const PAGED_TOPICS = ["invoice retries", "webhook signatures", "export formats", "ledger rounding", "refund windows", "tax rounding", "receipt layout", "dunning emails", "currency display", "card updates", "proration", "trial ends", "seat limits", "usage alerts"];
const PAGED_STATES = [
  { key: "pl-billing", title: "Billing platform", minute: 183, flag: false, prompt: "APP-400: keep the billing platform moving; ask me whenever a call is mine.",
    steps: [rpc("follow.enroll", { goal: "APP-400 Billing platform" }),
      ...Array.from({ length: PAGED_QUESTIONS }, (_, i) => [
        rpc("follow.ask-question", { title: `${PAGED_TOPICS[i % PAGED_TOPICS.length]}: call ${i + 1}`, question: `For ${PAGED_TOPICS[i % PAGED_TOPICS.length]} (case ${i + 1}), should the job retry once or fail fast?`, options: [{ letter: "A", label: "Retry once" }, { letter: "B", label: "Fail fast" }], recommend: "A" }),
        rpc("follow.record-answer", { id: `Q${i + 1}`, choice: i % 3 ? "A" : "B" }),
      ]).flat(),
      ...Array.from({ length: PAGED_TASKS_DONE }, (_, i) => rpc("follow.obligation", { title: `Check ${PAGED_TOPICS[i % PAGED_TOPICS.length]} on staging, run ${i + 1}`, status: "done", evidence: "Ran it on staging; the numbers match.", new: true })),
      ...Array.from({ length: PAGED_TASKS_OPEN }, (_, i) => rpc("follow.obligation", { title: `Backfill ${PAGED_TOPICS[i % PAGED_TOPICS.length]} for account group ${i + 1}`, status: "pending", new: true })),
      msg(`Answered ${PAGED_QUESTIONS} calls in chat and finished ${PAGED_TASKS_DONE} checks; ${PAGED_TASKS_OPEN} backfills are next.`)] },
];

/**
 * needs-you-chips only (invariant 200, needs-you-chips-read-before-you-pick): one LONG question (paragraphs, a link,
 * five options with long consequences, C recommended) and one short one (two options), beside the audit and billing
 * rows. Read on the long one is the point: the whole ask, one step from the row.
 */
const NYC_BODY = [
  "Tenants on the Scale plan now export up to 2 M rows at a time, and the export worker shares `acme-jobs-pool` with billing runs. Last Tuesday a 1.8 M-row export held the pool for 41 minutes and three invoice runs missed their 09:00 cutoff.",
  "",
  "The [export runbook](https://docs.acme.dev/exports/runbook) assumes exports finish in under 5 minutes, and support promises customers a download link \"within the hour\". Whatever we pick has to keep that promise for the largest tenants and must not delay billing again.",
  "",
  "I have a branch for each option below; none of them changes the export format, only where and when the work runs.",
].join("\n");
const NYC_STATES = [
  { key: "nyc-long", title: "Large CSV exports", minute: 196, prompt: "ACME-512: keep large CSV exports from starving the billing runs.",
    steps: [rpc("follow.enroll", { goal: "ACME-512 Move large CSV exports off the shared job pool" }),
      rpc("follow.ask-question", { title: "Where should exports over 100 k rows run?", question: NYC_BODY,
        background: "The pool has 8 workers; billing needs 5 of them between 08:30 and 09:15. Export volume grew 3x since the Scale plan launched.",
        links: [{ label: "Export runbook", url: "https://docs.acme.dev/exports/runbook" }, { label: "ACME-512", url: "https://example.com/acme/issues/ACME-512" }],
        options: [
          { letter: "A", label: "Keep the shared pool, cap exports at 2 workers", consequence: "One config change and nothing new to run. Billing always keeps 6 workers; a 2 M-row export then takes about 70 minutes, past the hour support promises." },
          { letter: "B", label: "A separate export pool of 4 workers", consequence: "New autoscaling group and a second queue. Exports never touch billing again; costs about $410 a month and one more thing on the on-call's dashboard." },
          { letter: "C", label: "Stream exports to object storage in 50 k-row chunks", consequence: "Each chunk is its own short job, so billing jobs interleave between them and nothing holds a worker for more than 20 seconds. Two days of work; the download link arrives when the last chunk lands, typically in 25 minutes for 2 M rows." },
          { letter: "D", label: "Run large exports only at night", consequence: "Exports over 100 k rows queue until 01:00 UTC. No new infrastructure; breaks the \"within the hour\" promise for the tenants who export most, and support has to say so." },
          { letter: "E", label: "Ask Scale tenants to use the bulk API instead", consequence: "No change to the worker at all. The bulk API already pages results; it needs a docs page and an email to 14 tenants, and the CSV button stays slow for them." }],
        recommend: "C" }),
      msg("The three branches are pushed. Before I open a PR I need to know where large exports run: it changes the infra and the runbook."),
      rpc("follow.needs-you", { kind: "decision", ask: "Where large exports run", questions: ["Q1"] })] },
  { key: "nyc-short", title: "Export file names", minute: 198, prompt: "ACME-515: name export files after the tenant.",
    steps: [rpc("follow.enroll", { goal: "ACME-515 Export file names" }),
      rpc("follow.ask-question", { title: "Date in the export file name?", question: "Should export files be named `acme-contacts-2026-03-04.csv` or just `acme-contacts.csv`?",
        options: [{ letter: "A", label: "With the date", consequence: "Downloads never overwrite each other." }, { letter: "B", label: "Without the date", consequence: "Matches the old exporter; repeat downloads replace the file." }], recommend: "A" }),
      msg("File naming is the last open call on ACME-515."),
      rpc("follow.needs-you", { kind: "decision", ask: "Date in export file names", questions: ["Q1"] })] },
];

/**
 * view-r only (the new workspace view behind enable_new_workspace_view; ported from proto/view-v3-r's view-v3 seed): one
 * workspace with everything at once. Q1 long (paragraphs, a numbered list, inline code, three links, five options), Q2 and Q3 short; a merge
 * waiting (#2142 approved) and a repair to send (#2143's failing check, Auto-send off); six PRs in two stacks; four
 * tasks (one done); the spec and five linked items; a long chat (earlier turns) with the main agent running and two
 * helpers (one running, one idle); three subagents of the main agent (Paseo parent/child, one nested a level
 * deeper, one running); one PR outside a stack with a failing optional check; eight cards of mixed kinds and ages (seeded by viewRShots). Every name, number
 * and title is invented.
 */
const R_BODY = [
  "The retry worker needs to know, for each declined payment, how many attempts it has made and when the next one is due. Where that state lives decides the migration, what support can see and what a crash costs.",
  "",
  "Today's numbers, from a staging copy of `acme-payments-prod`:",
  "",
  "1. `payment_attempts` has about 41 M rows and its `(order_id, created_at)` index is the busiest one we have. Adding `next_retry_at` there (see the [payments data model](https://docs.acme.dev/payments/data-model)) means a backfill under live traffic: 52 min in the dry run.",
  "2. The scheduler in [acme/storefront#2144](https://github.com/acme/storefront/pull/2144) polls every 30 s. A Redis sorted set (`retry:due`) pops due payments in O(log n), but a flush loses every pending retry unless the worker rebuilds it on boot.",
  "3. Support's admin panel only reads Postgres ([ACME-431](https://example.com/acme/issues/ACME-431)), so anything outside Postgres needs a new admin endpoint before support can answer \"is my payment retrying?\".",
  "",
  "The on-call asked that nothing add more than 5 ms to the `payment_attempts` write path before the Dec 12 freeze. Writes run at 18 ms p95 today.",
].join("\n");
/** What each R_EARLIER turn says it finished, as its follow_needs_you (kind done) call. Invented. */
const R_EARLIER_DONE = [
  "Nothing needed: the decline flow is mapped and six codes are worth retrying.",
  "Nothing needed: #2141 holds the retry policy.",
  "Nothing needed: idempotency keys are in #2142.",
  "Nothing needed: the banner is in #2143.",
  "Nothing needed: the spike alert is in #2144.",
  "Nothing needed: guest receipts are in #2151 and #2152.",
];
const R_EARLIER = [
  ["ACME-412: retry declined card payments automatically. Start by reading how declines flow today.", [rpc("follow.enroll", { goal: "ACME-412 Retry declined card payments with idempotency keys, show the shopper, alert on spikes" }),
    msg("Declines come back from the gateway as one of 14 codes. Six of them are worth retrying:\n\n- `insufficient_funds`\n- `processing_error`\n- `try_again_later`\n- `issuer_unavailable`\n- `do_not_honor` (once)\n- `generic_decline` (once)\n\nThe rest are final. I'll write the policy against that list.")]],
  ["Good. Write the retry policy first, as its own PR.", [msg("Opened #2141: a `RetryPolicy` with three attempts at 1 min, 10 min and 1 h, and the six codes above.\n\n```ts\nexport const RETRY_AT_MIN = [1, 10, 60];\nexport const RETRYABLE = new Set([\"insufficient_funds\", \"processing_error\", \"try_again_later\", \"issuer_unavailable\"]);\n```")]],
  ["What stops a retry from charging twice?", [msg("An idempotency key per attempt: `order_id:attempt`. The gateway dedupes on it for 24 h, so a worker that crashes after the charge and retries the same attempt gets the first result back. That's #2142.")]],
  ["Show me what the shopper sees while it retries.", [msg("The order page gets a banner: \"We're retrying your payment. Next try in 9 minutes.\" Before and after:\n\n![the order page with the retry banner](https://example.com/acme/retry-banner.png)\n\nThat's #2143; the renders are on the card.")]],
  ["Alerts?", [msg("#2144 adds `checkout.retry.rate` and an alert when retries pass 4% of payments for 10 minutes. The threshold is a guess until we see a week of data; Q3 asks you for it.")]],
  ["Guest checkout too, please.", [msg("Started a second stack for guest receipts: #2151 sends the receipt after the retry settles, #2152 adds the retry line to it. #2152 conflicts with the receipt template change that merged this morning; I'll rebase after #2151's review.")]],
];
const R_STATES = [
  { key: "r-packed", title: "Retry failed card payments at checkout", minute: 196, prompt: "Keep going: the scheduler next, and tell me what you need from me.", waitFor: "running",
    // Each earlier turn ends the way the turn-end check asks (follow_needs_you, kind done). Without it the check queued
    // at each earlier turn's end goes out when the clock steps past the held "Keep going" turn, Paseo cancels that turn
    // to deliver it, and the cancel can read as the developer's Stop: "Follow-up is paused" tops Needs you.
    earlier: R_EARLIER.map(([prompt, steps], i) => ({ prompt, steps: [...steps, rpc("follow.needs-you", { kind: "done", ask: R_EARLIER_DONE[i] })] })),
    steps: [
      ...[2141, 2142, 2143, 2144].map((number, i, all) => rpc("follow.register-pr", { repo: "acme/storefront", number, stack: "Checkout retries", ...(i ? { parentNumber: all[i - 1] } : {}) })),
      rpc("follow.register-pr", { repo: "acme/storefront", number: 2160, stack: "Decline logging" }),
      ...[2151, 2152].map((number, i, all) => rpc("follow.register-pr", { repo: "acme/storefront", number, stack: "Guest receipts", ...(i ? { parentNumber: all[i - 1] } : {}) })),
      rpc("follow.obligation", { title: "Write the retry runbook for support", status: "done", evidence: "docs/runbooks/payment-retries.md, reviewed by support's lead." }),
      rpc("follow.obligation", { title: "Run the idempotency-key backfill after #2142 deploys", status: "waiting", afterPrs: ["acme/storefront#2142"] }),
      rpc("follow.obligation", { title: "Verify retry metrics in production", status: "waiting", afterPrs: ["acme/storefront#2144"] }),
      rpc("follow.obligation", { title: "Update the refund macro once guest receipts ship", status: "waiting", afterPrs: ["acme/storefront#2152"] }),
      rpc("follow.link-item", { ref: "https://example.com/acme/issues/ACME-431", title: "ACME-431 · Retry state survives deploys", why: "What Q1 decides" }),
      rpc("follow.link-item", { ref: "https://example.slack.com/archives/C0PAYMENTS/p1772614800000200", title: "#support-payments: charged twice on retry?", why: "Where support raised it" }),
      rpc("follow.link-item", { ref: "https://docs.acme.dev/payments/data-model", title: "Payments data model", why: "The tables a retry touches" }),
      rpc("follow.link-item", { ref: "https://claude.ai/artifact/acme-retry-states", title: "Retry states, drawn", why: "The state machine Q1 is about" }),
      rpc("follow.link-item", { ref: "https://github.com/acme/payments-sdk/pull/88", title: "acme/payments-sdk#88 · Expose decline codes", why: "The SDK change #2141 reads" }),
      // Q1 links the retry-store card, so it must exist first (viewRShots shows it again whole, at its age).
      rpc("follow.show", { id: "retry-store", title: "Where retry state could live", blocks: [{ type: "text", md: "The five options of Q1, measured on a staging copy." }] }),
      rpc("follow.ask-question", { title: "Where should retry state live while a payment waits for its next attempt?", question: R_BODY,
        background: "Support's runbook assumes an agent can see a payment's retry state in the admin panel.",
        links: [{ label: "Payments data model", url: "https://docs.acme.dev/payments/data-model" }, { label: "ACME-431", url: "https://example.com/acme/issues/ACME-431" }, { card: "retry-store" }], pr: "acme/storefront#2144",
        options: [
          { letter: "A", label: "Postgres: two columns on payment_attempts", consequence: "Add `next_retry_at` and `retry_count`, backfill in 10 k-row batches overnight, and index `WHERE next_retry_at IS NOT NULL`. One source of truth and the admin panel shows it for free; costs the 52-minute backfill and one more index on the busiest table." },
          { letter: "B", label: "Postgres: a separate payment_retries table", consequence: "A narrow table keyed by `payment_id`, written only by the retry worker. No backfill and no lock on `payment_attempts`; the admin panel needs one join and a small change in #2143, and two tables can disagree if the worker crashes between writes." },
          { letter: "C", label: "Redis sorted set, rebuilt when the worker starts", consequence: "`retry:due` scored by due time and rebuilt from `payment_attempts` on boot. Fastest to poll and no migration; a flush between boots delays retries until the next restart, and support can't see retry state without a new admin endpoint." },
          { letter: "D", label: "The gateway's own scheduled retries", consequence: "Hand retries to the gateway's `retry_schedule` and store only its webhook results. Least code on our side; we lose the shopper banner's \"next try in\" and pay 0.4 ¢ per scheduled retry." },
          { letter: "E", label: "Keep it in memory until the dashboards land", consequence: "Ship #2144 with in-process timers and come back to this later. The smallest change today; every deploy drops pending retries, about 40 payments a day, each retried by hand from the support queue." }],
        recommend: "B" }),
      rpc("follow.ask-question", { title: "Show the retry banner to guest shoppers too?", question: "Guests have no order page, only the confirmation screen and email. The banner can show on the confirmation screen for 10 minutes, or guests get a second email when the retry settles.",
        options: [{ letter: "A", label: "Banner on the confirmation screen" }, { letter: "B", label: "A second email when it settles" }], recommend: "A" }),
      rpc("follow.ask-question", { title: "Alert threshold for retry spikes?", question: "#2144 alerts when retries pass a share of payments for 10 minutes. Last week's peak was 2.7%.",
        options: [{ letter: "A", label: "4%" }, { letter: "B", label: "6%" }, { letter: "C", label: "Learn it from a week of data first" }], recommend: "A" }),
      rpc("follow.sync", { summary: "Retry policy merged; idempotency keys approved; banner's unit check failing; guest receipts in review.", milestone: { now: "Writing the retry scheduler", done: ["Retry policy", "Idempotency keys"], next: ["Shopper banner", "Spike alerts", "Guest receipts"] } }),
      msg("Policy merged and #2142 approved. #2143's unit check fails on the banner's countdown; the repair is queued. Three calls for you; Q1 decides the scheduler's storage."),
      think("Scheduler: poll `retry:due` or a Postgres index, depending on Q1."), bash("pnpm test retry-scheduler", "pass 31"), { hold: true }],
    helpers: [
      { title: "Retry metrics dashboard", prompt: "Build the retry metrics dashboard panels for #2144.", waitFor: "running",
        steps: [rpc("follow.sync", { summary: "Building panels.", milestone: { now: "Drawing the retry-rate panel" } }), tool("Edit", { type: "edit", filePath: "dashboards/checkout-retries.json" }), { hold: true }] },
      { title: "Decline code audit", prompt: "Check the gateway docs for decline codes we treat as final but could retry.",
        steps: [tool("Read", { type: "read", filePath: "docs/gateway/decline-codes.md" }), msg("Two final codes could retry once: `card_velocity_exceeded` after 1 h and `pickup_card` never. Noted on ACME-431.")] },
    ],
    // `subagents`: agents whose parent is the main agent (`parent` absent) or an earlier subagent (its index), by Paseo's
    // paseo.parent-agent-id label, as an agent's delegated children are.
    subagents: [
      { title: "Scheduler load test", prompt: "Load-test the retry scheduler at 10x today's declines.", waitFor: "running",
        steps: [tool("Read", { type: "read", filePath: "scripts/load/retry-scheduler.ts" }), bash("pnpm load retry-scheduler --rate 10x", "p95 41 ms"), { hold: true }] },
      { title: "Backfill dry run", prompt: "Dry-run the payment_attempts backfill on the staging copy and time it.",
        steps: [bash("pnpm backfill:dry-run payment_attempts", "52 min, 41.2 M rows"), msg("Dry run took 52 min for 41.2 M rows; no lock waits over 40 ms.")] },
      { title: "Index size check", parent: 1, prompt: "Measure the partial index size the backfill would add.",
        steps: [bash("psql -c 'select pg_size_pretty(...)'", "1.8 GB"), msg("The partial index on next_retry_at would be about 1.8 GB.")] },
    ] },
];
/** view-r's eight cards: [id, title, hours before now, blocks]. Six current (one the open question points at), two old. */
const R_CARDS = () => {
  const pair = (n, label) => ({ type: "media", layout: "pairs", items: [{ src: `ui/after-${n}.png`, before: `ui/before-${n}.png`, label }] });
  return [
    ["retry-store", "Where retry state could live", 0.4, [{ type: "text", md: "The five options of Q1, measured on a staging copy." }, { type: "table", columns: ["", "Backfill", "Admin panel", "Crash cost"], rows: [["A · columns", "52 min", "free", "none"], ["B · table", "none", "one join", "rare drift"], ["C · Redis", "none", "new endpoint", "delay to reboot"], ["D · gateway", "none", "webhooks", "none"], ["E · memory", "none", "none", "40/day"]], recommend: "B" }]],
    ["rollout", "Rollout checklist · checkout retries", 0.1, [{ type: "list", items: [{ state: "done", text: "Retry policy behind a flag" }, { state: "done", text: "Idempotency keys on staging" }, { state: "running", text: "Banner on 5% of orders", detail: "312 shoppers so far" }, { state: "todo", text: "Alerts on in production" }, { state: "todo", text: "Flag on for everyone" }] }]],
    ["renders-2143", "Renders · #2143 retry banner", 1.5, [pair(4, "Order page"), pair(5, "Order page, phone"), { type: "text", md: "The countdown is the line #2143's unit check trips on." }]],
    ["retry-rate", "Retries per hour, last 24 h", 2.5, [{ type: "chart", kind: "bars", labels: ["00", "04", "08", "12", "16", "20"], series: [{ name: "retries", values: [14, 9, 31, 58, 47, 22] }, { name: "recovered", values: [11, 7, 24, 45, 39, 18] }] }]],
    ["decline-codes", "Decline codes we retry", 3.5, [{ type: "table", columns: ["Code", "Tries", "Recovered"], rows: [["insufficient_funds", 3, "41%"], ["processing_error", 3, "77%"], ["try_again_later", 3, "68%"], ["issuer_unavailable", 2, "52%"], ["do_not_honor", 1, "9%"]] }]],
    ["retry-explainer", "How a retry moves through checkout", 5, [{ type: "text", md: "## From decline to settled\n\n1. The gateway declines with a retryable code.\n2. The worker stores the attempt and its due time.\n3. The order page shows the banner with the next try.\n4. On success the order settles and the banner turns green; after the last try the shopper gets the failed-payment email.\n\nEvery attempt carries `order_id:attempt` as its idempotency key." }]],
    ["renders-2141", "Renders · #2141 retry policy settings", 50, [pair(6, "Settings")]],
    ["staging-check", "Staging check · retry policy", 52, [{ type: "list", items: [{ state: "done", text: "Decline 200 test cards" }, { state: "done", text: "Retries fire at 1, 10, 60 min" }, { state: "failed", text: "No double charges", detail: "2 duplicates before #2142" }] }]],
  ];
};

/** review-mode only (a-no-review-repo-never-asks-for-review-or-merge): a PR with no reviewers in a reviewed repository. */
const REVIEW_MODE_STATES = [
  { key: "rm-audit", title: "Audit log export", minute: 180, prompt: "APP-190: export the audit log as CSV from the admin page.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-190 Audit log export" }), rpc("follow.register-pr", { repo: "example/app", number: 246, stack: "Audit export" }),
      msg("Opened example/app#246; checks are running.")] },
];

/** who-merges only (a-pr-you-cant-merge-never-asks-you): a PR its repository's maintainers merge, and a merge row with its link. */
const WHO_MERGES_STATES = [
  { key: "wm-outside", title: "Registry listing", minute: 182, prompt: "List the acme-exports plugin in the plugin registry.", flag: false,
    steps: [rpc("follow.enroll", { goal: "List acme-exports in the plugin registry" }), rpc("follow.register-pr", { repo: "acme/plugin-registry", number: 290, stack: "Registry listing" }),
      msg("Opened acme/plugin-registry#290; the registry's maintainers merge it.")] },
  { key: "wm-merge", title: "Invoice CSV export", minute: 184, prompt: "APP-230: export invoices as CSV from the billing page.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-230 Invoice CSV export" }), rpc("follow.register-pr", { repo: "example/app", number: 291, stack: "Invoice CSV" }),
      msg("Opened example/app#291; it's approved and green.")] },
];

/** reviewers-click only (a-click-on-add-reviewers-asks): four workspaces of five PRs without reviewers, one per theme and size. */
const REVIEWERS_CLICK_STATES = [
  ["rc-panel-light", "Invoice exports", 280], ["rc-panel-dark", "Webhook retries", 285], ["rc-phone-light", "Admin search", 290], ["rc-phone-dark", "Usage alerts", 295],
].map(([key, title, first], i) => {
  const prs = ["Add the model", "Wire the API route", "Add the admin view", "Write the docs page", "Add the e2e test"].map((t, j) => [first + j, `${title}: ${t.toLowerCase()}`]);
  return { key, title, minute: 170 + i, prompt: `APP-${210 + i}: ${title.toLowerCase()}, split into five small PRs.`, flag: false, prs,
    steps: [rpc("follow.enroll", { goal: `APP-${210 + i} ${title}` }), ...prs.map(([n]) => rpc("follow.register-pr", { repo: "example/app", number: n, stack: `${title} ${n}` })),
      msg(`Opened example/app#${first} through #${first + 4}; each is ready for review.`)] };
});

/** merge-click only (a-click-on-merge-merges): a three-PR stack, all approved, so its top PR's Merge names all three. */
const MERGE_CLICK_STATES = [
  { key: "mc-stack", title: "Export filters", minute: 178, prompt: "APP-198: filter invoice exports by date range in the admin page.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-198 Export filters" }), rpc("follow.register-pr", { repo: "example/app", number: 250, stack: "Export filters" }),
      rpc("follow.register-pr", { repo: "example/app", number: 251, stack: "Export filters", parentNumber: 250 }),
      rpc("follow.register-pr", { repo: "example/app", number: 252, stack: "Export filters", parentNumber: 251 }),
      msg("Opened example/app#250, #251 and #252; all three are approved.")] },
  // The light panel's click: one approved PR, so its done shot shows the header, row and Activity agreeing.
  { key: "mc-receipts", title: "Receipt PDFs", minute: 179, prompt: "APP-201: attach a PDF receipt to every paid invoice email.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-201 Receipt PDFs" }), rpc("follow.register-pr", { repo: "example/app", number: 255, stack: "Receipt PDFs" }),
      msg("Opened example/app#255; it's approved and green.")] },
  // The dark phone's click: Home's detail pane drops the ask with the toast.
  { key: "mc-digest", title: "Invoice digest", minute: 180, prompt: "APP-202: send a weekly digest of paid invoices.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-202 Invoice digest" }), rpc("follow.register-pr", { repo: "example/app", number: 256, stack: "Invoice digest" }),
      msg("Opened example/app#256; it's approved and green.")] },
];

/** closed-settled only (closed-prs-are-settled): every stack closed; and merged + closed + open mixed. */
const CLOSED_SETTLED_STATES = [
  { key: "cs-closed", title: "Legacy importer", minute: 181, prompt: "APP-210: import legacy CSV files, or drop the importer if the rates cache covers it.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-210 Legacy importer" }),
      rpc("follow.register-pr", { repo: "example/app", number: 301, stack: "Legacy importer" }),
      rpc("follow.register-pr", { repo: "example/app", number: 302, stack: "Legacy importer", parentNumber: 301 }),
      rpc("follow.register-pr", { repo: "example/app", number: 303, stack: "Legacy importer", parentNumber: 302 }),
      rpc("follow.register-pr", { repo: "example/app", number: 304, stack: "Rates cache" }),
      rpc("follow.register-pr", { repo: "example/app", number: 305, stack: "Rates cache", parentNumber: 304, disposition: "Superseded by the shared cache" }),
      msg("Closed #301 to #305: the importer isn't needed after all.")] },
  { key: "cs-mixed", title: "Ledger export", minute: 182, prompt: "APP-211: export the ledger as CSV and email the link.", flag: false,
    steps: [rpc("follow.enroll", { goal: "APP-211 Ledger export" }),
      rpc("follow.register-pr", { repo: "example/app", number: 311, stack: "Ledger export" }),
      rpc("follow.register-pr", { repo: "example/app", number: 312, stack: "Ledger export", parentNumber: 311 }),
      rpc("follow.register-pr", { repo: "example/app", number: 313, stack: "Ledger export", parentNumber: 312 }),
      rpc("follow.register-pr", { repo: "example/app", number: 314, stack: "Ledger export", parentNumber: 312 }),
      rpc("follow.register-pr", { repo: "example/app", number: 315, stack: "Batch writer spike" }),
      rpc("follow.register-pr", { repo: "example/app", number: 316, stack: "Batch writer spike", parentNumber: 315 }),
      msg("#311 and #312 merged, #313 closed, #314 is in review.")] },
];

/** done-brief only (a-done-brief-is-never-an-ask): the agent's turn ends "nothing needed" while its PR's merge flags the row. */
const DONE_BRIEF = [
  { key: "db-merged", title: "Export streaming", minute: 177, prompt: "APP-195: stream large invoice exports instead of building them in memory.",
    steps: [rpc("follow.enroll", { goal: "APP-195 Stream large invoice exports" }), rpc("follow.register-pr", { repo: "example/app", number: 240, stack: "Export streaming" }),
      msg("#240 is merged: large exports stream now."),
      rpc("follow.needs-you", { kind: "done", ask: "Nothing needed: #240 is merged and exports stream." })] },
  // a-done-card-is-never-answered: a turn ends "nothing needed", then the developer sends the next task. The first card
  // stays the muted Nothing needed line; it never reads "You replied · Answered".
  { key: "db-next", title: "Receipt footer link", minute: 176, flag: false,
    earlier: [{ prompt: "Find out why the receipt footer link is broken.", steps: [
      msg("The footer points at /help/receipts, which was removed last week."),
      rpc("follow.needs-you", { kind: "done", ask: "Nothing needed: the help page it pointed at was removed last week." })] }],
    prompt: "Point the receipt footer at the help center.",
    steps: [msg("The footer now opens the help center."), rpc("follow.needs-you", { kind: "done", ask: "Nothing needed: the footer opens the help center." })] },
];

/** A fixture agent in workspace `w`. The client's socket can be between reconnects (the crawling clock): that one error is retried for up to 20 s. */
async function createFixtureAgent(w, title) {
  for (let tries = 0; ; tries++) {
    try { return await w.agents.create({ config: { provider: "followup-fixture/fixture", model: "fixture", modeId: "default" }, title }); }
    catch (error) { if (tries >= 20 || !/Transport not connected/.test(String(error?.message))) throw error; await new Promise(r => setTimeout(r, 1000)); }
  }
}
async function seed({ call, home }) {
  // A fixed (empty) project folder: Paseo derives the project's avatar color from it, so a random temp path would
  // recolor the sidebar on every run.
  // Two projects, so the sidebar and Quiet's folds don't read as one repo.
  const repos = {};
  // New (`--only new`) starts worktrees, so its projects are Git repositories on main, in folders of their own.
  for (const name of ["app", "web", ...(only.includes("needs-you-rows") ? ["ops"] : [])]) {
    repos[name] = join(tmpdir(), only.includes("pr-now") ? "follow-up-shots-fixture-pr-now" : only.includes("new") ? "follow-up-shots-fixture-new" : "follow-up-shots-fixture", name); await fs.mkdir(repos[name], { recursive: true });
    if ((only.includes("new") || only.includes("pr-now")) && !existsSync(join(repos[name], ".git"))) {
      const git = (...a) => exec("git", ["-C", repos[name], ...a], { timeout: 30000 });
      await git("init", "-q", "-b", "main");
      if (only.includes("pr-now")) await git("remote", "add", "origin", `https://github.com/example/${name}.git`); await fs.writeFile(join(repos[name], "README.md"), `# example/${name}\n`);
      await git("add", "."); await git("-c", "user.name=Dana", "-c", "user.email=dana@example.com", "commit", "-q", "-m", "init");
    }
  }
  // review-mode: someone reviews example/app, so its PR without reviewers asks for them.
  if (only.includes("review-mode") || only.includes("pr-link")) await call("follow.save-reviewers", { repo: "example/app", reviewers: [{ login: "ravi", name: "Ravi" }] });
  // reviewers-click: Ravi and Mina review example/app, so each PR's row reads "Add reviewers to #N: Ravi and Mina".
  if (only.includes("reviewers-click")) await call("follow.save-reviewers", { repo: "example/app", reviewers: [{ login: "ravi", name: "Ravi" }, { login: "mina", name: "Mina" }] });
  const specs = [...WORKSPACES.filter(w => !only.includes("pr-now") || ["audit", "billing"].includes(w.key)).filter(w => !(argv.includes("--rename-fixup-review") || only.includes("local-titles")) || ["audit", "billing"].includes(w.key)), ...(only.includes("needs-you-states") || only.includes("panel-folds") || only.includes("tasks-view") || only.includes("own-answer") || only.includes("optimistic-answers") || (only.includes("keyboard-room") || only.includes("enter-send")) || only.includes("more-context") || only.includes("dismiss") || only.includes("instant-remove") || only.includes("dock-in-view") || only.includes("catch-up") || only.includes("dictation") || PASTE_LIKE(only) ? NEEDS_YOU_STATES : []), ...(only.includes("done-brief") ? DONE_BRIEF : []), ...(only.includes("closed-settled") ? CLOSED_SETTLED_STATES : []), ...(only.includes("pick-notes") || only.includes("optimistic-answers") || only.includes("dock-in-view") || only.includes("catch-up") || only.includes("dictation") ? PICK_NOTES : []), ...(only.includes("review-mode") || only.includes("pr-link") ? REVIEW_MODE_STATES : []), ...(only.includes("sending") ? SENDING_STATES : []), ...(only.includes("merge-click") || only.includes("dismiss") || only.includes("instant-remove") ? MERGE_CLICK_STATES : []), ...(only.includes("reviewers-click") ? REVIEWERS_CLICK_STATES : []), ...(only.includes("pr-scale") ? PR_SCALE_STATES : []), ...(only.includes("batch-churn") ? BATCH_CHURN_STATES : []), ...(only.includes("scheduled-tasks") ? SCHEDULED_STATES : []), ...(only.includes("paged-lists") ? PAGED_STATES : []), ...(only.includes("now-line") || only.includes("spinner-phase") ? NOW_LINE_STATES : []), ...(only.includes("peek") ? PEEK_STATES : []), ...(only.includes("steps-md") ? STEPS_MD_STATES : []), ...(only.includes("chat-images") ? CHAT_IMG_STATES : []), ...(only.includes("chat-section") ? RS_STATES : []), ...(only.includes("pr-now") ? PR_NOW_STATES : []), ...(only.includes("question-links") ? QL_STATES : []), ...(only.includes("progress") ? PROGRESS_STATES : []), ...(only.includes("question-block") ? QB_STATES : []), ...(only.includes("needs-you-chips") ? NYC_STATES : []), ...(only.includes("cards") || only.includes("instant-remove") || only.includes("feature-switches") ? CARD_STATES.slice(0, 1) : []), ...(only.includes("agent-card") ? AC_STATES : []), ...(only.includes("md-list") ? MD_LIST_STATES : []), ...(only.includes("who-merges") ? WHO_MERGES_STATES : []), ...(only.includes("view-r") ? R_STATES : []), ...(only.includes("running-needs") ? RUNNING_NEEDS_STATES : []), ...(only.includes("needs-you-rows") ? [R_STATES[0], ...NEEDS_YOU_ROWS_STATES] : []), ...(only.includes("chore-cards") ? CHORE_STATES : [])];
  // running-needs draws its five rows alone.
  if (only.includes("running-needs")) specs.splice(0, specs.length, ...specs.filter(w => RUNNING_NEEDS_STATES.includes(w)));
  // needs-you-rows too: its own workspaces only.
  // (and view-r's packed workspace, first: its minute is the earliest)
  if (only.includes("needs-you-rows")) specs.splice(0, specs.length, ...specs.filter(w => w === R_STATES[0] || NEEDS_YOU_ROWS_STATES.includes(w)));
  if (only.includes("chore-cards")) specs.splice(0, specs.length, ...CHORE_STATES);
  // Keyboard shots need the answer workspace and the Home fixtures, without unrelated held repair turns.
  if ((only.includes("keyboard-room") || only.includes("enter-send"))) specs.splice(0, specs.length, ...specs.filter(w => ["audit", "billing", "ny-lone"].includes(w.key)));
  if (only.includes("needs-you-chips")) specs.splice(0, specs.length, ...specs.filter(w => ["audit", "billing"].includes(w.key) || NYC_STATES.includes(w)));
  if (only.includes("overseer-pane")) specs.splice(0, specs.length, ...specs.filter(w => ["audit", "billing"].includes(w.key)));
  // Geometry checks need one question, one repair and one permission row, not the full README inventory.
  // optimistic-answers needs one lone question and one chat card; the clock only moves forward (pn-one sits before the last needs-you states).
  if (only.includes("optimistic-answers")) specs.splice(0, specs.length, ...specs.filter(w => !NEEDS_YOU_STATES.includes(w) && !PICK_NOTES.includes(w) || ["ny-lone", "pn-one"].includes(w.key)));
  if (only.includes("menu-bounds")) specs.splice(0, specs.length, ...specs.filter(w => ["billing", "email", "search"].includes(w.key)));
  if (only.includes("layout-search")) {
    specs.splice(0, specs.length, ...specs.filter(w => ["audit", "billing"].includes(w.key)));
    specs.push(
      { key: "smart", flag: false, project: "app", title: "Smart Session", minute: 0, prompt: "Keep the session working", steps: [rpc("follow.enroll", { goal: "Keep the session working" }), msg("Waiting for review.")] },
      { key: "invoice", flag: false, project: "app", title: "Invoice exports", minute: 1, prompt: "Export invoices", steps: [rpc("follow.enroll", { goal: "Export invoices" }), msg("Waiting for review.")] });
  }
  await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(Object.fromEntries(specs.flatMap(w => [...(w.earlier ?? []).map(e => [e.prompt, e.steps]), [w.prompt, w.steps], ...(w.helpers ?? []).map(h => [h.prompt, h.steps]), ...(w.subagents ?? []).map(h => [h.prompt, h.steps])]))));
  const workspaces = [];
  const progress = only.includes("progress") ? await progressSeeder({ home, root: repos.app }) : null;
  for (const spec of specs) {
    await setDaemonClock(at(spec.minute));
    const w = await api.workspaces.create({ title: spec.title, source: { kind: "directory", path: repos[spec.project ?? "app"] } });
    const agent = await createFixtureAgent(w, spec.title);
    // Discovery can miss an agent created a moment ago on a loaded machine: retry that one error for up to 20 s.
    for (let tries = 0; ; tries++) {
      try { await call("follow.activate", { workspaceId: w.id }); break; }
      catch (error) { if (tries >= 20 || !/no available main agent/.test(String(error?.message))) throw error; await new Promise(r => setTimeout(r, 1000)); }
    }
    await call("follow.control", { workspaceId: w.id, enable_auto_sends: false });
    // `helpers`: more root agents in the same workspace (its contributors), each with its own turn, created once the
    // main agent is recorded (so they join as contributors) and before its turn, while no clock step is pending.
    const helpers = [];
    for (const [n, h] of (spec.helpers ?? []).entries()) {
      const helper = await createFixtureAgent(w, h.title);
      await client.sendMessage(helper.id, h.prompt, { messageId: `shots-${spec.key}-helper-${n}` });
      const said = [...h.steps].reverse().find(s => s.item?.type === "assistant_message")?.item.text;
      await until(`${spec.key} helper ${n} turn`, async () => {
        const entries = (await client.fetchAgentTimeline(helper.id, { projection: "canonical", limit: 50 })).entries;
        return h.waitFor === "running" ? entries.some(e => e.item.type === "tool_call") : (await client.fetchAgent(helper.id)).agent?.status === "idle" && entries.some(e => e.item.type === "assistant_message" && e.item.text === said);
      });
      helpers.push({ title: h.title, prompt: h.prompt, agentId: helper.id });
    }
    // Earlier turns (the Chat section's scroll-back): each sent and finished before the spec's own.
    for (const [n, e] of (spec.earlier ?? []).entries()) {
      await client.sendMessage(agent.id, e.prompt, { messageId: `shots-${spec.key}-earlier-${n}` });
      const said = [...e.steps].reverse().find(s => s.item?.type === "assistant_message")?.item.text;
      await until(`${spec.key} earlier turn ${n}`, async () => (await client.fetchAgent(agent.id)).agent?.status === "idle"
        && (await client.fetchAgentTimeline(agent.id, { projection: "canonical", limit: 50 })).entries.some(x => x.item.type === "assistant_message" && x.item.text === said));
    }
    // `subagents`: the main agent's delegated children (and theirs), each with its own turn, as Paseo records an agent
    // one starts (`parent`: callerAgentId and the paseo.parent-agent-id label). Created after the main agent is recorded, so none becomes main.
    const subs = [];
    for (const [n, h] of (spec.subagents ?? []).entries()) {
      const parent = h.parent === undefined ? agent.id : subs[h.parent].agentId;
      const sub = await w.agents.create({ config: { provider: "followup-fixture/fixture", model: "fixture", modeId: "default" }, title: h.title, parent });
      await client.sendMessage(sub.id, h.prompt, { messageId: `shots-${spec.key}-sub-${n}` });
      const said = [...h.steps].reverse().find(s => s.item?.type === "assistant_message")?.item.text;
      await until(`${spec.key} subagent ${n} turn`, async () => {
        const entries = (await client.fetchAgentTimeline(sub.id, { projection: "canonical", limit: 50 })).entries;
        return h.waitFor === "running" ? entries.some(e => e.item.type === "tool_call") : (await client.fetchAgent(sub.id)).agent?.status === "idle" && entries.some(e => e.item.type === "assistant_message" && e.item.text === said);
      });
      subs.push({ title: h.title, agentId: sub.id, parentAgentId: parent });
    }
    // progress: the agent's run is in Progress's file before its turn ends, as its own progress_* calls would put it.
    if (progress && spec.key.startsWith("pg-")) await progress.write(spec.key, { workspaceId: w.id, agentId: agent.id }, spec.minute + 0.5);
    await client.sendMessage(agent.id, spec.prompt, { messageId: `shots-${spec.key}` });
    const last = [...spec.steps].reverse().find(s => s.item?.type === "assistant_message")?.item.text;
    // `worked`: the turn spans that many minutes of the clock (the chat's "Worked for"), held at its gate meanwhile.
    const gate = spec.steps.find(s => s.gate)?.gate;
    if (gate) {
      await until(`${spec.key} at its gate`, () => fs.access(join(home, `fixture-gated-${gate}`)).then(() => true, () => false));
      await setDaemonClock(at(spec.minute + (spec.worked ?? 0)));
      await fs.writeFile(join(home, `fixture-gate-${gate}`), "");
    }
    await until(`${spec.key} turn`, async () => {
      const entries = (await client.fetchAgentTimeline(agent.id, { projection: "canonical", limit: 50 })).entries;
      const failure = entries.find(e => e.item.type === "assistant_message" && /\[System Error\]/.test(e.item.text));
      if (failure) throw new Error(`${spec.key}: ${failure.item.text}`);
      if (spec.waitFor === "running") return entries.some(e => e.item.type === "tool_call");
      if (spec.waitFor === "permission") return (await client.fetchAgent(agent.id)).agent?.pendingPermissions?.length > 0 || entries.some(e => e.item.type === "assistant_message" && e.item.text === last) && await new Promise(r => setTimeout(() => r(true), 500));
      return (await client.fetchAgent(agent.id)).agent?.status === "idle" && entries.some(e => e.item.type === "assistant_message" && e.item.text === last);
    });
    // Settle this workspace inside its own phase. Under the crawling clock, Date-based caches (the daemon directory) and
    // settle windows (a permission's 30 s) only pass when the clock moves, so step it a minute and wait for the row and
    // two inbox ticks (every 15 s, real time). Otherwise they settle in whichever later phase comes first.
    await setDaemonClock(at(spec.minute + (spec.worked ?? 0)) + 61_000);
    if (spec.waitFor !== "running" && spec.flag !== false) await until(`${spec.key} inbox flag`, async () => (await call("follow.inbox-list", {})).rows.some(r => r.agentId === agent.id && r.needs), { tries: 120, every: 500 });
    await inboxTicks(home, 2);
    workspaces.push({ key: spec.key, title: spec.title, workspaceId: w.id, agentId: agent.id, ...(helpers.length ? { helpers } : {}), ...(subs.length ? { subagents: subs } : {}) });
  }
  // AI priority off: the ranker would call a real model (and Home would show its spinner). Through the agent tool,
  // planned then confirmed, like any agent would.
  const caller = (workspaces.find(w => w.key === "audit") ?? workspaces[0]).agentId;
  await actPlanned(call, caller, "set_display", { values: { enable_ranker: false } });
  // PR snapshots from the fake gh, then Done for the shipped workspace.
  let missing = [];
  await until(() => `PR snapshots (missing ${missing.join(", ")})`, async () => {
    await call("follow.refresh", {});
    missing = (await call("follow.list", {})).workspaces.flatMap(w => w.prs).filter(p => !p.snapshot).map(p => p.error ? `${p.key}: ${p.error}` : p.key);
    return !missing.length;
  }, { tries: 120, every: 500 });
  for (const spec of specs.filter(s => s.done)) {
    const w = workspaces.find(x => x.key === spec.key);
    const done = await call("follow.done", { agentId: w.agentId, summary: spec.done });
    if (done.blockers.length) throw new Error(`${spec.key} could not be Done: ${done.blockers.join("; ")}`);
  }
  // The developer's moves: sign a turn off (its PRs then wait on others), put a question off until tomorrow, or send a
  // repair batch the agent is now working on (Fixing). The agent holds that turn open, so it stays Fixing.
  const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8"));
  for (const spec of specs.filter(s => s.after)) {
    const w = workspaces.find(x => x.key === spec.key);
    if (spec.after === "snooze") { await call("follow.inbox-act", { action: "snooze", agentIds: [w.agentId], until: "2026-03-05T09:00:00.000Z" }); continue; }
    await call("follow.inbox-act", { action: "sign_off", agentIds: [w.agentId] });
    if (spec.after !== "fix") continue;
    let batch = null;
    await until(`${spec.key} repair batch`, async () => {
      await call("follow.refresh", {});
      batch = (await call("follow.list", {})).workspaces.find(x => x.id === w.workspaceId)?.batches.find(b => b.state === "pending");
      return !!batch;
    }, { tries: 120, every: 500 });
    scripts[`agent:${w.agentId}`] = [think("Reproduce the failure locally first, then fix it at the source."), { hold: true }];
    await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
    await call("follow.send", { workspaceId: w.workspaceId, batchId: batch.id });
    await until(`${spec.key} fixing`, async () => (await client.fetchAgent(w.agentId)).agent?.status === "running", { tries: 120, every: 500 });
  }
  // needs-you-states' person item (a-human-only-outcome-is-a-human-item): the review repair goes out, and the agent
  // acknowledges it blocked with humanOnly, as an agent does when only the reviewer can clear a stale review.
  if (only.includes("needs-you-states")) {
    const w = workspaces.find(x => x.key === "ny-person");
    let batch = null;
    await until("ny-person repair batch", async () => {
      await call("follow.refresh", {});
      batch = (await call("follow.list", {})).workspaces.find(x => x.id === w.workspaceId)?.batches.find(b => b.state === "pending");
      return !!batch;
    }, { tries: 120, every: 500 });
    scripts[`agent:${w.agentId}`] = [msg("Nothing to fix: the changes-requested review predates the fix.")];
    await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
    await call("follow.send", { workspaceId: w.workspaceId, batchId: batch.id });
    await until("ny-person sent", async () => ["sent", "sending"].includes((await call("follow.list", {})).workspaces.find(x => x.id === w.workspaceId)?.batches.find(b => b.id === batch.id)?.state), { tries: 120, every: 500 });
    await call("follow.acknowledge", { agentId: w.agentId, batchId: batch.id, outcome: "blocked", humanOnly: true,
      result: "No change on #262 since the last two messages: 0 unresolved threads. Changes requested is ravi's review from before the fix, which is already in. Needs ravi to re-review or dismiss it; nothing for an agent to fix." });
    await call("follow.refresh", {});
  }
  // One item the developer added by hand ("Added by you" in the Linked list).
  const billing = workspaces.find(w => w.key === "billing");
  if (billing) await call("follow.set-linked-items", { workspaceId: billing.workspaceId, action: "add", ref: "APP-151" });
  if (only.includes("local-titles")) {
    await call("follow.workspace-spec", { workspaceId: billing.workspaceId, action: "set", url: "https://claude.ai/artifact/charge-retry-spec", title: "Charge retry spec" });
    await call("follow.set-linked-items", { workspaceId: billing.workspaceId, action: "add", ref: "https://claude.ai/artifact/retry-rollout", title: "Retry rollout checklist" });
    await call("follow.link-item", { agentId: billing.agentId, ref: "https://claude.ai/artifact/example-untitled" });
  }
  // needs-you-states: the developer answers, so the question and its brief leave every surface.
  for (const spec of specs.filter(s => s.answer)) await call("follow.answer-question", { workspaceId: workspaces.find(w => w.key === spec.key).workspaceId, ...spec.answer, action: "send" });
  await call("follow.refresh", {});
  if (progress) { await progress.finish(); await call("follow.refresh", {}); }
  // The inbox loop folds PR, CI and review state into each brief; let it run on the snapshots before the clock moves.
  await inboxTicks(home, 2);
  return { workspaces, progress };
}

/**
 * Waits for `n` more runs of the worker's inbox loop, which runs every 15 s of real time (a real setTimeout, not the
 * crawling clock). Not by watching inbox.json: since #123 (store-writes-only-real-changes) a lastSeen-only change is
 * written at most every LAST_SEEN_WRITE_MS of the clock, and the fake clock crawls, so it is never written during a run
 * and a wait on the file times out ("timed out waiting for an inbox tick").
 */
async function inboxTicks(_home, n) {
  await new Promise(r => setTimeout(r, n * 15_000 + 2_000));
}

async function until(label, check, { tries = 120, every = 250 } = {}) {
  for (let i = 0; i < tries; i++) { if (await check()) return; await new Promise(r => setTimeout(r, every)); }
  throw new Error(`timed out waiting for ${typeof label === "function" ? label() : label}`);
}

// ---------- shooting ----------
const INIT = ({ seen }) => {
  try {
    localStorage.setItem("@paseo:onboarding", JSON.stringify({ completedAt: "2026-03-04T09:00:00.000Z" }));
    if (seen) localStorage.setItem("follow-up.whats-new.seen", seen);
  } catch {}
};

// ---------- reaching Home (scripts/ui-home.mjs) ----------
let ORIGIN = null; let SERVER_ID = null;
/**
 * The header button's Needs-you dot is drawn whole (follow-up-has-one-mark): the amber box in a screenshot of the
 * button is as tall as it is wide, within 1 px. Paseo clips a header icon to its 16 px box, and 2026-11-16 the dot
 * drew flat-topped (7 wide, 6 tall). Measures pixels, so it catches any clipper, not one known style.
 */
async function checkNeedDot(page) {
  const dot = page.getByTestId("follow-up-need-dot").first();
  await dot.waitFor();
  if (await page.getByTestId("follow-up-need-dot").count() !== 1) throw new Error("expected one header Needs-you dot");
  // Geometry first, exact: the dot lies inside every ancestor that clips (a 0.2 px cut can hide in anti-aliasing).
  const cut = await dot.evaluate(el => {
    const d = el.getBoundingClientRect();
    for (let a = el.parentElement; a; a = a.parentElement) {
      if (getComputedStyle(a).overflow === "visible") continue;
      const r = a.getBoundingClientRect();
      if (d.left < r.left - 0.01 || d.top < r.top - 0.01 || d.right > r.right + 0.01 || d.bottom > r.bottom + 0.01) return { dot: [d.left, d.top, d.right, d.bottom], clipper: [r.left, r.top, r.right, r.bottom] };
    }
    return null;
  });
  if (cut) throw new Error(`the header's Needs-you dot pokes out of a clipping box: ${JSON.stringify(cut)}`);
  const color = await dot.evaluate(el => getComputedStyle(el).backgroundColor);
  const b = await dot.boundingBox();
  const clip = { x: b.x - 8, y: b.y - 8, width: b.width + 16, height: b.height + 16 };
  const png = (await page.screenshot({ clip })).toString("base64");
  const box = await page.evaluate(async ({ png, color }) => {
    const img = new Image(); img.src = `data:image/png;base64,${png}`; await img.decode();
    const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
    const g = c.getContext("2d"); g.drawImage(img, 0, 0);
    const [r0, g0, b0] = color.match(/\d+/g).map(Number); const px = g.getImageData(0, 0, c.width, c.height).data;
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
    for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
      const i = (y * c.width + x) * 4;
      if (Math.abs(px[i] - r0) + Math.abs(px[i + 1] - g0) + Math.abs(px[i + 2] - b0) > 60) continue;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    return x1 < 0 ? null : { width: x1 - x0 + 1, height: y1 - y0 + 1, image: img.width };
  }, { png, color });
  const dpr = box ? box.image / clip.width : 1; // device px per css px
  const w = box && box.width / dpr, h = box && box.height / dpr;
  if (!box || Math.abs(w - h) > 1) throw new Error(`the header's Needs-you dot is clipped: amber box ${JSON.stringify({ w, h })} css px`);
  if (w < 5 || w > 9) throw new Error(`the amber box isn't the 7 px dot: ${w.toFixed(1)} x ${h.toFixed(1)} css px`);
  log(`need dot ok: ${w.toFixed(1)} x ${h.toFixed(1)} css px`);
}

/** Follow-up Home by URL, asserted (scripts/ui-home.mjs); `keepDialogs` leaves Getting started or What's new open. */
const openHome = (page, { keepDialogs = false } = {}) => openHomeAt(page, { origin: ORIGIN, serverId: SERVER_ID, keepDialogs });

/**
 * Renders go into this public repo's PRs and README. harnessEnv pins every harness process's hostname to HARNESS_HOST;
 * this is the backstop: a shot whose page text or title names the real machine (its full name or first label, as a
 * truncated header shows it), its user or the company fails instead of being saved (scripts/real-names.mjs).
 */
async function noRealHost(page) {
  assertNoRealNames(await page.evaluate(() => `${document.title}\n${document.body.innerText}`), "the page");
}

const failures = [];
function makeShooter({ browser, port, out, scheme: forced, optimiser, results, crashed }) {
  /** Opens the web app in a fresh context, runs `drive`, and returns the PNG (optionally clipped to what drive returns). */
  async function capture(name, viewport, theme, drive, { seen = null, scale = null, init = null, ws = null, mobile = false, after = null } = {}) {
    const colorScheme = forced ?? theme;
    // Always open at desktop width: on a phone Paseo's sidebar is a drawer, so phone frames open Home first, then narrow.
    // `mobile`: Chromium as a phone browser, where text-size-adjust (search-wrap's large font) takes effect.
    const context = await browser.newContext({ viewport: DESKTOP, colorScheme, deviceScaleFactor: scale ?? (viewport.width < 768 ? 2 : desktopScale), reducedMotion: "reduce", timezoneId: "UTC", locale: "en-US", ...(mobile ? { isMobile: true, hasTouch: true } : {}) });
    try {
      await context.addInitScript(INIT, { seen });
      if (init) await context.addInitScript(init);
      // A stand-in for one daemon reply or descriptor (the archive review), every other frame passed through as is.
      if (ws) await context.routeWebSocket(/.*/, ws);
      const page = await context.newPage();
      // SHOTS_CONSOLE=1 prints the page's errors, to tell a real bug from a flaky frame.
      if (process.env.SHOTS_CONSOLE) { page.on("console", m => { if (m.type() === "error" || (process.env.SHOTS_CONSOLE === "all" && m.type() === "warning")) log(`${name} console:`, m.text().slice(0, 600)); }); page.on("pageerror", e => log(`${name} pageerror:`, e.message.slice(0, 600))); }
      await page.clock.setFixedTime(BASE + VIEW);
      page.setDefaultTimeout(30000);
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.getByText("Follow-up", { exact: true }).first().waitFor();
      const clip = await drive(page);
      if (!page.keepPointer) await page.mouse.move(1, viewport.height - 1);
      // A focused field draws a focus ring only some of the time (it depends on how the last key event landed).
      // The keyboard walk's shots keep it: their focus ring is the point (page.keepFocus, set by the drive).
      if (!page.keepFocus) await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
      await settle(page);
      await noRealHost(page);
      // Spinners and other endless animations stop at their first frame, and the caret is hidden.
      const png = await page.screenshot({ ...(clip ? { clip } : {}), animations: "disabled", caret: "hide" });
      // Undo what the shot set that outlives its browser context (the cards' folds), after the frame is taken.
      if (after) await after(page);
      return { png, colorScheme };
    } catch (error) {
      const page = context.pages()[0];
      if (page) await page.screenshot({ path: join(out, `${name}-failed.png`) }).catch(() => {});
      throw new Error(`shot ${name}: ${error.message}`);
    } finally { await context.close(); }
  }
  async function save(name, png, colorScheme) {
    const path = join(out, `follow-up-${name}.png`);
    await fs.writeFile(path, png);
    const bytes = await optimise(path, optimiser);
    results.push({ name, path, bytes, scheme: colorScheme });
    log(`${name}: ${path} (${Math.round(bytes / 1024)} KB, ${colorScheme})`);
  }
  /** One failed shot is logged and counted; the rest still run, and the script exits non-zero at the end. */
  // A crashed daemon worker fails the run at once with its log line: after a restart every later shot only times out.
  const guard = work => async (name, ...rest) => {
    try { await work(name, ...rest); } catch (error) { failures.push(name); console.error(`[shots] ${name} FAILED: ${error.message.split("\n")[0]} (see ${join(out, `${name}-failed.png`)})`); }
    const crash = await crashed();
    if (crash) throw new Error(`the harness daemon crashed during ${name}: ${crash}`);
  };
  // --shot <regex>: render only the matching shots of the chosen set (a quick re-render of a few).
  const shotFilter = argv.includes("--shot") ? new RegExp(argv[argv.indexOf("--shot") + 1]) : null;
  const shoot = guard(async (name, viewport, theme, drive, options) => { if (shotFilter && !shotFilter.test(name)) return; const { png, colorScheme } = await capture(name, viewport, theme, drive, options); await save(name, png, colorScheme); });
  /** A frame taken mid-drive (merge-click's "Merging…"), saved like a shot. */
  shoot.now = async (name, page, theme) => save(name, await page.screenshot({ animations: "disabled" }), forced ?? theme);
  /** Several captures side by side on one canvas (the phone shot: the list and a detail). */
  shoot.side = guard(async (name, theme, frames) => {
    const shots = [];
    for (const [i, f] of frames.entries()) shots.push(await capture(`${name}-${i + 1}`, f.viewport, theme, f.drive));
    const colorScheme = shots[0].colorScheme;
    const width = frames.reduce((sum, f) => sum + f.viewport.width, 0) + 24 * (frames.length + 1);
    const height = Math.max(...frames.map(f => f.viewport.height)) + 48;
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
    try {
      const page = await context.newPage();
      const bg = colorScheme === "light" ? "#e9e9e7" : "#0b0b0c";
      await page.setContent(`<body style="margin:0;background:${bg};display:flex;gap:24px;padding:24px;align-items:flex-start">${shots.map((s, i) => `<img style="width:${frames[i].viewport.width}px;height:${frames[i].viewport.height}px;border-radius:18px;box-shadow:0 1px 3px rgba(0,0,0,.18)" src="data:image/png;base64,${s.png.toString("base64")}">`).join("")}</body>`);
      await page.evaluate(() => Promise.all([...document.images].map(i => i.decode())));
      await save(name, await page.screenshot({ animations: "disabled" }), colorScheme);
    } finally { await context.close(); }
  });
  return shoot;
}

// ---------- feeds (npm run test:feeds) ----------
/**
 * Plan item 6's end-to-end check (invariant idle-client-makes-at-most-one-rpc-a-minute keeps the client quiet; this keeps
 * it correct). Home, a workspace's panel and a chat's collapsed pill are open, each its own client. State changes on the
 * worker's side (an agent's turn ends with a question, an agent sets the sort, a priorities write, Smart Session writes
 * its usage file), and each surface must show it within 5 s (usage: the watch debounce plus 2 s) with no poll RPC in between. Then the worker is reloaded,
 * killed, and the daemon restarted under the open pages: after each, a change must still show within 5 s, with no page
 * reload. On Paseo 0.15 (no subscriptions) the same cases run and record how long the polls take; they pass within the
 * poll interval. Writes feeds.json to --out.
 */
const POLL_RPCS = /"(follow\.(list|inbox-list|overseer-status|priorities|rank-status|usage)|settings\.display\.read)"/;
async function checkFeeds({ seeded, call, cli, home }) {
  const live = paseo016;
  const BUDGET = live ? 5_000 : 75_000;
  // Usage lands after the worker's watch debounce (shared/usage.ts, read here so the two can't drift), plus 2 s.
  const debounce = Number((await fs.readFile("shared/usage.ts", "utf8")).match(/USAGE_WATCH_DEBOUNCE_MS = ([\d_]+)/)?.[1].replaceAll("_", ""));
  if (!debounce) throw new Error("feeds: no USAGE_WATCH_DEBOUNCE_MS in shared/usage.ts");
  const USAGE_BUDGET = live ? debounce + 2_000 : BUDGET;
  // 0.15 polls follow.usage, which answers from a cache with a USAGE_POLL_MS TTL on the worker's clock. The harness
  // crawls that clock (1 s a real 1000 s), so the cache never expires here; in real time it is at most two polls.
  const USAGE_ON_015 = "0.15 reads usage through follow.usage's 60 s cache, timed on the worker's clock, which the harness crawls; not measurable here";
  const WAIT = live ? 15_000 : 90_000;
  const ws = key => seeded.workspaces.find(w => w.key === key);
  const spec = key => WORKSPACES.find(w => w.key === key);
  const polls = [];
  const rows = [];
  const fail = [];
  const context = await browser.newContext({ viewport: DESKTOP, colorScheme: "dark", reducedMotion: "reduce", timezoneId: "UTC", locale: "en-US" });
  await context.addInitScript(INIT, { seen: null });
  const open = async (label, drive) => {
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on("websocket", socket => socket.on("framesent", f => {
      const text = typeof f.payload === "string" ? f.payload : f.payload.toString("utf8");
      if (!text.includes("plugin.rpc.invoke")) return;
      const m = text.match(POLL_RPCS);
      if (m) polls.push({ at: Date.now(), page: label, name: m[1] });
    }));
    await page.clock.setFixedTime(BASE + VIEW);
    await page.goto(ORIGIN);
    await page.getByText("Follow-up", { exact: true }).first().waitFor();
    await drive(page);
    await page.evaluate(() => { window.__followFeedsMark = "kept"; });
    return page;
  };
  // A usage file the worker can watch: Smart Session's directory exists before anyone subscribes.
  const smart = join(home, "plugin-data", "smart-session"); await fs.mkdir(smart, { recursive: true });
  const daemonNow = async () => { const c = JSON.parse(await fs.readFile(clockFile, "utf8")); return c.fake + (Date.now() - c.real) * c.rate; };
  const writeUsage = async pct => {
    const now = new Date(await daemonNow());
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const row = { accountId: "claude-main", family: "claude", fetchedAt: now.toISOString(), windows: { five_hour: { pct, resetsAt: new Date(now.getTime() + 3 * 3600_000).toISOString() }, seven_day: { pct: 20, resetsAt: new Date(now.getTime() + 4 * 86400_000).toISOString() } } };
    await fs.appendFile(join(smart, `accounts-${month}.jsonl`), JSON.stringify(row) + "\n");
  };
  await writeUsage(30);
  const caller = ws("audit").agentId;
  const agentAct = (tool, args) => actPlanned(call, caller, tool, args);
  /** An agent's next turn ends with `ask`: Needs you flags it when the turn ends (agent.turn_ended), not on a tick. */
  const ask = async (key, text) => {
    const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8"));
    scripts[`agent:${ws(key).agentId}`] = [think("Checking before I go on."), { item: { type: "assistant_message", text } }];
    await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
    await client.sendMessage(ws(key).agentId, `Feeds check: ${text}`, { messageId: `feeds-${key}-${Date.now()}` });
  };
  const needsCount = async page => {
    const label = await page.getByRole("toolbar", { name: "Status", exact: true }).getByRole("button", { name: /^Needs you, \d+/ }).first().getAttribute("aria-label", { timeout: 5_000 }).catch(() => null);
    return label ? Number(label.match(/^Needs you, (\d+)/)[1]) : 0;
  };
  /** Runs `change`, then times each surface until it shows it; counts the poll RPCs every open page made meanwhile. */
  const fresh = async (name, change, surfaces, { note = "", budget = BUDGET, only016 = null } = {}) => {
    if (only016 && !live) {
      rows.push({ case: name, surface: surfaces.map(s => s[0]).join(", "), ms: null, skipped: only016, ok: true });
      log(`feeds SKIP ${name} on ${paseoVersion}: ${only016}`);
      return;
    }
    const t0 = Date.now();
    await change();
    const changed = Date.now();
    await Promise.all(surfaces.map(async ([surface, page, shown]) => {
      let ms = null;
      try { await shown(page, WAIT); ms = Date.now() - changed; } catch { /* not shown within WAIT */ }
      const between = polls.filter(p => p.at >= t0 && p.at <= (ms === null ? Date.now() : changed + ms));
      const kept = await page.evaluate(() => window.__followFeedsMark === "kept").catch(() => false);
      const ok = ms !== null && ms <= budget && kept && (!live || between.length === 0);
      const row = { case: name, surface, ms, budgetMs: budget, polls: between.length, pollNames: [...new Set(between.map(p => p.name))], pageReloaded: !kept, ok, note };
      rows.push(row);
      log(`feeds ${ok ? "PASS" : "FAIL"} ${name} / ${surface}: ${ms === null ? `not shown in ${WAIT / 1000} s` : `${ms} ms`}, ${between.length} poll RPC(s)${row.pollNames.length ? ` (${row.pollNames.join(", ")})` : ""}${kept ? "" : ", PAGE RELOADED"}${note ? ` [${note}]` : ""}`);
      if (!ok) fail.push(`${name} / ${surface}`);
    }));
  };
  const text = (t, opts = {}) => (page, timeout) => page.getByText(t, opts).first().waitFor({ state: "visible", timeout });
  const label = re => (page, timeout) => page.getByRole("button", { name: re }).first().waitFor({ state: "visible", timeout });
  const workerUp = async () => { for (let i = 0; i < 240; i++) { try { await call("follow.inbox-list", {}); return; } catch { await new Promise(r => setTimeout(r, 250)); } } throw new Error("the worker did not come back"); };
  const quiet = ms => new Promise(r => setTimeout(r, ms));
  try {
    // The flagged workspace's own chat: its panel and, in another tab, its collapsed pill.
    const homePage = await open("home", page => openHome(page));
    const panelPage = await open("panel", async page => {
      await openChat(page, spec("invites").title, spec("invites").prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    });
    const pillPage = await open("pill", page => openChat(page, spec("invites").title, spec("invites").prompt));
    const pillBefore = await pillPage.getByRole("button", { name: /^Follow-up · / }).last().getAttribute("aria-label").catch(() => null);
    // Idle first: the opening reads are over, and every client is on its feeds.
    await quiet(20_000);
    const idleFrom = Date.now(); await quiet(60_000);
    const idle = polls.filter(p => p.at >= idleFrom).length;
    log(`feeds idle: ${idle} poll RPC(s) in 60 s across Home, the panel and the pill`);

    const n0 = await needsCount(homePage);
    const question = "Should invite links expire after 7 days or 30?";
    await fresh("Needs-you flag (an agent's turn ends with a question)", () => ask("invites", question), [
      ["Home: Needs you count", homePage, async (page, timeout) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await needsCount(page) > n0) return; await quiet(100); } throw new Error("count"); }],
      ["panel: the ask", panelPage, text(question)],
      ["pill (collapsed): its label", pillPage, async (page, timeout) => { await page.waitForFunction(before => [...document.querySelectorAll('[aria-label^="Follow-up · "]')].some(el => el.getAttribute("aria-label") !== before), pillBefore, { timeout }); }],
    ], { note: "includes the fixture agent's turn" });
    await fresh("Sort set by another client (set_display home_sort)", () => agentAct("set_display", { values: { home_sort: "name" } }), [
      ["Home: sort button", homePage, label(/^Display: .*sort Name/)],
    ]);
    await fresh("Sort set back by another client", () => agentAct("set_display", { values: { home_sort: "priority" } }), [
      ["Home: sort button", homePage, label(/^Display: .*sort Priority/)],
    ]);
    await fresh("Priorities written (the ranker's store write, via set_priorities)", () => agentAct("set_priorities", { priorities: [{ workspace: ws("billing").workspaceId, score: 90, reason: "Feeds check: first priority" }], replace: false }), [
      ["Home: the priority line", homePage, text("Feeds check: first priority")],
    ]);
    await fresh("Usage file written (Smart Session)", () => writeUsage(63), [
      ["Home: usage meter", homePage, label(/5h 63%/)],
    ], { budget: USAGE_BUDGET, note: `${debounce} ms watch debounce`, only016: USAGE_ON_015 });

    // The worker restarts under the open pages: Paseo closes every subscription, the client polls and resubscribes.
    await cli("plugin", "reload", "follow-up");
    await workerUp(); await quiet(3_000);
    await fresh("After a plugin reload", () => agentAct("set_priorities", { priorities: [{ workspace: ws("billing").workspaceId, score: 91, reason: "Feeds check: after the reload" }], replace: false }), [
      ["Home: the priority line", homePage, text("Feeds check: after the reload")],
    ]);
    await fresh("After a plugin reload: a new flag", () => ask("usage", "Should the usage chart default to 30 days?"), [
      ["Home: Needs you count", homePage, async (page, timeout) => { const n = await needsCount(page); const end = Date.now() + timeout; while (Date.now() < end) { if (await needsCount(page) !== n) return; await quiet(100); } throw new Error("count"); }],
    ], { note: "includes the fixture agent's turn" });

    // A crash: the worker process is killed. Paseo restarts it, or (if it doesn't) a reload does.
    // The worker's pid is in the lock it holds.
    const worker = Number((await fs.readFile(join(home, "plugin-data", "follow-up", "worker.lock"), "utf8").catch(() => "")).split(":")[0]) || 0;
    let crashNote = "no worker.lock";
    if (worker) {
      process.kill(worker, "SIGKILL");
      crashNote = "Paseo restarted the worker";
      try { await quiet(1_000); await Promise.race([workerUp(), quiet(30_000).then(() => { throw new Error("late"); })]); }
      catch { crashNote = "Paseo did not restart the worker within 30 s; reloaded"; await cli("plugin", "reload", "follow-up"); await workerUp(); }
      await quiet(3_000);
    }
    await fresh("After the worker is killed", () => agentAct("set_priorities", { priorities: [{ workspace: ws("billing").workspaceId, score: 92, reason: "Feeds check: after the crash" }], replace: false }), [
      ["Home: the priority line", homePage, text("Feeds check: after the crash")],
    ], { note: crashNote });

    // The daemon restarts: every page's websocket drops and reconnects; the host replays its subscriptions.
    // The change waits for Home's page to reconnect (a frame from the new daemon): until then nothing can reach it, push or poll,
    // and the app's own reconnect backoff is Paseo's, not Follow-up's.
    let heard = 0;
    homePage.on("websocket", socket => socket.on("framereceived", () => { heard = Date.now(); }));
    daemon.kill("SIGTERM");
    for (let i = 0; i < 100 && daemon.exitCode === null; i++) await quiet(100);
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    const restartAt = Date.now();
    await respawnDaemon(); await workerUp();
    const daemonBack = Date.now();
    for (let i = 0; heard <= daemonBack; i++) { if (i > 1800) throw new Error("Home's page did not reconnect within 180 s"); await quiet(100); }
    const pageBack = Date.now();
    await quiet(3_000);
    await fresh("After a daemon restart (websocket reconnect)", () => agentAct("set_priorities", { priorities: [{ workspace: ws("billing").workspaceId, score: 93, reason: "Feeds check: after the daemon restart" }], replace: false }), [
      ["Home: the priority line", homePage, text("Feeds check: after the daemon restart")],
    ], { note: `daemon back after ${Math.round((daemonBack - restartAt) / 1000)} s, Home's page reconnected ${Math.round((pageBack - daemonBack) / 1000)} s later` });
    await fresh("After a daemon restart: usage", () => writeUsage(71), [
      ["Home: usage meter", homePage, label(/5h 71%/)],
    ], { budget: USAGE_BUDGET, note: `${debounce} ms watch debounce`, only016: USAGE_ON_015 });
    await fs.writeFile(join(out, "feeds.json"), JSON.stringify({ paseo: paseoVersion, budgetMs: BUDGET, idlePollsPerMinute: idle, rows }, null, 2));
    if (fail.length) throw new Error(`feeds: ${fail.length} case(s) failed: ${fail.join("; ")}`);
    log(`feeds: all ${rows.length} passed on ${paseoVersion}`);
  } catch (error) {
    await fs.writeFile(join(out, "feeds.json"), JSON.stringify({ paseo: paseoVersion, budgetMs: BUDGET, rows, error: String(error?.message ?? error) }, null, 2)).catch(() => {});
    for (const [i, page] of context.pages().entries()) await page.screenshot({ path: join(out, `feeds-failed-${i}.png`) }).catch(() => {});
    failures.push("feeds");
    throw error;
  } finally { await context.close().catch(() => {}); }
}

/** No spinners or skeletons on screen, fonts loaded, and two quiet frames. */
async function settle(page) {
  await page.evaluate(() => document.fonts.ready);
  // Getting started's step indicator is a progressbar too ("Step 1 of N"), but not a loading state.
  await page.waitForFunction(() => ![...document.querySelectorAll('[role="progressbar"], [aria-busy="true"]')].some(n => n.getBoundingClientRect().width > 0 && !/^Step \d+ of \d+$/.test(n.getAttribute("aria-label") ?? "")), null, { timeout: 15000 }).catch(() => {});
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
}

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
/** Paseo 0.16+ draws Follow-up's settings categories as its own tabs, one screen each (client/settings-screens.ts). */
const nativeSettingsTabs = !/(^|\D)0\.15\.\d+/.test(paseoVersion ?? "");
/**
 * The categories, their titles and order, read from the code that draws them (shared/settings-nav.ts), so a renamed or
 * added tab can't leave the checks expecting the old set. Screen ids follow client/settings-screens.ts: General keeps
 * the old "projects" id, every other category is its own id.
 */
const { SETTINGS_CATEGORIES } = await tsImport("../shared/settings-nav.ts", import.meta.url);
const { NEW_NAME } = await tsImport("../shared/new-name.ts", import.meta.url);
const SETTINGS_SCREENS = Object.fromEntries(SETTINGS_CATEGORIES.map(c => [c.id, c.id === "general" ? "projects" : c.id]));
const SETTINGS_TITLES = Object.fromEntries(SETTINGS_CATEGORIES.map(c => [c.id, c.title]));
/** Settings → Follow-up → a category, on either host: 0.16+ opens its screen; 0.15 picks Follow-up's own tab (phone: its row). */
async function openSettingsAt(page, category, vp = page.viewportSize()) {
  if (nativeSettingsTabs) {
    await page.goto(`${ORIGIN}/settings/hosts/${SERVER_ID}/plugins/follow-up/${SETTINGS_SCREENS[category]}`);
    await page.locator(`[data-testid="plugin-settings-tab-${SETTINGS_SCREENS[category]}"]`).filter({ visible: true }).first().waitFor();
    return;
  }
  await page.goto(`${ORIGIN}/settings/hosts/${SERVER_ID}/plugins/follow-up/projects`);
  const title = SETTINGS_TITLES[category];
  await (vp.width >= 768 ? page.getByRole("tab", { name: new RegExp(`^${title}`) }) : page.getByRole("button", { name: title, exact: true })).filter({ visible: true }).first().click();
}
/** The sidebar shot's window: every group of the fixture fits, down to Quiet, and the chat beside it lays out whole. */
const SIDEBAR = { width: 960, height: 1060 };
/**
 * The phone detail pane scrolls under a dock pinned to the bottom. Where the dock's top edge cuts a bordered block (an
 * option card, a button), the shot shows a sliver of it above the dock. Scroll the pane just enough that the cut block
 * shows whole, so the dock's edge falls in the gap after it.
 */
async function clearDock(page, inPane, dockButton) {
  const dockTop = await page.getByRole("button", { name: dockButton }).first().evaluate(el => el.getBoundingClientRect().top);
  await page.getByText(inPane).first().evaluate((el, edge) => {
    let pane = el.parentElement;
    while (pane && !(pane.scrollHeight > pane.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(pane).overflowY))) pane = pane.parentElement;
    if (!pane) return;
    const blocks = [...pane.querySelectorAll("*")].map(e => ({ e, r: e.getBoundingClientRect(), s: getComputedStyle(e) }))
      .filter(({ r, s }) => r.height > 24 && r.width > 120 && (parseFloat(s.borderTopWidth) > 0 || s.backgroundColor !== "rgba(0, 0, 0, 0)"));
    const cut = blocks.filter(({ r }) => r.top < edge && r.bottom > edge - 12).sort((a, b) => b.r.top - a.r.top)[0];
    if (cut && cut.r.bottom - edge + 12 < 240) pane.scrollTop += cut.r.bottom - edge + 12;
  }, dockTop);
}
/**
 * Opens a workspace's chat from Paseo's sidebar like a person would (deep links land before the host is known). The sidebar shows a project's first rows and folds the rest under
 * "Show more", and the order moves as earlier shots touch workspaces: a later pass found "Billing retries" folded and
 * timed out (ny-brief-same-q-panel-dark, 2026-11-13). Unfold every project until the row is there, then click it.
 */
async function openChat(page, title, prompt) {
  const row = page.getByText(title, { exact: true }).first();
  for (let i = 0; i < 4 && !await row.isVisible().catch(() => false); i++) {
    const more = page.getByText("Show more", { exact: true }).filter({ visible: true }).first();
    if (!await more.isVisible().catch(() => false)) break;
    await more.click();
  }
  await row.click({ timeout: 30000 });
  await page.getByText(prompt).first().waitFor();
}

/**
 * Put in chat (plan #9, Paseo 0.16: run with HARNESS_PASEO=0.16): the question's actions row (Send · Put in chat, Copy as
 * an icon with the hover title "Copy answer") on the question dialog (desktop), Home's detail pane (phone) and the dialog
 * the pill's Answer opens, light and dark; then answers waiting to be sent (in-chat, copied), Sign off as the escape
 * hatch, and the waiting row's one-click Send.
 */
async function putInChatShots({ shoot, seeded, call, billing }) {
  const pickAnswer = async page => {
    await page.getByText("Retry card_declined once after 24 hours").last().click();
    const note = page.getByPlaceholder(/note for the agent/i).last();
    if (await note.isVisible().catch(() => false)) await note.fill("Only for soft declines. Hard declines still go straight to dunning.");
  };
  const dialog = async page => {
    await openChat(page, "Billing retries", billing.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await page.getByRole("tab", { name: /^Questions/ }).first().click();
    await page.getByRole("button", { name: /^Q1,/ }).first().click();
    await page.getByText("Should charges that fail with card_declined retry").last().waitFor();
  };
  const phone = async page => {
    await openHome(page); await page.setViewportSize(PHONE);
    await (await homeRow(page, "Billing retries")).click();
    await page.getByText("Retry card_declined once after 24 hours").first().waitFor();
  };
  const actionsRow = async page => {
    await page.getByRole("button", { name: /^Put your Q1 answer in the agent's chat/ }).last().waitFor();
    if (!await page.locator('[title="Copy answer"]').count()) throw new Error("the Copy icon has no hover title");
  };
  for (const theme of ["light", "dark"]) {
    await shoot(`pic-dialog-${theme}`, DESKTOP, theme, async page => { await dialog(page); await pickAnswer(page); await actionsRow(page);
      await page.getByText("Send delivers it now, even mid-turn. Put in chat adds it to your message box to edit first.").last().waitFor(); });
    await shoot(`pic-phone-${theme}`, PHONE, theme, async page => { await phone(page); await pickAnswer(page);
      const put = page.getByRole("button", { name: /^Put your Q1 answer in the agent's chat/ }).last();
      await put.evaluate(el => el.scrollIntoView({ block: "center" }));
      if (await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("scrolls sideways");
      await page.getByText("Send delivers it now, even mid-turn. Put in chat adds it to your message box to edit first.").locator("visible=true").first().waitFor(); });
    await shoot(`pic-pill-${theme}`, DESKTOP, theme, async page => { await openChat(page, "Billing retries", billing.prompt);
      await page.getByRole("button", { name: /^Follow-up · / }).last().click();
      // The pill's row has one action, Answer, which opens the same dialog: same buttons.
      await page.getByRole("button", { name: /^Answer .*Retry declined cards\?/ }).last().click();
      await page.getByText("Should charges that fail with card_declined retry").last().waitFor(); await pickAnswer(page); await actionsRow(page); });
  }
  // Waiting to be sent (an-answer-leaves-needs-you-only-when-delivered): Billing's Q1 put in the agent's chat, Contact
  // import's Q1 copied. Both stay in Needs you, on Home's detail pane (desktop and phone) and in the dialog.
  const ws = key => seeded.workspaces.find(w => w.key === key);
  // On the phone, from Follow-up's own screen (no agent composer on it): Put in chat must take the developer to the
  // agent's chat with the answer in its box, and Copy (an icon, no hover on a phone) must say it copied. These taps
  // record Billing's answer as in-chat and Contact import's as copied for the waiting states below.
  await shoot("pic-phone-after-put-in-chat-light", PHONE, "light", async page => { await phone(page); await pickAnswer(page);
    await page.getByRole("button", { name: /^Put your Q1 answer in the agent's chat/ }).last().click();
    await page.waitForFunction(() => [...document.querySelectorAll("textarea")].some(t => t.offsetParent && t.value.includes("Follow-up answer Q1 (")), null, { timeout: 15000 });
    if (await page.getByText("Couldn't open the agent's chat").count()) throw new Error("fell back to Copy");
    // The chat's card says where the answer is, not Answered (answerStatus).
    await page.getByText("In your message box · not sent yet").locator("visible=true").first().waitFor(); });
  await shoot("pic-phone-copy-light", PHONE, "light", async page => {
    await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, "Contact import")).click();
    await page.getByText("Update the existing contact").first().click();
    const copy = page.getByRole("button", { name: "Copy answer", exact: true }).last();
    await copy.click();
    await page.getByText(/^Copied the Q1 answer/).last().waitFor(); });
  // Fallbacks, so the waiting states below don't depend on the taps (a refusal means the tap already recorded it).
  await call("follow.answer-question", { workspaceId: ws("billing").workspaceId, questionId: "Q1", choice: "B", words: "Only for soft declines. Hard declines still go straight to dunning.", action: "chat" }).catch(e => log(`put-in-chat: billing already answered (${e.message ?? e})`));
  await call("follow.answer-question", { workspaceId: ws("csv").workspaceId, questionId: "Q1", choice: "A", action: "copy" }).catch(e => log(`put-in-chat: csv already answered (${e.message ?? e})`));
  const detail = (title, wait) => async page => { await openHome(page); await (await homeRow(page, title)).click(); await page.getByText(wait).first().waitFor(); };
  const detailPhone = (title, wait) => async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, title)).click(); await page.getByText(wait).locator("visible=true").first().waitFor(); };
  for (const theme of ["light", "dark"]) {
    await shoot(`pic-wait-in-chat-home-${theme}`, DESKTOP, theme, detail("Billing retries", "Your Q1 answer isn't sent yet"));
    // a-brief-without-an-ask-never-sits-beside-needs-you: Contact import's "No ask stated" brief isn't drawn beside it.
    await shoot(`pic-wait-copied-home-${theme}`, DESKTOP, theme, async page => { await detail("Contact import", "Your Q1 answer isn't sent yet")(page);
      if (await page.getByText(/^No ask stated/).locator("visible=true").count()) throw new Error("No ask stated beside a Needs-you item"); });
    await shoot(`pic-wait-in-chat-phone-${theme}`, PHONE, theme, detailPhone("Billing retries", "Your Q1 answer isn't sent yet"));
    await shoot(`pic-in-chat-dialog-${theme}`, DESKTOP, theme, async page => { await dialog(page); await page.getByText(/^Put in .*'s chat/).last().waitFor(); });
  }
  // The chat's own card for each answer, desktop and phone: never "Answered" before it is delivered.
  const card = (title, prompt, says, size) => async page => {
    await openChat(page, title, prompt);
    if (size) await page.setViewportSize(size);
    await page.getByText(says).locator("visible=true").first().waitFor();
    if (await page.getByText(/^Answered \d/).locator("visible=true").count()) throw new Error(`${title}: Answered before it was delivered`);
  };
  // Contact import's chat card is a "No ask stated" brief (no needs_you call), so the copied card is Push settings':
  // its brief points at its Q1, copied here.
  await call("follow.answer-question", { workspaceId: ws("push").workspaceId, questionId: "Q1", choice: "A", action: "copy" });
  const pushPrompt = WORKSPACES.find(w => w.key === "push").prompt;
  for (const theme of ["light", "dark"]) {
    await shoot(`pic-card-in-chat-${theme}`, DESKTOP, theme, card("Billing retries", billing.prompt, "In your message box · not sent yet"));
    await shoot(`pic-card-copied-${theme}`, DESKTOP, theme, card("Push settings", pushPrompt, "Copied · not sent yet"));
  }
  await shoot("pic-card-in-chat-phone-light", DESKTOP, "light", card("Billing retries", billing.prompt, "In your message box · not sent yet", PHONE));
  await shoot("pic-card-copied-phone-light", DESKTOP, "light", card("Push settings", pushPrompt, "Copied · not sent yet", PHONE));
  // The escape hatch: the developer edited the marker away, so Follow-up never saw it arrive; signing the agent's row
  // off settles it. Contact import after Sign off: gone from Needs you, and the question says so.
  const signed = await call("follow.inbox-act", { action: "sign_off", agentIds: [ws("csv").agentId] });
  log(`put-in-chat: sign off Contact import -> ${JSON.stringify(signed)}`);
  for (const theme of ["light", "dark"]) {
    await shoot(`pic-signed-off-home-${theme}`, DESKTOP, theme, async page => { await openHome(page); await (await homeRow(page, "Contact import")).click(); await page.waitForTimeout(1500);
      if (await page.getByText("Your Q1 answer isn't sent yet").count()) throw new Error("still waiting after Sign off"); });
    await shoot(`pic-signed-off-dialog-${theme}`, DESKTOP, theme, async page => {
      await openChat(page, "Contact import", WORKSPACES.find(w => w.key === "csv").prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByRole("tab", { name: /^Questions/ }).first().click();
      await page.getByRole("button", { name: /^Q1, Duplicate contacts\?/ }).first().click();
      await page.getByText(/^You signed it off/).last().waitFor(); });
  }
  // The waiting row's Send delivers the recorded answer in one click (Billing's, put in chat above): the row leaves
  // Needs you and the toast says what happened.
  await shoot("pic-sent-from-row-light", DESKTOP, "light", async page => { await detail("Billing retries", "Your Q1 answer isn't sent yet")(page);
    await page.getByRole("button", { name: /^Send your Q1 answer to / }).last().click();
    await page.getByText(/^(Sent your Q1 answer to|Answer saved;|Paseo didn't confirm)/).last().waitFor();
    await page.getByText("Your Q1 answer isn't sent yet").waitFor({ state: "detached" }); });
  // Delivered: the same card now reads Answered (sending flips to sent once Paseo confirms).
  // The answer steers the agent, so Paseo folds the turn's earlier items (the card among them) into its "Ran N
  // command" group under the new reply: open the group, as a person would, to see the card.
  const delivered = size => async page => { await openChat(page, "Billing retries", billing.prompt); if (size) await page.setViewportSize(size);
    const answered = page.getByText(/^Answered \d/).locator("visible=true").first();
    await page.getByText(/^Ran \d+ commands?$/).locator("visible=true").first().click().catch(() => undefined);
    await answered.waitFor({ timeout: 60000 });
    await answered.evaluate(el => el.scrollIntoView({ block: "center" })); };
  for (const theme of ["light", "dark"]) await shoot(`pic-card-delivered-${theme}`, DESKTOP, theme, delivered(null));
  await shoot("pic-card-delivered-phone-light", DESKTOP, "light", delivered(PHONE));
}

async function shootAll({ shoot, seeded, plugin, home, cli, call }) {
  if (only.includes("layout-search")) {
    for (const theme of ["light", "dark"]) for (const [device, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      await shoot(`layout-search-${device}-${theme}`, viewport, theme, async page => {
        await openHome(page);
        await page.setViewportSize(viewport);
        const field = page.getByRole("textbox", { name: /^(Search workspaces, branches, PRs|Search, or ask the Overseer|Search or ask the Overseer)$/ }).first();
        await field.fill("דצשרא דקדדןםמ");
        await page.getByText(/Showing results for.*smart session/).waitFor();
        if (await field.inputValue() !== "דצשרא דקדדןםמ") throw new Error("search rewrote the query");
        await page.getByText("Smart Session", { exact: true }).first().waitFor();
        
      });
    }
    await shoot("layout-search-physical-desktop-dark", DESKTOP, "dark", async page => {
      await openHome(page);
      const field = page.getByRole("textbox", { name: /^(Search workspaces, branches, PRs|Search, or ask the Overseer|Search or ask the Overseer)$/ }).first();
      await field.fill(""); await field.focus();
      const latin = "smart session", greek = "σμαρτ σεσσιον";
      for (const [i, key] of [...greek].entries()) {
        const code = latin[i] === " " ? "Space" : `Key${latin[i].toUpperCase()}`;
        await field.evaluate((el, e) => el.dispatchEvent(new KeyboardEvent("keydown", { ...e, bubbles: true })), { key, code });
        await page.keyboard.insertText(key);
      }
      await page.getByText(/Showing results for.*smart session/).waitFor();
      await page.keyboard.press("Backspace");
      await page.getByText(/Showing results for.*smart sessio[”\u2069]/).waitFor();
      await field.evaluate(el => el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      await page.getByText(/Showing results for.*smart sessio[”\u2069]/).waitFor({ state: "hidden" });
      await field.evaluate(el => el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
      // Restore a trustworthy fresh sequence for the evidence image.
      await field.fill(""); await field.focus();
      for (const [i, key] of [...greek].entries()) {
        const code = latin[i] === " " ? "Space" : `Key${latin[i].toUpperCase()}`;
        await field.evaluate((el, e) => el.dispatchEvent(new KeyboardEvent("keydown", { ...e, bubbles: true })), { key, code });
        await page.keyboard.insertText(key);
      }
      await page.getByText(/Showing results for.*smart session/).waitFor();
    });
    return;
  }
  if (only.includes("menu-bounds")) return menuBoundsShots({ shoot });
  if (only.includes("feeds")) return checkFeeds({ seeded, call, cli, home });
  if (argv.includes("--whats-new-review")) return whatsNewReview({ shoot, seeded, plugin, home, cli, call });
  if (only.includes("notes-after-update")) return notesAfterUpdate({ shoot, plugin, home, cli, call });
  const billing = WORKSPACES.find(w => w.key === "billing");
  // Review evidence for Report an issue… (invariant 154; not README images): the panel's ⋯ with the
  // entry, the row menu on a phone, the sheet already about the workspace; desktop and phone, light and dark. Each shot
  // fails on any horizontal overflow (bounded's own check).
  if (argv.includes("--report-panel-review")) {
    const panelOpen = async page => {
      await openChat(page, "Billing retries", billing.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByRole("button", { name: "More actions for this workspace" }).first().waitFor();
    };
    const entry = page => page.getByRole("menuitem", { name: "Report an issue…" }).filter({ visible: true }).first();
    const noOverflow = async page => {
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (over > 0) throw new Error(`horizontal overflow: ${over}px`);
    };
    const sheet = vp => async page => {
      await panelOpen(page);
      await page.getByRole("button", { name: "More actions for this workspace" }).first().click();
      await entry(page).click();
      await page.getByText("About Billing retries", { exact: true }).last().waitFor();
      if (vp !== DESKTOP) { await page.setViewportSize(vp); await page.getByText("About Billing retries", { exact: true }).last().waitFor(); }
      await noOverflow(page);
    };
    for (const sc of ["light", "dark"]) {
      await shoot(`report-panel-more-${sc}`, DESKTOP, sc, async page => {
        await panelOpen(page);
        await page.getByRole("button", { name: "More actions for this workspace" }).first().click();
        await entry(page).waitFor(); await entry(page).hover(); await noOverflow(page);
      });
      await shoot(`report-panel-sheet-${sc}`, DESKTOP, sc, sheet(DESKTOP));
      await shoot(`report-panel-sheet-phone-${sc}`, PHONE, sc, sheet(PHONE));
      // The dry run the agent shows before any yes (scripts/report-preview.ts: the real Reporter, fictional data, offline).
      const { stdout: preview } = await exec("npx", ["tsx", "scripts/report-preview.ts", sc], { cwd: fileURLToPath(new URL("..", import.meta.url)), maxBuffer: 8 << 20 });
      for (const [tag, vp] of [["", DESKTOP], ["-phone", PHONE]]) for (const part of ["top", "workspace"]) await shoot(`report-panel-dryrun${tag}-${part}-${sc}`, vp, sc, async page => {
        if (vp !== DESKTOP) await page.setViewportSize(vp);
        await page.setContent(preview); await noOverflow(page);
        // "workspace": the This workspace section at the top of the view, the only part the workspace adds.
        if (part === "workspace") await page.evaluate(() => [...document.querySelectorAll("p")].find(p => p.textContent === "This workspace")?.scrollIntoView({ block: "start" }));
      });
      await shoot(`report-panel-menu-phone-${sc}`, PHONE, sc, async page => {
        // Opening a chat sizes the page for desktop: open the panel there, then narrow it to the phone and open ⋯.
        await panelOpen(page); await page.setViewportSize(PHONE);
        await page.getByRole("button", { name: "More actions for this workspace" }).filter({ visible: true }).first().click();
        await entry(page).scrollIntoViewIfNeeded(); await entry(page).waitFor(); await noOverflow(page);
      });
    }
    return;
  }
  // Review evidence for Rename title with AI (not README images): the row menu item, the panel's More button and menu, the
  // dialog suggesting, ready, edited and failed, the toast with Undo and the Undo link; desktop and phone, dark and light.
  if (argv.includes("--rename-review")) {
    const mode = m => fs.writeFile(join(home, "claude-mode"), m);
    // One state can't hold the harness slot: each shot gets 90 s, then fails on its own and the run moves on.
    // --rename-only a,b: a subset of these shots (the rest are skipped).
    const pick = arg("--rename-only")?.split(",").map(x => x.trim());
    const bounded = async (name, ...rest) => {
      if (pick && !pick.includes(name)) return;
      let timer;
      const late = new Promise(r => { timer = setTimeout(() => { failures.push(`${name} (timed out)`); r(); }, 90_000); });
      try { await Promise.race([shoot(name, ...rest), late]); } finally { clearTimeout(timer); }
    };
    const billingId = seeded.workspaces.find(w => w.key === "billing").workspaceId;
    const rowMenuAt = async page => {
      await openHome(page);
      await (await homeRow(page, "Billing retries")).click({ button: "right", position: { x: 160, y: 18 } });
      const menu = page.getByRole("menu", { name: "Actions for Billing retries" });
      await menu.getByRole("menuitem", { name: "Rename title with AI…" }).waitFor();
      return menu;
    };
    const dialog = (vp, wait) => async page => {
      await (await rowMenuAt(page)).getByRole("menuitem", { name: "Rename title with AI…" }).click();
      if (vp !== DESKTOP) await page.setViewportSize(vp);
      await wait(page);
    };
    const ready = page => page.getByRole("textbox", { name: "New name" }).last().evaluate(el => el.value.length > 0 || Promise.reject(new Error("empty"))).catch(async () => { await page.waitForFunction(() => [...document.querySelectorAll('[aria-label="New name"]')].some(el => el.value)); });
    if (argv.includes("--rename-fixup-review")) {
      await mode("repair");
      for (const scheme of ["light", "dark"]) await bounded(`rename-fixed-${scheme}`, DESKTOP, scheme, dialog(DESKTOP, async page => {
        await ready(page);
        const name = await page.getByRole("textbox", { name: "New name" }).last().inputValue();
        if (name !== "Add backoff for soft card declines in billing") throw new Error("repairable model reply was not normalized");
        if (!await page.getByRole("button", { name: "Rename", exact: true }).last().isEnabled()) throw new Error("repaired suggestion cannot be renamed");
      }));
      await mode("unusable");
      for (const scheme of ["light", "dark"]) await bounded(`rename-editable-${scheme}`, DESKTOP, scheme, dialog(DESKTOP, async page => {
        await ready(page);
        await page.getByText("Use words, not a branch name.", { exact: true }).last().waitFor();
        if (await page.getByText("Couldn't suggest a name. Type one, or try again.", { exact: true }).count()) throw new Error("unusable model reply was shown as a provider failure");
        if (await page.getByRole("button", { name: "Rename", exact: true }).last().isEnabled()) throw new Error("an invalid candidate can bypass the name rule");
      }));
      return;
    }
    const panelOpen = async page => {
      await openChat(page, "Billing retries", billing.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByRole("button", { name: "More actions for this workspace" }).first().waitFor();
    };
    await bounded("rename-menu", DESKTOP, "dark", async page => { await rowMenuAt(page); });
    await bounded("rename-panel-header", DESKTOP, "light", async page => { await panelOpen(page); });
    await bounded("rename-panel-more", DESKTOP, "dark", async page => {
      await panelOpen(page);
      await page.getByRole("button", { name: "More actions for this workspace" }).first().click();
      await page.getByRole("menuitem", { name: "Rename title with AI…" }).waitFor();
    });
    await mode("slow");
    for (const [n, vp, sc] of [["rename-suggesting", DESKTOP, "dark"], ["rename-suggesting-phone-light", PHONE, "light"]])
      await bounded(n, vp, sc, dialog(vp, page => page.getByText("Suggesting a name…").last().waitFor()));
    // Let the slow replies drain from the job queue (one at a time) before the next state.
    await new Promise(r => setTimeout(r, 42000));
    await mode("fail");
    for (const [n, vp, sc] of [["rename-error", DESKTOP, "dark"], ["rename-error-phone-light", PHONE, "light"]])
      await bounded(n, vp, sc, dialog(vp, page => page.getByText(/Couldn't suggest a name/).last().waitFor()));
    await mode("ready");
    for (const [n, vp, sc] of [["rename-ready", DESKTOP, "dark"], ["rename-ready-light", DESKTOP, "light"], ["rename-ready-phone", PHONE, "dark"], ["rename-ready-phone-light", PHONE, "light"]])
      await bounded(n, vp, sc, dialog(vp, ready));
    await bounded("rename-invalid", DESKTOP, "dark", dialog(DESKTOP, async page => {
      await ready(page);
      await page.getByRole("textbox", { name: "New name" }).last().fill("feat/retry-soft-declines");
      await page.getByText("Use words, not a branch name.").last().waitFor();
    }));
    await bounded("rename-toast", DESKTOP, "dark", dialog(DESKTOP, async page => {
      await ready(page);
      await page.getByRole("button", { name: "Rename" }).last().click();
      await page.getByText(/^Renamed to Add APP-142 backoff for soft card declines/).last().waitFor();
      // The toast lasts 10 s (held under the pointer): shoot it now, with the pointer resting on it.
      await page.getByText(/^Renamed to Add APP-142/).last().hover();
      await page.screenshot({ path: join(out, "follow-up-rename-toast-live.png"), animations: "disabled", caret: "hide" });
    }));
    await bounded("rename-undo-link", DESKTOP, "light", async page => {
      await openHome(page);
      await (await homeRow(page, "Add APP-142 backoff for soft card declines")).click({ button: "right", position: { x: 160, y: 18 } });
      await page.getByRole("menuitem", { name: "Rename title with AI…" }).click();
      await page.getByRole("button", { name: "Undo last rename" }).last().waitFor();
      await page.getByText("Suggesting a name…").last().waitFor({ state: "detached" });
    });
    await call("follow.rename-workspace", { workspaceId: billingId, undo: true }).catch(error => log(`undo after review: ${error.message}`));
  }
  // The sort menu's footer (--sortfoot-review, Paseo 0.16): only when the ranking last ran. The ranker is turned on so
  // the menu has Re-rank now, with ranker.json's last run in the future so the schedule never calls a real model.
  // Never ran first (no priorities: "Not ranked yet"), then priorities set through the agent tool ("Ranked …"), on
  // the sidebar view's menu and on Home's. Everything is put back after.
  if (argv.includes("--sortfoot-review")) {
    const rankerFile = join(home, "plugin-data", "follow-up", "ranker.json");
    await fs.writeFile(rankerFile, JSON.stringify({ version: 1, lastHash: null, lastRunAt: "2099-01-01T00:00:00.000Z", lastModelAt: null, day: null, runsToday: 0, health: {}, notStarted: [], last: null, slackSince: null, planning: null, prev: {}, model: null }));
    const caller = seeded.workspaces.find(w => w.key === "audit").agentId;
    await actPlanned(call, caller, "set_display", { values: { enable_ranker: true } });
    const sidebarMenu = async page => {
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      const view = page.getByTestId("plugin-sidebar-view");
      await view.getByRole("button", { name: /^Display: / }).first().click();
      await page.getByRole("menuitem", { name: /^Sort/ }).first().click();
      await page.getByRole("menuitem", { name: /Re-rank now/ }).first().waitFor({ timeout: 60000 });
      return view;
    };
    const footer = async (scope, text) => { await scope.getByText(text).first().waitFor({ timeout: 30000 }); log(`sortfoot: footer reads "${await scope.getByText(text).first().textContent()}"`); };
    await shoot("sortfoot-never-ran-dark", SIDEBAR, "dark", async page => { await footer(await sidebarMenu(page), "Not ranked yet"); });
    await actPlanned(call, caller, "set_priorities", { priorities: [{ workspace: seeded.workspaces.find(w => w.key === "billing").workspaceId, score: 90, reason: "Declines are piling up" }, { workspace: seeded.workspaces.find(w => w.key === "csv").workspaceId, score: 70, reason: "Waiting on one answer" }], replace: true });
    await shoot("sortfoot-sidebar-light", SIDEBAR, "light", async page => { await footer(await sidebarMenu(page), /^Ranked /); });
    await shoot("sortfoot-home-dark", SIDEBAR, "dark", async page => {
      await openHome(page);
      // Home's own sort button, not the sidebar view's beside it.
      for (const b of await page.getByRole("button", { name: /^Display: / }).all()) if (!await b.evaluate(e => !!e.closest('[data-testid="plugin-sidebar-view"]'))) { await b.click(); break; }
      await page.getByRole("menuitem", { name: /^Sort/ }).first().click();
      await page.getByRole("menuitem", { name: /Re-rank now/ }).first().waitFor({ timeout: 30000 });
      await footer(page, /^Ranked /);
    });
    await actPlanned(call, caller, "set_display", { values: { enable_ranker: false } });
    await fs.rm(rankerFile, { force: true });
  }
  // Sidebar parity (--parity-review, Paseo 0.17 with pins: HARNESS_PASEO=0.16 runs the ~/.local CLI): the sidebar view
  // as Paseo's sidebar plus Follow-up's line (invariant sidebar-view-is-paseo-s-sidebar-plus-follow-up-s-line). Two
  // workspaces pinned from Follow-up's own row menu (Paseo's pin), then: the view dark and light, the Display menu,
  // Grouping › Project, Home on a phone and on a desktop after Running became Working.
  if (argv.includes("--parity-review")) {
    const caller = seeded.workspaces.find(w => w.key === "audit").agentId;
    const parityView = async page => {
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      await page.setViewportSize(SIDEBAR);
      const view = page.getByTestId("plugin-sidebar-view");
      await view.getByRole("button", { name: /^Billing retries/ }).first().waitFor({ timeout: 60000 });
      return view;
    };
    const pin = async (page, view, title) => {
      await view.getByRole("button", { name: new RegExp(`^${title}`) }).first().click({ button: "right", position: { x: 60, y: 12 } });
      await page.getByRole("menu", { name: `Actions for ${title}` }).getByRole("menuitem", { name: "Pin to top" }).click();
      await view.getByText("Pinned", { exact: true }).first().waitFor({ timeout: 30000 });
    };
    const pinnedFirst = async view => { const t = await view.innerText(); if (t.indexOf("Pinned") < 0 || t.indexOf("Pinned") > t.indexOf("Webhook signing")) throw new Error("Pinned is not on top"); };
    await shoot("parity-sidebar-dark", SIDEBAR, "dark", async page => {
      const view = await parityView(page);
      await pin(page, view, "Billing retries");
      await pin(page, view, "Webhook signing");
      await pinnedFirst(view);
      if (await view.getByText("Running", { exact: true }).count()) throw new Error("the Running group is still named Running");
    });
    await shoot("parity-sidebar-light", SIDEBAR, "light", async page => { await pinnedFirst(await parityView(page)); });
    await shoot("parity-menu-dark", SIDEBAR, "dark", async page => {
      const view = await parityView(page);
      await view.getByRole("button", { name: /^Display: / }).first().click();
      await page.getByRole("menuitem", { name: /^Show background/ }).first().waitFor();
    });
    await shoot("parity-grouping-menu-dark", SIDEBAR, "dark", async page => {
      const view = await parityView(page);
      await view.getByRole("button", { name: /^Display: / }).first().click();
      await page.getByRole("menuitem", { name: /^Grouping/ }).first().click();
      await page.getByRole("menuitem", { name: /^Project/ }).first().waitFor();
    });
    await shoot("parity-grouping-project-dark", SIDEBAR, "dark", async page => {
      const view = await parityView(page);
      await view.getByRole("button", { name: /^Display: / }).first().click();
      await page.getByRole("menuitem", { name: /^Grouping/ }).first().click();
      await page.getByRole("menuitem", { name: /^Project/ }).first().click();
      await view.getByRole("button", { name: /^Display: grouping Project/ }).first().waitFor({ timeout: 15000 });
    });
    await actPlanned(call, caller, "set_display", { values: { home_view: { grouping: "status" } } });
    await shoot("parity-phone-dark", PHONE, "dark", async page => {
      await openHome(page);
      await page.setViewportSize(PHONE);
      await page.getByText("Pinned", { exact: true }).first().waitFor({ timeout: 30000 });
    });
    for (const scheme of ["dark", "light"]) await shoot(`parity-home-${scheme}`, DESKTOP, scheme, async page => {
      await openHome(page);
      await page.getByText("Needs you", { exact: true }).first().waitFor({ timeout: 30000 });
      log(`parity: Home shows Working ${await page.getByText("Working", { exact: true }).count()}, Running ${await page.getByText("Running", { exact: true }).count()}`);
    });
  }
  // Section search (--secsearch-review, Paseo 0.16): the panel's Pull requests, Tasks and Activity searched in place, on
  // Billing retries with five more tasks (three done, so the "done" fold holds them). Each section light and dark (the
  // other cards show the icon at rest), a no-match, and the phone (the larger view at 390) in light.
  if (argv.includes("--secsearch-review")) {
    const ws = seeded.workspaces.find(w => w.key === "billing");
    const tasks = [
      ["Backfill retry_count for open invoices", "pending", ""],
      ["Watch the dunning email bounce rate for a week", "waiting", ""],
      ["Cap retries at four attempts", "done", "Retries stop after the fourth charge attempt, and the dunning email goes out after it."],
      ["Log each retry with the invoice id", "done", "Every retry writes the invoice id and the attempt number to the billing log."],
      ["Skip retries for hard declines", "done", "stolen_card and lost_card go straight to the dunning email; only soft declines retry."],
    ];
    for (const [title, status, evidence] of tasks) await call("follow.obligation", { agentId: ws.agentId, title, status, ...(evidence ? { evidence } : {}) });
    const panel = async page => {
      await openChat(page, billing.title, billing.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByRole("button", { name: /^Pull request 142: / }).first().waitFor({ timeout: 60000 });
    };
    /** Opens a section's search, types the query, and brings that card to the top of the panel. */
    const searchIn = (placeholder, query, wait) => async page => {
      await page.getByRole("button", { name: placeholder, exact: true }).last().click();
      const field = page.getByPlaceholder(placeholder).last();
      await field.fill(query);
      await wait(page);
      await field.evaluate(el => el.scrollIntoView({ block: "center" }));
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    };
    const tasksDunning = searchIn("Search tasks", "dunning", page => page.getByText(/^Evidence · /).last().waitFor());
    const shots = [
      ["secsearch-tasks", "light", async page => { await panel(page); await tasksDunning(page); }],
      ["secsearch-tasks", "dark", async page => { await panel(page); await tasksDunning(page); }],
      // A merged PR from the "more merged" fold, found by its title.
      ["secsearch-prs", "light", async page => { await panel(page); await searchIn("Search pull requests", "schedule", p => p.getByText("1 of 3").last().waitFor())(page); }],
      // A failing check's name: line 2 becomes "Check · test".
      ["secsearch-prs", "dark", async page => { await panel(page); await searchIn("Search pull requests", "test", p => p.getByText(/^Check · /).last().waitFor())(page); }],
      ["secsearch-activity", "light", async page => { await panel(page); await searchIn("Search activity", "declined", p => p.getByRole("tab", { name: /^Questions, 1/ }).last().waitFor())(page); }],
      ["secsearch-activity-questions", "dark", async page => {
        await panel(page);
        await searchIn("Search activity", "declined", p => p.getByRole("tab", { name: /^Questions, 1/ }).last().waitFor())(page);
        await page.getByRole("tab", { name: /^Questions, 1/ }).last().click();
        await page.getByRole("button", { name: /^Q1, Retry declined cards\?/ }).last().waitFor();
      }],
      ["secsearch-nomatch", "dark", async page => { await panel(page); await searchIn("Search tasks", "zebra", p => p.getByText("No tasks match ‘zebra’").last().waitFor())(page); }],
    ];
    for (const [name, scheme, drive] of shots) await shoot(`${name}-${scheme}`, DESKTOP, scheme, drive);
    await shoot("secsearch-phone-light", PHONE, "light", async page => {
      await panel(page);
      await page.getByRole("button", { name: "Search tasks", exact: true }).last().waitFor({ timeout: 60000 });
      await page.setViewportSize(PHONE);
      await tasksDunning(page);
      if (await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("secsearch-phone scrolls sideways");
    });
  }
  // GitHub limit low (--github-wait-review): the account's GraphQL budget under Follow-up's 20 % reserve, so its PR
  // reads wait for the reset and the panel's Pull requests card says until when (Workspace.githubWait). Billing retries'
  // panel, desktop light and dark, and the larger view at 390 light and dark.
  if (argv.includes("--github-wait-review")) {
    const fixture = join(home, "gh-fixture.json");
    const clock = JSON.parse(await fs.readFile(clockFile, "utf8"));
    const resetAt = new Date(Math.max(clock.fake + (Date.now() - clock.real) * clock.rate, BASE + VIEW) + 25 * 60_000).toISOString();
    const d = JSON.parse(await fs.readFile(fixture, "utf8"));
    await fs.writeFile(fixture, JSON.stringify({ ...d, _rate: { cost: 1, remaining: 640, limit: 5000, resetAt } }));
    const panel = async page => {
      await openChat(page, billing.title, billing.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByText(/^GitHub limit low · updates again at /).last().waitFor({ timeout: 90000 });
    };
    for (const scheme of ["light", "dark"]) await shoot(`github-wait-${scheme}`, DESKTOP, scheme, async page => {
      await panel(page);
      await page.getByText(/^GitHub limit low/).last().evaluate(el => el.scrollIntoView({ block: "center" }));
    });
    for (const scheme of ["light", "dark"]) await shoot(`github-wait-phone-${scheme}`, PHONE, scheme, async page => {
      await panel(page);
      await page.setViewportSize(PHONE);
      const line = page.getByText(/^GitHub limit low/).last();
      await line.waitFor({ timeout: 60000 });
      await line.evaluate(el => el.scrollIntoView({ block: "center" }));
      if (await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("github-wait-phone scrolls sideways");
    });
    await fs.writeFile(fixture, JSON.stringify(d));
  }
  // The filter's ranking (--rank-review, Paseo 0.16): two workspaces renamed so "staging" is in their titles, while it
  // stays in other rows' second lines (Search filters' permission, SSO login's next step). Inside each group the title
  // matches come first, in the list's order; the second-line matches follow. Renames are undone after.
  if (argv.includes("--rank-review")) {
    const renamed = [["webhooks", "Webhook signing on staging"], ["email", "Staging onboarding email"]]
      .map(([key, title]) => ({ id: seeded.workspaces.find(w => w.key === key).workspaceId, title }));
    for (const r of renamed) await call("follow.rename-workspace", { workspaceId: r.id, title: r.title });
    for (const scheme of ["light", "dark"]) {
      await shoot(`rank-filter-${scheme}`, SIDEBAR, scheme, async page => {
        await page.goto(`${ORIGIN}/settings/sidebar`);
        await page.getByText("Default view", { exact: true }).first().click();
        await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
        await openHome(page);
        const view = page.getByTestId("plugin-sidebar-view");
        await view.getByRole("button", { name: /^Staging onboarding email/ }).first().waitFor({ timeout: 60000 });
        await view.getByPlaceholder("Filter workspaces").fill("staging");
        await view.getByRole("button", { name: /^SSO login/ }).first().waitFor();
        const order = await view.getByRole("button", { name: /^(Webhook signing on staging|Staging onboarding email|Search filters|SSO login)/ }).evaluateAll(els => els.map(e => (e.getAttribute("aria-label") ?? "").split(".")[0]));
        log(`rank: filter "staging" draws ${order.join(" · ")}`);
      });
    }
    for (const r of renamed) await call("follow.rename-workspace", { workspaceId: r.id, undo: true }).catch(error => log(`undo after rank review: ${error.message}`));
  }
  // The sidebar filter is Home's search (--only sidebar-search, Paseo 0.16+: sidebar-filter-uses-home-search). One
  // workspace in Waiting on others is renamed so "staging" is its title, while it stays in Needs-you rows' second lines
  // (Search filters' permission). Desktop: the sidebar view filtered and Home's search for the same query in one frame;
  // phone: the sidebar drawer filtered. Checks that both draw the same rows in the same order. The rename is undone after.
  if (only.includes("sidebar-search")) {
    const renamed = [{ id: seeded.workspaces.find(w => w.key === "invites").workspaceId, title: "Staging invite links" }];
    for (const r of renamed) await call("follow.rename-workspace", { workspaceId: r.id, title: r.title });
    const Q = "staging";
    // --before: the same frames on the old code, for comparison; the checks only log there.
    const check = (ok, message) => { if (ok) return; if (argv.includes("--before")) log(`sidebar-search (before): ${message}`); else throw new Error(message); };
    const names = /^(Staging invite links|Onboarding email|Search filters|SSO login|Billing retries|Webhook signing|Usage dashboard|Team invites|Push settings|Contact import|Invoice PDFs|Dark mode tokens|Audit log export)/;
    const orderIn = async loc => loc.getByRole("button", { name: names }).evaluateAll(els => els.map(e => (e.getAttribute("aria-label") ?? "").split(/[.,]/)[0]));
    const pickView = async page => {
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      const view = page.getByTestId("plugin-sidebar-view");
      await view.getByRole("button", { name: /^Staging invite links/ }).first().waitFor({ timeout: 60000 });
      return view;
    };
    for (const scheme of ["light", "dark"]) {
      await shoot(`sidebar-search-${scheme}`, DESKTOP, scheme, async page => {
        const view = await pickView(page);
        await view.getByPlaceholder("Filter workspaces").fill(Q);
        await view.getByRole("button", { name: /^SSO login/ }).first().waitFor();
        const home = page.getByPlaceholder(/^Search/).first();
        await home.fill(Q);
        await page.waitForTimeout(800);
        const side = await orderIn(view);
        const all = await orderIn(page.locator("body"));
        const homeRows = all.slice(side.length);
        log(`sidebar-search: sidebar "${Q}" draws ${side.join(" · ")}; Home draws ${homeRows.join(" · ")}`);
        check(!(side[0] !== "Staging invite links"), `the best match isn't first in the sidebar: ${side.join(" · ")}`);
        check(!(side.join("|") !== homeRows.join("|")), `sidebar and Home differ: ${side.join(" · ")} / ${homeRows.join(" · ")}`);
        check(!(await view.getByText(/^(NEEDS YOU|Needs you|WAITING|Waiting on others)$/).count()), "group headers drawn while filtering");
        await page.locator("input:focus").blur().catch(() => {});
      });
      await shoot(`sidebar-search-phone-${scheme}`, DESKTOP, scheme, async page => {
        const view = await pickView(page);
        await page.setViewportSize(PHONE);
        const back = page.getByRole("button", { name: /^(back|go back|open (menu|sidebar|navigation)|menu)$/i }).first();
        if (await back.count()) await back.click(); else await page.mouse.click(34, 36);
        await page.waitForTimeout(500);
        await page.mouse.click(34, 36);
        await view.getByPlaceholder(/^Filter/).fill(Q);
        await view.getByRole("button", { name: /^SSO login/ }).first().waitFor();
        log(`sidebar-search: phone sidebar draws ${(await orderIn(view)).join(" · ")}`);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        check(!(overflow > 0), `horizontal overflow ${overflow}px at phone width`);
      });
      // Enter in the filter opens the top match (its chat or its Follow-up view, per the Open workspace setting).
      if (scheme === "dark" && !argv.includes("--before")) await shoot("sidebar-search-enter-dark", DESKTOP, scheme, async page => {
        const view = await pickView(page);
        await view.getByPlaceholder("Filter workspaces").fill(Q);
        await view.getByRole("button", { name: /^SSO login/ }).first().waitFor();
        await page.keyboard.press("Enter");
        await page.getByText("APP-171 Team invite links", { exact: false }).first().waitFor({ timeout: 15000 });
        log("sidebar-search: Enter opened the top match");
      });
    }
    // The query about the Overseer (its row first, the first stop) and a query nothing matches, on the new code only.
    if (!argv.includes("--before")) {
      await shoot("sidebar-search-overseer-light", DESKTOP, "light", async page => {
        const view = await pickView(page);
        await view.getByPlaceholder("Filter workspaces").fill("overseer");
        await view.getByRole("button", { name: /^Overseer\./ }).first().waitFor({ timeout: 15000 });
        log(`sidebar-search: "overseer" draws ${(await view.getByRole("button", { name: /^(Overseer|Staging|Search|SSO)/ }).evaluateAll(els => els.map(e => (e.getAttribute("aria-label") ?? "").split(/[.,]/)[0]))).join(" · ")}`);
      });
      await shoot("sidebar-search-none-dark", DESKTOP, "dark", async page => {
        const view = await pickView(page);
        await page.setViewportSize(PHONE);
        const back = page.getByRole("button", { name: /^(back|go back|open (menu|sidebar|navigation)|menu)$/i }).first();
        if (await back.count()) await back.click(); else await page.mouse.click(34, 36);
        await page.waitForTimeout(500);
        await page.mouse.click(34, 36);
        await view.getByPlaceholder(/^Filter/).fill("qqzx");
        await view.getByText("No workspace, branch or PR matches.").first().waitFor({ timeout: 15000 });
      });
    }
    for (const r of renamed) await call("follow.rename-workspace", { workspaceId: r.id, undo: true }).catch(error => log(`undo after sidebar search review: ${error.message}`));
  }
  // The search key tries the sidebar filter first (--only sidebar-filter-key, Paseo 0.16+:
  // the-search-key-tries-the-sidebar-filter-first). Home with Follow-up's sidebar view: the filter's chip names the key
  // (idle); Ctrl+Shift+K puts the caret in the filter and the "again" line shows (a query typed); Ctrl+Shift+K again
  // lands in Home's search with that query. Light and dark at 1440; writes sidebar-filter-key.json.
  if (only.includes("sidebar-filter-key")) {
    const results = [];
    const check = (ok, message) => { results.push({ ok: !!ok, message }); if (!ok) throw new Error(message); };
    const Q = "billing";
    const pickView = async page => {
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      const view = page.getByTestId("plugin-sidebar-view");
      await view.getByPlaceholder("Filter workspaces").waitFor({ timeout: 60000 });
      await page.getByPlaceholder(/^Search/).first().waitFor({ timeout: 60000 });
      return view;
    };
    const focusedIs = (page, where) => page.evaluate(w => {
      const el = document.activeElement;
      const inView = !!el?.closest?.('[data-testid="plugin-sidebar-view"]');
      return el?.tagName === "INPUT" && (w === "filter" ? inView : !inView && /^Search/.test(el.getAttribute("placeholder") ?? ""));
    }, where);
    for (const scheme of ["light", "dark"]) {
      await shoot(`sidebar-filter-key-idle-${scheme}`, DESKTOP, scheme, async page => {
        const view = await pickView(page);
        await page.locator("input:focus").blur().catch(() => {});
        await page.mouse.click(900, 600);
        check(await view.getByText("Ctrl+Shift+K", { exact: true }).count() > 0, `${scheme}: the filter's chip names Ctrl+Shift+K`);
        check(!(await view.getByText(/⌘K|Ctrl\+K(?!\w)/).count()), `${scheme}: the filter never names Paseo's ⌘K`);
      });
      await shoot(`sidebar-filter-key-filter-${scheme}`, DESKTOP, scheme, async page => {
        const view = await pickView(page);
        await page.mouse.click(900, 600);
        await page.keyboard.press("Control+Shift+K");
        await page.waitForTimeout(300);
        check(await focusedIs(page, "filter"), `${scheme}: the first press lands in the sidebar filter`);
        await page.keyboard.type(Q);
        await view.getByText("Ctrl+Shift+K again: search all of Home", { exact: true }).waitFor({ timeout: 5000 });
        check(true, `${scheme}: the again line shows while the filter is focused`);
        page.keepFocus = true;
      });
      await shoot(`sidebar-filter-key-home-${scheme}`, DESKTOP, scheme, async page => {
        const view = await pickView(page);
        await page.mouse.click(900, 600);
        await page.keyboard.press("Control+Shift+K");
        await page.waitForTimeout(300);
        await page.keyboard.type(Q);
        await page.keyboard.press("Control+Shift+K");
        await page.waitForTimeout(800);
        check(await focusedIs(page, "home"), `${scheme}: the second press lands in Home's search`);
        const value = await page.getByPlaceholder(/^Search/).first().inputValue();
        check(value === Q, `${scheme}: Home's search carries "${Q}" (got "${value}")`);
        check(!(await view.getByText(/again: search all of Home/).count()), `${scheme}: the again line goes with the caret`);
        page.keepFocus = true;
      });
    }
    await fs.writeFile(join(out, "sidebar-filter-key.json"), JSON.stringify(results, null, 2));
  }
  // Review evidence for the sidebar view's row menu (Paseo 0.16+, HARNESS_PASEO=0.16): Follow-up's view picked in
  // Settings → Sidebar, then a row's menu from a right-click and from Shift+F10; dark and light. On a host without
  // sidebar views this fails at "Follow-up: Needs you" (the option doesn't exist).
  if (argv.includes("--sidebar-review")) {
    const sidebarRow = async page => {
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      const view = page.getByTestId("plugin-sidebar-view");
      const row = view.getByRole("button", { name: /^Billing retries/ }).first();
      await row.waitFor();
      return { view, row };
    };
    const menuOpen = page => page.getByRole("menu", { name: "Actions for Billing retries" }).getByRole("menuitem", { name: "Rename title with AI…" }).waitFor();
    // --rename-only also picks among these (sidebar-menu-click-dark, sidebar-menu-key-light, …).
    const pick = arg("--rename-only")?.split(",").map(x => x.trim());
    const pickShot = (name, ...rest) => !pick || pick.includes(name) ? shoot(name, ...rest) : undefined;
    for (const scheme of ["dark", "light"]) {
      await pickShot(`sidebar-menu-click-${scheme}`, DESKTOP, scheme, async page => {
        const { row } = await sidebarRow(page);
        await row.click({ button: "right", position: { x: 60, y: 12 } });
        await menuOpen(page);
        // Ask the Overseer needs Home's omnibox, so it isn't in this menu at all.
        if (await page.getByRole("menuitem", { name: /Ask the Overseer/ }).count()) throw new Error("Ask the Overseer shown in the sidebar view");
      });
      await pickShot(`sidebar-menu-key-${scheme}`, DESKTOP, scheme, async page => {
        const { row } = await sidebarRow(page);
        await row.focus();
        await page.keyboard.press("Shift+F10");
        await menuOpen(page);
      });
    }
  }
  // Each surface keeps its own sort (--only own-sort, Paseo 0.16+: HARNESS_PASEO=0.16): the sidebar view's Sort set to
  // Recent from its own Display menu while Home stays on Priority, one desktop frame with both, dark and light. Checks
  // both menus' labels, that Home's order didn't move, and that a reload keeps both (they are host settings).
  if (only.includes("own-sort")) {
    const label = async loc => (await loc.getByRole("button", { name: /^Display: / }).first().getAttribute("aria-label")) ?? "";
    let set = false;
    for (const scheme of ["dark", "light"]) await shoot(`own-sort-${scheme}`, DESKTOP, scheme, async page => {
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      const view = page.getByTestId("plugin-sidebar-view");
      await view.getByRole("button", { name: /^Billing retries/ }).first().waitFor({ timeout: 60000 });
      const homeOrder = async () => { for (const b of await page.getByRole("button", { name: /^Display: / }).all()) if (!await b.evaluate(e => !!e.closest('[data-testid="plugin-sidebar-view"]'))) return (await b.getAttribute("aria-label")) ?? ""; return ""; };
      if (!set) {
        const before = await homeOrder();
        await view.getByRole("button", { name: /^Display: / }).first().click();
        await page.getByRole("menuitem", { name: /^Sort/ }).first().click();
        await page.getByRole("menuitem", { name: /^Recent/ }).first().click();
        await page.keyboard.press("Escape").catch(() => {});
        await view.getByRole("button", { name: /^Display: .*sort Recent/ }).first().waitFor({ timeout: 15000 });
        if (await homeOrder() !== before) throw new Error(`Home's order moved with the sidebar's: ${before} -> ${await homeOrder()}`);
        set = true;
        await page.reload();
        await view.getByRole("button", { name: /^Display: .*sort Recent/ }).first().waitFor({ timeout: 60000 });
      }
      const side = await label(view), home = await homeOrder();
      log(`own-sort: sidebar "${side}", Home "${home}"`);
      if (!/sort Recent/.test(side) || !/sort Priority/.test(home)) throw new Error(`expected the sidebar on Recent and Home on Priority: "${side}" / "${home}"`);
    });
  }
  // The sidebar view's status badges (--only badges, Paseo 0.17+ for pins: HARNESS_PASEO=0.16 runs the ~/.local CLI):
  // the row under the filter bar, above Pinned, at Paseo's narrowest and widest sidebar (its resize handle dragged to
  // each end), light and dark, then with Working filtered. Two workspaces are pinned so Pinned sits under the row.
  // Each count is checked against the rows the filter lists. On a build without the badges (`--before`) only the
  // unfiltered shots are taken.
  if (only.includes("badges")) {
    const before = argv.includes("--before");
    let pinned = false;
    const badgesView = async (page, width) => {
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      await page.setViewportSize(SIDEBAR);
      const view = page.getByTestId("plugin-sidebar-view");
      await view.getByRole("button", { name: /^Billing retries/ }).first().waitFor({ timeout: 60000 });
      if (!pinned) {
        for (const title of ["Billing retries", "Webhook signing"]) {
          await view.getByRole("button", { name: new RegExp(`^${title}`) }).first().click({ button: "right", position: { x: 60, y: 12 } });
          await page.getByRole("menu", { name: `Actions for ${title}` }).getByRole("menuitem", { name: "Pin to top" }).click();
          await view.getByText("Pinned", { exact: true }).first().waitFor({ timeout: 30000 });
        }
        pinned = true;
      }
      if (!width) { await page.waitForTimeout(400); return view; }
      // Paseo's own resize handle, dragged past either end: it clamps to its min or max.
      const handle = page.getByTestId("left-sidebar-resize-handle").first();
      const h = await handle.boundingBox();
      if (!h) throw new Error("no sidebar resize handle");
      await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
      await page.mouse.down();
      await page.mouse.move(width === "narrow" ? 40 : 900, h.y + h.height / 2, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(400);
      const box = await view.boundingBox();
      log(`badges: sidebar ${width} is ${Math.round(box.width)} px`);
      return view;
    };
    const clipOf = async view => { const b = await view.boundingBox(); return { x: Math.max(0, b.x - 1), y: Math.max(0, b.y - 1), width: b.width + 24, height: Math.min(560, b.height) }; };
    const checkCounts = async (page, view) => {
      for (const badge of await view.getByTestId(/^follow-up-status-badge-/).all()) {
        // Quiet lists its rows under folded projects (each fold says its count); every other group draws its rows.
        if ((await badge.getAttribute("data-testid")) === "follow-up-status-badge-quiet") continue;
        const label = await badge.getAttribute("aria-label");
        const n = Number(/^(\d+)/.exec(label ?? "")?.[1]);
        await badge.click();
        await page.waitForTimeout(300);
        const rows = await view.locator('[id^="follow-up-row-"]').count();
        await badge.click();
        await page.waitForTimeout(200);
        log(`badges: ${label?.split(".")[0]} lists ${rows} rows`);
        if (rows !== n) throw new Error(`${label}: the list shows ${rows} rows`);
      }
    };
    // 2.6.0's notes image (`--shot '^notes-sidebar'`): the sidebar view at Paseo's default width, its status row, the
    // filter, Pinned and the top of Needs you; CHANGELOG.md pins it to a commit, never main.
    if (!before) await shoot("notes-sidebar", SIDEBAR, "dark", async page => {
      const view = await badgesView(page, null);
      await view.getByTestId("follow-up-status-badges").waitFor();
      // Pinning leaves the list scrolled to the pinned row: back to the top, so Pinned and the Overseer show.
      await view.evaluate(el => { for (const n of [el, ...el.querySelectorAll("*")]) if (n.scrollHeight > n.clientHeight + 1) n.scrollTop = 0; });
      await view.getByText("Pinned", { exact: true }).first().hover();
      await page.mouse.wheel(0, -4000); await page.waitForTimeout(400);
      if (!(await view.getByText("Pinned", { exact: true }).first().isVisible())) throw new Error("the Pinned header is off screen");
      const b = await view.boundingBox();
      // Down to the first Needs you row: a taller crop filled the whole first screen of What's new (the 2.6.0 critique).
      return { x: Math.max(0, b.x - 1), y: Math.max(0, b.y - 1), width: b.width + 2, height: Math.min(380, b.height) };
    }, { scale: 2 });
    for (const width of ["narrow", "wide"]) for (const scheme of ["dark", "light"]) {
      await shoot(`badges-${before ? "before" : "after"}-${width}-${scheme}`, SIDEBAR, scheme, async page => {
        const view = await badgesView(page, width);
        if (!before) {
          await view.getByTestId("follow-up-status-badges").waitFor();
          if (width === "narrow" && scheme === "dark") {
            await checkCounts(page, view);
            // The row is the at-a-glance count: it stays on screen while the list scrolls (it sits above the list, not in it).
            const bar = view.getByTestId("follow-up-status-badges");
            const y0 = (await bar.boundingBox()).y;
            await view.hover(); await page.mouse.wheel(0, 2000); await page.waitForTimeout(400);
            const y1 = (await bar.boundingBox())?.y;
            if (y1 !== y0 || !await bar.isVisible()) throw new Error(`the status row moved on scroll (${y0} -> ${y1})`);
            await page.mouse.wheel(0, -4000); await page.waitForTimeout(300);
          }
        }
        return clipOf(view);
      }, { scale: 2 });
      if (!before) await shoot(`badges-after-${width}-${scheme}-filtered`, SIDEBAR, scheme, async page => {
        const view = await badgesView(page, width);
        await view.getByTestId("follow-up-status-badge-running").click();
        await view.getByRole("button", { name: /Working\. Showing only these/ }).waitFor();
        return clipOf(view);
      }, { scale: 2 });
    }
  }
  // Spinners turn in step (--only spinner-phase, invariant 207 spinners-turn-in-step, Paseo 0.17+ for the status
  // badges: HARNESS_PASEO=0.16 runs the ~/.local CLI). Home at 1440 with the sidebar view beside it: Home's Working rows
  // mount first; about half a turn later the sidebar's Working rows are filtered away and back, so they mount later, as
  // a row that turns Working later does. Every Follow-up spinner on the page (the sidebar view's and Home's rows) must
  // then show the same angle (within 4°), and a spinner's centre must hold still at two points of its turn (no wobble,
  // 0.5 px). Then Home on a 390×844 phone. Light and dark. Each shot also saves two live frames 250 ms apart
  // (`spinner-phase-<tag>-<surface>-<scheme>-t0/t1.png`, animations running) of the sidebar's Working rows, or the
  // phone's list. `--before` records without failing. Writes spinner-phase-<before|after>.json.
  if (only.includes("spinner-phase")) {
    const before = argv.includes("--before");
    const tag = before ? "before" : "after";
    const report = {};
    const SPINNERS = '[data-testid="plugin-sidebar-view"] [role="progressbar"], [id^="follow-up-row-"] [role="progressbar"]';
    const angles = page => page.evaluate(sel => [...new Set(document.querySelectorAll(sel))].filter(p => p.getClientRects().length).map(p => {
      let spin = null;
      for (const el of [p, ...p.querySelectorAll("*")]) if (el.getAnimations?.().length) { spin = el; break; }
      if (!spin) return null;
      // The angle from the animation's own clock (its time into the turn), read in one frame for every spinner.
      const a = spin.getAnimations()[0];
      const period = Number(a.effect?.getTiming?.().duration) || 750;
      const r = spin.getBoundingClientRect();
      return { where: p.closest('[data-testid="plugin-sidebar-view"]') ? "sidebar" : "home", angle: ((Number(a.currentTime) % period) + period) % period / period * 360, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).filter(Boolean), SPINNERS);
    // The smallest arc holding every angle (angles wrap at 360).
    const spread = list => { const v = list.map(s => s.angle).sort((x, y) => x - y); if (v.length < 2) return 0; let gap = 360 - v[v.length - 1] + v[0]; for (let i = 1; i < v.length; i++) gap = Math.max(gap, v[i] - v[i - 1]); return 360 - gap; };
    const judge = async (name, page, minimum) => {
      const a = await angles(page);
      await page.waitForTimeout(250);
      const b = await angles(page);
      const wobble = Math.max(0, ...a.map((s, i) => b[i] ? Math.hypot(s.x - b[i].x, s.y - b[i].y) : 0));
      const r = { spinners: a.length, where: a.map(s => s.where), spreadDeg: +spread(a).toFixed(1), spreadLaterDeg: +spread(b).toFixed(1), wobblePx: +wobble.toFixed(2), angles: a.map(s => +s.angle.toFixed(1)) };
      report[name] = r;
      log(`spinner-phase ${name}: ${r.spinners} spinners (${[...new Set(r.where)].join("+")}), spread ${r.spreadDeg}° then ${r.spreadLaterDeg}°, wobble ${r.wobblePx} px`);
      const problems = [];
      if (a.length < minimum) problems.push(`only ${a.length} spinner(s) on the page`);
      if (Math.max(r.spreadDeg, r.spreadLaterDeg) > 4) problems.push(`spinners are ${Math.max(r.spreadDeg, r.spreadLaterDeg)}° apart`);
      if (wobble > 0.5) problems.push(`a spinner's centre moves ${r.wobblePx} px as it turns`);
      r.problems = problems;
      if (problems.length && !before) throw new Error(problems.join("; "));
    };
    const frames = async (page, name, clip) => {
      for (const t of ["t0", "t1"]) {
        if (t === "t1") await page.waitForTimeout(250);
        await fs.writeFile(join(out, `spinner-phase-${tag}-${name}-${t}.png`), await page.screenshot({ ...(clip ? { clip } : {}), caret: "hide" }));
      }
    };
    for (const scheme of ["dark", "light"]) {
      await shoot(`spinner-phase-${tag}-desktop-${scheme}`, DESKTOP, scheme, async page => {
        await page.goto(`${ORIGIN}/settings/sidebar`);
        await page.getByText("Default view", { exact: true }).first().click();
        await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
        await openHome(page);
        const view = page.getByTestId("plugin-sidebar-view");
        await page.locator('[id^="follow-up-row-"] [role="progressbar"]').first().waitFor({ timeout: 60000 });
        await view.locator('[role="progressbar"]').first().waitFor({ timeout: 60000 });
        // The sidebar's spinners mount again about half a turn (RNW's spin is 750 ms) into Home's spinners' turn, so on
        // a build where each spin starts at its mount they are far apart.
        const into = (await angles(page)).find(s => s.where === "home")?.angle ?? 0;
        await page.waitForTimeout(Math.round(((180 - into + 360) % 360) / 360 * 750));
        // Needs you alone (the Working rows leave), then the filter off again (they mount anew).
        await view.getByTestId("follow-up-status-badge-needs").click();
        await view.locator('[role="progressbar"]').first().waitFor({ state: "detached" });
        await view.getByTestId("follow-up-status-badge-needs").click();
        await view.locator('[role="progressbar"]').first().waitFor();
        await page.waitForTimeout(300);
        await judge(`desktop-${scheme}`, page, 6);
        // The frames: the sidebar's Working rows.
        const first = view.locator('[role="progressbar"]').first();
        await first.scrollIntoViewIfNeeded();
        const b = await view.boundingBox(), r = await first.boundingBox();
        await frames(page, `sidebar-${scheme}`, { x: b.x, y: Math.max(0, r.y - 40), width: Math.min(300, b.width), height: 240 });
      });
      await shoot(`spinner-phase-${tag}-phone-${scheme}`, PHONE, scheme, async page => {
        await openHome(page);
        await page.setViewportSize(PHONE);
        await page.locator('[id^="follow-up-row-"] [role="progressbar"]').first().waitFor({ timeout: 60000 });
        await page.locator('[id^="follow-up-row-"] [role="progressbar"]').first().scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        await judge(`phone-${scheme}`, page, 3);
        await frames(page, `phone-${scheme}`, null);
      });
    }
    await fs.writeFile(join(out, `spinner-phase-${tag}.json`), JSON.stringify(report, null, 2) + "\n");
  }
  // Review evidence for the Overseer row in the sidebar view (Paseo 0.16+, HARNESS_PASEO=0.16): real states, set up
  // the way a developer gets them. Start is the fixture's own (on, never started); asks is the started Overseer asking a
  // decision (its fixture script calls needs_you); error is a restart that failed (overseer.json's error, as
  // server/overseer.ts saves it). Dense desktop, touch, and a filter that keeps the row and marks its match.
  // The keyboard walk (--keys-review, Paseo 0.16): real key presses. Home's selection follows ↑/↓ with the focus ring on
  // it; in the sidebar view the ring moves alone and Enter opens the chat, which then wears the selected row.
  if (argv.includes("--keys-review")) {
    const keysView = async page => {
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      const view = page.getByTestId("plugin-sidebar-view");
      await view.getByRole("button", { name: /^Contact import/ }).first().waitFor({ timeout: 60000 });
      page.keepFocus = true;
      return view;
    };
    // The focused row, by name and surface (Home and the sidebar view draw the same rows side by side).
    const ringOn = async (page, name, where) => page.waitForFunction(([n, w]) => { const a = document.activeElement; return !!a && a.matches(":focus-visible") && (a.getAttribute("aria-label") ?? "").startsWith(n)
      && !!a.closest('[data-testid="plugin-sidebar-view"]') === (w === "sidebar"); }, [name, where], { timeout: 15000 });
    for (const scheme of ["light", "dark"]) {
      // Home, nothing focused: ↓ three times walks brief → Overseer → Search filters → Contact import; its detail follows.
      await shoot(`keys-home-${scheme}`, SIDEBAR, scheme, async page => {
        await keysView(page);
        await page.evaluate(() => (document.activeElement)?.blur?.());
        for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
        await ringOn(page, "Contact import", "home");
      });
      // The sidebar view: ↓ from the filter enters the list, Enter opens Contact import's chat, then j moves the ring on.
      await shoot(`keys-sidebar-${scheme}`, SIDEBAR, scheme, async page => {
        const view = await keysView(page);
        await view.getByPlaceholder("Filter workspaces").click();
        for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
        await ringOn(page, "Contact import", "sidebar");
        await page.keyboard.press("Enter");
        await page.getByText("WEB-38: import contacts", { exact: false }).first().waitFor();
        await page.waitForTimeout(2500);
        // Where Paseo leaves focus after opening a chat from a plugin sidebar row (the PR text reports this line).
        const after = await page.evaluate(() => { const a = document.activeElement; return !a || a === document.body ? "body" : `${a.tagName.toLowerCase()} ${a.getAttribute("aria-label") ?? a.getAttribute("placeholder") ?? ""}${a.closest('[data-testid="plugin-sidebar-view"]') ? " (sidebar view)" : ""}`; });
        log(`keys: focus after Enter opened the chat: ${after}`);
        // On the row: j walks on. Elsewhere (the composer keeps it): ↓ from the filter re-enters the list at its top.
        if (after.endsWith("(sidebar view)")) await page.keyboard.press("j");
        else { await view.getByPlaceholder("Filter workspaces").click(); for (const key of ["ArrowDown", "j", "j", "j"]) await page.keyboard.press(key); }
        await ringOn(page, "Billing retries", "sidebar");
      });
    }
    // With the filter on, the list is Home's search results: Enter in the field opens the top match.
    await shoot("keys-sidebar-filter-dark", SIDEBAR, "dark", async page => {
      const view = await keysView(page);
      await view.getByPlaceholder("Filter workspaces").fill("retries");
      await view.getByRole("button", { name: /^Billing retries/ }).first().waitFor();
      await page.keyboard.press("Enter");
      await page.getByText("APP-142 Retry failed charges", { exact: false }).first().waitFor({ timeout: 15000 });
    });
  }
  if (argv.includes("--overseer-review")) {
    const sidebarView = async (page, line, touch) => {
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      if (touch) {
        await page.setViewportSize(PHONE);
        // Paseo's phone layout: back to its start screen, whose menu button (same corner) opens the sidebar drawer.
        const back = page.getByRole("button", { name: /^(back|go back|open (menu|sidebar|navigation)|menu)$/i }).first();
        if (await back.count()) await back.click(); else await page.mouse.click(34, 36);
        await page.waitForTimeout(500);
        await page.mouse.click(34, 36);
      }
      const view = page.getByTestId("plugin-sidebar-view");
      await view.getByRole("button", { name: new RegExp(`^Overseer\\. ${line}`) }).first().waitFor({ timeout: 60000 });
      return view;
    };
    await shoot("sidebar-overseer-start-light", SIDEBAR, "light", async page => { await sidebarView(page, "Ask about any workspace or agent", false); });
    const started = await call("follow.overseer-start", {});
    const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8"));
    const ask = "Ship the billing retries before the invoice PDFs?";
    scripts[`agent:${started.agentId}`] = [{ rpc: "follow.needs-you", input: { kind: "decision", ask,
      decisions: [{ question: ask, options: [{ label: "Billing retries first" }, { label: "Invoice PDFs first" }], recommend: 0 }] } }];
    await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
    await call("follow.overseer-ask", { text: "Which ships first, billing retries or the invoice PDFs?" });
    // The ask lands in the Overseer's inbox entry when its turn ends. Then step the crawling clock past the inbox list's
    // freshness window (LIST_FRESH_MS, 3 s), so the list re-reads Paseo's agents and carries the new Overseer agent.
    const inboxFile = join(home, "plugin-data", "follow-up", "inbox.json");
    for (let i = 0; !(await fs.readFile(inboxFile, "utf8").catch(() => "")).includes(ask); i++) { if (i > 120) throw new Error("the Overseer's ask never reached the inbox"); await new Promise(r => setTimeout(r, 250)); }
    await setDaemonClock(BASE + VIEW + 10_000);
    for (const scheme of ["light", "dark"]) await shoot(`sidebar-overseer-asks-${scheme}`, SIDEBAR, scheme, async page => { await sidebarView(page, "Asks you", false); });
    await shoot("sidebar-overseer-asks-touch-light", DESKTOP, "light", async page => { await sidebarView(page, "Asks you", true); });
    // "billing" is in the Overseer's ask: the row stays, its match marked like Billing retries' title.
    await shoot("sidebar-overseer-filter-kept-dark", SIDEBAR, "dark", async page => {
      const view = await sidebarView(page, "Asks you", false);
      await view.getByPlaceholder("Filter workspaces").fill("billing");
      await view.getByRole("button", { name: /^Billing retries/ }).first().waitFor();
      await view.getByRole("button", { name: /^Overseer\. / }).first().waitFor();
    });
    const file = join(home, "plugin-data", "follow-up", "overseer.json");
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, "utf8")), error: "the agent was archived" }));
    await shoot("sidebar-overseer-error-dark", SIDEBAR, "dark", async page => { await sidebarView(page, "Couldn't bring it back", false); });
  }
  if (only.includes("gallery") || only.includes("frames") || only.includes("i18n")) await galleryShots({ shoot, call, home, billing });
  if (only.includes("dialog-fit")) await dialogFitShots({ shoot, billing });
  for (const name of [...SHOTS, "local-titles"]) {
    if (!only.includes(name) || name === "setup") continue;
    if (name === "home") await shoot("home", DESKTOP, "dark", async page => {
      await openHome(page);
      await (await homeRow(page, "Billing retries")).click();
      await page.getByText("Only network failures").first().waitFor();
    });
    // Paseo 0.16's sidebar with Follow-up in it (each workspace's status and subline, the Needs-you badge), cropped
    // to the sidebar plus the edge of Home. 0.15 has no workspace rows to decorate; Follow-up feature-detects 0.16.
    if (name === "sidebar") await shoot("sidebar", SIDEBAR, "dark", async page => {
      await openHome(page);
      await homeRow(page, "Billing retries");
      // Settings → Sidebar → View → Follow-up's, as a developer picks it.
      await page.getByRole("button", { name: /^Settings$/i }).last().click();
      await page.getByText("Sidebar", { exact: true }).first().click();
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      // Escape closes the picker and then Settings; Back is there only if Settings is still open.
      await page.keyboard.press("Escape").catch(() => {});
      const back = page.getByText("Back", { exact: true }).first();
      if (await back.isVisible().catch(() => false)) await back.click();
      const view = page.getByTestId("plugin-sidebar-view");
      await view.getByText("Billing retries").first().waitFor();
      // Tall enough for every group down to Quiet, so nothing reads as cut off. A row opens its workspace's chat beside
      // it: the context, and a near-square frame that still reads when a chat app scales it down.
      await page.setViewportSize(SIDEBAR);
      await view.getByText("Billing retries").first().click();
      await page.getByText("Only network failures").first().waitFor();
      return null;
    }, { scale: 2 });
    if (name === "panel") await shoot("panel", DESKTOP, "dark", async page => {
      await openChat(page, "Billing retries", billing.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByRole("button", { name: /^Pull request 142: / }).first().waitFor();
      await checkNeedDot(page);
    });
    // Repairs (Q49, Q141): Onboarding email's PR #160 has a conflict and review threads. With Auto on, the strip
    // says who gets the next message, when and why; the crawling clock keeps it inside the settle, so nothing sends.
    if (name === "tasks" || name === "tasks-sheet" || name === "tasks-phone") {
      const email = seeded.workspaces.find(w => w.key === "email");
      await call("follow.control", { workspaceId: email.workspaceId, enable_auto_sends: true });
      const spec = WORKSPACES.find(w => w.key === "email");
      const open = async page => {
        await openChat(page, spec.title, spec.prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        const strip = page.getByText(/^Next message to /).first();
        await strip.waitFor({ timeout: 60000 });
        await strip.scrollIntoViewIfNeeded();
      };
      if (name === "tasks") await shoot("tasks", DESKTOP, "dark", open);
      if (name === "tasks-sheet") await shoot("tasks-sheet", DESKTOP, "dark", async page => {
        await open(page);
        await page.getByRole("button", { name: /^Repair: Resolve merge conflicts/ }).first().click();
        await page.getByText("Next message", { exact: true }).last().waitFor();
      });
      // Phones see a workspace's Tasks in the larger view (a Paseo screen; Home's phone focus view has no Tasks):
      // open it from the panel at desktop size, then narrow to the phone.
      if (name === "tasks-phone") await shoot("tasks-phone", PHONE, "light", async page => {
        await open(page);
        await page.getByText(/^Next message to /).last().waitFor({ timeout: 60000 });
        await page.setViewportSize(PHONE);
        const strip = page.getByText(/^Next message to /).last();
        await strip.waitFor({ timeout: 60000 });
        await strip.evaluate(el => el.scrollIntoView({ block: "center" }));
        if (await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("tasks-phone scrolls sideways");
      });
    }
    if (name === "questions") await shoot("questions", DESKTOP, "dark", async page => {
      await openChat(page, "Billing retries", billing.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByRole("tab", { name: /^Questions/ }).first().click();
      await page.getByRole("button", { name: /^Q1,/ }).first().click();
      await page.getByText("Retry card_declined once after 24 hours").last().click();
      await page.getByRole("button", { name: "Add a note for the agent about Q1", exact: true }).last().click();
      await page.getByPlaceholder(/note for the agent/i).last().fill("Only for soft declines. Hard declines still go straight to dunning.");
      await page.getByText("Should charges that fail with card_declined retry").last().waitFor();
    });
    if (name === "pill") await shoot("pill", DESKTOP, "dark", async page => {
      await openChat(page, "Billing retries", billing.prompt);
      await page.getByRole("button", { name: /^Follow-up · / }).last().click();
      await page.getByText("fail with card_declined retry").last().waitFor();
    });
    if (name === "pr-sheet") await shoot("pr-sheet", DESKTOP, "dark", async page => {
      await openChat(page, "Billing retries", billing.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByRole("button", { name: /^Pull request 142: / }).first().click();
      await page.getByText("Pull request #142").first().waitFor();
      await page.getByText(/check.*failed.*test/i).first().waitFor();
    });
    if (name === "phone") await shoot.side("phone", "light", [
      { viewport: PHONE, drive: async page => { await openHome(page); await page.setViewportSize(PHONE); await homeRow(page, "Billing retries"); } },
      { viewport: PHONE, drive: async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, "Billing retries")).click(); await page.getByText("Only network failures").first().waitFor(); await clearDock(page, "Only network failures", "Sign off"); } },
    ]);
    if (name === "linked-items") await shoot("linked-items", DESKTOP, "dark", async page => {
      await openHome(page);
      await (await homeRow(page, "Billing retries")).click();
      await page.getByRole("button", { name: /^Linked: / }).first().click();
      const sheet = page.getByRole("dialog").last();
      await sheet.getByText("Retry failed charges with exponential backoff").first().waitFor();
      await sheet.getByText("#billing: which declines are soft?").first().waitFor();
      await sheet.getByText("Added by you").first().waitFor();
      // Desktop focuses the filter field once the sheet opens; wait for it, so capture's blur clears the focus ring.
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Filter, or paste a link or key");
    });
    if (name === "local-titles") {
      await shoot("local-titles-spec", DESKTOP, "dark", async page => {
        await openHome(page);
        await (await homeRow(page, "Billing retries")).click();
        await page.getByRole("link", { name: "Open the spec: Charge retry spec" }).first().waitFor();
      });
      await shoot("local-titles-linked", DESKTOP, "dark", async page => {
        await openHome(page);
        await (await homeRow(page, "Billing retries")).click();
        await page.getByRole("button", { name: /^Linked: / }).first().click();
        const sheet = page.getByRole("dialog").last();
        await sheet.getByText("Retry rollout checklist", { exact: true }).waitFor();
        await sheet.getByText("Claude artifact", { exact: true }).waitFor();
        await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Filter, or paste a link or key");
      });
    }
    // The 2.0.0 notes' two images (What's new and the GitHub page): the same scenes as home and panel, cropped to what
    // a ~500px sheet can show legibly. Home without Paseo's own sidebar; the panel at its real width (320), its head (tab,
    // status line, stack bar, Auto-send) and the question card under it. Shoot notes-panel with --scale 3: the sheet and
    // the GitHub page draw it at most 320 wide (#WxH), so it stays sharp and never larger than the UI.
    // The rectangles are CSS pixels of the 1440x900 DESKTOP viewport. CHANGELOG.md pins them to a commit, never main.
    if (name === "notes-home") await shoot("notes-home", DESKTOP, "dark", async page => {
      await openHome(page);
      await (await homeRow(page, "Billing retries")).click();
      await page.getByText("Only network failures").first().waitFor();
      return { x: 320, y: 0, width: 1120, height: 680 };
    }, { scale: 2 });
    if (name === "notes-panel") await shoot("notes-panel", DESKTOP, "dark", async page => {
      await openChat(page, "Billing retries", billing.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByRole("button", { name: /^Pull request 142: / }).first().waitFor();
      // A taller window shows more of the panel; it stays 320 CSS px wide (its real width at 1440), shot at 3x.
      await page.setViewportSize({ width: DESKTOP.width, height: 1400 });
      await page.getByRole("button", { name: /^Pull request 142: / }).first().waitFor();
      return { x: 1120, y: 0, width: 320, height: Number(process.env.NOTES_PANEL_HEIGHT ?? 910) };
    }, { scale: 3 });
    if (name === "whats-new") {
      // The packed copy Paseo runs: the path its plugin list reports (the unpacked folder for a directory install).
      const installed = (await cli("plugin", "ls")).find(row => row.id === "follow-up")?.path ?? plugin;
      const pkgPath = join(installed, "package.json");
      const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
      const changelog = await whatsNewChangelog();
      const stables = whatsNewStables(changelog);
      // The update case: the newest stable over the one before it. The sheet lists every stable, so OLDER is a version
      // a scroll down (the scrolled shots) and PENDING a made-up next minor the updater offers (the Installed pill
      // sits under it). Synthetic: the notes say nothing about any real release.
      [WHATS_NEW_TO, WHATS_NEW_FROM] = stables;
      const older = stables[Math.min(3, stables.length - 1)];
      await fs.writeFile(pkgPath, JSON.stringify({ ...pkg, version: WHATS_NEW_TO }, null, 2));
      await fs.writeFile(join(installed, "CHANGELOG.md"), changelog);
      await fs.writeFile(join(home, "plugin-data/follow-up/versions.json"), JSON.stringify({ running: WHATS_NEW_FROM, previous: null, startedAt: null, hostSeen: WHATS_NEW_FROM }));
      await cli("plugin", "reload", "follow-up");
      let seenVersion = null;
      await until(() => `the ${WHATS_NEW_TO} worker (it reports ${seenVersion})`, async () => (seenVersion = (await call("follow.release-notes", {}).catch(e => ({ version: `error: ${e.message.split("\n")[0]}` }))).version) === WHATS_NEW_TO, { tries: 120, every: 500 });
      const header = version => page => page.getByRole("heading", { name: new RegExp(`^${version.replace(/\./g, "\\.")}(,|$)`) }).last();
      const sheet = phone => async page => {
        await openHome(page, { keepDialogs: true });
        if (phone) await page.setViewportSize(PHONE);
        await page.getByText("What's new in Follow-up", { exact: true }).last().waitFor();
        await header(WHATS_NEW_TO)(page).waitFor();
        // It opens at the newest version, with the Installed pill on it.
        if (!/, installed,/.test(await header(WHATS_NEW_TO)(page).getAttribute("aria-label") ?? "")) throw new Error(`${WHATS_NEW_TO} is not marked installed`);
        // The notes' screenshots load by URL: wait until each has loaded or failed (a failed one is left out).
        await page.waitForFunction(() => [...document.images].every(i => i.complete), null, { timeout: 30000 });
      };
      /** The same sheet scrolled so `version`'s header row is at the top: an older version, a scroll away. */
      const sheetAt = (phone, version) => async page => {
        await sheet(phone)(page);
        // Scroll only the notes' own body (scrollIntoView would move the phone's sheet too), leaving a little air above.
        await header(version)(page).evaluate(el => {
          const scroller = el.closest("[data-follow-up-notes-scroll]");
          if (!scroller) throw new Error("the version header is outside the notes' scroll body");
          scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16;
        });
        await page.waitForFunction(() => [...document.images].every(i => i.complete), null, { timeout: 30000 });
      };
      /**
       * Settings → General's Release notes with an update out: the updater's pending notes (a demo override, read when
       * Settings loads the updates view) sit above the installed version, which keeps the Installed pill.
       */
      const PENDING = (() => { const [major, minor] = WHATS_NEW_TO.split(".").map(Number); return `${major}.${minor + 1}.0`; })();
      const pendingAt = phone => async page => {
        // Settings → Plugins → Follow-up → General → Release notes, See all (as --notes-review's releaseNotesAt).
        if (phone) await page.setViewportSize(PHONE);
        await page.goto(`${ORIGIN}/settings/hosts/${SERVER_ID}/plugins/follow-up/projects`);
        // The phone lists Follow-up's settings tabs first: open General, whose card holds Release notes.
        const seeAll = page.getByRole("button", { name: "See all" }).filter({ visible: true }).first();
        const general = page.getByText("General", { exact: true }).filter({ visible: true }).last();
        await seeAll.or(general).first().waitFor({ state: "visible" });
        if (phone && !(await seeAll.isVisible())) await general.click();
        await seeAll.click();
        await header(PENDING)(page).waitFor();
        if (/installed/.test(await header(PENDING)(page).getAttribute("aria-label") ?? "")) throw new Error(`${PENDING} is pending, not installed`);
        if (!/, installed,/.test(await header(WHATS_NEW_TO)(page).getAttribute("aria-label") ?? "")) throw new Error(`${WHATS_NEW_TO} lost its Installed pill`);
        await page.waitForFunction(() => [...document.images].every(i => i.complete), null, { timeout: 30000 });
      };
      /** The same sheet scrolled to its end: the last section and the credits. */
      const sheetEnd = phone => async page => {
        await sheet(phone)(page);
        // The phone's bottom sheet has no dialog role: wheel over the middle of the screen, where the sheet's body is.
        const box = await page.getByRole("dialog").last().boundingBox({ timeout: 3000 }).catch(() => null);
        const vp = page.viewportSize();
        await page.mouse.move(box ? box.x + box.width / 2 : vp.width / 2, box ? box.y + box.height / 2 : vp.height * 0.6);
        for (let i = 0; i < 8; i++) await page.mouse.wheel(0, 1200);
        await page.waitForFunction(() => [...document.images].every(i => i.complete), null, { timeout: 30000 });
      };
      await shoot("whats-new", DESKTOP, "dark", sheet(false), { seen: WHATS_NEW_FROM });
      // Review evidence for the sheet itself (not README images): light and dark, desktop and the phone's bottom sheet;
      // the update case, an older version a scroll down, the end, and the Installed pill under an update that's out.
      if (argv.includes("--whats-new-all")) {
        await shoot("whats-new-light", DESKTOP, "light", sheet(false), { seen: WHATS_NEW_FROM });
        await shoot("whats-new-phone", PHONE, "light", sheet(true), { seen: WHATS_NEW_FROM });
        await shoot("whats-new-phone-dark", PHONE, "dark", sheet(true), { seen: WHATS_NEW_FROM });
        for (const [scheme, sfx] of [["dark", ""], ["light", "-light"]]) {
          await shoot(`whats-new-older${sfx}`, DESKTOP, scheme, sheetAt(false, older), { seen: WHATS_NEW_FROM });
          await shoot(`whats-new-phone-older${sfx}`, PHONE, scheme, sheetAt(true, older), { seen: WHATS_NEW_FROM });
        }
        await shoot("whats-new-end", DESKTOP, "dark", sheetEnd(false), { seen: WHATS_NEW_FROM });
        await shoot("whats-new-phone-end", PHONE, "light", sheetEnd(true), { seen: WHATS_NEW_FROM });
        await fs.writeFile(join(home, "plugin-data/follow-up/updates-demo.json"), JSON.stringify({ pendingNotes: [{ version: PENDING, date: "2026-11-30", items: [
          "**A made-up next release:** stands in for an update that is out but not installed.",
          "**The Installed pill stays on yours:** the versions above it are what the update brings.",
        ] }] }));
        for (const [scheme, sfx] of [["dark", ""], ["light", "-light"]]) {
          await shoot(`whats-new-pending${sfx}`, DESKTOP, scheme, pendingAt(false), { seen: WHATS_NEW_TO });
          await shoot(`whats-new-phone-pending${sfx}`, PHONE, scheme, pendingAt(true), { seen: WHATS_NEW_TO });
        }
        await fs.rm(join(home, "plugin-data/follow-up/updates-demo.json"), { force: true });
      }
      // Review evidence for the wider dialog (2026-11-30, "widen the release notes popup a bit"): What's new with the
      // newest notes at 1440x900, 1280x800, 1000x800 and the phone, light and dark; the dialog never past the window.
      if (argv.includes("--popup-review")) {
        for (const vp of [DESKTOP, { width: 1280, height: 800 }, { width: 1000, height: 800 }, PHONE]) for (const scheme of ["light", "dark"]) {
          await shoot(`popup-${vp.width}x${vp.height}-${scheme}`, vp, scheme, async page => {
            await sheet(vp.width < 768)(page);
            if (vp.width >= 768) {
              await page.setViewportSize(vp);
              const box = await page.getByRole("dialog").last().boundingBox();
              if (!box || box.x < 0 || box.x + box.width > vp.width || box.width > 768 + 1) throw new Error(`the notes dialog is ${JSON.stringify(box)} in ${vp.width}x${vp.height}`);
              log(`popup ${vp.width}x${vp.height}: dialog ${Math.round(box.width)} px wide`);
            }
            const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            if (over > 0) throw new Error(`the page scrolls sideways by ${over}px`);
            await page.waitForFunction(() => [...document.images].every(i => i.complete), null, { timeout: 30000 });
          }, { seen: WHATS_NEW_FROM });
        }
      }
      // Review evidence for the notes dialog (one reading column at every window size) and the image viewer, both entry points.
      if (argv.includes("--notes-review")) {
        const BIG = { width: 2560, height: 1440 }; const NARROW = { width: 1180, height: 800 };
        // The screenshots in the newest stable's section (the notes on top), by their alt text: the first is opened on
        // desktop, the second (or the first again) on the phone. Fixed alts broke once 2.0.0's images were no longer
        // on top (2.6.0's notes carry their own), so they're read from the changelog the shots run on.
        const section = changelog.slice(changelog.search(new RegExp(`^## ${WHATS_NEW_TO.replace(/\./g, "\\.")}\\b`, "m")));
        const next = section.slice(3).search(/^## /m);
        const alts = [...(next < 0 ? section : section.slice(0, next + 3)).matchAll(/^!\[([^\]]+)\]\(/gm)].map(m => m[1]);
        if (!alts.length) throw new Error(`--notes-review needs a screenshot in ${WHATS_NEW_TO}'s section`);
        const altRe = alt => new RegExp(`^${alt.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
        const HOME_ALT = altRe(alts[0]); const PANEL_ALT = altRe(alts[1] ?? alts[0]);
        const images = page => page.waitForFunction(() => [...document.images].every(i => i.complete), null, { timeout: 30000 });
        const whatsNewAt = vp => async page => {
          await openHome(page, { keepDialogs: true });
          await page.setViewportSize(vp);
          await page.getByText("What's new in Follow-up", { exact: true }).last().waitFor();
          await images(page);
        };
        /** Settings → Plugins → Follow-up → General → Release notes, See all. */
        const releaseNotesAt = vp => async page => {
          await page.setViewportSize(vp);
          await page.goto(`${ORIGIN}/settings/hosts/${SERVER_ID}/plugins/follow-up/projects`);
          await page.getByRole("button", { name: "See all" }).first().click();
          await page.getByText("What's new in Follow-up", { exact: true }).last().waitFor();
          await images(page);
        };
        const viewer = (base, alt) => async page => {
          await base(page);
          await page.getByRole("button", { name: alt }).first().click();
          await page.getByRole("button", { name: "Close image" }).waitFor();
          await images(page);
          // The viewer covers the window, not the dialog: its X sits in the window's top-right corner.
          const x = await page.getByRole("button", { name: "Close image" }).boundingBox(); const vp = page.viewportSize();
          if (!x || x.x + x.width < vp.width - 24 || x.y > 24) throw new Error(`the viewer is boxed in: its X is at ${JSON.stringify(x)} in ${vp.width}x${vp.height}`);
        };
        /** The notes' scroll container carries the scoped scrollbar style and shows a bar at rest (it takes width). */
        const scrollbar = async page => {
          const r = await page.evaluate(() => { const el = document.querySelector("[data-follow-up-notes-scroll]"); if (!el) return null; const s = getComputedStyle(el); return { gutter: el.offsetWidth - el.clientWidth, overflows: el.scrollHeight > el.clientHeight, styled: !!document.getElementById("follow-up-notes-scrollbar")?.textContent?.includes("::-webkit-scrollbar"), overflowY: s.overflowY }; });
          if (!r || !r.styled || !r.overflows || r.gutter < 8) throw new Error(`the notes' scrollbar is not showing at rest: ${JSON.stringify(r)}`);
        };
        /** Esc closes the viewer, then the notes; a click on the viewer closes it. Throws (a failed shot) if not. */
        const escOrder = base => async page => {
          await viewer(base, HOME_ALT)(page);
          await page.keyboard.press("Escape");
          await page.getByRole("button", { name: "Close image" }).waitFor({ state: "detached", timeout: 3000 });
          if (!(await page.getByRole("button", { name: HOME_ALT }).first().isVisible())) throw new Error("Esc closed the notes along with the viewer");
          const focused = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
          if (!HOME_ALT.test(focused)) throw new Error(`focus did not return to the screenshot (it is on "${focused}")`);
          await page.getByRole("button", { name: HOME_ALT }).first().click();
          await page.getByRole("button", { name: "Close image" }).waitFor();
          await page.mouse.click(20, 20);
          await page.getByRole("button", { name: "Close image" }).waitFor({ state: "detached", timeout: 3000 });
          await page.keyboard.press("Escape");
          await page.getByRole("button", { name: HOME_ALT }).first().waitFor({ state: "detached", timeout: 3000 });
        };
        const viewerOnly = argv.includes("--viewer-only");
        if (argv.includes("--scrollbar-only")) {
          for (const scheme of ["dark", "light"]) {
            const sfx = scheme === "light" ? "-light" : "";
            await shoot(`notes-1440${sfx}`, DESKTOP, scheme, async page => { await whatsNewAt(DESKTOP)(page); await scrollbar(page); }, { seen: WHATS_NEW_FROM });
            await shoot(`release-notes-1440${sfx}`, DESKTOP, scheme, async page => { await releaseNotesAt(DESKTOP)(page); await scrollbar(page); }, { seen: WHATS_NEW_TO });
          }
          await shoot("notes-1180", NARROW, "dark", async page => { await whatsNewAt(NARROW)(page); await scrollbar(page); }, { seen: WHATS_NEW_FROM });
          return;
        }
        for (const scheme of viewerOnly ? [] : ["dark", "light"]) {
          const sfx = scheme === "light" ? "-light" : "";
          await shoot(`notes-2560${sfx}`, BIG, scheme, whatsNewAt(BIG), { seen: WHATS_NEW_FROM });
          await shoot(`notes-1440${sfx}`, DESKTOP, scheme, async page => { await whatsNewAt(DESKTOP)(page); await scrollbar(page); }, { seen: WHATS_NEW_FROM });
          await shoot(`release-notes-2560${sfx}`, BIG, scheme, releaseNotesAt(BIG), { seen: WHATS_NEW_TO });
          await shoot(`release-notes-1440${sfx}`, DESKTOP, scheme, async page => { await releaseNotesAt(DESKTOP)(page); await scrollbar(page); }, { seen: WHATS_NEW_TO });
          await shoot(`notes-phone${sfx}`, PHONE, scheme, sheet(true), { seen: WHATS_NEW_FROM });
          await shoot(`viewer-2560${sfx}`, BIG, scheme, viewer(whatsNewAt(BIG), HOME_ALT), { seen: WHATS_NEW_FROM });
          await shoot(`viewer-phone${sfx}`, PHONE, scheme, viewer(sheet(true), PANEL_ALT), { seen: WHATS_NEW_FROM });
        }
        if (viewerOnly) for (const scheme of ["dark", "light"]) {
          const sfx = scheme === "light" ? "-light" : "";
          await shoot(`viewer-2560${sfx}`, BIG, scheme, viewer(whatsNewAt(BIG), HOME_ALT), { seen: WHATS_NEW_FROM });
          await shoot(`viewer-phone${sfx}`, PHONE, scheme, viewer(sheet(true), PANEL_ALT), { seen: WHATS_NEW_FROM });
        }
        await shoot("viewer-1440-panel", DESKTOP, "dark", viewer(whatsNewAt(DESKTOP), PANEL_ALT), { seen: WHATS_NEW_FROM });
        await shoot("viewer-release-notes-1440", DESKTOP, "dark", viewer(releaseNotesAt(DESKTOP), HOME_ALT), { seen: WHATS_NEW_TO });
        // A narrower window: the same dialog, with the viewer inside its focus scope.
        if (!viewerOnly) await shoot("notes-1180", NARROW, "dark", whatsNewAt(NARROW), { seen: WHATS_NEW_FROM });
        await shoot("viewer-1180", NARROW, "dark", viewer(whatsNewAt(NARROW), HOME_ALT), { seen: WHATS_NEW_FROM });
        await shoot("esc-order-1440", DESKTOP, "dark", escOrder(whatsNewAt(DESKTOP)), { seen: WHATS_NEW_FROM });
        await shoot("esc-order-1180", NARROW, "dark", escOrder(whatsNewAt(NARROW)), { seen: WHATS_NEW_FROM });
      }
    }
  }
  if (only.includes("review-mode")) await reviewModeShots({ shoot, call });
  if (only.includes("who-merges")) await whoMergesShots({ shoot });
  if (only.includes("running-needs")) await runningNeedsShots({ shoot, call, seeded, home });
  if (only.includes("needs-you-rows")) await needsYouRowsShots({ shoot, call, seeded, home });
  if (only.includes("chore-cards")) await choreCardShots({ shoot, call, seeded, home });
  if (only.includes("deploy-check")) await deployCheckShots({ shoot, call });
  if (only.includes("pr-link")) await prLinkShots({ shoot, billing });
  if (only.includes("merge-click")) await mergeClickShots({ shoot, billing });
  if (only.includes("closed-settled")) await closedSettledShots({ shoot });
  if (only.includes("reviewers-click")) await reviewersClickShots({ shoot });
  if (only.includes("catch-up")) await catchUpShots({ shoot, call, out });
  if (only.includes("dictation")) await dictationShots({ shoot });
  if (only.includes("icon")) await iconShots({ shoot, billing });
  if (only.includes("split")) await splitShots({ shoot, seeded, call, out });
  if (only.includes("settings-tabs")) await settingsTabsShots({ shoot, out });
  if (only.includes("morning-brief")) await morningBriefShots({ shoot, call, home });
  if (only.includes("daily-brief")) await dailyBriefShots({ shoot, home, call, seeded });
  if (only.includes("compass")) await compassShots({ shoot, call, home, seeded });
  if (only.includes("compass-suggest")) await compassSuggestShots({ shoot, call, home, seeded });
  if (only.includes("compass-readers")) await compassReadersShots({ shoot, call, home });
  if (only.includes("shortcut")) await shortcutShots({ shoot, seeded, call, out, billing });
  if (only.includes("search-focus")) await searchFocusChecks({ shoot, seeded, call, out, billing });
  if (only.includes("new")) await newShots({ shoot, call, out, home, billing });
  if (only.includes("home-keys")) await homeKeysShots({ shoot, out });
  if (only.includes("rowchips")) await rowChipShots({ shoot, out });
  if (only.includes("pr-scale")) await prScaleShots({ shoot });
  if (only.includes("paged-lists")) await pagedListShots({ shoot });
  if (only.includes("pr-stats-settings")) await prStatsSettingsShots({ shoot, call, home });
  if (only.includes("outside-runs")) await outsideRunsShots({ shoot, call, home });
  if (only.includes("pr-stats")) await prStatsShots({ shoot });
  if (only.includes("pr-stats-off")) await prStatsOffShots({ shoot });
  if (only.includes("archive")) await archiveShots({ shoot, call });
  if (only.includes("copy-workspace")) await copyWorkspaceShots({ shoot, call, seeded });
  if (only.includes("first-frame")) await firstFrameShots({ shoot, billing, out });
  if (only.includes("restart")) await restartShots({ shoot, cli, out, billing });
  if (only.includes("put-in-chat")) await putInChatShots({ shoot, seeded, call, billing });
  if (only.includes("sending")) await sendingShots({ shoot, seeded, call, home });
  if (only.includes("advanced")) await advancedShots({ shoot });
  if (only.includes("batch-churn")) await batchChurnShots({ shoot, seeded, call, home, cli });
  if (only.includes("needs-you-states")) {
    // One Needs you block per surface: each state on the panel (desktop) and Home's detail pane (desktop and phone),
    // light and dark. Tall panel frames so the block, Tasks and their neighbours all fit.
    const states = [
      { state: "brief-same-q", title: "Billing retries", prompt: billing.prompt, wait: "fail with card_declined retry" },
      { state: "brief-other-q", ...pick("ny-other"), wait: "Approve the staging export bucket" },
      { state: "two-qs", ...pick("ny-two"), wait: "Limit scope" },
      { state: "q-no-brief", ...pick("ny-lone"), wait: "Missing keys" },
      { state: "just-answered", ...pick("ny-answered"), wait: null },
      { state: "tasks", ...pick("ny-tasks"), wait: "Agent's tasks", homeToo: false },
      { state: "person", ...pick("ny-person"), wait: "#262 waits on its reviewer" },
      { state: "task-action", ...pick("ny-action"), wait: "A task waits on this. The agent works on the rest" },
    ];
    const stepClock = async ms => { const c = JSON.parse(await fs.readFile(clockFile, "utf8")); await setDaemonClock(Math.round(c.fake + (Date.now() - c.real) * c.rate) + ms); };
  const runningNotFinished = async label => {
    await stepClock(5_000);
    let row = null;
    await until(`${label}: Webhook signatures working, not finished`, async () => {
      row = (await call("follow.inbox-list", {})).rows.find(r => r.agentId === w.agentId);
      return row?.status === "running" && !row.needs?.reasons.some(r => r.reason === "finished");
    }, { tries: 120, every: 500 }).catch(error => { throw new Error(`${error.message}: ${JSON.stringify({ status: row?.status, turnStartedAt: row?.turnStartedAt, needs: row?.needs, brief: row?.brief && { kind: row.brief.kind, source: row.brief.source, state: row.brief.state } })}`); });
  };

  const TALL = { width: DESKTOP.width, height: 1300 };
    for (const s of states) for (const theme of ["light", "dark"]) {
      const settleOn = async page => { if (s.wait) await page.getByText(s.wait).filter({ visible: true }).first().waitFor(); else await page.waitForTimeout(1500); };
      await shoot(`ny-${s.state}-panel-${theme}`, TALL, theme, async page => {
        await page.setViewportSize(TALL);
        await openChat(page, s.title, s.prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        await settleOn(page);
      });
      // due-by-fact: phones read a workspace's Tasks in the larger view (as tasks-phone): what moves each task.
      if (s.state === "tasks") await shoot(`ny-tasks-phone-${theme}`, PHONE, theme, async page => {
        await openChat(page, s.title, s.prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        { const f = page.getByRole("button", { name: /^Agent's tasks, / }).last(); await f.waitFor({ timeout: 60000 }); if (await f.getAttribute("aria-expanded") !== "true") await f.click(); }
        const due = page.getByText(/^Due since /).last();
        await due.waitFor({ timeout: 60000 });
        await page.setViewportSize(PHONE);
        await due.evaluate(el => el.scrollIntoView({ block: "center" }));
        if (await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("ny-tasks-phone scrolls sideways");
      });
      if (s.homeToo === false) continue;
      await shoot(`ny-${s.state}-home-${theme}`, DESKTOP, theme, async page => { await openHome(page); await (await homeRow(page, s.title)).click(); await settleOn(page); });
      await shoot(`ny-${s.state}-home-phone-${theme}`, PHONE, theme, async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, s.title)).click(); await settleOn(page); });
    }
  }
  if (only.includes("older-briefs")) {
    // briefs-from-closed-agents: four days on, after a daemon restart closed every agent (Paseo reads unloaded agents as
    // closed). A closed agent's flag that asks nothing leaves Needs you; its real ask folds into Older, out of the
    // count; one whose workspace still has a live item (an open question) stays. Home desktop and phone, light and
    // dark, Older folded and opened.
    daemon.kill("SIGTERM");
    for (let i = 0; i < 100 && daemon.exitCode === null; i++) await new Promise(r => setTimeout(r, 100));
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    await respawnDaemon();
    for (let i = 0; ; i++) { try { await call("follow.inbox-list", {}); break; } catch { if (i > 240) throw new Error("the worker did not come back"); await new Promise(r => setTimeout(r, 250)); } }
    const LATER = BASE + VIEW + 4 * 24 * 3600_000;
    await setDaemonClock(LATER);
    // Home's model runs in the page, on the page's clock: four days on there too.
    const home = async page => { await page.clock.setFixedTime(LATER); await openHome(page); };
    const older = page => page.getByRole("button", { name: /^Older, \d+\. (Expand|Collapse)$/ }).first();
    for (const theme of ["light", "dark"]) {
      await shoot(`older-briefs-home-${theme}`, DESKTOP, theme, async page => { await home(page); await older(page).waitFor({ timeout: 60_000 }); });
      await shoot(`older-briefs-home-open-${theme}`, DESKTOP, theme, async page => { await home(page); await older(page).click(); await page.getByRole("button", { name: /^Older, \d+\. Collapse$/ }).first().waitFor(); });
      await shoot(`older-briefs-home-phone-${theme}`, PHONE, theme, async page => { await home(page); await page.setViewportSize(PHONE); await older(page).waitFor(); await page.waitForTimeout(500); await older(page).click(); await page.getByText("Closed agents with nothing new").first().scrollIntoViewIfNeeded(); });
    }
  }
  if (only.includes("tasks-view")) {
    // tasks-are-the-agent-s: Agent's tasks folded to one line ("6 open · 2 due · 1 stale", stale alone amber), then
    // open (stale and due first, each with the agent's note; a row says what moves it), a row opened in place, the
    // phone's larger view, and the action card (ask first; Tasks says "In Needs you", Activity "Action · …").
    // Stale needs two nudges the agent didn't answer: the hook's receipt says so, and the worker reads it at start.
    const usage = seeded.workspaces.find(w => w.key === "ny-tasks");
    const { workspace } = await call("follow.get", { workspaceId: usage.workspaceId });
    const billing = workspace.obligations.find(o => o.title === "Confirm the usage export with billing");
    const nudged = { key: `recheck:${billing.recheckAt}`, revision: billing.revision, count: 2, at: new Date(BASE).toISOString() };
    await fs.mkdir(join(home, "plugin-data", "follow-up", "hook-state"), { recursive: true });
    await fs.writeFile(join(home, "plugin-data", "follow-up", "hook-state", `task-nudges-${usage.workspaceId}.json`), JSON.stringify({ [billing.id]: nudged }));
    daemon.kill("SIGTERM");
    for (let i = 0; i < 100 && daemon.exitCode === null; i++) await new Promise(r => setTimeout(r, 100));
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    await respawnDaemon();
    for (let i = 0; ; i++) { try { await call("follow.inbox-list", {}); break; } catch { if (i > 240) throw new Error("the worker did not come back"); await new Promise(r => setTimeout(r, 250)); } }
    for (let i = 0; ; i++) {
      const read = await call("follow.get", { workspaceId: usage.workspaceId }).catch(() => null);
      if (read?.workspace?.obligations.find(o => o.id === billing.id)?.nudged?.count === 2) break;
      if (i > 240) throw new Error("the worker didn't read the nudge receipt"); await new Promise(r => setTimeout(r, 250));
    }
    const spec = NEEDS_YOU_STATES.find(w => w.key === "ny-tasks");
    const action = NEEDS_YOU_STATES.find(w => w.key === "ny-action");
    const stepClock = async ms => { const c = JSON.parse(await fs.readFile(clockFile, "utf8")); await setDaemonClock(Math.round(c.fake + (Date.now() - c.real) * c.rate) + ms); };
  const runningNotFinished = async label => {
    await stepClock(5_000);
    let row = null;
    await until(`${label}: Webhook signatures working, not finished`, async () => {
      row = (await call("follow.inbox-list", {})).rows.find(r => r.agentId === w.agentId);
      return row?.status === "running" && !row.needs?.reasons.some(r => r.reason === "finished");
    }, { tries: 120, every: 500 }).catch(error => { throw new Error(`${error.message}: ${JSON.stringify({ status: row?.status, turnStartedAt: row?.turnStartedAt, needs: row?.needs, brief: row?.brief && { kind: row.brief.kind, source: row.brief.source, state: row.brief.state } })}`); });
  };

  const TALL = { width: DESKTOP.width, height: 1300 };
    const fold = page => page.getByRole("button", { name: /^Agent's tasks, / }).filter({ visible: true }).last();
    const panel = async page => {
      await page.setViewportSize(TALL);
      await openChat(page, spec.title, spec.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await fold(page).waitFor({ timeout: 60_000 });
    };
    // Each shot sets the fold it shows instead of toggling it, so no shot depends on the one before (folded is the default).
    const setFold = async (page, open) => { const f = fold(page); if ((await f.getAttribute("aria-expanded")) !== String(open)) await f.click(); await page.waitForFunction(([want]) => [...document.querySelectorAll('[aria-expanded]')].some(el => /^Agent's tasks, /.test(el.getAttribute("aria-label") ?? "") && el.getAttribute("aria-expanded") === want), [String(open)]); };
    const expand = async page => { await setFold(page, true); await page.getByText(/^Stale/).filter({ visible: true }).first().waitFor({ timeout: 30_000 }); };
    for (const theme of ["light", "dark"]) {
      await shoot(`tv-panel-${theme}`, TALL, theme, async page => { await panel(page); await setFold(page, false); });
      await shoot(`tv-panel-open-${theme}`, TALL, theme, async page => { await panel(page); await expand(page); });
      await shoot(`tv-row-open-${theme}`, TALL, theme, async page => {
        await panel(page); await expand(page);
        await page.getByRole("button", { name: /^Task: Backfill alert history/ }).first().click();
        await page.getByText("Send on a schedule…").filter({ visible: true }).first().waitFor();
      });
      await shoot(`tv-phone-${theme}`, PHONE, theme, async page => {
        await openChat(page, spec.title, spec.prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        await fold(page).waitFor({ timeout: 60_000 });
        await page.setViewportSize(PHONE);
        await setFold(page, true);
        const stale = page.getByText(/^Stale/).filter({ visible: true }).last();
        await stale.waitFor({ timeout: 30_000 });
        await fold(page).evaluate(el => el.scrollIntoView({ block: "start" }));
        if (await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("tv-phone scrolls sideways");
      });
      await shoot(`tv-action-panel-${theme}`, TALL, theme, async page => {
        await page.setViewportSize(TALL);
        await openChat(page, action.title, action.prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        await page.getByText("A task waits on this. The agent works on the rest").filter({ visible: true }).first().waitFor({ timeout: 60_000 });
        // Folded, as the developer first sees it: "1 open · in Needs you" (the row is the Needs you card above).
        await setFold(page, false);
        await page.getByText("1 open · in Needs you").filter({ visible: true }).first().waitFor();
      });
    }
  }
  if (only.includes("scheduled-tasks")) await scheduledShots({ shoot, seeded, call, cli });
  if (only.includes("now-line")) await nowLineShots({ shoot });
  if (only.includes("progress")) await progressShots({ shoot, call, seeded, progress: seeded.progress, cli });
  if (only.includes("peek")) await peekShots({ shoot });
  if (only.includes("chat-section")) await chatSectionShots({ shoot });
  if (only.includes("pr-now")) await prNowShots({ shoot, call, seeded });
  if (only.includes("panel-folds")) await panelFoldShots({ shoot });
  if (only.includes("question-links")) await questionLinksShots({ shoot, call, seeded, home });
  if (only.includes("question-block")) await questionBlockShots({ shoot, call, seeded });
  if (only.includes("workspace-view")) await workspaceViewShots({ shoot, call, seeded, cli, plugin });
  if (only.includes("needs-you-chips")) await needsYouChipShots({ shoot, call, seeded });
  if (only.includes("cards")) await cardsShots({ shoot, call, seeded });
  if (only.includes("side-panel")) await sidePanelShots({ shoot, call, seeded });
  if (only.includes("feature-switches")) await featureSwitchShots({ shoot, call, seeded });
  if (only.includes("config-options")) await configOptionShots({ shoot, call, seeded });
  if (only.includes("agent-card")) await agentCardShots({ shoot, call, seeded, restart: async () => {
    // A daemon restart closes every agent: each card then reads its agent asleep, from what was saved.
    daemon.kill("SIGTERM");
    for (let i = 0; i < 100 && daemon.exitCode === null; i++) await new Promise(r => setTimeout(r, 100));
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    await respawnDaemon();
    for (let i = 0; ; i++) { try { await call("follow.inbox-list", {}); break; } catch { if (i > 240) throw new Error("the worker did not come back"); await new Promise(r => setTimeout(r, 250)); } }
  } });
  if (only.includes("slash-commands")) await slashCommandShots({ shoot, seeded, home, restart: async () => {
    // A daemon restart closes every agent (Paseo reads them as unloaded), so the list can't be asked for.
    daemon.kill("SIGTERM");
    for (let i = 0; i < 100 && daemon.exitCode === null; i++) await new Promise(r => setTimeout(r, 100));
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    await respawnDaemon();
    for (let i = 0; ; i++) { try { await call("follow.inbox-list", {}); break; } catch { if (i > 240) throw new Error("the worker did not come back"); await new Promise(r => setTimeout(r, 250)); } }
  } });
  if (only.includes("steps-md")) await stepsMarkdownShots({ shoot });
  if (only.includes("md-list")) await mdListShots({ shoot });
  if (only.includes("view-r")) await viewRShots({ shoot, call, seeded });
  if (only.includes("chat-images")) await chatImageShots({ shoot });
  if (only.includes("own-answer")) await ownAnswerShots({ shoot });
  if (only.includes("optimistic-answers")) await optimisticAnswerShots({ shoot });
  if (only.includes("keyboard-room")) await keyboardRoomShots({ shoot, call, home });
  if (only.includes("enter-send")) await enterSendShots({ shoot, call, home, out });
  if (only.includes("overseer-pane")) await overseerPaneShots({ shoot, call, home });
  if (only.includes("search-wrap")) await searchWrapShots({ shoot, out });
  if (only.includes("strip-wrap")) await stripWrapShots({ shoot, out });
  if (only.includes("more-context")) await moreContextShots({ shoot, call });
  if (only.includes("your-questions")) await yourQuestionsShots({ shoot, call, seeded, home, cli });
  if (only.includes("chat-questions")) await chatQuestionsShots({ shoot, call, seeded, home, cli });
  if (only.includes("paste-images")) await pasteImagesShots({ shoot, call });
  if (only.includes("attach-images")) await attachImagesShots({ shoot, call });
  if (only.includes("dismiss")) await dismissShots({ shoot, call });
  if (only.includes("instant-remove")) await instantRemoveShots({ shoot, call, seeded, out, home });
  if (only.includes("dock-in-view")) await dockInViewShots({ shoot });
  if (only.includes("pick-notes")) {
    // Decision cards with a note (a-pick-note-reaches-the-agent): one decision and two; the note link closed, then
    // open with text.
    const NOTE = "Keep the BOM off; the finance team's parser chokes on it.";
    const TALL = { width: DESKTOP.width, height: 1100 };
    const write = async (page, decision) => {
      await page.getByRole("button", { name: decision ? `Add note to decision ${decision}` : "Add note", exact: true }).filter({ visible: true }).first().click();
      const field = page.getByLabel(decision ? `Note for the agent on decision ${decision}, optional` : "Note for the agent, optional").filter({ visible: true }).first();
      await field.fill(NOTE);
      return field;
    };
    // The note survives an inbox tick (the card refetches and re-renders) with the caret still in it.
    const survives = async (page, field, name) => {
      await page.waitForTimeout(17_000);
      const ok = await field.evaluate((el, text) => document.activeElement === el && el.value === text, NOTE).catch(() => false);
      if (!ok) failures.push(`${name}: the note or its focus didn't survive a refresh`); else log(`${name}: note and focus kept across a refresh`);
    };
    const pickAll = async page => { for (const name of ["A: UTF-8 (recommended)", "A: The reports bucket (recommended)"]) await page.getByRole("radio", { name, exact: true }).filter({ visible: true }).first().click(); };
    // needs_you decisions are tracked as questions, so Home and the panel ask them as question cards (their own note
    // field); the chat's decision card is where "Add note" lives: desktop and phone, light and dark.
    for (const s of [{ state: "one", ...pick("pn-one"), wait: "Which encoding should the export use?" }, { state: "two", ...pick("pn-two"), wait: "2. Where should the export land?" }]) {
      for (const theme of ["light", "dark"]) for (const [size, frame] of [["", TALL], ["-phone", PHONE]]) {
        const open = async page => { await page.setViewportSize(TALL); await openChat(page, s.title, s.prompt); if (frame === PHONE) await page.setViewportSize(PHONE); await page.getByText(s.wait).filter({ visible: true }).first().waitFor(); };
        await shoot(`pn-${s.state}-chat${size}-${theme}`, frame, theme, open);
        await shoot(`pn-${s.state}-chat${size}-note-${theme}`, frame, theme, async page => {
          await open(page); if (s.state === "two") await pickAll(page);
          const f = await write(page, s.state === "two" ? 1 : 0);
          if (theme === "light" && !size) await survives(page, f, `pn-${s.state}-chat`);
        });
      }
    }
  }
  if (only.includes("done-brief")) {
    // A done brief on a row flagged by a merged PR: the panel and Home's detail pane, desktop light and phone dark (the
    // reported view). Needs you shows the merge, or nothing; never "Nothing needed" counted as 1.
    const w = DONE_BRIEF[0]; const TALL = { width: DESKTOP.width, height: 1100 };
    const settle = async page => { await page.getByText("#240").filter({ visible: true }).first().waitFor(); await page.waitForTimeout(1500); };
    for (const [theme, size, frame] of [["light", "", TALL], ["dark", "-phone", PHONE]]) {
      await shoot(`db-panel${size}-${theme}`, frame, theme, async page => {
        await page.setViewportSize(TALL); await openChat(page, w.title, w.prompt);
        // On a phone the tab strip is off screen: shoot the flag pill's sheet, which carries the same Needs-you list.
        if (frame === PHONE) { await page.setViewportSize(PHONE); await page.getByRole("button", { name: /^Follow-up · / }).last().click(); }
        else await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        await settle(page);
      });
      await shoot(`db-home${size}-${theme}`, frame, theme, async page => { await openHome(page); if (frame === PHONE) await page.setViewportSize(PHONE); await (await homeRow(page, w.title)).click(); await settle(page); });
    }
    // The chat after a done turn and the developer's next message: both cards are the muted Nothing needed line.
    const n = DONE_BRIEF[1];
    for (const theme of ["light", "dark"]) await shoot(`db-next-chat-${theme}`, DESKTOP, theme, async page => {
      await openChat(page, n.title, n.prompt);
      await page.getByText("the footer opens the help center", { exact: false }).filter({ visible: true }).first().waitFor();
      await page.waitForTimeout(1500);
      if (await page.getByText("You replied").filter({ visible: true }).count()) console.log("db-next-chat: a done card reads You replied");
    });
  }
}
/**
 * pr-link (a-row-that-names-a-pr-opens-it-in-one-click): Search filters' "#151 is approved" merge row and Audit log export's
 * reviewers row, each with its Open #N link; the panel on desktop, Home's detail pane on desktop and phone.
 */
/**
 * split (side-panes-are-resizable): Home's divider idle, on hover, mid-drag, keyboard-focused, at the pane's minimum and
 * at its maximum (dark; light for idle, drag and focus), and the drag check: a real mouse drag (down, moves, up) on
 * the handle must widen the pane by what it moved, the share must survive a reload and a fresh browser, the arrow keys
 * must move it, and an agent's set_display must reach Home. Writes split.json to --out; any failed check fails the run.
 */
/**
 * row-chips-never-cover-the-time: at a 1024 window, every Home row's visible chips (badges, PR chip) and its time
 * column, measured as CDP box models at list widths 320, 360 and 400, never overlap; the time stays inside its row.
 * The list is narrowed by widening the right pane's element. A chip the rail clipped away has no visible box.
 * Writes rowchips.json.
 */
/**
 * pr-scale (pr-scale-lists-batch-not-throw): Ledger rewrite's 120-PR stack and three example/web stacks. The panel's
 * Pull requests card at its top, scrolled to the middle of the stack and at its end; Home with the workspace selected
 * (desktop and 390x844); the PR sheet of the top failing PR (#1116; #1120 is folded), desktop and phone (opened from the panel, then narrowed); the
 * first "+N in review" fold closed and expanded; the stack bar cropped close; the panel's larger view on a phone; the
 * chat's brief card beside the panel and on a phone (never "No ask stated"); and Billing retries (3 PRs) on the same
 * surfaces, with no fold. Light and dark. Each shot fails on a schema error's text ("Too big", "expected array") or, on
 * a phone, a page that scrolls sideways.
 */
/**
 * The workspace view's first frame (invariant 180, the-view-draws-before-its-read): `follow.get`'s reply is held on the
 * page's socket, so the frame the view draws before the read is on screen, then the same view filled. `ffw-<surface>-
 * <size>-<theme>-reading` holds the reply for the whole shot; `-filled` lets it through. Each surface also times how
 * long its PR row takes to show while the reply is held (first-frame.json; null: not before the read, the old view).
 */
async function firstFrameShots({ shoot, billing, out }) {
  const HELD_MS = 3000;
  const hold = ms => ws => {
    const server = ws.connectToServer(); const held = new Set();
    ws.onMessage(m => { if (typeof m === "string" && m.includes('"follow.get"')) { const id = /"requestId":"([^"]+)"/.exec(m)?.[1]; if (id) held.add(id); } server.send(m); });
    server.onMessage(m => { const id = typeof m === "string" ? [...held].find(h => m.includes(h)) : undefined; if (id) setTimeout(() => ws.send(m), ms); else ws.send(m); });
  };
  const timings = [];
  const prRow = page => page.getByRole("button", { name: /^Pull request 142: / }).filter({ visible: true }).first();
  const surfaces = {
    panel: async (page, vp) => {
      await openChat(page, "Billing retries", billing.prompt);
      const t0 = Date.now();
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      return t0;
    },
    home: async (page, vp) => {
      await openHome(page);
      if (vp === PHONE) await page.setViewportSize(PHONE);
      const row = await homeRow(page, "Billing retries");
      const t0 = Date.now(); await row.click(); return t0;
    },
  };
  for (const theme of ["light", "dark"]) for (const [size, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) for (const [surface, open] of Object.entries(surfaces)) {
    await shoot(`ffw-${surface}-${size}-${theme}-reading`, vp, theme, async page => {
      const t0 = await open(page, vp);
      if (surface === "panel" && vp === PHONE) await page.setViewportSize(vp);
      let ms = null; try { await prRow(page).waitFor({ timeout: HELD_MS + 2000 }); ms = Date.now() - t0; } catch { /* not before the read */ }
      timings.push({ surface, size, theme, prRowMs: ms, heldMs: HELD_MS });
      await page.waitForTimeout(400);
    }, { scale: 2, ws: hold(10 * 60_000) });
    await shoot(`ffw-${surface}-${size}-${theme}-filled`, vp, theme, async page => {
      await open(page, vp);
      if (surface === "panel" && vp === PHONE) await page.setViewportSize(vp);
      await prRow(page).waitFor(); await page.waitForTimeout(800);
    }, { scale: 2 });
  }
  await fs.writeFile(join(out, "first-frame.json"), JSON.stringify(timings, null, 2));
  log(`first-frame: ${timings.map(t => `${t.surface}/${t.size}/${t.theme} ${t.prRowMs === null ? "no PR row before the read" : `${t.prRowMs} ms`}`).join("; ")}`);
}

/**
 * A client restart (`--only restart`, invariant 213 a-client-restart-never-blanks-follow-up, Paseo 0.16+): Paseo stops
 * and starts Follow-up's client on a plugin reload and, on 0.19's web app, on a popstate navigation. Every Follow-up
 * request and subscribe is held on the page's socket from just before the restart, so nothing the worker sends can
 * fill the new client: each surface on screen before (the chat's header button and pill; Home) must be back within
 * one frame of the new client drawing anything, from what the last client kept, and still there while the worker's
 * answers are held; the shot is that page. restart.json has each surface's blank
 * frames and time per trigger; any surface out longer than `MAX_MISSING` frames fails the run.
 */
async function restartShots({ shoot, cli, out, billing }) {
  const MAX_MISSING = 1, WATCH_MS = 3000;
  // Paseo 0.19 asks before it runs a plugin's client code; the harness answers with the app's own "allow every plugin".
  const TRUST_PLUGINS = () => { try { localStorage.setItem("@paseo:plugin-execution-approval-bypass", "true"); } catch { /* none */ } };
  const popstate = /(^|\D)0\.(19|[2-9]\d)\.\d+/.test(paseoVersion ?? "");
  let holding = false; const queued = [];
  const hold = ws => {
    const server = ws.connectToServer();
    ws.onMessage(m => { if (holding && typeof m === "string" && m.includes('"follow.')) queued.push(() => server.send(m)); else server.send(m); });
    server.onMessage(m => ws.send(m));
  };
  const release = () => { holding = false; for (const send of queued.splice(0)) { try { send(); } catch { /* its page closed */ } } };
  const SURFACES = () => {
    const vis = e => !!e && e.checkVisibility?.() && e.getClientRects().length > 0;
    const q = sel => [...document.querySelectorAll(sel)].filter(vis);
    return {
      header: q('[aria-label="Follow-up"]:not([data-testid])').length > 0,
      pill: q('[aria-label^="Follow-up ·"]').length > 0,
      home: q('[data-testid="follow-up-home-split"]').some(e => /Billing retries/.test(e.innerText || "")),
    };
  };
  const results = [];
  const triggers = {
    reload: async () => { await cli("plugin", "reload", "follow-up"); },
    ...(popstate ? { popstate: page => page.evaluate(() => { const p = `${location.pathname}?restart=${Date.now()}`; history.pushState(history.state, "", p); dispatchEvent(new PopStateEvent("popstate", { state: history.state })); }) } : {}),
  };
  const scenes = {
    chat: async page => { await openChat(page, "Billing retries", billing.prompt); await page.getByRole("button", { name: /^Follow-up · / }).first().waitFor(); },
    home: async page => { await openHome(page); await (await homeRow(page, "Billing retries")).waitFor(); },
  };
  const measure = async (page, scene, trigger) => {
    await page.waitForTimeout(1500);
    const before = await page.evaluate(`(${SURFACES})()`);
    // The surfaces' nodes before: a restart draws new ones (a run where nothing restarted proves nothing).
    await page.evaluate(() => { for (const e of document.querySelectorAll('[aria-label^="Follow-up"], [data-testid="follow-up-home-split"]')) e.__beforeRestart = true; });
    holding = true;
    await page.evaluate(src => {
      const f = eval(src); window.__restartFrames = []; const t0 = performance.now();
      const tick = () => { if (window.__restartStop) return; window.__restartFrames.push({ t: performance.now() - t0, ...f() }); requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    }, `(${SURFACES})`);
    await triggers[trigger](page);
    await page.waitForTimeout(WATCH_MS);
    const frames = await page.evaluate(() => { window.__restartStop = true; return window.__restartFrames; });
    const restarted = await page.evaluate(() => [...document.querySelectorAll('[aria-label^="Follow-up"], [data-testid="follow-up-home-split"]')].some(e => !e.__beforeRestart));
    // Paseo's own part of a popstate restart (its root remounts, the bundle is evaluated again) draws no Follow-up at
    // all; from the frame the new client draws anything, every surface must be there within MAX_MISSING frames.
    const keys = Object.keys(before).filter(k => before[k]);
    const gone = frames.findIndex(f => keys.some(k => !f[k]));
    const back = gone < 0 ? -1 : frames.findIndex((f, i) => i > gone && keys.some(k => f[k]));
    const surfaces = {};
    for (const k of keys) {
      let missing = 0, blankMs = 0, from = null, late = 0;
      frames.forEach((f, i) => { if (!f[k]) { missing++; if (back >= 0 && i >= back) late++; from ??= f.t; } else if (from !== null) { blankMs += f.t - from; from = null; } });
      if (from !== null) blankMs += frames.at(-1).t - from;
      surfaces[k] = { missingFrames: missing, afterClientDraws: late, blankMs: Math.round(blankMs), atEnd: !!frames.at(-1)?.[k] };
    }
    const bad = Object.entries(surfaces).filter(([, v]) => v.afterClientDraws > MAX_MISSING || !v.atEnd).map(([k, v]) => `${k} out ${v.afterClientDraws} frames after the client drew (${v.blankMs} ms in all)${v.atEnd ? "" : ", still out"}`);
    if (!Object.keys(surfaces).length) bad.push("no Follow-up surface on screen before the restart");
    if (!restarted) bad.push("nothing restarted");
    results.push({ scene, trigger, restarted, frames: frames.length, surfaces, ok: !bad.length });
    if (bad.length) throw new Error(`restart ${scene}/${trigger}: ${bad.join("; ")}`);
  };
  const SIZES = [["desktop", { width: 1280, height: 800 }], ["phone", PHONE]];
  for (const trigger of Object.keys(triggers)) for (const [scene, open] of Object.entries(scenes)) for (const theme of ["light", "dark"]) for (const [size, vp] of SIZES) {
    // The check runs once per scene and trigger (desktop, light); every other frame is a render of the same moment.
    const check = theme === "light" && size === "desktop";
    await shoot(`restart-${scene}-${trigger}-${size}-${theme}`, vp, theme, async page => {
      await open(page);
      await page.setViewportSize(vp); await page.waitForTimeout(800);
      // Off the sidebar row it clicked: the remount would draw that row's hover card (host and path) in the shot.
      await page.mouse.move(Math.round(vp.width / 2), 8); await page.waitForTimeout(400);
      if (check) await measure(page, scene, trigger);
      else { holding = true; await triggers[trigger](page); await page.waitForTimeout(WATCH_MS); }
    }, { ws: hold, init: TRUST_PLUGINS, after: async () => release() });
    release();
  }
  await fs.writeFile(join(out, "restart.json"), JSON.stringify(results, null, 2));
  log(`restart: ${results.map(r => `${r.scene}/${r.trigger} ${Object.entries(r.surfaces).map(([k, v]) => `${k} ${v.missingFrames}f ${v.blankMs}ms`).join(", ")}`).join("; ")}${popstate ? "" : " (Paseo before 0.19: no popstate restart)"}`);
}

/**
 * Archive workspace… in the row menu (--only archive): last in tidy on a working row, first in triage on a row ready to
 * archive, the confirm step (a directory workspace, and a worktree with uncommitted changes, unpushed commits and an
 * agent at work), Paseo refusing, and a real archive whose row then shows under Archived in search. Desktop (right-click)
 * and phone (long-press), light and dark, 2x. The worktree facts and the refusal are stand-ins on the page's daemon
 * socket (the harness seeds directory workspaces); the real archive goes to the harness daemon.
 */
/**
 * Copy workspace name / Copy workspace ID (`every-workspace-row-copies-its-name-and-id`) on every surface that draws
 * the row menu, light and dark, each shot the whole Paseo window: Home (1440 right-click, 390 long-press, then Copy
 * workspace ID picked with its toast and the clipboard read back), Follow-up's sidebar view (right-click), and the
 * workspace view's ⋯ in the tab (1440), the side panel (1440) and on a phone (390), with Display
 * enable_new_workspace_view off (today's view) and on (the index and reader). Fails on sideways scroll.
 */
async function copyWorkspaceShots({ shoot: shootAny, call, seeded }) {
  const shoot = (name, vp, theme, drive) => shootAny(name, vp, theme, drive, { scale: 2, init: () => { try { localStorage.setItem("@paseo:plugin-execution-approval-bypass", "true"); } catch { /* none */ } } });
  const title = "Billing retries";
  const ws = seeded.workspaces.find(w => w.key === "billing");
  const TAB = DESKTOP;
  const touch = async (page, x, y, ms) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await page.waitForTimeout(ms);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
    // The page's clock is fixed: move it on, or the sheet's guard (no pick within 350 ms of the lift) never arms.
    page.copyClock = (page.copyClock ?? BASE + VIEW) + 1000;
    await page.clock.setFixedTime(page.copyClock);
    await page.waitForTimeout(400);
  };
  const item = (page, name) => page.getByRole("menuitem", { name }).filter({ visible: true }).first();
  const shown = async (page, name) => {
    for (const label of ["Copy workspace name", "Copy workspace ID"]) await item(page, label).waitFor({ timeout: 20_000 });
    await item(page, "Copy workspace ID").scrollIntoViewIfNeeded();
    if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`);
  };
  const view = (page, place) => page.locator(`[data-testid="follow-up-view-${place}"]`).filter({ visible: true }).first();
  const more = async (page, place) => {
    const button = view(page, place).getByRole("button", { name: "More actions for this workspace" }).first();
    await button.waitFor({ timeout: 30_000 }); await button.click(); await page.waitForTimeout(400);
  };
  const openWs = async page => { await page.getByText(title, { exact: true }).first().click({ timeout: 30_000 }); await page.waitForTimeout(1500); };
  const openTab = async page => {
    await page.setViewportSize(TAB); await openWs(page);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await view(page, "tab").waitFor({ timeout: 60_000 }); await page.waitForTimeout(2000);
  };
  const openPanel = async page => {
    await page.setViewportSize(TAB); await openWs(page);
    await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
    await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
    await view(page, "panel").waitFor({ timeout: 60_000 }); await page.waitForTimeout(2000);
  };
  const openPhone = async page => {
    await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, title)).click();
    await view(page, "home").waitFor({ timeout: 60_000 }); await page.waitForTimeout(1500);
  };
  const homeMenu = async (page, vp) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await openHome(page);
    if (vp === PHONE) await page.setViewportSize(PHONE);
    const row = await homeRow(page, title); await row.scrollIntoViewIfNeeded();
    if (vp === PHONE) { const b = await row.boundingBox(); await touch(page, b.x + 80, b.y + b.height / 2, 900); await page.waitForTimeout(500); }
    else await row.click({ button: "right", position: { x: 160, y: 18 } });
    await shown(page, "Home's row menu");
  };
  const copied = async (page, vp, capture) => {
    const el = item(page, "Copy workspace ID");
    if (vp === PHONE) { const b = await el.boundingBox(); await touch(page, b.x + b.width / 2, b.y + b.height / 2, 60); } else await el.click();
    await page.getByText("Workspace ID copied").filter({ visible: true }).first().waitFor();
    await capture();
    const text = await page.evaluate(() => navigator.clipboard.readText());
    if (text !== ws.workspaceId) throw new Error(`the clipboard holds ${JSON.stringify(text)}, not the workspace's id`);
  };
  const sidebarView = async page => {
    await page.goto(`${ORIGIN}/settings/sidebar`);
    await page.getByText("Default view", { exact: true }).first().click();
    await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
    await openHome(page); await page.setViewportSize(TAB);
    const row = page.getByTestId("plugin-sidebar-view").getByRole("button", { name: new RegExp(`^${title}`) }).first();
    await row.waitFor({ timeout: 60_000 }); await row.click({ button: "right" });
    await shown(page, "the sidebar view's row menu");
  };
  const setView = on => actPlanned(call, ws.agentId, "set_display", { values: { enable_new_workspace_view: on } });
  for (const setting of ["off", "on"]) {
    await setView(setting === "on");
    for (const theme of ["light", "dark"]) {
      const tag = `${setting}-${theme}`;
      for (const [size, vp] of [["desktop", TAB], ["phone", PHONE]]) {
        await shoot(`copy-workspace-home-${size}-${tag}`, vp, theme, async page => { await homeMenu(page, vp); });
        // The toast closes before a settled frame: catch it the moment it shows (shoot.now), then check the clipboard.
        await shoot(`copy-workspace-picked-${size}-${tag}`, vp, theme, async page => { await homeMenu(page, vp); await copied(page, vp, () => shootAny.now(`copy-workspace-toast-${size}-${tag}`, page, theme)); });
      }
      await shoot(`copy-workspace-tab-${tag}`, TAB, theme, async page => { await openTab(page); await more(page, "tab"); await shown(page, "the tab's ⋯"); });
      await shoot(`copy-workspace-panel-${tag}`, TAB, theme, async page => { await openPanel(page); await more(page, "panel"); await shown(page, "the side panel's ⋯"); });
      await shoot(`copy-workspace-view-phone-${tag}`, PHONE, theme, async page => { await openPhone(page); await more(page, "home"); await shown(page, "the phone view's ⋯"); });
      if (setting === "off") await shoot(`copy-workspace-sidebar-view-${theme}`, TAB, theme, async page => { await sidebarView(page); });
    }
  }
  await setView(false);
}

async function archiveShots({ shoot, call }) {
  const working = "Billing retries"; const done = "Dark mode tokens"; const real = "Onboarding email";
  const proxy = ({ worktree = null, refuse = null } = {}) => ws => {
    const server = ws.connectToServer();
    const walk = o => {
      if (!o || typeof o !== "object") return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (worktree && "workspaceKind" in o && (o.title === worktree || o.name === worktree)) {
        Object.assign(o, { workspaceKind: "worktree", status: "running", diffStat: { additions: 12, deletions: 3 } });
        o.gitRuntime = { ...(o.gitRuntime ?? {}), isPaseoOwnedWorktree: true, isDirty: true, aheadOfOrigin: 2 };
      }
      for (const v of Object.values(o)) walk(v);
    };
    server.onMessage(m => { if (typeof m !== "string" || !worktree) { ws.send(m); return; } try { const j = JSON.parse(m); walk(j); ws.send(JSON.stringify(j)); } catch { ws.send(m); } });
    ws.onMessage(m => {
      if (refuse && typeof m === "string" && m.includes("archive_workspace_request")) {
        const r = JSON.parse(m).message;
        ws.send(JSON.stringify({ type: "session", message: { type: "archive_workspace_response", payload: { requestId: r.requestId, workspaceId: r.workspaceId, archivedAt: null, error: refuse } } }));
        return;
      }
      server.send(m);
    });
  };
  /** A real touch (CDP), held for `ms`: a long-press opens the row's sheet, a short one taps. */
  const touch = async (page, x, y, ms) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await page.waitForTimeout(ms);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
    // The page's clock is fixed: move it a second on, or the sheet's guard (no pick within 350 ms of the lift) never arms.
    page.archiveClock = (page.archiveClock ?? BASE + VIEW) + 1000;
    await page.clock.setFixedTime(page.archiveClock);
    await page.waitForTimeout(400);
  };
  // The done row sits in Quiet, folded by default: open the fold first.
  const rowOf = async (page, title) => {
    if (title === done) { const fold = page.getByRole("button", { name: /^Quiet, \d+\. (Expand|Collapse)$/i }).filter({ visible: true }).first(); await fold.waitFor(); if (await fold.getAttribute("aria-expanded") !== "true") await fold.click(); await page.waitForTimeout(300);
      const project = page.getByRole("button", { name: /^web, \d+\. Expand$/ }).filter({ visible: true }).first();
      if (await project.count()) { await project.click(); await page.waitForTimeout(300); } }
    const row = await homeRow(page, title); await row.scrollIntoViewIfNeeded(); return row;
  };
  const open = async (page, vp, title) => {
    await openHome(page);
    if (vp === PHONE) {
      await page.setViewportSize(PHONE);
      const row = await rowOf(page, title); const b = await row.boundingBox();
      await touch(page, b.x + 80, b.y + b.height / 2, 900);
      await page.waitForTimeout(500);
    } else await (await rowOf(page, title)).click({ button: "right", position: { x: 160, y: 18 } });
    const item = page.getByRole("menuitem", { name: "Archive workspace…" }).filter({ visible: true }).first();
    await item.waitFor();
    await item.scrollIntoViewIfNeeded();
    // A phone taps (touch events, so the sheet sees the long-press lift); desktop clicks.
    return { click: async () => { if (vp !== PHONE) { await item.click(); return; } await page.waitForTimeout(400); const b = await item.boundingBox(); await touch(page, b.x + b.width / 2, b.y + b.height / 2, 60); } };
  };
  const confirmButton = page => page.getByRole("button", { name: "Archive workspace", exact: true }).filter({ visible: true }).first();
  const press = async (page, vp, el) => { if (vp !== PHONE) { await el.click(); return; } const b = await el.boundingBox(); await touch(page, b.x + b.width / 2, b.y + b.height / 2, 60); };
  const opts = (o = {}) => ({ scale: 2, ...o });
  for (const theme of ["light", "dark"]) for (const [size, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    await shoot(`archive-tidy-${size}-${theme}`, vp, theme, async page => { await open(page, vp, working); }, opts());
    // Desktop: a tall window, so Quiet (where the done row sits) is on screen.
    const tall = vp === PHONE ? vp : { width: DESKTOP.width, height: 1400 };
    await shoot(`archive-triage-${size}-${theme}`, tall, theme, async page => { if (tall !== vp) await page.setViewportSize(tall); await open(page, vp, done); }, opts());
    await shoot(`archive-confirm-${size}-${theme}`, vp, theme, async page => { await (await open(page, vp, working)).click(); await confirmButton(page).waitFor(); }, opts());
    await shoot(`archive-confirm-worktree-${size}-${theme}`, vp, theme, async page => {
      await (await open(page, vp, working)).click(); await confirmButton(page).waitFor();
      await page.getByText(/Uncommitted changes \(12 added lines, 3 deleted lines\) are lost/).filter({ visible: true }).first().waitFor();
    }, opts({ ws: proxy({ worktree: working }) }));
    await shoot(`archive-error-${size}-${theme}`, vp, theme, async page => {
      await (await open(page, vp, working)).click(); await confirmButton(page).waitFor(); await press(page, vp, confirmButton(page));
      await page.getByText(/Couldn't archive Billing retries/).filter({ visible: true }).first().waitFor();
      await (await homeRow(page, working)).waitFor();
    }, opts({ ws: proxy({ refuse: "Worktree teardown failed: example teardown exited 1" }) }));
    // Keyboard on desktop: the menu key opens the menu, Enter on Archive opens the confirm, Esc goes back to the menu.
    if (size === "desktop") await shoot(`archive-keys-${theme}`, vp, theme, async page => {
      await openHome(page);
      const row = await homeRow(page, working); await row.focus(); await page.waitForTimeout(500);
      // With no menu open the list keeps its keys: j steps the focus off the row and k brings it back.
      const focusedId = () => page.evaluate(() => document.activeElement?.id ?? "");
      const start = await focusedId();
      await page.keyboard.press("j"); await page.waitForTimeout(300);
      const moved = await focusedId();
      if (!start || moved === start) throw new Error(`archive-keys: j didn't move the selection (${start} -> ${moved})`);
      await page.keyboard.press("k"); await page.waitForTimeout(300);
      if (await focusedId() !== start) throw new Error("archive-keys: k didn't step back to the row");
      await page.keyboard.press("Shift+F10");
      const menu = page.getByRole("menu", { name: `Actions for ${working}` });
      await menu.waitFor();
      for (let i = 0; i < 20 && !(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Archive workspace…")); i++) await page.keyboard.press("ArrowUp");
      await page.keyboard.press("Enter");
      await page.getByRole("alertdialog").waitFor();
      await page.keyboard.press("Escape");
      await menu.waitFor();
      await page.keyboard.press("Enter");
      await page.getByRole("alertdialog").waitFor();
      page.keepFocus = true;
    }, opts());
  }
  // The real thing, last: Paseo archives Onboarding email, the toast says so, the row leaves Home and search shows it
  // under Archived.
  await shoot("archive-done-desktop-dark", DESKTOP, "dark", async page => {
    await (await open(page, DESKTOP, real)).click(); await confirmButton(page).click();
    await page.getByText(`Archived ${real}`).filter({ visible: true }).first().waitFor({ timeout: 60000 });
    const rows = page.getByRole("button", { name: new RegExp(`^${real}`) });
    for (let i = 0; i < 60 && await rows.count(); i++) await page.waitForTimeout(500);
    await page.keyboard.press("Escape");
    const field = page.getByRole("textbox", { name: /^(Search workspaces, branches, PRs|Search, or ask the Overseer|Search or ask the Overseer)$/ }).first();
    await field.fill("onboarding");
    await page.getByText("Archived", { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 30000 });
  }, opts());
}

/**
 * pr-stats-settings only: stats.json before the daemon starts, one repository in each state Settings words differently.
 * Every repository that's on synced "tomorrow" on the shots' clock, so none is due and no sync touches the fixture.
 */
async function seedPrStatsSettings(dir) {
  const s = ms => Math.floor(ms / 1000), day = 86_400_000, later = s(BASE + day);
  const status = o => ({ records: 0, coveredTo: null, backfillDone: true, lastSyncAt: later, lastCost: 1, waiting: null, error: null, cappedTo: null, ...o });
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, "stats.json"), JSON.stringify({ repos: {
    "example/app": { enable_stats: true, windowDays: 90, team: { kind: "people", logins: ["dana", "ravi", "mei", "tomas"] }, ignore: ["deploy-robot", "release-*"], enabledAt: s(BASE - 20 * day), estimate: { prs: 3250, points: 143, at: s(BASE - 20 * day) },
      status: status({ records: 3250, coveredTo: s(BASE - 90 * day) }) },
    "example/web": { enable_stats: true, windowDays: 180, team: { kind: "everyone" }, ignore: [], enabledAt: s(BASE - day), estimate: { prs: 4100, points: 181, at: s(BASE - day) },
      status: status({ records: 1240, coveredTo: s(BASE - 40 * day), backfillDone: false, waiting: { reason: "budget", until: s(BASE + 3600_000) } }) },
    "example/api": { enable_stats: false, windowDays: 90, team: { kind: "everyone" }, ignore: [], enabledAt: s(BASE - 60 * day), estimate: null,
      status: status({ records: 812, coveredTo: s(BASE - 90 * day), lastSyncAt: s(BASE - 12 * day) }) },
    "example/docs": { enable_stats: true, windowDays: 30, team: { kind: "github", team: "example/writers" }, ignore: [], enabledAt: s(BASE - 3 * day), estimate: { prs: 96, points: 5, at: s(BASE - 3 * day) },
      status: status({ records: 96, coveredTo: s(BASE - 30 * day), error: { message: "not found or no access", status: 404, at: s(BASE - 3600_000) }, teamMembers: { team: "example/writers", logins: null, error: "not visible to this token", at: s(BASE - 3600_000) } }) },
  }, slice: 0.05, clock: "calendar", enable_stack_aware: true, // A Friday–Saturday-weekend zone, no saved schedule: the Clock row says Sun–Thu.
    timeZone: "Africa/Cairo", hours: null, weekStart: null }));
}
/**
 * pr-stats only: four fictional repositories' records and stats.json in a Friday–Saturday-weekend zone (Africa/Cairo),
 * so This week starts on Sunday. example/app: 8 people over 90 days; example/web: its first read, two days in, waiting
 * on GitHub's limit; example/docs: GitHub refused it and nothing happened this week; example/solo: one person. Every
 * repository synced two minutes before the browser's time, so nothing is due while the shots run.
 */
async function seedPrStats(dir) {
  const s = ms => Math.floor(ms / 1000), H = 3600, D = 86_400, now = s(BASE + VIEW), synced = now - 120;
  const PEOPLE = ["alice", "bob", "carol", "dan", "erin", "frank", "grace", "heidi"];
  const WEIGHT = [7, 5, 4, 3, 2, 2, 1, 1];
  const WAIT_H = [2.5, 9, 20, 1.5, 6, 14, 4, 3];
  const TITLES = ["Add audit events for role changes", "Split the roles migration", "Rename the permissions table", "Add a role column to members", "Move invoice exports to the background queue",
    "Cache the plan lookup", "Fix the empty state on invoices", "Retry webhook deliveries once", "Show the billing contact in settings", "Drop the old export endpoint", "Batch the usage writes", "Tidy the onboarding copy"];
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pick = () => { let r = rnd() * WEIGHT.reduce((a, b) => a + b, 0); for (let i = 0; i < WEIGHT.length; i++) { r -= WEIGHT[i]; if (r < 0) return i; } return 0; };
  const make = ({ count, from, to, first, people = PEOPLE.length, reviews = true }) => {
    const out = [];
    for (let k = 0; k < count; k++) {
      const ai = Math.min(pick(), people - 1), a = PEOPLE[ai];
      const c = Math.round(to - (k + rnd() * 0.6) * (to - from) / count);
      const ask = c + 600;
      const ri = reviews ? (ai + 1 + Math.floor(rnd() * (PEOPLE.length - 1))) % PEOPLE.length : -1;
      const wait = Math.round(WAIT_H[ai] * H * (0.4 + rnd() * 1.3));
      const reviewed = reviews && ask + wait < now - 300;
      const at = reviewed ? ask + wait : null;
      const merged = at && at + 4 * H < now && rnd() < 0.85 ? at + Math.round((2 + rnd() * 20) * H) : null;
      const m = merged && merged < now ? merged : null;
      const n = first + count - k;
      const stacked = k > 0 && k % 9 === 0;
      const rv = at ? [[PEOPLE[ri], "A", at]] : [];
      const fc = [];
      out.push({ n, a, t: TITLES[n % TITLES.length], c, u: Math.min(now - 60, Math.max(c, at ?? c, m ?? c)), r: c, k: ask, m, x: m, s: m ? "M" : "O", d: false,
        add: Math.round(20 + rnd() * 400), del: Math.round(rnd() * 120), f: 1 + Math.floor(rnd() * 9), b: stacked ? `${a}/change-${n + 1}` : "main", h: `${a}/change-${n}`,
        rq: ri >= 0 ? [[PEOPLE[ri], ask]] : [], rv, fc });
    }
    return out;
  };
  const meta = (repo, o = {}) => ({ repo, defaultBranch: "main", highWater: synced, incremental: null, backfill: { after: null, done: true, coveredTo: now - 90 * D }, page: 25, windowDays: 90, pendingReviews: [],
    lastSyncAt: synced, lastCost: 1, lastPages: 1, waiting: null, error: null, cappedTo: null, ...o });
  const repos = {
    "example/app": { records: make({ count: 720, from: now - 90 * D, to: now - 1800, first: 1000 }), meta: meta("example/app") },
    "example/web": { records: make({ count: 40, from: now - 2 * D, to: now - 3600, first: 4000 }), meta: meta("example/web", { backfill: { after: "cursor-70", done: false, coveredTo: now - 2 * D }, waiting: { reason: "budget", until: now + 40 * 60 } }) },
    "example/docs": { records: make({ count: 14, from: now - 60 * D, to: now - 40 * D, first: 200 }), meta: meta("example/docs", { error: { message: "not found or no access", status: 404, at: now - H } }) },
    "example/solo": { records: make({ count: 6, from: now - 3 * D, to: now - 2 * H, first: 30, people: 1, reviews: false }), meta: meta("example/solo") },
  };
  await fs.mkdir(join(dir, "stats", "example"), { recursive: true });
  for (const [repo, { records, meta: m }] of Object.entries(repos)) await fs.writeFile(join(dir, "stats", `${repo}.json`), JSON.stringify({ v: 1, meta: m, records }));
  const status = (repo, o = {}) => { const { records, meta: m } = repos[repo]; return { records: records.length, coveredTo: m.backfill.coveredTo, backfillDone: m.backfill.done, lastSyncAt: m.lastSyncAt, lastCost: 1, waiting: m.waiting, error: m.error, cappedTo: null, ...o }; };
  const on = (repo, o = {}) => ({ enable_stats: true, windowDays: 90, team: { kind: "everyone" }, ignore: [], enabledAt: now - 30 * D, estimate: null, status: status(repo), ...o });
  await fs.writeFile(join(dir, "stats.json"), JSON.stringify({ repos: {
    "example/app": on("example/app"), "example/web": on("example/web", { estimate: { prs: 280, points: 13, at: now - 2 * D } }),
    "example/docs": on("example/docs"), "example/solo": on("example/solo"),
  }, slice: 0.05, clock: "calendar", enable_stack_aware: true, timeZone: "Africa/Cairo", hours: null, weekStart: null }));
}
/** pr-stats only: the page from Home's icon (and ⌘K), its sort, a person, and each state, both sizes and themes. */
async function prStatsShots({ shoot }) {
  const TALL = { width: DESKTOP.width, height: 1100 }, PHONE_TALL = { width: PHONE.width, height: 1500 };
  const healthy = async (page, vp) => {
    const body = await page.evaluate(() => document.body.innerText);
    const bad = body.match(/Something went wrong|Invalid input|Couldn't read PR stats|expected/i);
    if (bad) throw new Error(`pr-stats: the page shows "${bad[0]}"`);
    if (vp.width === PHONE.width && await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("pr-stats: the phone page scrolls sideways");
    return body;
  };
  const open = async (page, vp) => {
    await page.setViewportSize(vp); await openHome(page);
    await page.getByRole("button", { name: "PR stats", exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
    await page.getByText("alice", { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 30_000 });
    const body = await healthy(page, vp);
    // Africa/Cairo's week (Friday–Saturday weekend, nothing saved) starts on Sunday: invariant 75.
    if (!body.includes("Sun, Mar 1 – now")) throw new Error("pr-stats: This week doesn't start on the zone's Sunday");
  };
  const repo = async (page, vp, name, wait) => {
    await open(page, vp);
    await page.getByRole("button", { name: /^Repository example\/app, change/ }).filter({ visible: true }).first().click();
    await page.getByRole("button", { name }).filter({ visible: true }).last().click();
    await page.getByText(wait).filter({ visible: true }).first().waitFor({ timeout: 30_000 });
    await healthy(page, vp);
  };
  for (const theme of ["light", "dark"]) for (const [size, vp] of [["desktop", TALL], ["phone", PHONE_TALL]]) {
    const phone = size === "phone";
    await shoot(`pst-board-${size}-${theme}`, vp, theme, async page => { await open(page, vp); });
    await shoot(`pst-sort-wait-${size}-${theme}`, vp, theme, async page => {
      await open(page, vp);
      if (phone) { await page.getByRole("button", { name: /^Sorted by PRs opened/ }).filter({ visible: true }).first().click(); await page.getByRole("radio", { name: /Median wait for a first review/ }).filter({ visible: true }).last().click(); }
      else await page.getByRole("button", { name: /^Sort by Median wait for a first review/ }).filter({ visible: true }).first().click();
      await page.waitForTimeout(400); await healthy(page, vp);
    });
    await shoot(`pst-person-${size}-${theme}`, phone ? PHONE : DESKTOP, theme, async page => {
      await open(page, vp);
      await page.getByRole("button", { name: /^alice: / }).filter({ visible: true }).first().click();
      await page.getByText("Opened by alice").filter({ visible: true }).first().waitFor({ timeout: 30_000 });
      await page.setViewportSize(phone ? PHONE : DESKTOP); await page.waitForTimeout(400); await healthy(page, phone ? PHONE : DESKTOP);
    });
    await shoot(`pst-reading-${size}-${theme}`, vp, theme, async page => { await repo(page, vp, /^example\/web/, /Partly read/); });
    await shoot(`pst-refused-${size}-${theme}`, vp, theme, async page => { await repo(page, vp, /^example\/docs/, /GitHub returned 404/); await page.getByText(/No PRs opened or reviewed this week/).first().waitFor(); });
    await shoot(`pst-solo-${size}-${theme}`, vp, theme, async page => { await repo(page, vp, /^example\/solo/, /Opened by alice/); });
  }
}
/** pr-stats-off only (no stats seeded): the page from ⌘K before any repository is on; Home shows no icon. */
async function prStatsOffShots({ shoot }) {
  // Desktop only: with nothing on, a phone has no way in (no command palette, no Home icon, no Settings link). On a
  // phone the same section is Settings' PR statistics, rendered by pr-stats-settings.
  for (const theme of ["light", "dark"]) {
    await shoot(`pst-off-desktop-${theme}`, DESKTOP, theme, async page => {
      await page.setViewportSize(DESKTOP); await openHome(page);
      if (await page.getByRole("button", { name: "PR stats", exact: true }).filter({ visible: true }).count()) throw new Error("pr-stats-off: Home shows the PR stats icon with nothing on");
      await page.keyboard.press("Control+k"); await page.waitForTimeout(400);
      await page.keyboard.type("Follow-up: PR stats"); await page.waitForTimeout(500); await page.keyboard.press("Enter");
      await page.getByText(/See who opens, merges/).filter({ visible: true }).first().waitFor({ timeout: 30_000 });
    });
  }
}
/**
 * outside-runs only (docs/outside-runs.md): a Progress run in the app repository's folder under the harness HOME, read
 * by the real worker; then Settings → Agents → Show Progress runs (shown once a Progress file was seen), both sizes and
 * themes, and the switch off and on. Fictional data only; Follow-up only reads the file.
 */
async function outsideRunsShots({ shoot, call, home }) {
  const repo = join(tmpdir(), "follow-up-shots-fixture", "app");
  await fs.mkdir(join(repo, ".git"), { recursive: true });
  const real = await fs.realpath(repo);
  const folder = join(home, ".local", "state", "paseo-progress", `${basename(real)}-${createHash("sha1").update(real).digest("hex").slice(0, 8)}`);
  await fs.mkdir(folder, { recursive: true });
  const ev = (type, fields) => JSON.stringify({ v: 1, ts: new Date().toISOString(), by: "fixture-agent", type, ...fields });
  await fs.writeFile(join(folder, "progress.jsonl"), [ev("run.start", { title: "Checkout coupons" }), ev("ticket.add", { id: "T01", title: "Ticket 01: Coupon model", estimateMin: 30, status: "done" }),
    ev("ticket.add", { id: "T02", title: "Ticket 02: Coupon field", estimateMin: 30, status: "working" }), ev("ticket.add", { id: "T03", title: "Ticket 03: Payment retries", estimateMin: 30 }),
    ev("question.ask", { id: "Q1", title: "Coupon stacking", question: "Can two coupons stack on one order?", options: [{ letter: "A", label: "No" }, { letter: "B", label: "Yes" }], recommend: "A", mode: "work-around" })].join("\n") + "\n");
  const before = await fs.readFile(join(folder, "progress.jsonl"), "utf8");
  let status = null;
  for (let i = 0; i < 120 && !status?.seen; i++) { await call("follow.refresh", {}).catch(() => null); status = (await call("follow.agent-settings", {}))?.outsideRuns; if (!status?.seen) await new Promise(r => setTimeout(r, 1000)); }
  if (!status?.seen) throw new Error(`outside-runs: the worker never saw the Progress file: ${JSON.stringify(status)}`);
  const sw = page => page.getByRole("switch", { name: "Show Progress runs" }).filter({ visible: true }).first();
  for (const theme of ["light", "dark"]) {
    for (const [device, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      await shoot(`outside-runs-settings-${device}-${theme}`, vp, theme, async page => {
        await page.setViewportSize(vp); await openSettingsAt(page, "agents", vp);
        await sw(page).waitFor({ timeout: 30_000 }); await sw(page).scrollIntoViewIfNeeded();
        if (await sw(page).getAttribute("aria-checked") !== "true") throw new Error("outside-runs: the switch isn't on by default");
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        if (overflow) throw new Error(`outside-runs: horizontal overflow on ${device}`);
      });
    }
  }
  await shoot("outside-runs-off-desktop-light", DESKTOP, "light", async page => {
    await openSettingsAt(page, "agents", DESKTOP);
    await sw(page).waitFor({ timeout: 30_000 }); await sw(page).click();
    await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="Show Progress runs"][aria-checked="false"]'), null, { timeout: 15_000 }).catch(() => undefined);
    if ((await call("follow.agent-settings", {}))?.outsideRuns?.enabled !== false) throw new Error("outside-runs: the switch didn't save off");
    await sw(page).scrollIntoViewIfNeeded();
  });
  await call("follow.set-outside-runs", { progress: true });
  if (await fs.readFile(join(folder, "progress.jsonl"), "utf8") !== before) throw new Error("outside-runs: Progress's file changed (an-outside-run-is-read-only)");
}
/** pr-stats-settings only: Settings → Following → PR statistics, its options fold and the opt-in sheet, both sizes and themes. */
async function prStatsSettingsShots({ shoot, call, home }) {
  const TALL = { width: DESKTOP.width, height: 1400 }, PHONE_TALL = { width: PHONE.width, height: 1800 };
  const section = async (page, vp) => {
    await page.setViewportSize(vp);
    await openSettingsAt(page, "following", vp);
    const heading = page.getByText("PR statistics", { exact: true }).filter({ visible: true }).first();
    await heading.waitFor({ timeout: 30_000 });
    await page.getByText("example/docs", { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 30_000 });
    await heading.evaluate(el => el.scrollIntoView({ block: "start" }));
    const body = await page.evaluate(() => document.body.innerText);
    const bad = body.match(/Something went wrong|Invalid input|Couldn't load PR statistics/i);
    if (bad) throw new Error(`pr-stats-settings: the page shows "${bad[0]}"`);
    // No saved schedule in a Friday–Saturday-weekend zone: the Clock row names the zone's own week.
    if (!body.includes("Sun–Thu 9–18, Africa/Cairo")) throw new Error("pr-stats-settings: the Clock row doesn't say the zone's week (Sun–Thu 9–18, Africa/Cairo)");
    if (vp.width === PHONE.width && await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("pr-stats-settings: the phone page scrolls sideways");
  };
  for (const theme of ["light", "dark"]) for (const [size, vp] of [["desktop", TALL], ["phone", PHONE_TALL]]) {
    await shoot(`pss-section-${size}-${theme}`, vp, theme, async page => { await section(page, vp); });
    await shoot(`pss-options-${size}-${theme}`, vp, theme, async page => {
      await section(page, vp);
      const fold = page.getByRole("button", { name: /^example\/app options, 90 days · 4 people/ }).filter({ visible: true }).first();
      await fold.click(); await page.getByText("History", { exact: true }).filter({ visible: true }).first().waitFor();
      // Nothing edited yet: both Saves are off (a Save that saves nothing is a dead invitation).
      const live = await page.getByRole("button", { name: "Save", exact: true }).filter({ visible: true }).evaluateAll(els => els.filter(e => e.getAttribute("aria-disabled") !== "true" && !e.hasAttribute("disabled")).length);
      if (live) throw new Error(`pr-stats-settings: ${live} Save button(s) enabled before any edit`);
      await fold.evaluate(el => el.scrollIntoView({ block: "start" }));
    });
    await shoot(`pss-clock-${size}-${theme}`, size === "phone" ? PHONE : DESKTOP, theme, async page => {
      await section(page, vp);
      await page.setViewportSize(size === "phone" ? PHONE : DESKTOP);
      await page.getByText("All repositories", { exact: true }).filter({ visible: true }).first().evaluate(el => el.scrollIntoView({ block: "center" }));
    });
    await shoot(`pss-optin-${size}-${theme}`, size === "phone" ? PHONE : DESKTOP, theme, async page => {
      await section(page, vp);
      await page.getByLabel("Another repository, owner/repo").filter({ visible: true }).first().fill("example/mobile");
      await page.getByRole("button", { name: /^Add/ }).filter({ visible: true }).first().click();
      await page.getByText("Turn on PR stats for example/mobile?").filter({ visible: true }).first().waitFor();
      await page.getByText(/1,840/).filter({ visible: true }).first().waitFor({ timeout: 30_000 });
      await page.setViewportSize(size === "phone" ? PHONE : DESKTOP);
    });
  }
  // dialog-fit: the opt-in sheet in a short window keeps Cancel and Turn on in view (DialogFrame, invariant 43).
  if (only.includes("dialog-fit")) for (const [size, vp] of Object.entries(DIALOG_FIT_SIZES)) for (const theme of ["light", "dark"]) {
    const name = `df-pr-stats-${size}-${theme}`;
    await shoot(name, vp, theme, async page => {
      await section(page, DESKTOP);
      await page.getByLabel("Another repository, owner/repo").filter({ visible: true }).first().fill("example/mobile");
      await page.getByRole("button", { name: /^Add/ }).filter({ visible: true }).first().click();
      await page.getByText(/1,840/).filter({ visible: true }).first().waitFor({ timeout: 30_000 });
      await page.setViewportSize(vp); await page.waitForTimeout(700);
      await footerInView(page, name, /^Turn on$/);
    });
  }
  if (only.includes("dialog-fit")) await writeDialogFit();
  // a-read-the-developer-starts-never-waits-on-the-governor (invariant 106): the sheet while the machine is busy (the
  // count still loads, Turn on live) and with GitHub's limit low (no count, why and when in plain words, Turn on live).
  // Desktop light and 390×844 dark.
  const sheet = async (page, vp, repo, wait) => {
    await section(page, vp);
    await page.getByLabel("Another repository, owner/repo").filter({ visible: true }).first().fill(repo);
    await page.getByRole("button", { name: /^Add/ }).filter({ visible: true }).first().click();
    await page.getByText(`Turn on PR stats for ${repo}?`).filter({ visible: true }).first().waitFor();
    await page.getByText(wait).filter({ visible: true }).first().waitFor({ timeout: 30_000 });
    const body = await page.evaluate(() => document.body.innerText);
    if (/machine is busy/i.test(body)) throw new Error("pr-stats-settings: the sheet says the machine is busy");
    const off = await page.getByRole("button", { name: "Turn on", exact: true }).filter({ visible: true }).last().evaluate(e => e.getAttribute("aria-disabled") === "true" || e.hasAttribute("disabled"));
    if (off) throw new Error(`pr-stats-settings: Turn on is off in the ${repo} sheet`);
    await page.setViewportSize(vp.width === PHONE.width ? PHONE : DESKTOP);
    if (vp.width === PHONE.width && await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("pr-stats-settings: the phone sheet scrolls sideways");
  };
  const pairs = [["desktop", TALL, "light"], ["phone", PHONE_TALL, "dark"]];
  await fs.writeFile(process.env.FOLLOW_SHOTS_CGROUP, JSON.stringify({ high: 1000, current: 780 }));
  await until("the governor holds background work", async () => (await call("follow.usage", {})).resources?.level === "constrained", { tries: 120, every: 500 });
  for (const [size, vp, theme] of pairs) await shoot(`pss-optin-busy-${size}-${theme}`, vp, theme, async page => { await sheet(page, vp, "example/mobile", /1,840/); });
  await fs.writeFile(process.env.FOLLOW_SHOTS_CGROUP, JSON.stringify({ high: 1000, current: 100 }));
  const fixture = join(home, "gh-fixture.json");
  const d = JSON.parse(await fs.readFile(fixture, "utf8"));
  // GitHub's reset 40 minutes ahead on the daemon's (fake) clock, as --github-wait-review does.
  const c = JSON.parse(await fs.readFile(clockFile, "utf8"));
  const resetAt = new Date(c.fake + (Date.now() - c.real) * c.rate + 40 * 60_000).toISOString();
  await fs.writeFile(fixture, JSON.stringify({ ...d, _rate: { cost: 1, remaining: 640, limit: 5000, resetAt } }));
  await until("stats see GitHub's limit low", async () => (await call("follow.pr-stats-settings", { repo: "example/mobile", estimate: true })).estimate?.wait?.reason === "budget", { tries: 120, every: 1000 });
  for (const [size, vp, theme] of pairs) await shoot(`pss-optin-low-${size}-${theme}`, vp, theme, async page => {
    await sheet(page, vp, "example/mobile", /Less than 40% of your GitHub limit is left/);
    // The reason line says the 40% rule; the pause fact doesn't repeat it.
    if (await page.getByText(/^Stats pause whenever/).filter({ visible: true }).count()) throw new Error("pr-stats-settings: the budget-low sheet says the 40% rule twice");
  });
  await fs.writeFile(fixture, JSON.stringify(d));
}
/**
 * paged-lists (every list pages): PAGED_STATES' workspace. The panel's Activity folded, then its first page and a later
 * one after Show all, the Questions tab's second page, a search's paged hits, and the Tasks card opened with its pager;
 * the larger view on a phone, first and later page; light and dark. A shot fails on more rows than a page, a pager
 * that doesn't say where it is, or a phone page that scrolls sideways.
 */
async function pagedListShots({ shoot }) {
  const spec = PAGED_STATES[0];
  const TALL = { width: DESKTOP.width, height: 1300 };
  const activity = page => page.getByRole("button", { name: /^Show Show all \d+$/ }).filter({ visible: true }).first();
  const check = async (page, vp, label) => {
    const body = await page.evaluate(() => document.body.innerText);
    const bad = body.match(/Too big|expected array|Invalid input|Something went wrong/i);
    if (bad) throw new Error(`paged-lists: the page shows "${bad[0]}"`);
    if (vp?.width === PHONE.width && await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("paged-lists: the phone page scrolls sideways");
    if (label && !(await page.getByText(label, { exact: true }).filter({ visible: true }).count())) throw new Error(`paged-lists: no pager reading "${label}"`);
  };
  const panel = async page => {
    await page.setViewportSize(TALL); await openChat(page, spec.title, spec.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await activity(page).waitFor({ timeout: 90_000 });
  };
  const next = async (page, times) => { for (let i = 0; i < times; i++) { await page.getByRole("button", { name: "Next page", exact: true }).filter({ visible: true }).last().click(); await page.waitForTimeout(300); } };
  const pager = page => page.getByText(/^\d+–\d+ of \d+$/).filter({ visible: true }).last();
  const showAll = async page => { const b = activity(page); await b.click(); await pager(page).waitFor(); };
  const into = async (page, loc) => { await loc.evaluate(el => el.scrollIntoView({ block: "center" })); await page.waitForTimeout(200); };
  for (const theme of ["light", "dark"]) {
    await shoot(`pl-activity-folded-${theme}`, TALL, theme, async page => { await panel(page); await into(page, activity(page)); await check(page); });
    await shoot(`pl-activity-page1-${theme}`, TALL, theme, async page => { await panel(page); await showAll(page); await into(page, pager(page)); await check(page, null, await pager(page).innerText()); });
    await shoot(`pl-activity-page4-${theme}`, TALL, theme, async page => { await panel(page); await showAll(page); await next(page, 3); await into(page, pager(page)); const l = await pager(page).innerText(); if (!l.startsWith("76–100")) throw new Error(`paged-lists: page 4 reads ${l}`); await check(page, null, l); });
    await shoot(`pl-questions-page2-${theme}`, TALL, theme, async page => {
      await panel(page); await page.getByRole("tab", { name: /^Questions/ }).filter({ visible: true }).first().click(); await showAll(page); await next(page, 1);
      await into(page, pager(page)); await check(page, null, await pager(page).innerText());
    });
    await shoot(`pl-search-${theme}`, TALL, theme, async page => {
      await panel(page); await page.getByRole("button", { name: "Search activity", exact: true }).filter({ visible: true }).first().click();
      await page.keyboard.type("staging"); await page.waitForTimeout(800); await into(page, pager(page)); await check(page);
    });
    await shoot(`pl-tasks-${theme}`, TALL, theme, async page => {
      await panel(page); { const f = page.getByRole("button", { name: /^Agent's tasks, / }).filter({ visible: true }).first(); await f.waitFor({ timeout: 60000 }); if (await f.getAttribute("aria-expanded") !== "true") await f.click(); } await pager(page).waitFor();
      await next(page, 1); await into(page, pager(page)); await check(page, null, await pager(page).innerText());
    });
    const phone = async page => {
      await panel(page);
      await activity(page).waitFor({ timeout: 60_000 }); await page.setViewportSize(PHONE); await activity(page).waitFor({ timeout: 60_000 });
    };
    await shoot(`pl-phone-page1-${theme}`, PHONE, theme, async page => { await phone(page); await showAll(page); await into(page, pager(page)); await check(page, PHONE, await pager(page).innerText()); });
    await shoot(`pl-phone-page3-${theme}`, PHONE, theme, async page => { await phone(page); await showAll(page); await next(page, 2); await into(page, pager(page)); await check(page, PHONE, await pager(page).innerText()); });
  }
}

async function prScaleShots({ shoot }) {
  const spec = PR_SCALE_STATES[0];
  const TALL = { width: DESKTOP.width, height: 1100 };
  const healthy = async (page, vp) => {
    const body = await page.evaluate(() => document.body.innerText);
    const bad = body.match(/Too big|Too small|expected array|Invalid input|Something went wrong/i);
    if (bad) throw new Error(`pr-scale: the page shows "${bad[0]}"`);
    if (vp?.width === PHONE.width && await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("pr-scale: the phone page scrolls sideways");
  };
  const row = (page, n) => page.getByRole("button", { name: new RegExp(`^Pull request ${n}: `) }).filter({ visible: true }).first();
  const panel = async page => {
    await page.setViewportSize(TALL); await openChat(page, spec.title, spec.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await fold(page).waitFor({ timeout: 60_000 });
  };
  // The top PR (#1120) sits in the first "+4 in review" fold (a-long-stack-shows-its-problems): shots that need a row
  // on screen use #1116, the top failing PR, which keeps its row.
  const SHOWN = 1116;
  const fold = page => page.getByRole("button", { name: /^Show \d+ PRs in review, / }).filter({ visible: true }).first();
  const home = async (page, vp) => { await openHome(page); if (vp) await page.setViewportSize(vp); await (await homeRow(page, spec.title)).click(); await page.getByText(spec.title).filter({ visible: true }).first().waitFor(); };
  for (const theme of ["light", "dark"]) {
    await shoot(`ps-panel-top-${theme}`, TALL, theme, async page => { await panel(page); await healthy(page); });
    await shoot(`ps-panel-middle-${theme}`, TALL, theme, async page => { await panel(page); const r = row(page, 1058); await r.evaluate(el => el.scrollIntoView({ block: "center" })); await healthy(page); });
    await shoot(`ps-panel-end-${theme}`, TALL, theme, async page => {
      await panel(page);
      const r = row(page, PR_SCALE.bottom); await r.evaluate(el => el.scrollIntoView({ block: "center" }));
      const web = page.getByRole("button", { name: /^Pull request 1221: / }).filter({ visible: true }).first();
      if (await web.isVisible().catch(() => false)) await web.evaluate(el => el.scrollIntoView({ block: "end" }));
      await healthy(page);
    });
    await shoot(`ps-home-${theme}`, DESKTOP, theme, async page => { await home(page); await healthy(page); });
    await shoot(`ps-home-phone-${theme}`, PHONE, theme, async page => { await home(page, PHONE); await healthy(page, PHONE); });
    await shoot(`ps-sheet-${theme}`, TALL, theme, async page => {
      await panel(page); await row(page, SHOWN).click();
      await page.getByText(`Pull request #${SHOWN}`).first().waitFor();
      await page.waitForTimeout(500); await healthy(page);
    });
    await shoot(`ps-sheet-phone-${theme}`, PHONE, theme, async page => {
      // Home's phone pane lists no PRs: open the sheet from the panel, then narrow to the phone (as tasks-phone does).
      await panel(page); await row(page, SHOWN).click();
      await page.getByText(`Pull request #${SHOWN}`).first().waitFor();
      await page.setViewportSize(PHONE); await page.getByText(`Pull request #${SHOWN}`).filter({ visible: true }).first().waitFor();
      await page.waitForTimeout(500); await healthy(page, PHONE);
    });
    // The quiet fold (a-long-stack-shows-its-problems): its first "+N in review" row closed, then expanded in place.
    await shoot(`ps-fold-closed-${theme}`, TALL, theme, async page => { await panel(page); await fold(page).evaluate(el => el.scrollIntoView({ block: "center" })); await healthy(page); });
    await shoot(`ps-fold-open-${theme}`, TALL, theme, async page => {
      await panel(page); const f = fold(page); const name = await f.getAttribute("aria-label"); await f.click();
      const hide = page.getByRole("button", { name: name.replace(/^Show/, "Hide") }).filter({ visible: true }).first();
      await hide.waitFor(); await hide.evaluate(el => el.scrollIntoView({ block: "start" })); await healthy(page);
    });
    // The stack bar (stack-bar-reads-at-any-size), cropped close at 2x so each mark can be read.
    const barClip = async page => {
      const bar = page.getByRole("progressbar", { name: /PRs merged$/ }).filter({ visible: true }).first();
      await bar.waitFor(); const b = await bar.boundingBox();
      return { x: Math.max(0, b.x - 24), y: Math.max(0, b.y - 64), width: b.width + 48, height: b.height + 96 };
    };
    await shoot(`ps-bar-${theme}`, TALL, theme, async page => { await panel(page); await healthy(page); return barClip(page); }, { scale: 2 });
    // The panel on a phone: the larger view (Paseo's screen), opened at desktop then narrowed.
    const phonePanel = async page => {
      await panel(page);
      await row(page, SHOWN).waitFor({ timeout: 60_000 }); await page.setViewportSize(PHONE); await row(page, SHOWN).waitFor({ timeout: 60_000 });
    };
    await shoot(`ps-panel-phone-${theme}`, PHONE, theme, async page => { await phonePanel(page); await page.evaluate(() => window.scrollTo(0, 0)); await healthy(page, PHONE); });
    await shoot(`ps-fold-phone-${theme}`, PHONE, theme, async page => { await phonePanel(page); await fold(page).evaluate(el => el.scrollIntoView({ block: "center" })); await healthy(page, PHONE); });
    await shoot(`ps-bar-phone-${theme}`, PHONE, theme, async page => { await phonePanel(page); await healthy(page, PHONE); return barClip(page); }, { scale: 3 });
    // The chat's brief card beside the panel (a-brief-without-an-ask-never-sits-beside-needs-you): it points at Needs
    // you, never "No ask stated". Desktop with the panel open, and the phone's chat.
    const card = page => page.getByText(/^(Needs you: |Waiting on your answer to |No ask stated)/).filter({ visible: true }).last();
    const noBareCard = async page => { if (await page.getByText("No ask stated", { exact: true }).filter({ visible: true }).count()) throw new Error("pr-scale: the chat card says No ask stated beside Needs you"); };
    await shoot(`ps-chat-${theme}`, TALL, theme, async page => { await panel(page); await card(page).waitFor({ timeout: 60_000 }); await card(page).evaluate(el => el.scrollIntoView({ block: "center" })); await noBareCard(page); await healthy(page); });
    await shoot(`ps-chat-phone-${theme}`, PHONE, theme, async page => {
      await page.setViewportSize(TALL); await openChat(page, spec.title, spec.prompt); await page.setViewportSize(PHONE);
      await card(page).waitFor({ timeout: 60_000 }); await card(page).evaluate(el => el.scrollIntoView({ block: "center" })); await noBareCard(page); await healthy(page, PHONE);
    });
    // A normal 3-PR workspace (Billing retries) on the same surfaces, so small stacks don't regress: one mark per PR,
    // no fold, the chip and the sheet as before.
    const small = WORKSPACES.find(w => w.key === "billing");
    const smallPanel = async page => { await page.setViewportSize(TALL); await openChat(page, small.title, small.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await row(page, 142).waitFor({ timeout: 60_000 }); };
    const noFold = async page => { if (await fold(page).count()) throw new Error("pr-scale: a 3-PR stack shows a quiet fold"); };
    await shoot(`ps-small-panel-${theme}`, TALL, theme, async page => { await smallPanel(page); await noFold(page); await healthy(page); });
    await shoot(`ps-small-bar-${theme}`, TALL, theme, async page => { await smallPanel(page); return barClip(page); }, { scale: 2 });
    await shoot(`ps-small-panel-phone-${theme}`, PHONE, theme, async page => {
      await smallPanel(page);
      await row(page, 142).waitFor({ timeout: 60_000 }); await page.setViewportSize(PHONE); await row(page, 142).waitFor({ timeout: 60_000 }); await noFold(page); await healthy(page, PHONE);
    });
    const smallHome = async (page, vp) => { await openHome(page); if (vp) await page.setViewportSize(vp); await (await homeRow(page, small.title)).click(); await page.getByText("Only network failures").filter({ visible: true }).first().waitFor(); };
    await shoot(`ps-small-home-${theme}`, DESKTOP, theme, async page => { await smallHome(page); await healthy(page); });
    await shoot(`ps-small-home-phone-${theme}`, PHONE, theme, async page => { await smallHome(page, PHONE); await healthy(page, PHONE); });
    await shoot(`ps-small-sheet-${theme}`, TALL, theme, async page => { await smallPanel(page); await row(page, 142).click(); await page.getByText("Pull request #142").first().waitFor(); await page.waitForTimeout(500); await healthy(page); });
    await shoot(`ps-small-sheet-phone-${theme}`, PHONE, theme, async page => {
      await smallPanel(page); await row(page, 142).click(); await page.getByText("Pull request #142").first().waitFor();
      await page.setViewportSize(PHONE); await page.getByText("Pull request #142").filter({ visible: true }).first().waitFor(); await page.waitForTimeout(500); await healthy(page, PHONE);
    });
  }
}

/**
 * Row chips as CDP box models (DOM.getBoxModel, border box, CSS px), for rowChipShots and needsYouRowsShots.
 * rowsWithTime: one entry per Home row ([id^="follow-up-row-"]) with chips and a time column; otherwise one per chip
 * rail ([data-testid="follow-up-row-chips"]) on the page, wherever it is drawn (Home, the sidebar view). Each entry's
 * `cut` lists chips the rail's clip leaves partly drawn ([x1, x2, visible x1, visible x2]); a chip the rail can't show
 * whole is not drawn (opacity 0, a-row-never-clips-a-chip) and counts in "+N" (`more`, its box `moreBox`).
 * rowsWithTime also keeps rows with no chips, and each row's running mark ("· 2 running": the box around its
 * Spinner, `running`), so a check can see the "+N" or the mark drawn over the time (`overTime`).
 */
async function cdpRowChips(page, { rowsWithTime = false } = {}) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const box = async nodeId => {
      const m = await cdp.send("DOM.getBoxModel", { nodeId }).catch(() => null);
      if (!m) return null;
      const q = m.model.border; const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]];
      return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
    };
    const all = async (nodeId, selector) => (await cdp.send("DOM.querySelectorAll", { nodeId, selector })).nodeIds;
    const railChips = async (scope, rail) => {
      const chips = await all(scope, '[data-testid="follow-up-row-chip"]');
      const hidden = new Set(await all(scope, '[data-testid="follow-up-row-chip-hidden"] [data-testid="follow-up-row-chip"]'));
      const [more] = await all(scope, '[data-testid="follow-up-row-chips-more"]');
      const moreBox = more ? await box(more) : null;
      const clipNodes = rail ? await all(rail, "div") : [];
      // The rail's clipping box: its inner wrapping line (the first child that holds the chips).
      let clip = rail ? await box(rail) : null;
      for (const n of clipNodes) { const inner = await all(n, '[data-testid="follow-up-row-chip"]'); if (inner.length === chips.length) { const b = await box(n); if (b && clip && b.x2 - b.x1 <= clip.x2 - clip.x1) clip = b; } }
      const visible = [], cut = [];
      for (const chip of chips) {
        if (hidden.has(chip)) continue;
        const b = await box(chip); if (!b) continue;
        // What the rail's overflow clip leaves of the chip (no rail: the whole chip).
        const v = clip ? { x1: Math.max(b.x1, clip.x1), y1: Math.max(b.y1, clip.y1), x2: Math.min(b.x2, clip.x2), y2: Math.min(b.y2, clip.y2) } : b;
        if (v.x2 - v.x1 > 0.5 && v.y2 - v.y1 > 0.5) { visible.push(v); if ((b.x2 - b.x1) - (v.x2 - v.x1) > 1 || (b.y2 - b.y1) - (v.y2 - v.y1) > 1) cut.push([Math.round(b.x1), Math.round(b.x2), Math.round(v.x1), Math.round(v.x2)]); }
      }
      return { chips: visible, cut, more: !!more, moreBox, total: chips.length };
    };
    const rows = [];
    if (rowsWithTime) {
      for (const row of await all(root.nodeId, '[id^="follow-up-row-"]')) {
        const [time] = await all(row, '[data-testid="follow-up-row-time"]');
        if (!time) continue;
        const [rail] = await all(row, '[data-testid="follow-up-row-chips"]');
        // The running mark: the row of "·", the Spinner (aria-label "Working") and "N running".
        const [mark] = await all(row, 'div:has(> [aria-label="Working"])');
        const r = { row: await box(row), time: await box(time), running: mark ? await box(mark) : null, ...await railChips(row, rail) };
        const label = (await cdp.send("DOM.getAttributes", { nodeId: row }).catch(() => ({ attributes: [] }))).attributes;
        r.label = (label[label.indexOf("aria-label") + 1] ?? "").split(". ")[0].slice(0, 48);
        const hits = (a, b) => !!a && !!b && Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) > 0.5 && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > 0.5;
        r.overTime = [...r.chips.some(ch => hits(ch, r.time)) ? ["chip"] : [], ...hits(r.moreBox, r.time) ? ["+N"] : [], ...hits(r.running, r.time) ? ["running"] : [],
          ...hits(r.moreBox, r.running) ? ["+N over running"] : []];
        rows.push(r);
      }
    } else {
      for (const rail of await all(root.nodeId, '[data-testid="follow-up-row-chips"]')) {
        const r = await box(rail); if (!r || r.x2 - r.x1 < 0.5) continue;
        const got = await railChips(rail, rail);
        if (got.total) rows.push({ rail: [Math.round(r.x1), Math.round(r.y1), Math.round(r.x2)], ...got });
      }
    }
    return rows;
  } finally { await cdp.detach().catch(() => {}); }
}

async function rowChipShots({ shoot, out }) {
  const checks = [];
  const check = (name, okay, detail) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`rowchips: ${name}`); log(`rowchips check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  const NARROW = { width: 1024, height: 760 };
  /** Every row's chip and time boxes, from CDP's DOM.getBoxModel (border box, CSS px). */
  const measure = page => cdpRowChips(page, { rowsWithTime: true });
  const narrowTo = async (page, list) => {
    const split = await page.locator('[data-testid="follow-up-home-split"]').boundingBox();
    await page.locator('[data-testid="follow-up-home-split-side"]').evaluate((el, w) => el.style.setProperty("width", `${w}px`, "important"), Math.round(split.width - list));
    await page.waitForTimeout(400);
    const side = await page.locator('[data-testid="follow-up-home-split-side"]').boundingBox();
    return Math.round(split.width - side.width);
  };
  const overlaps = (a, b) => Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) > 0.5 && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > 0.5;
  await shoot("rowchips-check", NARROW, "dark", async page => {
    await openHome(page); await page.setViewportSize(NARROW); check("the window is 1024 px wide", (await page.evaluate(() => window.innerWidth)) === 1024, {}); await page.waitForTimeout(600);
    for (const list of [400, 360, 320]) {
      const got = await narrowTo(page, list);
      const all = await measure(page); const rows = all.filter(r => r.total > 0);
      const bad = rows.filter(r => r.chips.some(ch => overlaps(ch, r.time)) || r.time.x2 > r.row.x2 + 0.5)
        .map(r => ({ time: [Math.round(r.time.x1), Math.round(r.time.x2)], chips: r.chips.map(ch => [Math.round(ch.x1), Math.round(ch.x2)]) }));
      check(`list ${list} px: no row's chips cover its time`, rows.length > 0 && Math.abs(got - list) <= 2 && bad.length === 0, { list: got, rows: rows.length, bad });
      check(`list ${list} px: every chipped row shows a whole chip or "+N"`, rows.length > 0 && rows.every(r => r.chips.length > 0 || r.more), { shown: rows.map(r => `${r.chips.length}/${r.total}${r.more ? "+" : ""}`) });
      check(`list ${list} px: no chip is clipped to a sliver`, rows.length > 0 && rows.every(r => !r.cut.length), { cut: rows.filter(r => r.cut.length).map(r => r.cut) });
      check(`list ${list} px: no row's "+N" or running mark covers its time`, all.length > 0 && all.every(r => !r.overTime.length), { rows: all.length, running: all.filter(r => r.running).length, more: all.filter(r => r.moreBox).length, bad: all.filter(r => r.overTime.length).map(r => ({ row: r.label, over: r.overTime, px: Object.fromEntries(["row", "time", "moreBox", "running"].map(k => [k, r[k] ? [Math.round(r[k].x1), Math.round(r[k].x2)] : null])) })) });
      // A squeezed line shows words or nothing (never a lone "·" or "· …"), and the running mark's "N running" shows
      // whole or not at all ("· ◌ 1." read as a typo, 2026-12-04).
      const words = await page.evaluate(() => [...document.querySelectorAll('[id^="follow-up-row-"]')].flatMap(row => {
        const label = (row.getAttribute("aria-label") ?? "").split(". ")[0].slice(0, 48), out = [];
        const shown = (el, box) => { const a = el.getBoundingClientRect(), b = box.getBoundingClientRect(); return a.width > 0.5 && a.top < b.bottom - 1; };
        const line = row.querySelector('[data-testid="follow-up-row-line"]'), text = line?.lastElementChild;
        if (text && shown(text, line) && text.getBoundingClientRect().width < 39) out.push({ row: label, line: Math.round(text.getBoundingClientRect().width), says: text.textContent.slice(0, 24) });
        const mark = row.querySelector('[data-testid="follow-up-row-running-text"]');
        if (mark && shown(mark, mark.parentElement) && mark.scrollWidth > mark.clientWidth + 1) out.push({ row: label, mark: `${mark.clientWidth}/${mark.scrollWidth}` });
        return out;
      }));
      check(`list ${list} px: a squeezed line shows words or nothing, and "N running" is whole or gone`, words.length === 0, { bad: words });
      if (list === 320) await shoot.now("rowchips-list320-dark", page, "dark");
    }
  });
  // The renders: a 1024 window as it opens, and a wide window with the list at its minimum (480).
  await shoot("rowchips-1024-dark", NARROW, "dark", async page => { await openHome(page); await page.setViewportSize(NARROW); await page.waitForTimeout(600); });
  await shoot("rowchips-list480-check", DESKTOP, "dark", async page => {
    await openHome(page); const handle = page.getByRole("separator", { name: "Resize the detail pane" }); await handle.waitFor(); await page.waitForTimeout(600);
    await handle.focus(); await page.keyboard.press("End"); await page.waitForTimeout(500); await handle.blur();
    const split = await page.locator('[data-testid="follow-up-home-split"]').boundingBox();
    const side = await page.locator('[data-testid="follow-up-home-split-side"]').boundingBox();
    check("the list's minimum is 480 px", Math.abs(split.width - side.width - 480) <= 2, { list: Math.round(split.width - side.width) });
    await shoot.now("rowchips-list480-dark", page, "dark");
    // Back to the default share for any later shot.
    await handle.focus(); await page.keyboard.press("Enter"); await page.waitForTimeout(300);
  });
  await fs.writeFile(join(out, "rowchips.json"), JSON.stringify(checks, null, 2));
  log(`rowchips: ${checks.filter(c => c.ok).length}/${checks.length} checks passed`);
}

async function splitShots({ shoot, seeded, call, out }) {
  const checks = [];
  const check = (name, okay, detail) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`split: ${name}`); log(`split check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  const handle = page => page.getByRole("separator", { name: "Resize the detail pane" });
  const box = async page => {
    const split = await page.locator('[data-testid="follow-up-home-split"]').boundingBox();
    const h = await handle(page).boundingBox();
    return { total: split.width, pane: Math.round(split.x + split.width - (h.x + h.width / 2)), x: h.x + h.width / 2, y: h.y + h.height / 2 };
  };
  const ready = async page => { await openHome(page); await handle(page).waitFor(); await page.waitForTimeout(400); return box(page); };
  const agent = seeded.workspaces.find(w => w.key === "audit").agentId;
  const display = async () => (await actPlanned(call, agent, "display_settings", {})).values;
  // Starts from the default share.
  await actPlanned(call, agent, "set_display", { values: { home_detail_fraction: 0.42 } });
  for (const theme of ["dark", "light"]) {
    await shoot(`split-idle-${theme}`, DESKTOP, theme, async page => { await ready(page); });
    await shoot(`split-hover-${theme}`, DESKTOP, theme, async page => { const b = await ready(page); await page.mouse.move(b.x, b.y); await page.waitForTimeout(200); page.keepPointer = true; });
    await shoot(`split-focus-${theme}`, DESKTOP, theme, async page => { await ready(page); await handle(page).focus(); page.keepFocus = true; await page.waitForTimeout(200); });
    // Mid-drag: the frame is taken with the button still down.
    await shoot(`split-dropped-${theme}`, DESKTOP, theme, async page => {
      const b = await ready(page);
      await page.mouse.move(b.x, b.y); await page.mouse.down();
      for (let i = 1; i <= 8; i++) await page.mouse.move(b.x - i * 20, b.y, { steps: 2 });
      await page.waitForTimeout(150);
      await shoot.now(`split-drag-${theme}`, page, theme);
      await page.mouse.up();
      // Back to the default for the next theme's shots.
      await page.waitForTimeout(800);
      await actPlanned(call, agent, "set_display", { values: { home_detail_fraction: 0.42 } });
    });
  }
  for (const theme of ["dark"]) {
    await shoot(`split-min-${theme}`, DESKTOP, theme, async page => { await ready(page); await handle(page).focus(); await page.keyboard.press("Home"); await page.waitForTimeout(300); const b = await box(page); check("Home on the handle takes the pane to its minimum", Math.abs(b.pane - 360) <= 2, { pane: b.pane }); await page.mouse.move(b.x, b.y); page.keepPointer = true; });
    await shoot(`split-max-${theme}`, DESKTOP, theme, async page => { await ready(page); await handle(page).focus(); await page.keyboard.press("End"); await page.waitForTimeout(300); const b = await box(page); check("End on the handle takes the pane to its maximum, leaving the list its minimum", Math.abs(b.total - b.pane - 480) <= 2, { pane: b.pane, total: b.total }); await page.mouse.move(b.x, b.y); page.keepPointer = true; });
  }
  await actPlanned(call, agent, "set_display", { values: { home_detail_fraction: 0.42 } });

  // The drag check, in one browser: drag, reload, then a fresh context.
  await shoot("split-check", DESKTOP, "dark", async page => {
    const before = await ready(page);
    check("default share drawn", Math.abs(before.pane - Math.round(0.42 * before.total)) <= 3, { pane: before.pane, total: before.total });
    await page.mouse.move(before.x, before.y); await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(before.x - i * 15, before.y, { steps: 3 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const dragged = await box(page);
    check("a drag widens the pane by what it moved", Math.abs(dragged.pane - before.pane - 150) <= 4, { before: before.pane, after: dragged.pane });
    const want = Math.round(dragged.pane / dragged.total * 1000) / 1000;
    let saved; for (let i = 0; i < 20; i++) { saved = (await display()).home_detail_fraction; if (Math.abs(saved - want) <= 0.002) break; await new Promise(r => setTimeout(r, 250)); }
    check("the drag saved its share once, on release", Math.abs(saved - want) <= 0.002, { saved, want });
    await page.reload();
    const reloaded = await ready(page);
    check("the share survives a reload", Math.abs(reloaded.pane - dragged.pane) <= 3, { dragged: dragged.pane, reloaded: reloaded.pane });
    await handle(page).focus(); await page.keyboard.press("ArrowRight"); await page.waitForTimeout(300);
    const key = await box(page);
    check("ArrowRight narrows the pane by 2%", Math.abs(reloaded.pane - key.pane - Math.round(0.02 * key.total)) <= 3, { before: reloaded.pane, after: key.pane });
    await page.keyboard.press("Enter"); await page.waitForTimeout(600);
    const reset = await box(page);
    check("Enter resets to the default share", Math.abs(reset.pane - Math.round(0.42 * reset.total)) <= 3, { pane: reset.pane });
  });
  await actPlanned(call, agent, "set_display", { values: { home_detail_fraction: 0.55 } });
  await shoot("split-agent-set", DESKTOP, "dark", async page => {
    const b = await ready(page);
    check("an agent's set_display reaches Home", Math.abs(b.pane - Math.round(0.55 * b.total)) <= 3, { pane: b.pane, total: b.total });
  });
  // A narrow desktop window keeps both minimums; a phone draws no handle.
  await shoot("split-narrow-dark", { width: 1024, height: 760 }, "dark", async page => {
    await page.setViewportSize({ width: 1024, height: 760 }); await openHome(page); await page.waitForTimeout(600);
    const split = await page.locator('[data-testid="follow-up-home-split"]').boundingBox();
    const side = await page.locator('[data-testid="follow-up-home-split-side"]').boundingBox();
    // 704 px can't hold both minimums (360 + 480): the shortfall is shared and the divider has no handle.
    check("a narrow window shares the shortfall and keeps the list's share", split.width - side.width >= Math.floor(split.width * 480 / 840) - 1, { pane: side.width, total: split.width });
    check("a divider with nowhere to go draws no handle", (await handle(page).count()) === 0, {});
  });
  await shoot("split-phone-dark", PHONE, "dark", async page => {
    await openHome(page); await page.setViewportSize(PHONE); await page.waitForTimeout(500);
    check("phones draw no handle", (await handle(page).count()) === 0, {});
  });
  await actPlanned(call, agent, "set_display", { values: { home_detail_fraction: 0.42 } });
  await fs.writeFile(join(out, "split.json"), JSON.stringify(checks, null, 2));
  log(`split: ${checks.filter(c => c.ok).length}/${checks.length} checks passed`);
}

/**
 * shortcut (every-shortcut-is-configurable-and-never-paseo-s): the search-from-anywhere key, end to end. Headless
 * Chromium on Linux is "not a Mac", so the default is Ctrl+Shift+K. From an agent chat with the cursor in the composer it
 * opens Home with the cursor in Home's search; on Home it only moves the cursor; with Paseo's sidebar collapsed (its own
 * Ctrl+B) it still works; None does nothing; Ctrl+Shift+K works by default and Ctrl+/ does nothing, also after a
 * reload. Renders: Settings → Chats & display's Keyboard row, Home's search chip and the ⌘K row, light and dark.
 * Writes shortcut.json; any failed check fails the run.
 */
/**
 * the-selected-workspace-opens-with-enter (AGENTS.md invariant 57): every way of selecting a workspace on Home, then
 * Enter (or O), lands in its chat; Enter on another control stays that control's; S toggles the keys sheet. Renders:
 * Home after a search pick (the selection and Open full's ↵ hint), and the keys sheet, light and dark. Writes
 * `home-keys.json`.
 */
async function homeKeysShots({ shoot, out }) {
  const checks = [];
  const check = (name, okay, detail = {}) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`home-keys: ${name}`); log(`home-keys check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  const TITLE = "Contact import";
  const onHome = page => page.url().includes("/surface/follow-up");
  const settle = async (page, ok) => { for (let i = 0; i < 20; i++) { if (await ok()) return true; await page.waitForTimeout(150); } return false; };
  const search = page => page.getByRole("textbox", { name: /^(Search, or ask the Overseer|Search workspaces, branches, PRs)$/ }).filter({ visible: true }).first();
  const paneShows = page => page.getByRole("button", { name: "Open full" }).filter({ visible: true }).count().then(n => n > 0);
  const searchPick = async page => {
    await openHome(page);
    await page.keyboard.press("/");
    await search(page).fill(TITLE);
    await page.getByText(TITLE).filter({ visible: true }).first().waitFor();
    await page.keyboard.press("Enter");
    return settle(page, () => paneShows(page));
  };
  const leftForChat = async (page, before) => settle(page, async () => !onHome(page) || page.url() !== before);
  await shoot("home-keys-check", DESKTOP, "dark", async page => {
    // The search path: / (or ⌘⇧K), type, Enter shows it, Enter again opens it.
    check("search: the first Enter shows the result in the pane", await searchPick(page));
    const at = page.url();
    const where = () => page.evaluate(() => { const a = document.activeElement; return a === document.body ? "body" : `${a?.tagName}:${a?.getAttribute("aria-label") ?? a?.id ?? ""}`; });
    check("search: the first Enter stays on Home", onHome(page), { url: at, focus: await where() });
    await page.keyboard.press("Enter");
    check("search: Enter again opens the workspace's chat", await leftForChat(page, at), { url: page.url() });
    // Esc out of the search (clear, then leave): Enter opens the selection.
    await searchPick(page);
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
    const esc = page.url();
    check("search: Esc twice leaves the selection on Home", onHome(page) && await paneShows(page), { url: esc, focus: await where(), query: await search(page).inputValue() });
    await page.keyboard.press("Enter");
    check("after Esc out of the search, Enter opens the selection", await leftForChat(page, esc), { url: page.url() });
    // A click on the row, then Enter; and O.
    for (const key of ["Enter", "o"]) {
      await openHome(page);
      await (await homeRow(page, TITLE)).click(); await page.waitForTimeout(300);
      const before = page.url();
      await page.keyboard.press(key);
      check(`a clicked row opens with ${key}`, await leftForChat(page, before), { url: page.url() });
    }
    // Coming back to Home with a selection and nothing focused (Paseo's sidebar, or Home's own title).
    await openHome(page);
    await (await homeRow(page, TITLE)).click(); await page.waitForTimeout(300);
    await page.evaluate(() => (document.activeElement)?.blur?.());
    const body = page.url();
    await page.keyboard.press("Enter");
    check("with nothing focused, Enter opens the selection", await leftForChat(page, body), { url: page.url() });
    // Enter on another control stays that control's: the sort button opens its menu, Home stays.
    await openHome(page);
    await (await homeRow(page, TITLE)).click(); await page.waitForTimeout(300);
    const sort = page.getByRole("button", { name: /^Display: / }).filter({ visible: true }).first();
    await sort.focus(); const stay = page.url();
    await page.keyboard.press("Enter"); await page.waitForTimeout(600);
    check("Enter on the Display button opens its menu and stays on Home", page.url() === stay && await page.getByRole("menu").filter({ visible: true }).count() > 0, { url: page.url() });
    await page.keyboard.press("Escape");
    // S toggles the keys sheet; S typed in the search types.
    await openHome(page); await page.waitForTimeout(300);
    await page.evaluate(() => (document.activeElement)?.blur?.());
    const sheet = () => page.getByRole("dialog", { name: "Home keys" }).filter({ visible: true }).count();
    await page.keyboard.press("s");
    check("S shows the keys", await settle(page, async () => await sheet() === 1));
    await page.keyboard.press("s");
    check("S again hides them", await settle(page, async () => await sheet() === 0));
    await page.keyboard.press("/"); await page.keyboard.type("s");
    check("S in the search types", await search(page).inputValue() === "s" && await sheet() === 0);
  });
  for (const theme of ["light", "dark"]) {
    await shoot(`home-keys-picked-${theme}`, DESKTOP, theme, async page => { await searchPick(page); page.keepFocus = true; });
    await shoot(`home-keys-sheet-${theme}`, DESKTOP, theme, async page => {
      await openHome(page); await (await homeRow(page, TITLE)).click(); await page.waitForTimeout(300);
      await page.evaluate(() => (document.activeElement)?.blur?.());
      await page.keyboard.press("s");
      await page.getByRole("dialog", { name: "Home keys" }).filter({ visible: true }).first().waitFor();
    });
  }
  // A run filtered to the renders (--shot '^home-keys-sheet') runs no checks: it leaves an earlier home-keys.json alone
  // rather than overwriting its record with an empty list.
  if (checks.length) await fs.writeFile(join(out, "home-keys.json"), JSON.stringify(checks, null, 2));
}

/**
 * New (`--only new`, docs/dispatch.md#the-dialog): every state of the dialog, desktop and phone, light and dark, from
 * the fake Linear list (newIssues); the four ways in (Home's + New, ⌘K, the sidebar row, the key in a browser tab and
 * in the desktop app); the Display setting; Home's row with Undo. Dispatches run on this harness daemon only, into
 * Git projects of its own. Writes new.json with every check.
 */
/**
 * Setup as a stranger meets it (`--only onboarding --variant <v>`, ONBOARDING_VARIANTS): every step at desktop and
 * 390x844, light and dark, the top of the step and, when it scrolls, its end. Checks on every frame: the step's
 * title and a live Continue or Finish (nothing dead-ends), no horizontal overflow, and no text that reads as a bug.
 * Writes onboarding-<variant>.json.
 */
async function shootOnboarding({ shoot, call }) {
  const checks = [];
  const check = (name, okay, detail = {}) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`onboarding: ${name}`); log(`onboarding check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  // What the host looks like to setup, in the run's log and JSON: the evidence for each variant's frames.
  let host = await call("follow.onboarding-checks", { fresh: true });
  // The Codex hooks variants: let Paseo finish loading its providers first, as the step does (it checks again every few
  // seconds while one is pending), so the frames show what the developer sees once it settles.
  for (const until = Date.now() + 60_000; variant.codexTrust && Date.now() < until && host.checks.some(r => r.state === "pending" && r.id.startsWith("provider-"));) {
    await new Promise(resolve => setTimeout(resolve, 3000));
    host = await call("follow.onboarding-checks", { fresh: true });
  }
  log("onboarding host:", host.checks.map(r => `${r.id}=${r.state}`).join(" "));
  checks.push({ name: "host", ok: true, rows: host.checks.map(r => ({ id: r.id, state: r.state, detail: r.detail })) });
  // setup-asks-only-what-must-be-chosen (invariant 243): the welcome page and the one step on every host.
  const steps = ONBOARDING_STEPS;
  log("onboarding steps:", steps.join(" "));
  checks.push({ name: "steps", ok: true, steps });
  const BROKEN = /undefined|NaN|\[object|null\b|Error:|TypeError|Something went wrong|Couldn't read Paseo/;
  for (const [i, step] of steps.entries()) {
    if (onboardingSteps && !onboardingSteps.includes(step)) continue;
    for (const [device, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) for (const theme of ["light", "dark"]) {
      const name = `onb-${variantName}-${i + 1}-${step}-${device}-${theme}`;
      let end = null;
      await shoot(name, vp, theme, async page => {
        await call("follow.set-onboarding", { action: "step", step });
        await openHome(page, { keepDialogs: true });
        if (vp.width < 768) await page.setViewportSize(vp);
        // Setup is one popup (setup-is-one-popup): the welcome page is step 1, the one step step 2.
        if (i === 0) await page.getByText("Welcome to Follow-up").first().waitFor();
        else await page.getByRole("progressbar", { name: `Step ${i + 1} of ${steps.length}` }).first().waitFor();
        // The step reads the host's checks once; wait for its answers, never the "Checking…" placeholder.
        if (step === "setup") await page.getByText("Checking…").first().waitFor({ state: "hidden", timeout: 30000 }).catch(() => {});
        await page.waitForTimeout(600);
        const last = i === steps.length - 1;
        const move = i === 0 ? "Set up Follow-up" : last ? "Finish" : /^Continue( anyway)?$/;
        const go = page.getByRole("button", { name: move }).filter({ visible: true });
        check(`${name}: ${i === 0 ? "Set up Follow-up" : last ? "Finish" : "Continue"} is there and live`, await go.count() === 1 && await go.isEnabled());
        const text = await page.evaluate(() => document.body.innerText);
        const bad = text.match(BROKEN);
        check(`${name}: nothing reads as a bug`, !bad, bad ? { found: bad[0], near: text.slice(Math.max(0, bad.index - 80), bad.index + 80) } : {});
        const wide = await page.evaluate(() => [document.scrollingElement.scrollWidth, document.scrollingElement.clientWidth]);
        check(`${name}: no horizontal overflow`, wide[0] <= wide[1], { wide });
        // Does the step scroll? Its title's nearest scrolling ancestor.
        end = await page.evaluate(() => {
          const h = [...document.querySelectorAll('[role="heading"]')].find(e => e.getBoundingClientRect().height > 0 && getComputedStyle(e).fontSize === "20px");
          let el = h?.parentElement;
          while (el && !(el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
          return el ? el.scrollHeight - el.clientHeight : 0;
        });
      });
      if (end > 40) await shoot(`${name}-end`, vp, theme, async page => {
        await call("follow.set-onboarding", { action: "step", step });
        await openHome(page, { keepDialogs: true });
        if (vp.width < 768) await page.setViewportSize(vp);
        if (i === 0) await page.getByText("Welcome to Follow-up").first().waitFor();
        else await page.getByRole("progressbar", { name: `Step ${i + 1} of ${steps.length}` }).first().waitFor();
        if (step === "setup") await page.getByText("Checking…").first().waitFor({ state: "hidden", timeout: 30000 }).catch(() => {});
        await page.waitForTimeout(600);
        await page.evaluate(() => {
          const h = [...document.querySelectorAll('[role="heading"]')].find(e => e.getBoundingClientRect().height > 0 && getComputedStyle(e).fontSize === "20px");
          let el = h?.parentElement;
          while (el && !(el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
          // scrollTop: React Native Web's own scrollTo({ x, y }) reads scrollTo(0, y) as the top (see scrollStepToEnd).
          if (el) el.scrollTop = el.scrollHeight;
        });
        await page.waitForTimeout(300);
        await scrollStepToEnd(page);
      });
    }
  }
  // Finish from the last step: Home, with nothing that reads broken.
  await shoot(`onb-${variantName}-9-home-desktop-light`, DESKTOP, "light", async page => {
    await call("follow.set-onboarding", { action: "finish" });
    await openHome(page);
    await page.waitForTimeout(800);
    const text = await page.evaluate(() => document.body.innerText);
    const bad = text.match(BROKEN);
    check(`home after setup: nothing reads as a bug`, !bad, bad ? { found: bad[0] } : {});
  });
  await fs.writeFile(join(out, `onboarding-${variantName}.json`), JSON.stringify(checks, null, 2));
}

async function newShots({ shoot, call, out, home, billing }) {
  const checks = [];
  const check = (name, okay, detail = {}) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`new: ${name}`); log(`new check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  const linear = mode => fs.writeFile(join(home, "linear-fixture.json.mode"), mode);
  // New's default agent copies the Overseer's (Settings → Agents → New work, "Same as the Overseer"): the fixture provider here.
  await call("follow.set-agent-setting", { role: "overseer", entry: { provider: "followup-fixture", model: "fixture" } });
  const settings = await call("follow.dispatch-settings", {});
  const project = name => settings.projects.find(p => p.name === name || p.name.endsWith(`/${name}`));
  if (project("web")) await call("follow.set-dispatch-settings", { rules: { WEB: project("web").id } });
  // An action whose agent can't start: the agent-failure state (the workspace is archived again).
  await call("follow.set-dispatch-actions", { change: { op: "upsert", action: { id: "elsewhere", name: "Try elsewhere", icon: "play", description: "On a provider this host lacks",
    instructions: "Work on {title}.", agent: { provider: "no-such-provider" }, workspace: "worktree", branch: "title", follow: { goalFromSource: false, specFromArtifact: false, askWhenPlanReady: false }, appliesTo: ["issue"], hidden: false } } });

  const FIELD = "Task";
  const dialog = page => page.locator('[role="dialog"][aria-label="Dispatch"]').filter({ visible: true }).first();
  const row = (page, name) => dialog(page).getByRole("button", { name }).filter({ visible: true }).first();
  // A preview is up: its instructions toggle, or (project still to pick) the line standing in for the fields.
  const preview = page => dialog(page).getByText(/^((Show|Hide) instructions|From, branch and agent fill in once you pick a project\.)$/).filter({ visible: true }).first().waitFor();
  const narrow = async (page, vp) => { if (vp.width < 768) { await page.setViewportSize(vp); await page.waitForTimeout(300); } };
  const openFromHome = async (page, vp, { list = true } = {}) => {
    await openHome(page); await narrow(page, vp);
    await page.getByRole("button", { name: /^Dispatch( \(.+\))?$/ }).filter({ visible: true }).last().click();
    await dialog(page).waitFor();
    if (list) await row(page, /^WEB-31 Invoice/).waitFor();
  };
  const type = async (page, text) => { const f = dialog(page).getByRole("textbox", { name: FIELD }).first(); await f.fill(text); await page.waitForTimeout(250); };
  /** Phones: a row opens the preview screen; desktop: it selects in place. */
  const pick = async (page, name) => { await row(page, name).click(); await preview(page); };
  const primary = (page, name) => dialog(page).getByRole("button", { name }).filter({ visible: true }).first();
  // The harness's Paseo makes a worktree in 30 s or more (0.15: slower each time), so a dispatch gets three minutes.
  const DISPATCH_WAIT = 180_000;
  // A dispatch runs on the real clock (`dispatches-run-on-the-real-clock`). Under the crawling clock (1 ms a real second)
  // Paseo 0.15.4's worktree took 3-6 real minutes and the agent after it started only when the next phase moved the
  // clock (2026-12-01: every created/fail-worktree/fail-agent shot timed out at DISPATCH_WAIT). From the click until
  // the record settles the clock runs at rate 1 from where it is; then it crawls again from where it got to.
  const fakeNow = async () => { const c = JSON.parse(await fs.readFile(clockFile, "utf8")); return Math.round(c.fake + (Date.now() - c.real) * c.rate); };
  const realSpeed = async run => { await setDaemonClock(await fakeNow(), 1); try { return await run(); } finally { await setDaemonClock(await fakeNow()); } };
  // The record's own heading, by its whole text: "Starting <title>", then "Started <title>". A /^Started / pattern
  // also matches the "Started from here" list and its parent (whose text runs on past the header), so it passed
  // while the dispatch was still starting (2026-12-01).
  const recordLine = (page, verb, title) => dialog(page).getByText(`${verb} ${title}`, { exact: true }).first();
  const startWords = async (page, vp, words, action = /^Create PR/) => {
    // A worktree-failure shot saves a base that doesn't exist; a shot that died before clearing it must not fail the rest.
    if (project("app")) await call("follow.set-dispatch-settings", { bases: { [project("app").id]: null } });
    await openFromHome(page, vp); await type(page, words);
    if (vp.width < 768) await row(page, /^Start from your words/).click();
    await preview(page);
    // Words with no last project ask which project (two projects here): pick app, as a developer would.
    // (Once app has been used, words guess it and there's nothing to pick.)
    const app = dialog(page).getByRole("button", { name: "Start in app" });
    if (await app.count()) await app.first().click();
    await primary(page, action).waitFor();
    return action;
  };

  // Linear down and Linear missing first: a failed list is never cached, an answered one is (for the worker's minute).
  for (const theme of ["light", "dark"]) for (const [device, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    await linear("error");
    await shoot(`new-fail-linear-${device}-${theme}`, vp, theme, async page => { await openFromHome(page, vp, { list: false }); await dialog(page).getByText("Couldn't read Linear").waitFor(); });
    await linear("missing");
    await shoot(`new-no-linear-${device}-${theme}`, vp, theme, async page => { await openFromHome(page, vp, { list: false }); await dialog(page).getByText(/once Linear is connected/).waitFor(); });
  }
  await linear("ok");

  let n = 0;
  for (const theme of ["light", "dark"]) for (const [device, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    const name = state => `new-${state}-${device}-${theme}`;
    const phone = vp.width < 768;
    await shoot(name("issues"), vp, theme, async page => {
      await openFromHome(page, vp);
      if (!phone) { await preview(page); check(`${device} ${theme}: the first issue that can start is preselected (not one with a live workspace)`, await dialog(page).getByText("Invoice PDF rounds VAT wrong for CHF totals").count() >= 2); }
      check(`${device} ${theme}: an unruled team's row asks which project`, await dialog(page).getByText("→ which project?").count() > 0);
    });
    await shoot(name("search"), vp, theme, async page => { await openFromHome(page, vp); await type(page, "webhook"); await row(page, /^Search all of Linear/).waitFor(); });
    await shoot(name("url"), vp, theme, async page => { await openFromHome(page, vp); await type(page, "https://linear.app/example/issue/WEB-31/invoice-pdf-rounds-vat");
      check(`${device} ${theme}: a pasted key in the list selects that row`, await dialog(page).getByText("From your link").count() > 0);
      if (phone) await pick(page, /^WEB-31 /); else await preview(page); });
    await shoot(name("text"), vp, theme, async page => { await startWords(page, vp, "Add a CSV export to the audit log page. The finance team asked for it."); });
    // A real task's worth of words: the field grows with them (to about seven lines), the preview stays put while
    // typing (preview-stays-while-typing) and its first message says the words once (a-prompt-says-each-thing-once).
    await shoot(name("long"), vp, theme, async page => {
      await startWords(page, vp, "Add a CSV export to the audit log page. The finance team asked for it for the quarterly review, so include the actor, the action, the target and the time in the workspace's zone. Keep the existing filters: whatever the page shows is what the file holds. Large exports should stream rather than build in memory, and the button should say how many rows it will write.");
      if (!phone) {
        const field = dialog(page).getByRole("textbox", { name: FIELD }).first();
        const box = await field.boundingBox();
        // Wide, with every line in view (no scroll inside the field). At the dialog's ~1000 px these words fit the
        // 96 px start, so growth is checked with twice the words, then the shot's words go back.
        const hidden = await field.evaluate(el => el.scrollHeight - el.clientHeight);
        check(`${theme} ${device}: the task field is wide and shows every line`, !!box && box.width >= 600 && hidden <= 1, { box, hidden });
        const words = await field.inputValue();
        await field.fill(`${words} ${words}`); await page.waitForTimeout(400);
        const grown = await field.boundingBox(); const grownHidden = await field.evaluate(el => el.scrollHeight - el.clientHeight);
        check(`${theme} ${device}: the task field grows with the words`, !!grown && !!box && grown.height > box.height && grown.height > 96 && grownHidden <= 1, { grown, grownHidden });
        await field.fill(words); await page.waitForTimeout(400);
        await dialog(page).getByText("Show instructions", { exact: true }).filter({ visible: true }).first().click();
        const message = (await dialog(page).getByText(/^Work on the task below\./).allInnerTexts())[0] ?? "";
        check(`${theme} ${device}: the first message says the words once`, message.split("Add a CSV export to the audit log page").length === 2, { message });
      }
    });
    await shoot(name("github"), vp, theme, async page => { await openFromHome(page, vp); await type(page, "https://github.com/example/app/issues/77"); if (phone) await pick(page, /^Pasted/); else await preview(page); });
    await shoot(name("existing"), vp, theme, async page => { await openFromHome(page, vp); await row(page, /^\d+ issues? already ha(s|ve) a workspace/).click(); await pick(page, /^APP-142 /);
      check(`${device} ${theme}: a source with a workspace offers Open it`, await primary(page, /^Open it/).count() > 0); });
    await shoot(name("ambiguous"), vp, theme, async page => { await openFromHome(page, vp); await pick(page, /^OPS-12 /); await dialog(page).getByText("Which project for OPS?").first().waitFor();
      // Say it once (client/new.tsx `asking`): the question card asks, and the bar's actions are off with no second line.
      const actions = await dialog(page).getByRole("button", { name: /^(Create PR|Plan as artifact)/ }).filter({ visible: true }).evaluateAll(els => els.map(el => el.getAttribute("aria-disabled")));
      check(`${device} ${theme}: ambiguous blocks every action`, actions.length > 0 && actions.every(d => d === "true"), { actions }); });
    await shoot(name("instructions"), vp, theme, async page => { await openFromHome(page, vp); if (phone) await pick(page, /^WEB-31 /); else await preview(page);
      if (phone) { const show = dialog(page).getByText("Show instructions", { exact: true }).filter({ visible: true }).first(); await show.evaluate(el => el.scrollIntoView({ block: "center" })); await show.click(); } else await page.keyboard.press("Control+i");
      await dialog(page).getByText("Follow-up then adds its usual workspace instructions.").waitFor(); });
    // A dispatch: its steps, then created (Open workspace, Undo), from the developer's words (a new workspace each time).
    await shoot(name("created"), vp, theme, async page => {
      const title = `Add a CSV export to the audit log page (${++n})`;
      const action = await startWords(page, vp, `${title}.`);
      await realSpeed(async () => {
        await primary(page, action).click();
        await recordLine(page, "Starting", title).or(recordLine(page, "Started", title)).first().waitFor();
        await shoot.now(name("dispatching"), page, theme);
        await recordLine(page, "Started", title).waitFor({ timeout: DISPATCH_WAIT });
      });
      check(`${device} ${theme}: created offers Undo`, await primary(page, /^Undo/).count() > 0);
    });
    await shoot(name("fail-worktree"), vp, theme, async page => {
      const action = await startWords(page, vp, `Fix the export button's spacing (${++n}).`);
      { const b = dialog(page).getByRole("button", { name: /^Base branch main/ }).filter({ visible: true }).first(); await b.scrollIntoViewIfNeeded(); await b.click(); }
      const base = dialog(page).getByRole("textbox", { name: "Base branch" }); await base.fill("release/no-such-branch"); await base.press("Enter");
      await dialog(page).getByRole("button", { name: /^Base branch release\/no-such-branch/ }).waitFor();
      await realSpeed(async () => { await primary(page, action).click(); await dialog(page).getByText(/didn't start$/).waitFor({ timeout: DISPATCH_WAIT }); });
      check(`${device} ${theme}: a worktree failure says nothing was created`, await dialog(page).getByText("Nothing was created.").count() > 0);
      if (project("app")) await call("follow.set-dispatch-settings", { bases: { [project("app").id]: null } });
    });
    await shoot(name("fail-agent"), vp, theme, async page => {
      await startWords(page, vp, `Tidy the audit log filters (${++n}).`);
      await primary(page, /^More/).click();
      await realSpeed(async () => { await dialog(page).getByRole("button", { name: "Try elsewhere" }).click(); await dialog(page).getByText(/didn't start$/).waitFor({ timeout: DISPATCH_WAIT }); });
      check(`${device} ${theme}: an agent failure archives the workspace again`, await dialog(page).getByText(/archived again/).count() > 0);
    });
    // Home's row for the dispatches just made: Undo inside the window.
    await shoot(name("home-row"), vp, theme, async page => { await openHome(page); await narrow(page, vp); await page.getByRole("button", { name: /^Undo / }).filter({ visible: true }).first().waitFor(); });
  }
  // a-taken-issue-is-not-a-suggestion: APP-142 (linked by Billing retries) and APP-160 (named by Webhook signing's PR
  // title) fold into one last row; opened, each is muted and names its workspace, and ↵ opens it. All taken: one line.
  for (const [device, vp, theme] of [["desktop", DESKTOP, "light"], ["phone", PHONE, "dark"]]) {
    const phone = vp.width < 768;
    const fold = page => row(page, /^\d+ issues? already ha(s|ve) a workspace/);
    await shoot(`new-taken-folded-${device}-${theme}`, vp, theme, async page => {
      await openFromHome(page, vp); await fold(page).waitFor();
      check(`${device} ${theme}: a taken issue is not listed until the fold opens`, !(await dialog(page).getByRole("button", { name: /^APP-142 / }).filter({ visible: true }).count()) && !(await dialog(page).getByRole("button", { name: /^APP-160 / }).filter({ visible: true }).count()));
      if (!phone) { await preview(page); check(`${device} ${theme}: ↵ starts a free issue, never a taken one`, !(await primary(page, /^Open it/).count())); }
    });
    await shoot(`new-taken-open-${device}-${theme}`, vp, theme, async page => {
      await openFromHome(page, vp); await fold(page).click();
      await dialog(page).getByText("Webhook signing · running").first().waitFor();
      check(`${device} ${theme}: the PR-named issue names its workspace`, true);
      // Phones keep the list in view (picking opens the preview screen, which new-existing renders).
      if (!phone) { await pick(page, /^APP-160 /); check(`${device} ${theme}: a taken issue's ↵ is Open it`, await primary(page, /^Open it/).count() > 0); }
    });
  }
  await fs.writeFile(join(home, "linear-list.json"), JSON.stringify(newIssues().filter(i => ["APP-142", "APP-160"].includes(i.id))));
  await call("follow.dispatch-sources", { fresh: true });
  for (const [device, vp, theme] of [["desktop", DESKTOP, "light"], ["phone", PHONE, "dark"]]) await shoot(`new-taken-all-${device}-${theme}`, vp, theme, async page => {
    await openFromHome(page, vp, { list: false }); await dialog(page).getByText("Nothing new to start.").waitFor();
    if (vp.width >= 768) check(`${device} ${theme}: all taken, the fold is selected and says what ↵ does`, await dialog(page).getByText("shows them").count() > 0);
  });
  await fs.writeFile(join(home, "linear-list.json"), JSON.stringify(newIssues()));
  await call("follow.dispatch-sources", { fresh: true });

  // The ways in (desktop): Home's + New, ⌘K, the sidebar row, the key in a browser tab (Ctrl+Shift+O) and in the
  // desktop app (Ctrl+Shift+N; Chrome keeps Ctrl+Shift+N for incognito, so only the app gets it).
  for (const theme of ["light", "dark"]) {
    await shoot(`new-entry-home-${theme}`, DESKTOP, theme, async page => { await openHome(page); await page.getByRole("button", { name: /^Dispatch \(Ctrl\+Shift\+O\)$/ }).click(); await dialog(page).waitFor(); });
    await shoot(`new-entry-cmdk-${theme}`, DESKTOP, theme, async page => {
      await openHome(page); await page.keyboard.press("Control+k"); await page.keyboard.type("new");
      const item = page.getByText("Follow-up: Dispatch… (Ctrl+Shift+O)", { exact: true }).filter({ visible: true }).first();
      await item.waitFor(); await shoot.now(`new-cmdk-row-${theme}`, page, theme);
      await item.click(); await dialog(page).waitFor();
    });
    await shoot(`new-entry-sidebar-${theme}`, DESKTOP, theme, async page => {
      await openChat(page, billing.title, billing.prompt);
      const side = page.getByRole("button", { name: "Dispatch", exact: true }).filter({ visible: true }).first();
      await side.waitFor(); await side.click(); await dialog(page).waitFor();
      check(`${theme}: the sidebar row opens New`, true);
    });
    await shoot(`new-entry-key-${theme}`, DESKTOP, theme, async page => {
      await openChat(page, billing.title, billing.prompt);
      const composer = page.locator("textarea").filter({ visible: true }).last(); await composer.click(); await composer.fill("draft");
      await page.keyboard.press("Control+Shift+N"); await page.waitForTimeout(800);
      check(`${theme}: Ctrl+Shift+N does nothing in a browser tab`, await dialog(page).count() === 0);
      await page.keyboard.press("Control+Shift+O"); await dialog(page).waitFor();
      check(`${theme}: Ctrl+Shift+O opens New from a chat's composer in a browser tab`, true);
      await page.keyboard.press("Control+Shift+O"); await page.waitForTimeout(500);
      check(`${theme}: the key again closes New`, await dialog(page).count() === 0);
      await page.keyboard.press("Control+Shift+O"); await dialog(page).waitFor();
    });
    await shoot(`new-entry-key-app-${theme}`, DESKTOP, theme, async page => {
      await openChat(page, billing.title, billing.prompt);
      const composer = page.locator("textarea").filter({ visible: true }).last(); await composer.click();
      await page.keyboard.press("Control+Shift+N"); await dialog(page).waitFor();
      check(`${theme}: Ctrl+Shift+N opens New in the desktop app`, true);
    }, { init: () => { const ua = navigator.userAgent; Object.defineProperty(navigator, "userAgent", { get: () => `${ua} Electron/38.0.0` }); } });
    await shoot(`new-settings-${theme}`, DESKTOP, theme, async page => {
      await openSettingsAt(page, "display", DESKTOP);
      const r = page.getByText("Dispatch from anywhere", { exact: true }).filter({ visible: true }).first(); await r.waitFor(); await r.evaluate(el => el.scrollIntoView({ block: "center" }));
    });
    // Settings → New work, whole (a tall window, so every section is in one frame), and Agents → New work.
    for (const [device, vp] of [["desktop", { width: 1440, height: 1700 }], ["phone", { width: 390, height: 2300 }]]) {
      await shoot(`new-work-settings-${device}-${theme}`, vp, theme, async page => {
        if (project("app")) await call("follow.set-dispatch-settings", { bases: { [project("app").id]: "develop" } });
        // Frames open at desktop size: size the window first (tall, so every section is in one frame).
        await page.setViewportSize(vp);
        await openSettingsAt(page, "new", vp);
        await page.getByText("Where work goes", { exact: true }).filter({ visible: true }).first().waitFor();
        await page.getByText("Create PR", { exact: true }).filter({ visible: true }).first().waitFor();
        check(`${theme} ${device}: Settings → New work lists the actions with their keys`, await page.getByText("⌥↵", { exact: true }).filter({ visible: true }).count() > 0);
        check(`${theme} ${device}: an added action says so`, await page.getByText("Try elsewhere", { exact: true }).filter({ visible: true }).count() > 0 && await page.getByText("Added", { exact: true }).filter({ visible: true }).count() > 0);
        // A name is never cut: Add a rule's "Pick a project" shows whole (it once rendered "Pi…" squeezed beside the key).
        const pick = page.getByText("Pick a project", { exact: true }).filter({ visible: true }).first();
        check(`${theme} ${device}: Add a rule's project select shows "Pick a project" whole`, await pick.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().width >= 60).catch(() => false));
        check(`${theme} ${device}: WEB's rule is listed`, await page.getByText("WEB issues", { exact: true }).filter({ visible: true }).count() > 0);
        check(`${theme} ${device}: the saved base shows`, await page.getByRole("textbox", { name: /^Base for .*app$/ }).filter({ visible: true }).first().inputValue().catch(() => "") === "develop");
        await page.evaluate(() => window.scrollTo(0, 0));
      });
      // The states a resting frame doesn't show: an edited built-in (Reset to built-in), Delete asked in place, a rule
      // being added (both fields), a base edited but not saved (Save).
      await shoot(`new-work-states-${device}-${theme}`, vp, theme, async page => {
        const pr = (await call("follow.dispatch-actions", {})).actions.find(a => a.id === "pr");
        const { builtin: _b, by: _by, ...edit } = pr;
        await call("follow.set-dispatch-actions", { change: { op: "upsert", action: { ...edit, instructions: pr.instructions + "\nRun the linter before the PR." } } });
        await page.setViewportSize(vp);
        await openSettingsAt(page, "new", vp);
        await page.getByText("Reset to built-in", { exact: true }).filter({ visible: true }).first().waitFor();
        check(`${theme} ${device}: an edited built-in says Edited and offers Reset`, await page.getByText("Edited", { exact: true }).filter({ visible: true }).count() > 0);
        await page.getByRole("button", { name: "Delete", exact: true }).filter({ visible: true }).first().click();
        check(`${theme} ${device}: Delete asks in place`, await page.getByRole("button", { name: "Keep it", exact: true }).filter({ visible: true }).count() > 0);
        await page.getByRole("textbox", { name: "Team key" }).filter({ visible: true }).first().fill("ops");
        const base = page.getByRole("textbox", { name: /^Base for .*app$/ }).filter({ visible: true }).first();
        await base.fill("release");
        check(`${theme} ${device}: an edited base offers Save`, await page.getByRole("button", { name: /^Save/ }).filter({ visible: true }).count() > 0);
        await page.evaluate(() => window.scrollTo(0, 0));
      });
      await call("follow.set-dispatch-actions", { change: { op: "reset", id: "pr" } });
      await shoot(`new-work-agent-${device}-${theme}`, device === "phone" ? PHONE : DESKTOP, theme, async page => {
        await page.setViewportSize(device === "phone" ? PHONE : DESKTOP);
        await openSettingsAt(page, "agents", device === "phone" ? PHONE : DESKTOP);
        // The row's title, not the tab of the same name.
        const r = page.getByText("Starts the work you begin from Dispatch", { exact: false }).filter({ visible: true }).first(); await r.waitFor(); await r.evaluate(el => el.scrollIntoView({ block: "center" }));
        check(`${theme} ${device}: Agents → New work copies the Overseer by default`, await page.getByText("Same as the Overseer").filter({ visible: true }).count() > 0);
      });
    }
    if (project("app")) await call("follow.set-dispatch-settings", { bases: { [project("app").id]: null } });
  }

  // The sidebar row is optional (new-row-is-optional, docs/dispatch.md#the-sidebar-row-is-optional): its switch and
  // the Paseo tip in Settings → Dispatch, the sidebar with the row off (Home's + Dispatch still opens
  // it), and on again. `--shot '^new-row'` runs only these.
  const rowSwitch = page => page.getByRole("switch", { name: "Dispatch in the sidebar" }).filter({ visible: true }).first();
  const sideRow = page => page.getByRole("button", { name: "Dispatch", exact: true }).filter({ visible: true });
  const tip = page => page.getByText(/Paseo's own New workspace row starts an empty workspace/).filter({ visible: true });
  for (const theme of ["light", "dark"]) {
    for (const [device, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      await shoot(`new-row-settings-${device}-${theme}`, vp, theme, async page => {
        await page.setViewportSize(vp); await openSettingsAt(page, "new", vp);
        await rowSwitch(page).waitFor();
        check(`${theme} ${device}: Settings → Dispatch shows the row's switch, on`, await rowSwitch(page).getAttribute("aria-checked") === "true");
        check(`${theme} ${device}: the tip names where to hide Paseo's New workspace`, await tip(page).count() > 0 && await page.getByText(/Paseo Settings → Sidebar → Header/).filter({ visible: true }).count() > 0);
        // The section is the tab's last; show it with the Bases above it.
        await rowSwitch(page).scrollIntoViewIfNeeded();
      });
    }
    await shoot(`new-row-off-${theme}`, DESKTOP, theme, async page => {
      await openSettingsAt(page, "new", DESKTOP);
      await rowSwitch(page).click();
      await page.waitForFunction(() => !document.querySelector('[role="switch"][aria-label="Dispatch in the sidebar"][aria-checked="true"]'));
      check(`${theme}: off, the tip goes too`, await tip(page).count() === 0);
      await openHome(page); await openChat(page, billing.title, billing.prompt); await page.waitForTimeout(800);
      check(`${theme}: off, the sidebar has no Dispatch row`, await sideRow(page).count() === 0);
      await openHome(page); await page.getByRole("button", { name: /^Dispatch \(Ctrl\+Shift\+O\)$/ }).click(); await dialog(page).waitFor();
      check(`${theme}: off, Home's + Dispatch still opens Dispatch`, true);
      await page.keyboard.press("Escape");
    });
    await shoot(`new-row-on-${theme}`, DESKTOP, theme, async page => {
      await openSettingsAt(page, "new", DESKTOP);
      await rowSwitch(page).click();
      await page.waitForFunction(() => !!document.querySelector('[role="switch"][aria-label="Dispatch in the sidebar"][aria-checked="true"]'));
      await openHome(page); await openChat(page, billing.title, billing.prompt); await sideRow(page).first().waitFor();
      check(`${theme}: on again, one Dispatch row`, await sideRow(page).count() === 1);
    });
  }
  await fs.writeFile(join(out, "new.json"), JSON.stringify({ checks }, null, 2));
}

async function shortcutShots({ shoot, seeded, call, out, billing }) {
  const checks = [];
  const check = (name, okay, detail = {}) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`shortcut: ${name}`); log(`shortcut check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  const agent = seeded.workspaces.find(w => w.key === "audit").agentId;
  const setKey = value => actPlanned(call, agent, "set_display", { values: { search_shortcut: value } });
  const SEARCH = /^(Search, or ask the Overseer|Search workspaces, branches, PRs)$/;
  const onHome = page => page.url().includes("/surface/follow-up");
  const searchFocused = page => page.evaluate(() => { const a = document.activeElement; return !!a && /^(Search, or ask the Overseer|Search workspaces, branches, PRs)$/.test(a.getAttribute("aria-label") ?? a.getAttribute("placeholder") ?? ""); });
  const settle = async (page, ok) => { for (let i = 0; i < 20; i++) { if (await ok()) return true; await page.waitForTimeout(150); } return false; };
  const inComposer = async page => {
    await openChat(page, billing.title, billing.prompt);
    const composer = page.locator("textarea").filter({ visible: true }).last();
    await composer.click(); await composer.fill("draft");
    return composer;
  };
  await setKey("mod-shift-k");
  await shoot("shortcut-check", DESKTOP, "dark", async page => {
    await page.goto(ORIGIN); await page.getByText("Follow-up", { exact: true }).first().waitFor();
    await inComposer(page);
    const chatBefore = page.url();
    await page.keyboard.press("Control+/"); await page.waitForTimeout(800);
    check("Ctrl+/ does not open Home with the default key", page.url() === chatBefore && !await searchFocused(page));
    await page.keyboard.press("Control+Shift+K");
    check("Ctrl+Shift+K from the composer opens Home with the cursor in its search", await settle(page, async () => onHome(page) && await searchFocused(page)), { url: page.url() });
    // Already on Home, with the cursor elsewhere: only the cursor moves.
    await page.getByText("Morning brief", { exact: true }).first().click(); await page.waitForTimeout(300);
    const before = page.url();
    await page.keyboard.press("Control+Shift+K");
    check("on Home it only moves the cursor", await settle(page, () => searchFocused(page)) && page.url() === before, { before, after: page.url() });
    // Paseo's sidebar collapsed (its own Ctrl+B): the key needs no sidebar row.
    await inComposer(page);
    await page.keyboard.press("Control+b"); await page.waitForTimeout(400);
    const sidebarRow = await page.getByText("Follow-up", { exact: true }).filter({ visible: true }).count();
    await page.locator("textarea").filter({ visible: true }).last().click();
    await page.keyboard.press("Control+Shift+K");
    check("works with Paseo's sidebar collapsed", await settle(page, async () => onHome(page) && await searchFocused(page)), { sidebarRowsVisible: sidebarRow });
    await page.keyboard.press("Control+b"); await page.waitForTimeout(300);
    // None: nothing happens, and the composer keeps its draft.
    await setKey("none"); await page.reload();
    await inComposer(page);
    const chat = page.url();
    await page.keyboard.press("Control+Shift+K"); await page.waitForTimeout(800);
    check("None does nothing", page.url() === chat && !await searchFocused(page), { url: page.url() });
    // Ctrl+Shift+K: works, and Ctrl+/ no longer does; both after a reload too.
    await setKey("mod-shift-k"); await page.reload();
    for (const pass of ["after choosing it", "after a reload"]) {
      if (pass === "after a reload") await page.reload();
      await inComposer(page);
      const at = page.url();
      await page.keyboard.press("Control+/"); await page.waitForTimeout(800);
      check(`Ctrl+/ does nothing once Ctrl+Shift+K is chosen (${pass})`, page.url() === at, { url: page.url() });
      await page.keyboard.press("Control+Shift+K");
      check(`Ctrl+Shift+K opens Home's search (${pass})`, await settle(page, async () => onHome(page) && await searchFocused(page)), { url: page.url() });
    }
    await setKey("mod-shift-k");
  });
  // Renders: the settings row, Home's search chip, the ⌘K row; light and dark.
  for (const mac of [false, true]) for (const theme of ["light", "dark"]) {
    const suffix = `${mac ? "mac-" : ""}${theme}`;
    const label = mac ? "⌘⇧K" : "Ctrl+Shift+K";
    const options = mac ? { init: () => Object.defineProperty(navigator, "platform", { get: () => "MacIntel" }) } : {};
    await shoot(`shortcut-settings-${suffix}`, DESKTOP, theme, async page => {
      await openSettingsAt(page, "display", DESKTOP);
      const row = page.getByText("Search from anywhere", { exact: true }).filter({ visible: true }).first();
      await row.waitFor(); await row.evaluate(el => el.scrollIntoView({ block: "center" }));
      return { x: 400, y: 0, width: DESKTOP.width - 400, height: DESKTOP.height };
    }, options);
    await shoot(`shortcut-home-${suffix}`, DESKTOP, theme, async page => { await openHome(page); await page.getByRole("textbox", { name: SEARCH }).first().waitFor();
      const chip = page.getByText(label, { exact: true }).filter({ visible: true }).first();
      await chip.waitFor();
      const title = `${label} from anywhere · / on Home`;
      check(`${suffix}: Home hover title names both keys`, await page.getByTitle(title, { exact: true }).count() > 0);
      await page.getByTitle(title, { exact: true }).first().hover(); page.keepPointer = true;
      return { x: 320, y: 0, width: 840, height: 220 }; }, options);
    await shoot(`shortcut-cmdk-${suffix}`, DESKTOP, theme, async page => {
      await openHome(page); await page.keyboard.press(mac ? "Meta+k" : "Control+k");
      await page.keyboard.type("Follow-up: Search"); await page.getByText(`Follow-up: Search (${label})`, { exact: true }).first().waitFor();
    }, options);
  }
  await fs.writeFile(join(out, "shortcut.json"), JSON.stringify(checks, null, 2));
  log(`shortcut: ${checks.filter(c => c.ok).length}/${checks.length} checks passed`);
}

/**
 * search-focus (every-search-request-lands-in-the-visible-search): every way to ask for Home's search (the
 * search-from-anywhere key, ⌘K "Follow-up: Search", `/`) ends with the caret in the search field the developer can
 * see, whatever was mounted, loading or focused before: Home closed, Home in the back history, Home open with focus on
 * a row, a pane button or the Overseer's reply box, Home still loading, Home also the sidebar view, Catch up, PR stats,
 * the queue, the log or Settings open, a second press, on a desktop window and at 390×844. Writes search-focus.json;
 * any failed check fails the run.
 */
async function searchFocusChecks({ shoot, out, billing }) {
  const checks = [];
  const check = (name, okay, detail = {}) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`search-focus: ${name}`); log(`search-focus check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  // The search key as the platform sends it (Ctrl, or ⌘ in the Mac shots of section 12).
  let KEY = "Control+Shift+K";
  // The caret is in a Home search field that is on screen (hit-tested), not one kept mounted behind another screen.
  const state = page => page.evaluate(() => {
    const re = /^(Search, or ask the Overseer|Search or ask the Overseer|Search workspaces, branches, PRs)$/;
    const fields = [...document.querySelectorAll("input,textarea")].filter(e => re.test(e.getAttribute("aria-label") ?? e.getAttribute("placeholder") ?? ""));
    const shown = e => { const r = e.getBoundingClientRect(); if (!r.width || !r.height || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) return false; const hit = document.elementFromPoint(r.left + Math.min(8, r.width / 2), r.top + r.height / 2); return !!hit && (hit === e || e.contains(hit) || hit.contains(e) || e.parentElement?.contains(hit)); };
    const a = document.activeElement;
    return { fields: fields.length, shownFields: fields.filter(shown).length, focusedSearch: fields.includes(a), focusedShown: fields.includes(a) && shown(a), value: fields.includes(a) ? a.value : null, active: a ? `${a.tagName}[${(a.getAttribute("aria-label") ?? a.getAttribute("placeholder") ?? "").slice(0, 40)}]` : null, url: location.pathname + location.search };
  });
  const landed = async page => { for (let i = 0; i < 25; i++) { const s = await state(page); if (s.focusedShown) return s; await page.waitForTimeout(120); } return state(page); };
  let vp = DESKTOP;
  // Navigation happens at desktop width (a phone's sidebar is a drawer); each press happens at the device's size.
  const press = async (page, name, how = "key") => {
    if (vp !== DESKTOP) { await page.setViewportSize(vp); await page.waitForTimeout(400); }
    if (how === "key") await page.keyboard.press(KEY);
    else if (how === "slash") await page.keyboard.press("/");
    else { await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: Search"); await page.getByText(/^Follow-up: Search/).first().waitFor(); await page.keyboard.press("Enter"); }
    const s = await landed(page);
    check(name, s.focusedShown, s);
    if (vp !== DESKTOP) { await page.setViewportSize(DESKTOP); await page.waitForTimeout(300); }
    return s;
  };
  // A chat opened inside the app (Paseo's stack keeps what was before it mounted), the caret in its composer.
  const composer = async (page, keep = false) => { await openChat(page, billing.title, billing.prompt); if (vp !== DESKTOP && !keep) { await page.setViewportSize(vp); await page.waitForTimeout(300); } const c = page.locator("textarea").filter({ visible: true }).last(); await c.click(); await c.fill("draft"); if (vp !== DESKTOP && !keep) await page.setViewportSize(DESKTOP); };
  // Home opened inside the app: the sidebar's Follow-up row, never a page load.
  const appHome = async page => { await page.getByText("Follow-up", { exact: true }).filter({ visible: true }).first().click(); await page.getByRole("toolbar", { name: "Status", exact: true }).filter({ visible: true }).first().waitFor(); };
  for (const [device, size] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    await shoot(`search-focus-${device}`, size, "dark", async page => {
      vp = size;
      // 1. Home closed: a fresh app, the caret in a chat's composer.
      await page.goto(ORIGIN); await page.getByText("Follow-up", { exact: true }).first().waitFor();
      await composer(page);
      await press(page, `${device}: from a chat with Home never opened`);
      // The caret in Home's search after the key from a chat, at the device's size (focus kept for the frame).
      if (vp !== DESKTOP) { await page.setViewportSize(vp); await page.waitForTimeout(400); }
      await shoot.now(`search-focus-caret-${device}`, page, "dark");
      if (vp !== DESKTOP) { await page.setViewportSize(DESKTOP); await page.waitForTimeout(300); }
      // 2. A second press with the caret moved away.
      await page.evaluate(() => document.activeElement?.blur?.());
      await press(page, `${device}: a second press on Home`);
      // 3. Home in the back history: Home and a chat, both opened inside the app.
      await appHome(page); await composer(page);
      await press(page, `${device}: from a chat with Home in the history`);
      // 4. Home twice in the history.
      await appHome(page); await composer(page);
      await press(page, `${device}: from a chat after Home was opened twice`);
      // 5. Home open, a row selected.
      await appHome(page);
      const row = page.getByText(billing.title, { exact: true }).filter({ visible: true }).last();
      if (await row.count()) { await row.click().catch(() => undefined); await page.waitForTimeout(400); }
      await press(page, `${device}: on Home with a row selected`);
      // 6. A button focused.
      await page.getByRole("button", { name: /^(Sort|Open full|Sign off)/ }).filter({ visible: true }).first().focus().catch(() => undefined);
      await press(page, `${device}: on Home with a button focused`);
      // 7. Catch up, PR stats, the queue and the log: Home's route with another view, opened inside the app (⌘K).
      for (const [view, command] of [["catchup", true], ["log", null], ["stats", null], ["queue", null]]) {
        // The palette highlights matches in spans, so pick its first row with Enter.
        if (command) { await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: Catch up"); await page.waitForTimeout(600); await page.keyboard.press("Enter"); }
        else await page.goto(`${homeUrl(ORIGIN, SERVER_ID)}?param.view=${view}&param.n=${Date.now()}`);
        await page.waitForTimeout(1500);
        await press(page, `${device}: from ${view}`);
      }
      // 8. Settings.
      await openSettingsAt(page, "display", DESKTOP);
      await press(page, `${device}: from Follow-up settings`);
      // 9. Home still loading: the key the moment the app starts drawing Home.
      await page.goto(homeUrl(ORIGIN, SERVER_ID));
      await page.getByText("Follow-up", { exact: true }).first().waitFor({ state: "attached" });
      await press(page, `${device}: while Home is loading`);
      // 10. ⌘K "Follow-up: Search" from a chat with Home in the history, then `/` on Home.
      await composer(page);
      await press(page, `${device}: ⌘K Follow-up: Search from a chat`, "cmdk");
      await page.evaluate(() => document.activeElement?.blur?.());
      await press(page, `${device}: / on Home`, "slash");
      return null;
    });
  }
  // 11. Home is also the sidebar view (Paseo 0.16+): the key from a chat, with and without Home in the history.
  if (paseo016) await shoot("search-focus-sidebar", DESKTOP, "dark", async page => {
    vp = DESKTOP;
    await page.goto(`${ORIGIN}/settings/sidebar`);
    await page.getByText("Default view", { exact: true }).first().click();
    await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
    await page.goto(ORIGIN); await page.waitForTimeout(1500);
    await composer(page);
    await press(page, "sidebar view: from a chat");
    await composer(page);
    await press(page, "sidebar view: from a chat with Home in the history");
    return null;
  });
  // 12. The keys around the request (2026-11-26, 2.4.0-rc.0: "it goes to the follow up home but not focuses the search
  // box"), on a Mac (⌘, navigator.platform MacIntel) and elsewhere (Ctrl): the chord held past the key-repeat delay
  // (repeat keydowns, as a Mac sends while ⌘⇧K is held), a query typed the moment the key is pressed (it must end up in
  // the search), focus in a workspace's Follow-up panel, and Dispatch open on Home.
  for (const [os, mod] of [["mac", "Meta"], ["other", "Control"]]) await shoot(`search-focus-keys-${os}`, DESKTOP, "dark", async page => {
    vp = DESKTOP; KEY = `${mod}+Shift+K`;
    const hold = async () => {
      await page.keyboard.down(mod); await page.keyboard.down("Shift"); await page.keyboard.down("KeyK");
      for (let i = 0; i < 4; i++) { await page.waitForTimeout(35); await page.keyboard.down("KeyK"); }
      await page.keyboard.up("KeyK"); await page.keyboard.up("Shift"); await page.keyboard.up(mod);
    };
    const held = async name => { await hold(); const s = await landed(page); check(name, s.focusedShown, s); };
    await page.goto(ORIGIN); await page.getByText("Follow-up", { exact: true }).first().waitFor();
    await composer(page);
    await held(`${os}: the key held (auto-repeat) from a chat with Home never opened`);
    await shoot.now(`search-focus-caret-held-${os}`, page, "dark");
    await appHome(page); await composer(page);
    await held(`${os}: the key held from a chat with Home in the history`);
    // Type-ahead: the chord, then a query typed at once (before Home has drawn).
    for (const [where, before] of [["a chat with Home never opened", async () => { await page.goto(ORIGIN); await page.getByText("Follow-up", { exact: true }).first().waitFor(); await composer(page); }], ["a chat with Home in the history", async () => { await appHome(page); await composer(page); }]]) {
      await before();
      await page.keyboard.press(`${mod}+Shift+K`); await page.keyboard.type("acme");
      const s = await landed(page);
      check(`${os}: a query typed at once from ${where} lands in the search`, s.focusedShown && s.value === "acme", s);
      // The chat's draft kept its own words: nothing typed for the search went into it.
      await page.evaluate(() => document.activeElement?.blur?.());
    }
    // The developer's report (2026-11-26): a busy workspace's chat, its agent mid-turn, the caret in its composer.
    const busy = WORKSPACES.find(w => w.key === "audit");
    for (const [what, act] of [["held", hold], ["typed at once", async () => { await page.keyboard.press(`${mod}+Shift+K`); await page.keyboard.type("acme"); }]]) {
      await openChat(page, busy.title, busy.prompt);
      const c = page.locator("textarea").filter({ visible: true }).last(); await c.click(); await c.fill("draft");
      await act();
      const s = await landed(page);
      check(`${os}: the key ${what} from a running agent's chat composer`, s.focusedShown && (what === "held" || s.value === "acme"), s);
      if (what !== "held") await shoot.now(`search-focus-caret-typed-${os}`, page, "dark");
    }
    // A workspace's Follow-up panel, focus on a control inside it.
    await openChat(page, billing.title, billing.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await page.waitForTimeout(1200);
    await page.evaluate(() => { const b = [...document.querySelectorAll('[role="button"],button')].filter(e => e.getBoundingClientRect().left > innerWidth / 2 && e.getBoundingClientRect().width > 0).pop(); b?.focus(); });
    await press(page, `${os}: from a workspace's Follow-up panel, a control in it focused`);
    // Dispatch open on Home: the request waits under the dialog, and lands when it closes.
    await appHome(page);
    await page.keyboard.press(`${mod}+Shift+O`);
    const dispatch = page.locator('[role="dialog"][aria-label="Dispatch"]').filter({ visible: true }).first();
    if (await dispatch.waitFor({ timeout: 5000 }).then(() => true, () => false)) {
      await page.keyboard.press(`${mod}+Shift+K`);
      await page.waitForTimeout(600);
      const under = await state(page);
      check(`${os}: with Dispatch open the caret stays in Dispatch`, !under.focusedSearch, under);
      await page.keyboard.press("Escape");
      await dispatch.waitFor({ state: "hidden", timeout: 5000 }).catch(() => undefined);
      await press(page, `${os}: the key after Dispatch closed`);
    } else check(`${os}: Dispatch opened`, false);
    return null;
  }, os === "mac" ? { init: "Object.defineProperty(Navigator.prototype, 'platform', { get() { return 'MacIntel'; } });" } : undefined);
  await fs.writeFile(join(out, "search-focus.json"), JSON.stringify(checks, null, 2));
  log(`search-focus: ${checks.filter(c => c.ok).length}/${checks.length} checks passed`);
}

/**
 * icon (follow-up-has-one-mark): every brand surface that draws FOLLOW_UP_ICON, cropped close so the glyph reads at its
 * real size: the sidebar row at 1x and 2x, the header button (with the Needs-you dot on the end dot), the panel tab, the
 * command center row, and the phone's sidebar drawer; light and dark. Committed to `docs/evidence/follow-up-icon/`.
 */
async function iconShots({ shoot, billing }) {
  const around = async (loc, pad) => {
    const b = await loc.boundingBox();
    if (!b) throw new Error("icon: the surface isn't on screen");
    const [l, t, r, d] = Array.isArray(pad) ? pad : [pad, pad, pad, pad];
    return { x: Math.max(0, b.x - l), y: Math.max(0, b.y - t), width: b.width + l + r, height: b.height + t + d };
  };
  const sidebarRow = page => page.getByText("Follow-up", { exact: true }).filter({ visible: true }).first();
  const openPanel = async page => {
    await openChat(page, "Billing retries", billing.prompt);
    const header = page.getByRole("button", { name: "Follow-up", exact: true }).last();
    await header.waitFor();
    return header;
  };
  for (const theme of ["light", "dark"]) {
    for (const scale of [1, 2]) await shoot(`icon-sidebar-${theme}-${scale}x`, DESKTOP, theme, async page => {
      await openHome(page); const row = sidebarRow(page); await row.waitFor();
      return around(row, [44, 70, 200, 70]);
    }, { scale });
    await shoot(`icon-header-${theme}`, DESKTOP, theme, async page => {
      const header = await openPanel(page); await checkNeedDot(page);
      return around(header, [24, 12, 24, 12]);
    }, { scale: 2 });
    await shoot(`icon-panel-${theme}`, DESKTOP, theme, async page => {
      const header = await openPanel(page); await header.click();
      await page.getByRole("button", { name: /^Pull request 142: / }).first().waitFor();
      const tab = page.getByText("Follow-up", { exact: true }).filter({ visible: true }).last();
      return around(tab, [180, 14, 80, 14]);
    }, { scale: 2 });
    await shoot(`icon-cmdk-${theme}`, DESKTOP, theme, async page => {
      await openPanel(page); await page.keyboard.press("Control+k");
      await page.keyboard.type("follow-up");
      const item = page.getByText(/open for this workspace/).filter({ visible: true }).first();
      await item.waitFor();
      return around(item, [180, 60, 320, 120]);
    }, { scale: 2 });
    await shoot(`icon-phone-${theme}`, PHONE, theme, async page => {
      await openHome(page); await page.setViewportSize(PHONE);
      // On a phone Home is full screen: its back arrow (top left) leaves Home for a Paseo page whose menu button (same
      // spot) opens the sidebar drawer.
      const home = page.getByText("Morning brief", { exact: true }).filter({ visible: true }).first();
      await home.waitFor();
      await page.mouse.click(28, 36);
      await home.waitFor({ state: "hidden" }); // Paseo's start page or new-workspace page, both with the menu button
      await page.mouse.click(28, 36);
      const row = sidebarRow(page); await row.waitFor();
      return { x: 0, y: Math.max(0, (await row.boundingBox()).y - 160), width: PHONE.width, height: 360 };
    });
  }
}

async function prLinkShots({ shoot, billing }) {
  const rows = [
    // Billing's #143 sits on #142, whose checks fail, so it has no Merge row (one Merge per ready stack): Search filters' #151.
    { key: "merge", title: "Search filters", prompt: WORKSPACES.find(w => w.key === "search").prompt, link: "Open pull request #151" },
    { key: "reviewers", title: REVIEW_MODE_STATES[0].title, prompt: REVIEW_MODE_STATES[0].prompt, link: "Open pull request #246" },
  ];
  const stepClock = async ms => { const c = JSON.parse(await fs.readFile(clockFile, "utf8")); await setDaemonClock(Math.round(c.fake + (Date.now() - c.real) * c.rate) + ms); };
  const runningNotFinished = async label => {
    await stepClock(5_000);
    let row = null;
    await until(`${label}: Webhook signatures working, not finished`, async () => {
      row = (await call("follow.inbox-list", {})).rows.find(r => r.agentId === w.agentId);
      return row?.status === "running" && !row.needs?.reasons.some(r => r.reason === "finished");
    }, { tries: 120, every: 500 }).catch(error => { throw new Error(`${error.message}: ${JSON.stringify({ status: row?.status, turnStartedAt: row?.turnStartedAt, needs: row?.needs, brief: row?.brief && { kind: row.brief.kind, source: row.brief.source, state: row.brief.state } })}`); });
  };

  const TALL = { width: DESKTOP.width, height: 1300 };
  for (const r of rows) for (const theme of ["light", "dark"]) {
    // The row may sit below the fold on a phone: bring it on screen.
    const settle = async page => { const link = page.getByRole("link", { name: r.link }).filter({ visible: true }).first(); await link.waitFor(); await link.scrollIntoViewIfNeeded(); };
    await shoot(`pl-${r.key}-panel-${theme}`, TALL, theme, async page => {
      await page.setViewportSize(TALL); await openChat(page, r.title, r.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await settle(page);
    });
    await shoot(`pl-${r.key}-home-phone-${theme}`, PHONE, theme, async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, r.title)).click(); await settle(page); });
  }
}

/**
 * closed-settled (closed-prs-are-settled): an all-closed workspace and a merged + closed + open one, the panel at 1280
 * and Home's detail pane at 420, light and dark, each waiting for its header bar's words.
 */
async function closedSettledShots({ shoot }) {
  const WIDE = { width: 1280, height: 1000 }, NARROW_PHONE = { width: 420, height: 900 };
  const cases = [
    { ...CLOSED_SETTLED_STATES[0], key: "closed", header: "All 5 PRs closed" },
    { ...CLOSED_SETTLED_STATES[1], key: "mixed", header: "2 of 4 PRs merged, 1 closed" },
  ];
  const bar = (page, r) => page.getByRole("progressbar", { name: r.header }).filter({ visible: true }).first().waitFor({ timeout: 90_000 });
  // The Pull requests card, its settled-stacks fold opened: the stack rows' counts and the closed rows.
  const prCard = async page => {
    const fold = page.getByRole("button", { name: /settled stacks? · / }).filter({ visible: true }).first();
    await fold.waitFor({ timeout: 60_000 });
    if ((await fold.getAttribute("aria-expanded")) !== "true") await fold.click();
    const card = page.getByRole("button", { name: /^Pull requests(,|$)/ }).filter({ visible: true }).first();
    await card.evaluate(el => el.scrollIntoView({ block: "start" })); await page.waitForTimeout(400);
  };
  const panel = async (page, r) => { await page.setViewportSize(WIDE); await openChat(page, r.title, r.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await bar(page, r); await settle(page); };
  const phone = async (page, r) => { await openHome(page); await page.setViewportSize(NARROW_PHONE); await (await homeRow(page, r.title)).click(); await bar(page, r); await settle(page); };
  for (const theme of ["light", "dark"]) for (const r of cases) {
    await shoot(`cs-${r.key}-panel-1280-${theme}`, WIDE, theme, page => panel(page, r));
    await shoot(`cs-${r.key}-home-420-${theme}`, NARROW_PHONE, theme, page => phone(page, r));
    await shoot(`cs-${r.key}-prs-1280-${theme}`, WIDE, theme, async page => { await panel(page, r); await prCard(page); });
    await shoot(`cs-${r.key}-prs-420-${theme}`, NARROW_PHONE, theme, async page => { await phone(page, r); await prCard(page); });
  }
}

/**
 * merge-click (a-click-on-merge-merges): Search filters' "#151 is approved" row before the click, while it merges
 * (the fake gh takes 6 s) and after (the toast); Export filters' stack row, "Merge 3 PRs". The panel on desktop and
 * Home's detail pane on phone, light and dark. A merge leaves #151 open in the fake, and Follow-up offers it again 30 s
 * after the submit, so each theme waits that out before clicking again.
 */
async function mergeClickShots({ shoot, billing }) {
  const TALL = { width: DESKTOP.width, height: 1100 };
  const single = { title: "Search filters", prompt: WORKSPACES.find(w => w.key === "search").prompt, button: "Merge pull request #151", merged: /Merged #151/, gone: true };
  const stackRow = { title: MERGE_CLICK_STATES[0].title, prompt: MERGE_CLICK_STATES[0].prompt, button: "Merge 3 pull requests in order: #250, #251, then #252", merged: /Merged #250, #251, then #252/, header: "All 3 PRs merged" };
  const button = (page, name) => page.getByRole("button", { name, exact: true }).filter({ visible: true }).first();
  const panel = async (page, r) => { await page.setViewportSize(TALL); await openChat(page, r.title, r.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await button(page, r.button).waitFor({ timeout: 60_000 }); };
  const phone = async (page, r) => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, r.title)).click(); await button(page, r.button).waitFor({ timeout: 60_000 }); };
  // Before the click: both rows, both themes, desktop panel and phone.
  for (const theme of ["light", "dark"]) for (const [r, key] of [[single, "single"], [stackRow, "stack"]]) {
    await shoot(`mc-${key}-panel-${theme}`, TALL, theme, page => panel(page, r));
    await shoot(`mc-${key}-home-phone-${theme}`, PHONE, theme, page => phone(page, r));
  }
  // Held: Billing's #143 is approved but sits on #142, whose checks fail, so it has no Merge row; the Pull requests card
  // and Home's detail pane say what holds it, both numbers linked.
  const held = async page => { const line = page.getByText("#143 approved · waits on #142 (checks failed)").filter({ visible: true }).first(); await line.waitFor({ timeout: 60_000 }); await line.scrollIntoViewIfNeeded(); };
  await shoot("mc-held-panel-light", TALL, "light", async page => { await page.setViewportSize(TALL); await openChat(page, billing.title, billing.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await held(page); });
  await shoot("mc-held-home-phone-dark", PHONE, "dark", async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, billing.title)).click(); await held(page); });
  // The click: "Merging…" while the fake gh runs, then the toast with the row gone. A submitted merge hides its row
  // (Follow-up waits for GitHub), so each click uses its own PR: #151 on a phone in light, the stack on the panel in dark.
  const click = (r, theme, open, size) => async page => {
    await open(page, r); await button(page, r.button).click();
    await page.getByText(/Merging…/).filter({ visible: true }).first().waitFor();
    await shoot.now(`mc-merging-${size}-${theme}`, page, theme);
    await page.getByText(r.merged).filter({ visible: true }).first().waitFor({ timeout: 90_000 });
    // The toast shows once the header and rows read the merge (a-merge-outcome-reads-the-same-everywhere): catch the
    // toast beside them before it closes, then the settled frame.
    if (r.header) await page.getByRole("progressbar", { name: r.header }).filter({ visible: true }).first().waitFor({ timeout: 2_000 });
    // Home's Needs you drops the ask with the toast (the live store holds the merge's read): no "is approved" row left.
    if (r.gone) await page.getByText(/ is approved/).filter({ visible: true }).first().waitFor({ state: "hidden", timeout: 2_000 });
    await shoot.now(`mc-toast-${size}-${theme}`, page, theme);
  };
  await shoot("mc-done-home-phone-light", PHONE, "light", click(single, "light", phone, "home-phone"));
  await shoot("mc-done-panel-dark", TALL, "dark", click(stackRow, "dark", panel, "panel"));
  const receipts = { title: MERGE_CLICK_STATES[1].title, prompt: MERGE_CLICK_STATES[1].prompt, button: "Merge pull request #255", merged: /Merged #255/, header: "PR merged" };
  await shoot("mc-done-panel-light", TALL, "light", click(receipts, "light", panel, "panel"));
  const digest = { title: MERGE_CLICK_STATES[2].title, prompt: MERGE_CLICK_STATES[2].prompt, button: "Merge pull request #256", merged: /Merged #256/, gone: true };
  await shoot("mc-done-home-phone-dark", PHONE, "dark", click(digest, "dark", phone, "home-phone"));
}

/**
 * reviewers-click (a-click-on-add-reviewers-asks, a-clicked-row-holds-its-place): five "Add reviewers to #N: Ravi and
 * Mina" rows. Before; the first click mid-request ("Requesting…", "Sending…" on a phone; the fake gh answers in 3.5 s); all five clicked one
 * after another while the first ones are still out; then every row "Requested", still in its place. The panel on
 * desktop and Home's detail pane on a phone, light and dark, each on its own workspace (a request is one-shot).
 */
async function reviewersClickShots({ shoot }) {
  const TALL = { width: DESKTOP.width, height: 1100 };
  const label = n => `Ask Ravi and Mina to review pull request #${n}`;
  const button = (page, n) => page.getByRole("button", { name: label(n), exact: true }).filter({ visible: true }).first();
  const order = async page => page.evaluate(() => [...document.querySelectorAll('[aria-label*=" pull request #"][aria-label*="Ravi and Mina"]')].filter(e => e.offsetParent).map(e => Number(/#(\d+)$/.exec(e.getAttribute("aria-label"))[1])));
  const open = { panel: async (page, w) => { await page.setViewportSize(TALL); await openChat(page, w.title, w.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); },
    phone: async (page, w) => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, w.title)).click(); } };
  for (const w of REVIEWERS_CLICK_STATES) {
    const [, size, theme] = w.key.split("-");
    const numbers = w.prs.map(([n]) => n);
    await shoot(`rc-${size}-${theme}`, size === "panel" ? TALL : PHONE, theme, async page => {
      await open[size](page, w);
      await button(page, numbers[0]).waitFor({ timeout: 60_000 });
      await button(page, numbers[0]).scrollIntoViewIfNeeded();
      await shoot.now(`rc-before-${size}-${theme}`, page, theme);
      const before = await order(page);
      await button(page, numbers[0]).click();
      // A phone's button keeps one short word ("Asking…"); the panel says "Requesting…".
      await page.getByText(size === "phone" ? "Sending…" : "Requesting…").filter({ visible: true }).first().waitFor();
      await shoot.now(`rc-requesting-${size}-${theme}`, page, theme);
      // The other four, one after another, while the first is still out: each click lands on the row it aims at.
      for (const n of numbers.slice(1)) { await button(page, n).click(); await page.waitForTimeout(250); }
      await shoot.now(`rc-five-${size}-${theme}`, page, theme);
      for (const n of numbers) await page.getByRole("button", { name: `Requested Ravi and Mina on pull request #${n}`, exact: true }).filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(1500);
      const after = await order(page);
      if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error(`reviewers-click: rows moved: ${before} -> ${after}`);
    });
  }
}

/**
 * The harness's stand-in for Paseo's usePaseoDictation (a proposed plugin API; the harness's Paseo has none): wraps the
 * page's eval so Follow-up's client bundle gets `@getpaseo/plugin/client` plus a fake hook driven by
 * `window.__dictation` ({ status, unavailable, error, volume }; `emit(text)` delivers a transcript). Harness only:
 * nothing in the plugin reads a global, and without this the shots show what a Paseo without the hook shows.
 */
const FAKE_DICTATION = () => {
  const host = window.__dictation = { status: "idle", unavailable: null, error: null, volume: 0.6, texts: new Set(), bumps: new Set(), emit(text) { for (const f of host.texts) f(text); host.status = "idle"; host.bump(); }, bump() { for (const f of host.bumps) f(); } };
  const realEval = globalThis.eval;
  globalThis.eval = function (src) {
    const out = realEval(src);
    if (typeof out !== "function" || typeof src !== "string" || !src.includes("usePaseoDictation")) return out;
    return require => out(name => {
      const mod = require(name);
      if (name !== "@getpaseo/plugin/client") return mod;
      const React = require("react");
      const usePaseoDictation = ({ onText }) => {
        const [, set] = React.useState(0);
        React.useEffect(() => { const b = () => set(x => x + 1); host.bumps.add(b); host.texts.add(onText); return () => { host.bumps.delete(b); host.texts.delete(onText); }; }, [onText]);
        return { unavailable: host.unavailable, status: host.status, volume: host.volume, error: host.error,
          start: async () => { host.status = "listening"; host.bump(); }, stop: async () => { host.status = "transcribing"; host.bump(); }, cancel: async () => { host.status = "idle"; host.bump(); } };
      };
      return { ...mod, usePaseoDictation };
    });
  };
};

/**
 * dictation (docs/needs-you.md#catch-up, invariant dictated-text-lands-in-the-field): Catch up's mic on a Paseo with
 * dictation (FAKE_DICTATION): idle, listening, transcribing, the words landed in the field, and unavailable saying why;
 * phone and desktop, light and dark. Plus the keys sheet with V, and the same card on a Paseo without the hook.
 */
async function dictationShots({ shoot }) {
  const card = "fail with card_declined retry";
  const enter = async (page, size) => {
    await openHome(page); if (size === PHONE) await page.setViewportSize(PHONE);
    await page.getByRole("button", { name: /^Catch up on \d+ asks? that need you/ }).filter({ visible: true }).first().click();
    await page.getByRole("heading", { name: /^Catch up/ }).filter({ visible: true }).first().waitFor();
    for (let i = 0; !(await page.locator("[data-catch-up-card]").getByText(card).filter({ visible: true }).first().isVisible()); i++) {
      if (i > 30) throw new Error(`dictation: no card shows ${card}`);
      await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click();
      await page.waitForTimeout(250);
    }
    await page.locator("[data-catch-up-card]").getByRole("radio", { name: /^Something else/ }).filter({ visible: true }).first().click();
    await page.waitForTimeout(500);
  };
  const mic = page => page.locator("[data-catch-up-card] [data-dictate]").filter({ visible: true }).first();
  const field = page => page.getByLabel(/^Your answer.*required$/).filter({ visible: true }).first();
  const set = (page, state) => page.evaluate(s => { Object.assign(window.__dictation, s); window.__dictation.bump(); }, state);
  const states = {
    idle: async page => { await mic(page).waitFor(); },
    listening: async page => { await mic(page).getByRole("button").first().click(); await page.getByText(/^Listening ·/).filter({ visible: true }).first().waitFor(); },
    transcribing: async page => { await mic(page).getByRole("button").first().click(); await mic(page).getByRole("button").first().click(); await page.getByText("Writing it down…").filter({ visible: true }).first().waitFor(); },
    landed: async page => {
      await field(page).fill("Retry soft declines once after a day.");
      await field(page).evaluate(el => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); });
      await mic(page).getByRole("button").first().click(); await mic(page).getByRole("button").first().click();
      await page.evaluate(() => window.__dictation.emit("Hard declines go straight to dunning, and email the customer."));
      await page.waitForTimeout(400);
    },
    unavailable: async page => { await set(page, { unavailable: { reason: "not_ready", message: null } }); await mic(page).getByRole("button").first().click(); await page.getByText(/^Can't dictate/).filter({ visible: true }).first().waitFor(); },
    failed: async page => { await set(page, { error: "Microphone permission was denied." }); await page.getByText(/^Couldn't dictate/).filter({ visible: true }).first().waitFor(); },
  };
  for (const [key, drive] of Object.entries(states)) for (const [size, tag] of [[PHONE, "phone"], [DESKTOP, "desktop"]]) for (const theme of ["light", "dark"]) {
    await shoot(`cu-dict-${key}-${tag}-${theme}`, size, theme, async page => { await enter(page, size); await drive(page); }, { init: FAKE_DICTATION });
  }
  for (const theme of ["light", "dark"]) {
    await shoot(`cu-dict-keys-sheet-desktop-${theme}`, DESKTOP, theme, async page => { await enter(page, DESKTOP); await page.evaluate(() => document.activeElement?.blur?.()); await page.keyboard.press("s"); await page.getByRole("dialog", { name: "Catch up keys" }).waitFor(); }, { init: FAKE_DICTATION });
  }
  // V from the card with no field open: Something else opens and listening starts, focus on the mic (V again stops).
  await shoot("cu-dict-key-v-desktop-dark", DESKTOP, "dark", async page => {
    await enter(page, DESKTOP);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press("v");
    await page.getByText(/^Listening ·/).filter({ visible: true }).first().waitFor();
    page.keepFocus = true;
  }, { init: FAKE_DICTATION });
  // A Paseo without usePaseoDictation: the same card, no mic, no line, no space.
  for (const [size, tag] of [[PHONE, "phone"], [DESKTOP, "desktop"]]) await shoot(`cu-dict-nohook-${tag}-light`, size, "light", page => enter(page, size));
}

/**
 * catch-up (docs/design/catch-up.md, docs/needs-you.md#catch-up): Catch up driven the way the developer drives it.
 * Home's "Catch up · N" opens it; Skip walks the deck to a card; More context asks the card's agent for real
 * (follow.context-ask through the screen), and the answer comes back through follow.context-reply as that agent, so the
 * deck parks the workspace and brings it back as the next card. Phone 390×844 and desktop, light and dark.
 */
async function catchUpShots({ shoot, call, out }) {
  const entry = /^Catch up on \d+ asks? that need you/;
  const visible = (page, what) => page.getByText(what).filter({ visible: true }).first();
  const enter = async (page, size, find) => {
    await openHome(page); if (size === PHONE) await page.setViewportSize(PHONE);
    await page.getByRole("button", { name: entry }).filter({ visible: true }).first().click();
    await page.getByRole("heading", { name: /^Catch up/ }).filter({ visible: true }).first().waitFor();
    // A card is found by what only the card shows (its question's words, or its header), never the rail's labels.
    const here = () => typeof find === "string" ? page.locator("[data-catch-up-card]").getByText(find).filter({ visible: true }).first() : page.getByRole("heading", { name: find }).filter({ visible: true }).first();
    if (find) for (let i = 0; !(await here().isVisible()); i++) {
      if (i > 30) throw new Error(`catch-up: no card shows ${find}`);
      await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click();
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(1200);
  };
  const skips = async (page, n) => { for (let i = 0; i < n; i++) { await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(200); } await page.waitForTimeout(1000); };
  const finish = async page => {
    for (let i = 0; !(await visible(page, /^(All caught up|End of the deck)$/).isVisible()); i++) {
      if (i > 80) throw new Error("catch-up: the deck never finished");
      await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click();
      await page.waitForTimeout(150);
    }
    await page.waitForTimeout(800);
  };
  const more = page => page.getByRole("button", { name: /^More context$/ }).filter({ visible: true }).first().click();
  await shoot("cu-entry-phone-light", PHONE, "light", async page => { await openHome(page); await page.setViewportSize(PHONE); await page.getByRole("button", { name: entry }).filter({ visible: true }).first().waitFor(); });
  await shoot("cu-entry-desktop-dark", DESKTOP, "dark", async page => { await openHome(page); await page.getByRole("button", { name: entry }).filter({ visible: true }).first().waitFor(); });
  // The first cards of the deck in order, on a phone: Home's Needs-you order and each kind of card.
  for (let i = 0; i < 6; i++) await shoot(`cu-deck-${String(i).padStart(2, "0")}-phone-light`, PHONE, "light", async page => { await enter(page, PHONE); await skips(page, i); });
  for (const theme of ["light", "dark"]) {
    await shoot(`cu-question-phone-${theme}`, PHONE, theme, page => enter(page, PHONE, "fail with card_declined retry"));
    await shoot(`cu-rail-desktop-${theme}`, DESKTOP, theme, page => enter(page, DESKTOP, "fail with card_declined retry"));
  }
  await shoot("cu-merge-phone-dark", PHONE, "dark", page => enter(page, PHONE, /Search filters/));
  await shoot("cu-more-phone-light", PHONE, "light", async page => { await enter(page, PHONE, "fail with card_declined retry"); await more(page); await visible(page, "I don't get it").scrollIntoViewIfNeeded(); });
  await shoot("cu-more-desktop-dark", DESKTOP, "dark", async page => { await enter(page, DESKTOP, "fail with card_declined retry"); await more(page); await visible(page, "I don't get it").scrollIntoViewIfNeeded(); });
  // The real round trip: ask the card's agent, the deck moves on ("1 getting context"), the agent answers with
  // context_reply, and the workspace comes back as the very next card with the answer on it.
  for (const [size, theme, tag] of [[DESKTOP, "dark", "desktop"], [PHONE, "light", "phone"]]) {
    const askAgent = async page => {
      await enter(page, size, "When a CSV row matches an existing contact"); await more(page);
      await page.getByRole("button", { name: /^Ask (?!the Overseer)/ }).filter({ visible: true }).first().click();
      await visible(page, /^1 getting context$/).waitFor();
    };
    await shoot(`cu-asked-${tag}-${theme}`, size, theme, askAgent);
    await shoot(`cu-arrived-${tag}-${theme}`, size, theme, async page => {
      // Asking again while the first ask is open returns that one, so this page parks the same request.
      await askAgent(page);
      const asked = (await call("follow.context-list", {})).requests.filter(r => r.state === "asking").at(-1);
      if (!asked) throw new Error("catch-up: the ask wasn't recorded");
      await call("follow.context-reply", { agentId: asked.askedOf, requestId: asked.id, text: "A CSV row and a contact match when their emails match, ignoring case. **Update** keeps one contact per person and overwrites its name and phone; **skip** leaves the old values and drops the row. Update is safer for re-imports of the same list." });
      await page.getByText(/^1 getting context$/).filter({ visible: true }).first().waitFor({ state: "hidden", timeout: 30000 });
      await skips(page, 1); // the card on screen stays put; the answered one is the very next card
      await visible(page, /emails match/).waitFor({ timeout: 30000 });
      await page.waitForTimeout(600);
    });
  }
  // The keys (desktop): S shows the sheet, B picks by key, R and ↓ walk the queue, M then 2 picks a More context ask.
  for (const theme of ["light", "dark"]) {
    await shoot(`cu-keys-sheet-desktop-${theme}`, DESKTOP, theme, async page => { await enter(page, DESKTOP, "fail with card_declined retry"); await page.keyboard.press("s"); await page.getByRole("dialog", { name: "Catch up keys" }).waitFor(); });
  }
  await shoot("cu-keys-pick-desktop-dark", DESKTOP, "dark", async page => { await enter(page, DESKTOP, "fail with card_declined retry"); await page.keyboard.press("b"); await page.waitForTimeout(400); });
  await shoot("cu-keys-rail-desktop-light", DESKTOP, "light", async page => { await enter(page, DESKTOP, "fail with card_declined retry"); await page.keyboard.press("r"); await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowDown"); page.keepFocus = true; await page.waitForTimeout(400); });
  await shoot("cu-keys-more-desktop-dark", DESKTOP, "dark", async page => { await enter(page, DESKTOP, "fail with card_declined retry"); await page.keyboard.press("m"); await page.keyboard.press("2"); await page.waitForTimeout(700); });
  // Tom's notes on beta.3. Once a card has an answer, Send to agent is on the move bar too.
  const pickB = page => page.locator("[data-catch-up-card]").getByRole("radio", { name: /^B\. / }).filter({ visible: true }).first().click();
  for (const theme of ["light", "dark"]) {
    await shoot(`cu-footer-send-phone-${theme}`, PHONE, theme, async page => { await enter(page, PHONE, "fail with card_declined retry"); await pickB(page); await page.waitForTimeout(500); });
    await shoot(`cu-footer-send-desktop-${theme}`, DESKTOP, theme, async page => { await enter(page, DESKTOP, "fail with card_declined retry"); await pickB(page); await page.waitForTimeout(500); });
  }
  // a-move-bar-action-opens-in-view: More context and Later open where you are, a sheet above the phone's bar (the
  // keyboard down and up, the ask box focused) and a popover on the desktop button. Nothing scrolls them into view here.
  const KB_UP = { width: PHONE.width, height: 508 };
  for (const theme of ["light", "dark"]) {
    await shoot(`cu-more-sheet-phone-${theme}`, PHONE, theme, async page => { await enter(page, PHONE, "fail with card_declined retry"); await more(page); page.keepFocus = true; await page.waitForTimeout(600); });
    await shoot(`cu-more-sheet-kb-up-phone-${theme}`, KB_UP, theme, async page => {
      await enter(page, PHONE, "fail with card_declined retry"); await more(page);
      await page.getByLabel("What do you want to know?").filter({ visible: true }).first().focus();
      page.keepFocus = true; await page.setViewportSize(KB_UP); await page.waitForTimeout(800);
    });
    await shoot(`cu-more-popover-desktop-${theme}`, DESKTOP, theme, async page => { await enter(page, DESKTOP, "fail with card_declined retry"); await more(page); page.keepFocus = true; await page.waitForTimeout(600); });
  }
  await shoot("cu-later-sheet-phone-dark", PHONE, "dark", async page => { await enter(page, PHONE, "fail with card_declined retry"); await page.getByRole("button", { name: /^Later$/ }).filter({ visible: true }).first().click(); page.keepFocus = true; await page.waitForTimeout(600); });
  await shoot("cu-later-popover-desktop-light", DESKTOP, "light", async page => { await enter(page, DESKTOP, "fail with card_declined retry"); await page.keyboard.press("l"); page.keepFocus = true; await page.waitForTimeout(600); });
  // a-focused-field-and-its-send-stay-in-view: writing your own answer on a phone, the keyboard down (390x844) and up
  // (390x508, the page resized for it). The bar steps aside; the field and its Send stay in view.
  for (const theme of ["light", "dark"]) for (const [kb, frame] of [["kb-down", PHONE], ["kb-up", KB_UP]]) {
    await shoot(`cu-own-${kb}-phone-${theme}`, frame, theme, async page => {
      await enter(page, PHONE, "fail with card_declined retry");
      await page.locator("[data-catch-up-card]").getByRole("radio", { name: /^Something else/ }).filter({ visible: true }).first().click();
      await page.getByLabel(/^Your answer.*required$/).filter({ visible: true }).first().fill("Retry soft declines once after a day; hard declines go straight to dunning.");
      page.keepFocus = true; if (kb === "kb-up") await page.setViewportSize(KB_UP); await page.waitForTimeout(800);
    });
  }
  // every-catch-up-key-works-wherever-focus-is (Tom, beta.4: "The keyboard shortcuts on the catch up page in desktop
  // don't work consistently"): after each thing a developer does on the screen, J must move to the next card. A miss
  // records where focus was. Writes catch-up-keys.json; any miss fails the run.
  await shoot("cu-keys-check", DESKTOP, "light", async page => {
    const checks = [];
    const at = () => page.getByRole("heading", { name: /^Catch up/ }).filter({ visible: true }).first().textContent();
    const focus = () => page.evaluate(() => { const a = document.activeElement; if (!a) return "none"; const near = a.closest?.("[data-catch-up-card],[data-catch-up-rail],[data-catch-up-card-moves],[data-move-result]"); return `${a.tagName.toLowerCase()}${a.getAttribute("role") ? `[role=${a.getAttribute("role")}]` : ""}${a.getAttribute("aria-label") ? `[${a.getAttribute("aria-label").slice(0, 40)}]` : ""}${near ? ` in ${[...near.attributes].map(x => x.name).filter(n => n.startsWith("data-")).join(",")}` : ""}${a === document.body ? " (body)" : ""}; mounted cards ${document.querySelectorAll("[data-catch-up-card]").length}, visible ${[...document.querySelectorAll("[data-catch-up-card]")].filter(x => x.checkVisibility()).length}; lists ${document.querySelectorAll("[data-list-keys]").length}`; });
    const probe = async (after, key = "j") => {
      const before = await at(); const where = await focus();
      await page.keyboard.press(key); await page.waitForTimeout(350);
      const moved = (await at()) !== before;
      checks.push({ after, key, ok: moved, focus: where });
      if (!moved) failures.push(`catch-up keys: ${key} did nothing after ${after} (focus: ${where})`);
      log(`catch-up keys ${moved ? "ok" : "MISSED"}: ${key} after ${after} (focus: ${where})`);
    };
    // B and M act through the card's own controls: B picks option B, M opens More context, in the card on screen.
    const visibleCard = () => page.locator("[data-catch-up-card]").filter({ visible: true }).first();
    const probeIn = async (after, key, acted) => {
      const where = await focus();
      await page.keyboard.press(key); await page.waitForTimeout(400);
      const ok = await acted();
      checks.push({ after, key, ok, focus: where });
      if (!ok) failures.push(`catch-up keys: ${key} did nothing after ${after} (focus: ${where})`);
      log(`catch-up keys ${ok ? "ok" : "MISSED"}: ${key} after ${after} (focus: ${where})`);
    };
    const pickB = after => probeIn(after, "b", async () => (await visibleCard().getByRole("radio", { name: /^B\. / }).first().getAttribute("aria-checked")) === "true");
    const moreM = async after => { await probeIn(after, "m", () => page.locator("[data-catch-up-more]").filter({ visible: true }).first().isVisible()); await page.keyboard.press("m"); await page.waitForTimeout(300); };
    await enter(page, DESKTOP);
    await probe("the page opens");
    await probe("J", "j"); await probe("K", "k"); await probe("Shift+J", "Shift+J");
    await enter(page, DESKTOP, "fail with card_declined retry");
    await page.locator("[data-catch-up-card]").getByRole("radio", { name: /^B\. / }).filter({ visible: true }).first().click(); await page.waitForTimeout(300);
    await probe("clicking an option");
    await page.getByRole("heading", { name: /^Catch up/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(200);
    await probe("clicking the screen header");
    await page.mouse.click(700, 900); await page.waitForTimeout(200);
    await probe("clicking empty space under the card");
    await page.locator("[data-catch-up-rail] [role=button]").filter({ visible: true }).nth(4).click(); await page.waitForTimeout(300);
    await probe("clicking a rail row");
    await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(300);
    await probe("clicking Skip");
    await page.getByRole("button", { name: /^Back/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(300);
    await probe("clicking Back");
    await page.getByRole("button", { name: /^More context$/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(400);
    await page.getByRole("button", { name: /^More context$/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(300);
    await probe("More context opened and closed with its button");
    await page.keyboard.press("l"); await page.waitForTimeout(400); await page.mouse.click(700, 900); await page.waitForTimeout(300);
    await probe("Later opened and closed with a click outside");
    await page.keyboard.press("s"); await page.waitForTimeout(300); await page.keyboard.press("s"); await page.waitForTimeout(300);
    await probe("the keys sheet opened and closed");
    await page.mouse.move(900, 500); await page.mouse.wheel(0, 400); await page.waitForTimeout(300);
    await probe("scrolling the card");
    await page.getByText("Workspaces", { exact: true }).filter({ visible: true }).first().click(); await page.waitForTimeout(300);
    await probe("clicking Paseo's sidebar, then pressing the key");
    const other = await page.context().newPage(); await other.bringToFront(); await page.waitForTimeout(200); await other.close(); await page.bringToFront(); await page.waitForTimeout(300);
    await probe("the window losing and regaining focus");
    // Leave Catch up for a workspace in Paseo's sidebar, come back to Home and open Catch up again: a surface Paseo kept
    // mounted must not take the keys (or the clicks) of the one on screen.
    await page.getByRole("button", { name: /^Leave Catch up/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(400);
    await enter(page, DESKTOP, "fail with card_declined retry");
    await pickB("opening Catch up again from Home");
    await moreM("opening Catch up again from Home");
    await page.locator("[data-catch-up-rail] [role=button]").filter({ visible: true }).nth(2).click(); await page.waitForTimeout(300);
    await enter(page, DESKTOP, "fail with card_declined retry");
    await pickB("walking back to the question card");
    await page.keyboard.press("Control+k"); await page.waitForTimeout(400);
    await page.keyboard.type("Catch up on what needs you"); await page.waitForTimeout(500); await page.keyboard.press("Enter"); await page.waitForTimeout(1500);
    await probe("opening Catch up from the command center");
    // Paseo keeps the first Catch up mounted behind the new one: walk the one on screen to a question card by key and
    // act on it there, with both mounted.
    for (let i = 0; !(await visibleCard().getByRole("radio", { name: /^B\. / }).first().isVisible().catch(() => false)); i++) {
      if (i > 20) throw new Error("catch-up keys: no question card reached by J");
      await page.keyboard.press("j"); await page.waitForTimeout(300);
    }
    await pickB("the command center's Catch up, with the first one still mounted");
    await moreM("the command center's Catch up, with the first one still mounted");
    await fs.writeFile(join(out, "catch-up-keys.json"), JSON.stringify(checks, null, 2));
    log(`catch-up keys: ${checks.filter(c => c.ok).length}/${checks.length} acted`);
  });
  // Tom's notes, round 2: two skips named apart, and the phone drag. A card whose workspace has more cards left shows
  // Skip workspace beside the card's Skip ("Skip question"); ⇧J moves past the whole workspace.
  const skipWs = page => page.getByRole("button", { name: /^Skip this workspace's/ }).filter({ visible: true }).first();
  const toMany = async (page, size) => {
    await enter(page, size);
    for (let i = 0; !(await skipWs(page).isVisible()); i++) {
      if (i > 30) throw new Error("catch-up: no workspace with more than one card");
      await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click();
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(800);
  };
  for (const theme of ["light", "dark"]) {
    await shoot(`cu-skips-phone-${theme}`, PHONE, theme, page => toMany(page, PHONE));
    await shoot(`cu-skips-desktop-${theme}`, DESKTOP, theme, async page => { await toMany(page, DESKTOP); await skipWs(page).hover(); await page.waitForTimeout(900); });
  }
  await shoot("cu-skip-workspace-done-desktop-light", DESKTOP, "light", async page => { await toMany(page, DESKTOP); await page.keyboard.press("Shift+J"); await page.waitForTimeout(800); });
  // A drag held halfway: the real gesture (mouse down, move left half the card, still held), so the card follows the
  // finger and the next card's peek shows underneath.
  for (const theme of ["light", "dark"]) {
    await shoot(`cu-drag-half-phone-${theme}`, PHONE, theme, async page => {
      // The harness renders with reduced motion, where the drag rightly doesn't follow the finger: this shot wants motion.
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await enter(page, PHONE, "fail with card_declined retry");
      const box = await page.locator("[data-catch-up-drag]").filter({ visible: true }).first().boundingBox();
      if (!box) throw new Error("catch-up: no draggable card");
      const y = box.y + 150; const x0 = box.x + box.width * 0.8;
      await page.mouse.move(x0, y); await page.mouse.down();
      for (let i = 1; i <= 12; i++) { await page.mouse.move(x0 - (box.width * 0.45) * i / 12, y + i * 0.3); await page.waitForTimeout(16); }
      await page.waitForTimeout(400);
      // Still held: the capture must not park the pointer, which would carry the drag on to the screen's edge.
      page.keepPointer = true;
    });
  }
  for (const theme of ["light", "dark"]) {
    await shoot(`cu-finished-phone-${theme}`, PHONE, theme, async page => { await enter(page, PHONE); await finish(page); });
    await shoot(`cu-finished-desktop-${theme}`, DESKTOP, theme, async page => { await enter(page, DESKTOP); await finish(page); });
  }
}

async function sendingShots({ shoot, seeded, call, home }) {
  // Q51 Home "Sending", light, desktop and phone (phones filter to Sending with its strip chip).
  // 1. Checkout copy's tasks wait for its agent's turn (no Send now); Saved views and Invoice PDFs are out with their
  //    agents (the send glyph); Onboarding email's tasks wait on the developer (Auto off), in Needs you only, said once.
  const ws = key => seeded.workspaces.find(w => w.key === key);
  await call("follow.control", { workspaceId: ws("sd-busy").workspaceId, enable_auto_sends: true });
  await until("Checkout copy queued behind its turn", async () => {
    await call("follow.refresh", {});
    return (await call("follow.list", {})).workspaces.find(x => x.id === ws("sd-busy").workspaceId)?.batches.some(b => b.state === "pending");
  }, { tries: 120, every: 500 });
  const busyLine = /sends when the main agent's turn ends/;
  const shown = (wait, phone) => async page => {
    await openHome(page);
    if (phone) { await page.setViewportSize(PHONE); await page.getByRole("button", { name: /^Sending, \d+\. Show only these/ }).first().click(); }
    for (const w of wait) await page.getByText(w).filter({ visible: true }).first().waitFor({ timeout: 90000 });
  };
  await shoot("sending-home-light", DESKTOP, "light", shown([busyLine, "2 repairs ready · auto-send is off here"]));
  await shoot("sending-home-phone-light", PHONE, "light", shown([busyLine], true));
  // The phone strip on its own row, scrolled to its end: every chip reachable, nothing over it (the version moved to
  // the end of the list).
  await shoot("sending-strip-phone-light", PHONE, "light", async page => {
    await openHome(page); await page.setViewportSize(PHONE);
    // The strip re-renders after the resize, so scroll it in the page (no stale handle): the toolbar or its
    // scrolling ancestor goes to its end, where "Later" sits.
    await page.getByRole("toolbar", { name: "Status" }).first().getByText("Later").first().waitFor();
    await until("the strip scrolls to its end", () => page.evaluate(() => {
      const bar = document.querySelector('[role="toolbar"][aria-label="Status"]');
      for (let el = bar; el; el = el.parentElement) if (el.scrollWidth > el.clientWidth + 1) { el.scrollLeft = el.scrollWidth; return el.scrollLeft > 0; }
      return false;
    }), { tries: 40, every: 250 });
    await page.waitForTimeout(300);
  });
  // Q96 = A: a waiting repair says what it waits for, the same words on Home's detail, the panel and a phone, light and
  // dark: the main agent's turn, its permission prompt, Auto-send off (Needs you's Send), and a message out (sent).
  await call("follow.control", { workspaceId: ws("sd-perm").workspaceId, enable_auto_sends: true });
  await until("Refund reasons queued behind its permission prompt", async () => {
    await call("follow.refresh", {});
    return (await call("follow.list", {})).workspaces.find(x => x.id === ws("sd-perm").workspaceId)?.batches.some(b => b.state === "pending");
  }, { tries: 120, every: 500 });
  const mainWaits = [
    ["busy", SENDING_STATES[0], busyLine],
    // Home and a phone show the permission itself (Needs you) for this row; the panel's Tasks strip says the repair waits on it.
    ["permission", SENDING_STATES[1], /main agent's permission prompt is answered/, /Run the refund backfill on staging/],
    ["auto-off", WORKSPACES.find(w => w.key === "email"), /auto-send is off here/],
    ["sent", WORKSPACES.find(w => w.key === "views"), /is working on \d+ repairs?/],
  ];
  const see = async (page, words) => { const el = page.getByText(words).filter({ visible: true }).first(); await el.waitFor({ timeout: 90000 }); await el.scrollIntoViewIfNeeded(); };
  // Every surface that shows the main agent's wait offers Send now (a-repair-goes-to-a-free-main-agent).
  const sendNowShown = page => page.getByRole("button", { name: /^Send 2 repairs to Checkout copy now$/ }).filter({ visible: true }).first().waitFor({ timeout: 30000 });
  const TALL_PANEL = { width: 1440, height: 1100 };
  for (const theme of ["light", "dark"]) for (const [state, spec, words, onHome = words] of mainWaits) {
    await shoot(`mw-${state}-home-${theme}`, DESKTOP, theme, async page => { await openHome(page); await (await homeRow(page, spec.title)).click(); await see(page, onHome); if (state === "busy") await sendNowShown(page); });
    await shoot(`mw-${state}-panel-${theme}`, TALL_PANEL, theme, async page => { await page.setViewportSize(TALL_PANEL); await openChat(page, spec.title, spec.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await see(page, words); if (state === "busy") await sendNowShown(page); });
    await shoot(`mw-${state}-phone-${theme}`, PHONE, theme, async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, spec.title)).click(); await see(page, onHome); if (state === "busy") await sendNowShown(page); });
  }
  // 2. The machine-wide hold: Paseo's (fake) cgroup at 78% of memory.high pauses auto-sends; one hold line at the top
  //    of Sending, the same words on both widths. Onboarding email is signed off and its Auto turned on: its agent is
  //    idle (the fixture's isn't loaded), so its Send stays in Needs you, said once ("The agent is idle; …").
  await fs.writeFile(process.env.FOLLOW_SHOTS_CGROUP, JSON.stringify({ high: 1000, current: 780 }));
  await until("the governor holds auto-sends", async () => (await call("follow.usage", {})).resources?.level === "constrained", { tries: 120, every: 500 });
  await call("follow.inbox-act", { action: "sign_off", agentIds: [ws("email").agentId] });
  await call("follow.control", { workspaceId: ws("email").workspaceId, enable_auto_sends: true });
  const held = [/^Auto-sends are paused on this machine/, busyLine];
  await shoot("sending-hold-home-light", DESKTOP, "light", shown([...held, "You haven't messaged this agent lately, so it waits for you"]));
  await shoot("sending-hold-home-phone-light", PHONE, "light", shown(held, true));
  // Onboarding email's Auto goes back off first, so its repair doesn't take the one turn step 3 stages.
  await call("follow.control", { workspaceId: ws("email").workspaceId, enable_auto_sends: false });
  await fs.writeFile(process.env.FOLLOW_SHOTS_CGROUP, JSON.stringify({ high: 1000, current: 100 }));
  await until("the governor lets auto-sends go", async () => (await call("follow.usage", {})).resources?.level !== "constrained", { tries: 120, every: 500 });
  // 3. Invariant 133: Repairs at once at 1. Tax rates' repair goes out on its own and its agent keeps working on it, so
  //    Coupon codes' repair waits for that turn: Home's detail and the panel's Messages strip, light and dark, a phone dark.
  await call("follow.set-follow-settings", { maxAutoSends: 1 });
  const holder = ws("sd-hold"); const queued = ws("sd-limit");
  const scriptsFile = join(home, "fixture-scripts.json");
  const scripts = JSON.parse(await fs.readFile(scriptsFile, "utf8"));
  scripts[`agent:${holder.agentId}`] = [think("Rebase on main, then move the rate lookup to the new table."), { hold: true }];
  await fs.writeFile(scriptsFile, JSON.stringify(scripts));
  const record = async w => (await call("follow.list", {})).workspaces.find(x => x.id === w.workspaceId);
  await call("follow.control", { workspaceId: holder.workspaceId, enable_auto_sends: true });
  // The clock crawls in the harness, so step it past the queue's quiet window once the repair is queued.
  const stepClock = async ms => { const c = JSON.parse(await fs.readFile(clockFile, "utf8")); await setDaemonClock(Math.round(c.fake + (Date.now() - c.real) * c.rate) + ms); };
  await until("Tax rates' repair is queued on its own", async () => { await call("follow.refresh", {}); return (await record(holder))?.batches.some(b => b.automatic); }, { tries: 240, every: 500 });
  await stepClock(5 * 60_000);
  await until("Tax rates' repair goes out on its own", async () => { await call("follow.refresh", {}); return (await record(holder))?.batches.some(b => b.state === "sent" && b.automatic); }, { tries: 240, every: 500 });
  // Its turn ended without an ask, so it would sit in Needs you; signed off, its row shows in Sending.
  await call("follow.inbox-act", { action: "sign_off", agentIds: [queued.agentId] });
  await call("follow.control", { workspaceId: queued.workspaceId, enable_auto_sends: true });
  await until("Coupon codes waits for a free turn", async () => { await call("follow.refresh", {}); return (await record(queued))?.sendWait === "limit"; }, { tries: 240, every: 500 });
  const limitLine = /waits until another workspace's repair finishes/;
  const limitSpec = SENDING_STATES.find(w => w.key === "sd-limit");
  for (const theme of ["light", "dark"]) {
    await shoot(`limit-home-${theme}`, DESKTOP, theme, async page => { await openHome(page); await (await homeRow(page, limitSpec.title)).click(); await see(page, limitLine); });
    await shoot(`limit-panel-${theme}`, TALL_PANEL, theme, async page => { await page.setViewportSize(TALL_PANEL); await openChat(page, limitSpec.title, limitSpec.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await see(page, limitLine); });
  }
  await shoot("limit-phone-dark", PHONE, "dark", async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, limitSpec.title)).click(); await see(page, limitLine); });
}
/**
 * advanced (Q177, invariant 133): Settings → Following's Advanced section (when Auto-send pauses, repairs at once),
 * desktop light and dark and a phone dark, scrolled to it. Desktop crops from Paseo's "Back to plugins" (0.16+), else
 * Follow-up's pane.
 */
async function advancedShots({ shoot }) {
  const pane = async (page, vp) => {
    await page.setViewportSize(vp);
    await openSettingsAt(page, "following", vp);
    const row = page.getByText("Repairs at once", { exact: true }).filter({ visible: true }).first();
    await row.waitFor();
    await row.evaluate(el => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(300);
    if (vp.width < 768) return undefined;
    const back = nativeSettingsTabs ? await page.getByText("Back to plugins").filter({ visible: true }).first().boundingBox({ timeout: 15000 }) : null;
    const x = back ? Math.max(0, Math.floor(back.x) - 32) : 400;
    return { x, y: 0, width: vp.width - x, height: vp.height };
  };
  await shoot("advanced-desktop-light", DESKTOP, "light", page => pane(page, DESKTOP));
  await shoot("advanced-desktop-dark", DESKTOP, "dark", page => pane(page, DESKTOP));
  await shoot("advanced-phone-dark", PHONE, "dark", page => pane(page, PHONE));
}
/**
 * batch-churn (a-changed-review-updates-never-cancels): Webhook signatures in three states, each as the panel (Messages
 * to the agent, then Activity) and Home's detail (Needs you), desktop light and 390 dark.
 * a. churn: the agent answered the review blocked, then Sam added two threads and replied on one; the answer is kept
 *    (moved on: changed) and the next message, queued, says what moved.
 * b. on it: that message went out and the agent answered in_progress while it keeps working ("Sent to … · already on it" on the strip, "Sent" on each row); #271
 *    got a conflict, so a repair on another PR waits.
 * c. healed: records an older release left (a changed review cancelled "No longer needed", an answer a Retry rewrote as
 *    cancelled) are healed at start-up: the plugin is disabled, they are written to state.json, and it is enabled again.
 */
async function batchChurnShots({ shoot, seeded, call, home, cli }) {
  const w = seeded.workspaces.find(x => x.key === "bc-review");
  const spec = BATCH_CHURN_STATES[0];
  const ws = async () => (await call("follow.list", {})).workspaces.find(x => x.id === w.workspaceId);
  const pendingBatch = async (test = () => true) => {
    let batch = null;
    await until("Webhook signatures queued batch", async () => { await call("follow.refresh", {}); batch = (await ws())?.batches.find(b => b.state === "pending" && test(b)); return !!batch; }, { tries: 240, every: 500 });
    return batch;
  };
  const scriptsFile = join(home, "fixture-scripts.json");
  const agentSays = async steps => { const scripts = JSON.parse(await fs.readFile(scriptsFile, "utf8")); scripts[`agent:${w.agentId}`] = steps; await fs.writeFile(scriptsFile, JSON.stringify(scripts)); };
  const sendAndWait = async batch => {
    await call("follow.send", { workspaceId: w.workspaceId, batchId: batch.id });
    await until("Webhook signatures sent", async () => ["sent", "sending"].includes((await ws())?.batches.find(b => b.id === batch.id)?.state), { tries: 120, every: 500 });
  };
  const fixture = join(home, "gh-fixture.json");
  const editPr = async (n, change) => { const d = JSON.parse(await fs.readFile(fixture, "utf8")); d[n] = { ...d[n], ...change }; await fs.writeFile(fixture, JSON.stringify(d)); };

  // a. The first message goes out; the agent answers blocked. Then the review moves: two new threads, a reply on one.
  const first = await pendingBatch();
  await agentSays([msg("Thread 2 on #270 asks for key rotation, which needs Sam's call.")]);
  await sendAndWait(first);
  await call("follow.acknowledge", { agentId: w.agentId, batchId: first.id, outcome: "blocked",
    result: "Fixed thread 1 on #270. Thread 2 asks whether signing keys rotate; that needs Sam's call before I change the scheme.",
    // a-person-part-is-a-person-item: the part only Sam can move shows in Needs you, and the next message leaves it.
    waitingOn: "Thread 2 on #270: whether signing keys rotate is Sam's call." });
  await editPr(270, { threads: 4, replies: { 1: "2026-03-04T11:40:00Z" } });
  const second = await pendingBatch(b => b.id !== first.id);
  await until("the blocked answer moved on", async () => (await ws())?.batches.find(b => b.id === first.id)?.movedOn?.why === "changed", { tries: 120, every: 500 });

  const stepClock = async ms => { const c = JSON.parse(await fs.readFile(clockFile, "utf8")); await setDaemonClock(Math.round(c.fake + (Date.now() - c.real) * c.rate) + ms); };
  const runningNotFinished = async label => {
    await stepClock(5_000);
    let row = null;
    await until(`${label}: Webhook signatures working, not finished`, async () => {
      row = (await call("follow.inbox-list", {})).rows.find(r => r.agentId === w.agentId);
      return row?.status === "running" && !row.needs?.reasons.some(r => r.reason === "finished");
    }, { tries: 120, every: 500 }).catch(error => { throw new Error(`${error.message}: ${JSON.stringify({ status: row?.status, turnStartedAt: row?.turnStartedAt, needs: row?.needs, brief: row?.brief && { kind: row.brief.kind, source: row.brief.source, state: row.brief.state } })}`); });
  };

  const TALL = { width: DESKTOP.width, height: 1300 };
  // Activity folds after a few rows; the older (healed) ones sit behind "Show all N".
  const showAllActivity = async (page, scroll) => {
    if (scroll !== "Activity") return;
    await page.getByText("Activity", { exact: true }).filter({ visible: true }).last().waitFor({ timeout: 90000 });
    const more = page.getByText(/^Show all \d+$/).filter({ visible: true }).last();
    if (await more.isVisible().catch(() => false)) await more.click();
  };
  const panel = (scroll, words) => async page => {
    await page.setViewportSize(TALL);
    await openChat(page, spec.title, spec.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await showAllActivity(page, scroll);
    const el = page.getByText(words).filter({ visible: true }).first(); await el.waitFor({ timeout: 90000 });
    await page.getByText(scroll, { exact: true }).filter({ visible: true }).last().evaluate(e => e.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(400);
  };
  const panelPhone = (scroll, words) => async page => {
    await openChat(page, spec.title, spec.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await showAllActivity(page, scroll);
    await page.getByText(words).filter({ visible: true }).first().waitFor({ timeout: 90000 });
    await page.setViewportSize(PHONE);
    await page.getByText(scroll, { exact: true }).filter({ visible: true }).last().evaluate(e => e.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(400);
    if (await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error("batch-churn panel scrolls sideways at 390");
  };
  const homeShot = (words, phone) => async page => {
    await openHome(page);
    if (phone) await page.setViewportSize(PHONE);
    await (await homeRow(page, spec.title)).click();
    await page.getByText(words).filter({ visible: true }).first().waitFor({ timeout: 90000 });
    await page.waitForTimeout(400);
  };
  const state = async (name, words, extra) => {
    await shoot(`bc-${name}-panel-light`, TALL, "light", panel("Messages to the agent", words.panel));
    await shoot(`bc-${name}-activity-light`, TALL, "light", panel("Activity", words.activity));
    await shoot(`bc-${name}-home-light`, DESKTOP, "light", homeShot(words.home));
    await shoot(`bc-${name}-panel-phone-dark`, PHONE, "dark", panelPhone("Messages to the agent", words.panel));
    await shoot(`bc-${name}-activity-phone-dark`, PHONE, "dark", panelPhone("Activity", words.activity));
    await shoot(`bc-${name}-home-phone-dark`, PHONE, "dark", homeShot(words.home, true));
    if (extra) await extra();
  };
  const PART = /Part of #270 waits on its reviewer/;
  await state("churn", { panel: /Next message to Webhook signatures/, activity: /#270 changed on GitHub/, home: PART }, async () => {
    // The person part in the panel's Needs you.
    await shoot("bc-churn-needs-light", TALL, "light", panel("Needs you", PART));
    await shoot("bc-churn-needs-phone-dark", PHONE, "dark", panelPhone("Needs you", PART));
    // The queued message itself (Preview): the review line says what moved since the last message.
    for (const [theme, viewport] of [["light", DESKTOP], ["dark", PHONE]]) await shoot(`bc-churn-preview-${theme === "light" ? "light" : "phone-dark"}`, viewport, theme, async page => {
      await panel("Messages to the agent", /Next message to Webhook signatures/)(page);
      await page.getByRole("button", { name: /^Preview the next message/ }).filter({ visible: true }).first().click();
      await page.getByText(/since the last message: 2 new threads, 1 with new replies/).filter({ visible: true }).first().waitFor({ timeout: 60000 });
      await page.getByText(/Leave this part for a person: "Thread 2 on #270/).filter({ visible: true }).first().waitFor({ timeout: 60000 });
      if (viewport === PHONE) await page.setViewportSize(PHONE);
      await page.waitForTimeout(400);
    });
  });

  // b. The update goes out to an agent that keeps working; it answers in_progress. #271 gets a conflict meanwhile.
  await agentSays([think("A subagent is already going through the new threads on #270."), { hold: true }]);
  await sendAndWait(second);
  await until("Webhook signatures' agent at work", async () => (await client.fetchAgent(w.agentId)).agent?.status === "running", { tries: 120, every: 500 });
  await call("follow.acknowledge", { agentId: w.agentId, batchId: second.id, outcome: "in_progress", result: "Already on it: a subagent is working through the new threads on #270." });
  // Auto-send on, so the queued repair on #271 says what it waits for (not "auto-send is off").
  await call("follow.control", { workspaceId: w.workspaceId, enable_auto_sends: true });
  await editPr(271, { conflict: true });
  await pendingBatch(b => b.tasks.some(t => t.kind === "conflict"));
  // a-running-agent-is-not-finished: the agent is on a new turn, so its last finish (no ask) leaves Needs you. The inbox
  // reads Paseo's agent list through a cache timed on the crawling clock, so step the clock past it first.
  await runningNotFinished("on-it");
  await state("on-it", { panel: /already on it/, activity: /already on/, home: spec.title });

  // c. Records an older release left, healed at start-up.
  await cli("plugin", "disable", "follow-up");
  await new Promise(r => setTimeout(r, 4000));
  const stateFile = join(home, "plugin-data", "follow-up", "state.json");
  const saved = JSON.parse(await fs.readFile(stateFile, "utf8"));
  const stored = saved.workspaces.find(x => x.id === w.workspaceId);
  const review = stored.batches.find(b => b.id === first.id).tasks.find(t => t.kind === "review");
  const iso = minutes => new Date(BASE + minutes * 60_000).toISOString();
  const old = (id, minute, fingerprint, state, result, attempts = 1) => ({ id, messageId: `${id}-message`, tasks: [{ ...review, fingerprint, parts: undefined }], state, createdAt: iso(minute), sentAt: iso(minute + 1),
    settledAt: iso(minute + 4), attempts, result, recipientAgentId: null, contextPath: null, activityAt: null, acknowledgmentError: null, recoveryHandoffs: [] });
  stored.batches.unshift(
    // A changed review a release before the fix cancelled as gone.
    old("shots-old-churn", 120, "older-a", "cancelled", "No longer needed: GitHub no longer shows what it asked for."),
    // The agent's answer, then the developer's Retry, which rewrote the answer as cancelled.
    old("shots-old-answer", 140, "older-b", "cancelled", "Thread 1 needs Sam to confirm the header name before I rename it."),
    old("shots-old-retry", 150, "older-b", "completed", "Renamed the header to X-Signature after Sam confirmed it.", 2));
  await fs.writeFile(stateFile, JSON.stringify(saved));
  // Enabling compiles the worker again, which can outlast the CLI's 60 s request: wait for the worker instead.
  await cli("plugin", "enable", "follow-up").catch(error => { if (!/DAEMON_REQUEST_TIMEOUT/.test(`${error?.stdout ?? ""}${error?.message ?? ""}`)) throw error; });
  await until("Follow-up back after the heal", async () => {
    try { const b = (await ws())?.batches ?? []; return b.find(x => x.id === "shots-old-churn")?.movedOn?.why === "changed" && b.find(x => x.id === "shots-old-answer")?.movedOn?.why === "retried"; }
    catch { return false; }
  }, { tries: 600, every: 500 });
  await runningNotFinished("healed");
  const healed = (await ws()).batches;
  if (healed.find(x => x.id === "shots-old-answer").state !== "blocked") throw new Error("the answered batch wasn't restored as blocked");
  await state("healed", { panel: "Messages to the agent", activity: /sent again/, home: spec.title });
}
/** The PR fallback on both surfaces: project identity and observed status, with no horizontal overflow. */
async function prNowShots({ shoot, call, seeded }) {
  for (const spec of PR_NOW_STATES) {
    const w = seeded.workspaces.find(w => w.key === spec.key);
    await until(`${spec.key} repository`, async () => (await call("follow.get", { workspaceId: w.workspaceId })).workspace?.repo === "example/app");
  }
  const visible = (page, line) => page.getByText(line, { exact: true }).filter({ visible: true }).first();
  for (const theme of ["light", "dark"]) {
    for (const [i, spec] of PR_NOW_STATES.entries()) {
      if (argv.includes("--pr-now-revision") && ![1, 3].includes(i)) continue;
      const line = `${i < 2 ? "" : "acme/widgets"}#${8801 + i} · ${i % 2 ? "Checking" : "In review"}`;
      for (const [device, viewport] of [["desktop", { width: DESKTOP.width, height: 1000 }], ["phone", PHONE]]) {
        await shoot(`pr-now-panel-${8801 + i}-${device}-${theme}`, viewport, theme, async page => {
          await openChat(page, spec.title, spec.prompt);
          await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
          await page.setViewportSize(viewport);
          await visible(page, line).waitFor({ timeout: 60_000 });
          const row = page.getByRole("button", { name: new RegExp(`^Pull request ${8801 + i}: `) }).filter({ visible: true }).first();
          const words = await row.innerText();
          if (!words.includes(line.split(" · ")[0]) || !words.includes(line.split(" · ")[1])) throw new Error("PR row and agent line disagree");
          if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error("PR line overflows");
        });
      }
    }
    for (const [device, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      if (argv.includes("--pr-now-revision") && device === "phone" && theme === "light") continue;
      await shoot(`pr-now-home-${device}-${theme}`, viewport, theme, async page => {
        await openHome(page);
        await page.setViewportSize(viewport);
        const row = await homeRow(page, PR_NOW_STATES[2].title);
        await row.scrollIntoViewIfNeeded();
        if (!(await row.innerText()).includes("acme/widgets#8803 · In review")) throw new Error("Home omitted the PR fallback");
        if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error("Home overflows");
      });
    }
  }
}

/**
 * question-links (one-answer-flow-for-every-question, checks-say-what-they-are-doing): the chat's card for a needs_you
 * that points at three questions, with each question's note and links; a card a newer one replaced, opened with Show
 * original; and the panel's agent line and PR row for a fork PR whose required checks never ran. Desktop light and
 * dark, phone dark. Fails when the card drops a link or the line says the checks are running.
 */
async function questionLinksShots({ shoot, call, seeded, home }) {
  const ws = key => seeded.workspaces.find(w => w.key === key);
  const spec = key => QL_STATES.find(s => s.key === key);
  // A newer card for Sidebar copy: its next turn asks again, so the first card reads "Replaced by a newer card".
  const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8"));
  scripts[`agent:${ws("ql-replaced").agentId}`] = [msg("Both drafts are merged into one."), rpc("follow.needs-you", { kind: "action", ask: "Approve the merged empty-state copy on the design page" })];
  await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
  await client.sendMessage(ws("ql-replaced").agentId, "Merge the two drafts into one.", { messageId: `shots-ql-replaced-2` });
  await until("ql-replaced second card", async () => (await call("follow.inbox-list", {})).rows.some(r => r.agentId === ws("ql-replaced").agentId && /merged empty-state/.test(r.brief?.ask ?? "")), { tries: 120, every: 500 });
  const TALL = { width: DESKTOP.width, height: 1100 };
  const frames = [["desktop-light", "light", TALL], ["desktop-dark", "dark", TALL], ["phone-dark", "dark", PHONE], ["phone-light", "light", PHONE]];
  const visible = (page, text) => page.getByText(text).filter({ visible: true });
  for (const [name, theme, frame] of frames) {
    await shoot(`ql-timeline-${name}`, frame, theme, async page => {
      await page.setViewportSize(TALL); await openChat(page, spec("ql-sidebar").title, spec("ql-sidebar").prompt);
      if (frame === PHONE) await page.setViewportSize(PHONE);
      await visible(page, "3. Should archived workspaces stay in the sidebar, folded at the bottom?").first().waitFor({ timeout: 60_000 });
      const links = await visible(page, QL_PAGE.label).count();
      if (links < 3) throw new Error(`the timeline card shows ${links} of 3 design page links`);
      if (!await visible(page, "Badge spec").count()) throw new Error("the timeline card drops Q2's own link");
      await visible(page, "3. Should archived workspaces stay in the sidebar, folded at the bottom?").first().scrollIntoViewIfNeeded();
      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error("the card overflows");
    });
    // a-source-line-says-something: the agent's own card has no source line, so no ⓘ on phones and no footer on desktop.
    await shoot(`ql-noinfo-${name}`, frame, theme, async page => {
      await page.setViewportSize(TALL); await openChat(page, spec("ql-sidebar").title, spec("ql-sidebar").prompt);
      if (frame === PHONE) await page.setViewportSize(PHONE);
      await visible(page, QL_PAGE.label).first().waitFor({ timeout: 60_000 });
      const info = await page.getByRole("button", { name: /card details/i }).filter({ visible: true }).count();
      if (info) throw new Error(`the agent's card still draws ${info} ⓘ`);
      for (const old of ["Stated by the agent.", "PR, CI and review state from Follow-up."])
        if (await visible(page, old).count()) throw new Error(`the agent's card still says "${old}"`);
      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error("the card overflows");
    });
    await shoot(`ql-original-${name}`, frame, theme, async page => {
      await page.setViewportSize(TALL); await openChat(page, spec("ql-replaced").title, spec("ql-replaced").prompt);
      if (frame === PHONE) await page.setViewportSize(PHONE);
      // The developer's next message reads as the reply, so the past card offers Show full question; Show original (a card
      // replaced while open) opens the same read-only body.
      const reveal = page.getByRole("button", { name: /^Show (original|full question)$/ }).filter({ visible: true }).first();
      await reveal.waitFor({ timeout: 60_000 }); await reveal.click(); await page.mouse.move(DESKTOP.width - 20, 300);
      await visible(page, "My review adds: the plain draft tested better with new users.").first().waitFor();
      if (!await visible(page, QL_PAGE.label).count()) throw new Error("the original card drops its link");
      await visible(page, "My review adds: the plain draft tested better with new users.").first().scrollIntoViewIfNeeded();
    });
    await shoot(`ql-ci-${name}`, frame, theme, async page => {
      // Phones: Home's detail pane, which draws the same agent line and PR rows as the panel.
      if (frame === PHONE) { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, spec("ql-fork").title)).click(); }
      else {
        await page.setViewportSize(TALL); await openChat(page, spec("ql-fork").title, spec("ql-fork").prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        await page.getByRole("button", { name: /^Pull request 8811: / }).filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      }
      await visible(page, "Checks not started").first().waitFor({ timeout: 60_000 });
      if (await visible(page, /Waiting on CI|Checks running|Checking/).count()) throw new Error("a never-run check reads as running");
      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error("the panel overflows");
    });
  }
}

/** `--only question-block`: see QB_STATES. Logs each block's height and its element counts (`qb-cost`). */
async function questionBlockShots({ shoot, call, seeded }) {
  const before = argv.includes("--question-block-before");
  const name = n => `${before ? "before-" : ""}qb-${n}`;
  const long = QB_STATES[0], stop = QB_STATES[1];
  const TALL = { width: 1440, height: 1100 };
  const vis = l => l.filter({ visible: true }).first();
  const view = (page, place) => page.locator(`[data-testid="follow-up-view-${place}"]`).filter({ visible: true }).first();
  const sideways = async (page, n) => { if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${n} scrolls sideways`); };
  // The block: from the question's text to its Send, the smallest element holding both (the question, its context, the
  // options and the actions), the same span before and after. Its height and how many elements and text runs it draws.
  const cost = async (page, n) => {
    const r = await page.evaluate(() => {
      const asks = ["How should checkout retry", "Should refund emails"];
      const sends = [...document.querySelectorAll('[role="button"], button')].filter(b => b.offsetParent && /^Send/.test(b.getAttribute("aria-label") ?? b.textContent.trim()));
      const seen = new Set(), out = [];
      for (const s of sends) {
        let el = s;
        while (el && el !== document.body && !asks.some(q => (el.textContent ?? "").includes(q))) el = el.parentElement;
        if (!el || el === document.body || seen.has(el)) continue;
        seen.add(el);
        const box = el.getBoundingClientRect();
        const texts = [...el.querySelectorAll("*")].filter(x => [...x.childNodes].some(t => t.nodeType === 3 && t.textContent.trim())).length;
        out.push({ height: Math.round(box.height), views: el.querySelectorAll("div").length, texts, x: Math.round(box.left) });
      }
      return out;
    });
    for (const x of r) console.log(`qb-cost ${n} @x${x.x}: height ${x.height}px, ${x.views} views, ${x.texts} texts`);
  };
  // Off the sidebar row openChat clicked: its card (the host and the fixture path) opens on hover and on keyboard focus,
  // so move the pointer away and drop the row's focus until the card is gone.
  const offHoverCard = async page => {
    const card = page.getByText("/tmp/follow-up-shots-fixture/", { exact: false }).filter({ visible: true });
    for (let i = 0; i < 10; i++) {
      await page.mouse.move(1200, 1050); await page.evaluate(() => (document.activeElement)?.blur?.());
      await page.waitForTimeout(400); if (!await card.count()) return;
    }
    throw new Error("a sidebar hover card stays open");
  };
  const openPanel = async (page, spec = long) => {
    await page.setViewportSize(TALL); await openChat(page, spec.title, spec.prompt);
    await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
    await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
    const v = view(page, "panel"); await v.waitFor({ timeout: 60_000 }); await vis(v.getByRole("radiogroup", { name: /Options for Q1/ })).waitFor({ timeout: 60_000 });
    await vis(v.getByRole("radiogroup", { name: /Options for Q1/ })).scrollIntoViewIfNeeded(); await page.waitForTimeout(600);
    return v;
  };
  const openTab = async page => {
    await page.setViewportSize({ width: 1440, height: 900 }); await openChat(page, long.title, long.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    const v = view(page, "tab"); await v.waitFor({ timeout: 60_000 }); await vis(v.getByRole("radiogroup", { name: /Options for Q1/ })).waitFor({ timeout: 60_000 }); await page.waitForTimeout(1200);
    return v;
  };
  const other = async root => {
    await vis(root.getByRole("radio", { name: /^Something else/ })).click();
    await vis(root.getByLabel(/^Your answer to Q1/)).fill("Retry soft declines once, but only after the backfill lands; ship the message first.");
  };
  const note = async root => {
    await vis(root.getByRole("radio", { name: /^B\. Retry with backoff/ })).click();
    const add = root.getByRole("button", { name: /^Add a note for the agent about Q1/ }).filter({ visible: true });
    if (await add.count()) await add.first().click();
    await vis(root.getByLabel(/^Note for the agent/)).fill("Only after the backfill; cap it at three.");
  };
  for (const theme of ["light", "dark"]) {
    await shoot(name(`panel-${theme}`), TALL, theme, async page => { await openPanel(page); await cost(page, name(`panel-${theme}`)); await sideways(page, "panel"); });
    await shoot(name(`panel-other-${theme}`), TALL, theme, async page => { const v = await openPanel(page); await other(v); await page.waitForTimeout(300); await cost(page, name(`panel-other-${theme}`)); });
    // A bare pick: its optional note is one quiet line until it has words or the caret.
    await shoot(name(`panel-pick-${theme}`), TALL, theme, async page => { const v = await openPanel(page); await vis(v.getByRole("radio", { name: /^B\. Retry with backoff/ })).click(); await page.mouse.click(5, 5); await page.waitForTimeout(300); await cost(page, name(`panel-pick-${theme}`)); });
    await shoot(name(`panel-note-${theme}`), TALL, theme, async page => { const v = await openPanel(page); await note(v); await page.waitForTimeout(300); await cost(page, name(`panel-note-${theme}`)); });
    await shoot(name(`tab-${theme}`), { width: 1440, height: 900 }, theme, async page => { await openTab(page); await cost(page, name(`tab-${theme}`)); await sideways(page, "tab"); });
    await shoot(name(`chat-${theme}`), TALL, theme, async page => {
      await page.setViewportSize(TALL); await openChat(page, long.title, long.prompt);
      const radio = vis(page.getByRole("radio", { name: /^A\. Retry soft declines once/ }).or(page.getByRole("button", { name: /^A\. Retry soft declines once|Retry soft declines once after a day/ })));
      await radio.waitFor({ timeout: 60_000 }); await radio.scrollIntoViewIfNeeded(); await page.waitForTimeout(600);
      await cost(page, name(`chat-${theme}`)); await sideways(page, "chat");
    });
    await shoot(name(`phone-${theme}`), PHONE, theme, async page => {
      await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, long.title)).click();
      await vis(page.getByRole("radiogroup", { name: /Options for Q1/ })).waitFor({ timeout: 60_000 }); await page.waitForTimeout(800);
      await cost(page, name(`phone-${theme}`)); await sideways(page, "phone");
    });
    await shoot(name(`phone-other-${theme}`), PHONE, theme, async page => {
      await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, long.title)).click();
      await vis(page.getByRole("radiogroup", { name: /Options for Q1/ })).waitFor({ timeout: 60_000 });
      await other(page); await page.waitForTimeout(400); await sideways(page, "phone-other");
    });
  }
  // The agent stopped for its question: Settings → Agents → While a question is open → Stop, then the agent asks.
  await shoot(name("stop-settings"), DESKTOP, "light", async page => {
    await openSettingsAt(page, "agents");
    await vis(page.getByText("While a question is open")).waitFor({ timeout: 60_000 });
    const select = vis(page.getByRole("button", { name: /While a question is open/ }).or(page.getByRole("combobox", { name: /While a question is open/ })));
    await select.click(); await vis(page.getByText("Stop", { exact: true })).click(); await page.waitForTimeout(800);
  });
  const stopAgent = seeded.workspaces.find(w => w.key === "qb-stop").agentId;
  await call("follow.ask-question", { agentId: stopAgent, title: "Send refund emails from the shop's domain?", question: "Should refund emails come from the shop's own domain? It needs a DNS record the shop has to add.", options: [{ letter: "A", label: "The shop's domain", consequence: "Looks right to shoppers; each shop adds one DNS record." }, { letter: "B", label: "Our domain", consequence: "Works today; some shoppers read it as spam." }], recommend: "B" });
  for (const theme of ["light", "dark"]) await shoot(name(`stop-panel-${theme}`), TALL, theme, async page => { await openPanel(page, stop); await offHoverCard(page); await cost(page, name(`stop-panel-${theme}`)); });
}

/**
 * What each agent is working on (`--only now-line`, the-line-takes-its-first-source): the panel's agent lines and Home's
 * rows for the four states (stated with its steps, stated without, Follow-up's repair, nothing stated), desktop and
 * phone, light and dark. Phones reach the panel through the larger view; nothing may scroll sideways.
 */
async function nowLineShots({ shoot }) {
  const TALL = { width: DESKTOP.width, height: 1000 };
  const states = [
    { name: "steps", spec: NOW_LINE_STATES[0], line: "Capping the retry gap" },
    { name: "plain", spec: NOW_LINE_STATES[1], line: "Releasing the beta" },
    { name: "follow-up", spec: WORKSPACES.find(w => w.key === "invoices"), line: /^(Fixing CI on|Repairing|Answering review on|Resolving conflicts on|Restacking) #/ },
    { name: "nothing", spec: WORKSPACES.find(w => w.key === "audit"), line: /^Main agent · working \S+$/ },
  ];
  const noSideways = name => async page => { if (await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error(`${name} scrolls sideways`); };
  const visible = (page, line) => page.getByText(line).filter({ visible: true }).first();
  for (const theme of ["light", "dark"]) {
    for (const st of states) {
      await shoot(`nl-panel-${st.name}-${theme}`, TALL, theme, async page => {
        await openChat(page, st.spec.title, st.spec.prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        await visible(page, st.line).waitFor({ timeout: 60_000 });
      });
      await shoot(`nl-panel-${st.name}-phone-${theme}`, PHONE, theme, async page => {
        await openChat(page, st.spec.title, st.spec.prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        await page.setViewportSize(PHONE);
        await visible(page, st.line).waitFor({ timeout: 60_000 });
        await noSideways(`nl-panel-${st.name}-phone`)(page);
      });
    }
    await shoot(`nl-home-${theme}`, DESKTOP, theme, async page => { await openHome(page); await visible(page, "Capping the retry gap").waitFor({ timeout: 60_000 }); });
    await shoot(`nl-home-phone-${theme}`, PHONE, theme, async page => {
      await openHome(page); await page.setViewportSize(PHONE);
      const line = page.getByText("Capping the retry gap").first(); await line.waitFor({ state: "attached", timeout: 60_000 });
      await line.evaluate(el => el.scrollIntoView({ block: "center" })); await noSideways("nl-home-phone")(page);
    });
  }
}
/**
 * cards only (what an agent shows the developer, docs/cards.md): two workspaces. "Checkout redesign" (idle agent) holds
 * the seven use cases of the design and a card at every limit; a question points at its renders card. "Browser matrix
 * run" holds a running turn, so its matrix reads live. All data fictional; images are drawn here (fictional renders).
 */
const CARD_STATES = [
  { key: "cards-checkout", project: "app", title: "Checkout redesign", minute: 196, prompt: "APP-230: redesign checkout and show me the evidence as you go.",
    steps: [rpc("follow.enroll", { goal: "APP-230 Checkout redesign" }), bash("pnpm test checkout", "pass 212"), msg("The renders, the benchmark, the matrix and the findings are in the view.")] },
  { key: "cards-live", project: "app", title: "Browser matrix run", minute: 197, prompt: "APP-231: run the browser matrix for the new checkout.",
    steps: [rpc("follow.enroll", { goal: "APP-231 Browser matrix for checkout" }), think("Running the matrix one browser at a time."), tool("Bash", { type: "shell", command: "pnpm e2e --project=matrix" }, "running"), { hold: true }], waitFor: "running" },
];

/** A PNG of `width` x `height` from filled rectangles (no dependencies): a fictional screenshot. */
async function drawPng(width, height, rects, bg) {
  const { deflateSync } = await import("node:zlib");
  const row = 1 + width * 3; const raw = Buffer.alloc(row * height);
  const fill = (x0, y0, w, h, [r, g, b]) => { for (let y = Math.max(0, y0); y < Math.min(height, y0 + h); y++) for (let x = Math.max(0, x0); x < Math.min(width, x0 + w); x++) { const o = y * row + 1 + x * 3; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; } };
  fill(0, 0, width, height, bg);
  for (const [x, y, w, h, color] of rects) fill(Math.round(x), Math.round(y), Math.round(w), Math.round(h), color);
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const PALETTES = { old: { bg: [246, 244, 239], fg: [43, 43, 43], mu: [170, 165, 155], ac: [58, 125, 92], card: [255, 255, 255] }, new: { bg: [13, 17, 23], fg: [232, 237, 243], mu: [70, 84, 100], ac: [57, 211, 160], card: [22, 29, 39] } };
/** A fictional slide: a title, a list panel and a bar chart, varied by `n`. */
const slideRects = (W, H, p, n) => {
  const u = W / 320;
  const r = [[18 * u, 18 * u, (110 + n * 7) * u, 10 * u, p.fg], [18 * u, 34 * u, 90 * u, 5 * u, p.mu], [18 * u, 54 * u, 140 * u, 108 * u, p.card], [172 * u, 54 * u, 130 * u, 108 * u, p.card]];
  for (let i = 0; i < 4; i++) r.push([28 * u, (66 + i * 23) * u, 7 * u, 7 * u, i === n % 4 ? p.ac : p.mu], [42 * u, (66 + i * 23) * u, (60 + (n * 13 + i * 17) % 50) * u, 6 * u, p.fg]);
  for (let i = 0; i < 6; i++) { const h = (20 + (n * 19 + i * 23) % 60) * u; r.push([(184 + i * 18) * u, 150 * u - h, 11 * u, h, i === 4 ? p.ac : p.mu]); }
  return r;
};
async function writeCardFixtures(dir) {
  await fs.mkdir(join(dir, "ui"), { recursive: true });
  const put = async (name, png) => fs.writeFile(join(dir, "ui", name), png);
  for (let n = 1; n <= 12; n++) {
    await put(`before-${n}.png`, await drawPng(960, 540, slideRects(960, 540, PALETTES.old, n), PALETTES.old.bg));
    await put(`after-${n}.png`, await drawPng(960, 540, slideRects(960, 540, PALETTES.new, n), PALETTES.new.bg));
  }
  // The limits: a tall phone screenshot, a wide banner, a tiny icon.
  const p = PALETTES.new;
  await put("tall.png", await drawPng(390, 2400, Array.from({ length: 30 }, (_, i) => [16, 40 + i * 78, 358, 60, i % 5 ? p.card : p.ac]), p.bg));
  await put("wide.png", await drawPng(2400, 160, Array.from({ length: 12 }, (_, i) => [20 + i * 198, 30, 170, 100, i % 3 ? p.card : p.ac]), p.bg));
  await put("tiny.png", await drawPng(24, 24, [[4, 4, 16, 16, p.ac]], p.bg));
  // A video: an MP4's first box is enough for the card's poster (it plays on desktop only when real).
  await put("demo.mp4", Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(2048, 1)]));
  await fs.writeFile(join(dir, "ui", "load-test-report.md"), "# Load test\n\nFictional report.\n".repeat(40));
  await fs.writeFile(join(dir, "ui", "k6-results.zip"), Buffer.alloc(40_000, 7));
}

const LONG_WORD = "unbrokenidentifierthatkeepsgoingwithoutanyspaceorhyphenatall_".repeat(2);
/** A facts value at its limit (200 characters) in words: it wraps under its label, never truncates or runs past the card. */
const FACT_200 = "Held at 1,800 checkouts a minute for 20 minutes from three regions; p95 stayed under 400 ms, the coupon service saturated near 2,100 a minute, and no request failed during the ramp or the peak window.".padEnd(200, ".").slice(0, 200);
const cardSpecs = () => {
  const slides = ["Cover", "Answer in seconds", "The overview", "Repairs", "It keeps going", "Catch up"];
  const st = s => ({ state: s });
  return [
    { id: "renders", title: "README slides, dark look", blocks: [
      { type: "text", md: "All six slides redone in the dark look with made-up data. **2 and 5 changed this round**; the rest are as you saw them." },
      { type: "media", layout: "pairs", items: slides.map((s, i) => ({ src: `ui/after-${i + 1}.png`, before: `ui/before-${i + 1}.png`, label: `${i + 1} · ${s}`, ...([1, 4].includes(i) ? { caption: "changed" } : {}) })) },
      { type: "media", items: [{ src: "ui/demo.mp4", label: "Demo video", caption: "recorded before slide 5's second task" }] }] },
    { id: "queue", title: "Email sends: three ways to queue them", blocks: [
      { type: "table", columns: ["", "A · Postgres table", "B · Redis stream", "C · Managed queue"], recommend: 1,
        rows: [["Monthly cost", "$0", "$18", "$40–60"], ["Send delay, p95", "4 s", "0.3 s", "1 s"], ["New things to run", "none", "Redis", "an account"], ["Retries", "we write them", "we write them", "built in"], ["Work", "1 day", "2 days", "1 day"]] },
      { type: "text", md: "Costs at today's 40k sends a day. A is enough until about 500k a day." }] },
    { id: "perf", title: "Checkout API latency, before and after the cache", blocks: [
      { type: "chart", kind: "bars", labels: ["p50", "p95", "p99"], series: [{ name: "Before (main)", values: [182, 640, 1310] }, { name: "After (#412)", values: [96, 301, 512] }], unit: "ms", better: "lower" },
      { type: "table", columns: ["Endpoint", "Before p95", "After p95", "Change"], rows: [["POST /checkout", "640 ms", "301 ms", { value: "−53%", tone: "good" }], ["GET /cart", "210 ms", "118 ms", { value: "−44%", tone: "good" }], ["POST /coupon", "95 ms", "102 ms", { value: "+7%", tone: "bad" }]] },
      { type: "files", items: [{ url: "https://example.com/acme/flame-after", label: "Flame graph, after", note: "Interactive page" }] }] },
    { id: "matrix", title: "Browser and OS matrix for the new checkout", blocks: [
      { type: "table", columns: ["", "Chrome", "Firefox", "Safari", "Edge"], rows: [["macOS 15", st("done"), st("done"), st("done"), st("done")], ["Windows 11", st("done"), st("done"), st("skipped"), st("done")], ["Ubuntu 24", st("done"), st("failed"), st("skipped"), st("running")], ["iOS 18", st("skipped"), st("skipped"), st("running"), st("skipped")], ["Android 15", st("running"), st("todo"), st("skipped"), st("todo")], ["iPadOS 18", st("skipped"), st("skipped"), st("todo"), st("skipped")]] },
      { type: "text", md: "Firefox on Ubuntu: the coupon field loses focus after the first key. Looking at it now." }] },
    { id: "migrate", title: "Moving invoices to the new schema", blocks: [
      { type: "list", items: [{ state: "done", text: "Snapshot the invoices table", at: "09:02" }, { state: "done", text: "Dual-write on", detail: "Both schemas get every new invoice", at: "09:10" }, { state: "running", text: "Backfill old rows", detail: "812,400 of 1,204,000 · 2,100 rows a second · 0 errors" }, { state: "todo", text: "Compare both schemas on 10k random rows" }, { state: "todo", text: "Switch reads, then stop dual-write", detail: "Waits for you: Q1" }] },
      { type: "chart", kind: "line", labels: ["09:10", "09:20", "09:30", "09:40", "09:50", "10:00", "10:10", "10:20", "10:30", "10:40", "10:50", "11:00", "now"], series: [{ name: "Rows moved", values: [0, 40, 95, 160, 230, 300, 380, 450, 520, 600, 680, 745, 812] }], unit: "k" }] },
    { id: "findings", title: "Why some customers were charged twice", blocks: [
      { type: "list", ranked: true, items: [
        { text: "The retry fires before the gateway's answer arrives", tag: "likely", detail: "The timeout is 8 s; the gateway answers in 9–12 s under load. 41 of 43 doubles match.", refs: ["src/charge.ts:88", "https://example.com/acme/logs/charge-doubles"] },
        { text: "No idempotency key on retries", tag: "adds to it", detail: "Each retry is a new charge to the gateway.", refs: ["src/gateway/client.ts:140"] },
        { text: "Webhook replays after deploys", tag: "rare", detail: "2 of 43 doubles, both within a minute of a deploy.", refs: ["src/webhooks/charge.ts:31"] }] },
      { type: "code", ref: "src/charge.ts:84-92", lang: "ts", mark: [88], text: "const res = await withTimeout(gateway.charge(card, amount), 8_000)\n  .catch(async (e) => {\n    if (e instanceof TimeoutError) {\n      log.warn(\"charge timed out, retrying\")\n      return gateway.charge(card, amount) // no key: a second charge\n    }\n    throw e\n  })\nreturn res" }] },
    { id: "report", title: "Load test report, Black Friday traffic", blocks: [
      { type: "text", md: ("At 3× last year's peak (1,800 checkouts a minute) the new checkout held: p95 stayed under 400 ms and nothing failed. **The coupon service is the next limit**: it saturates at about 2,100 a minute.\n\nWhat I'd do before the sale: raise the coupon service to 4 instances and cache coupon lookups for 30 s.\n\n") + "Method: k6 from three regions, a 40 minute ramp, 20 minutes at peak, then a soak. Each region ran the same script against a staging copy of checkout with production-shaped data. ".repeat(14) },
      { type: "media", items: [{ src: "ui/demo.mp4", label: "The run", caption: "sped up 10× with the live dashboard" }] },
      { type: "files", items: [{ path: "ui/load-test-report.md", label: "load-test-report.md", note: "The full report" }, { path: "ui/k6-results.zip", note: "Raw results from the three regions" }, { path: "ui/after-1.png", label: "Dashboard at peak" }, { path: "ui/gone.csv", label: "Per-minute export" }] }] },
    { id: "limits", title: `Every block at its limit, with a title long enough to wrap ${LONG_WORD}`.slice(0, 80), blocks: [
      { type: "text", md: (`${LONG_WORD} `.repeat(3) + "A paragraph that goes on. ".repeat(160)).slice(0, 4000) },
      { type: "media", layout: "pairs", items: Array.from({ length: 12 }, (_, i) => ({ src: `ui/after-${i + 1}.png`, before: `ui/before-${i + 1}.png`, label: `Pair ${i + 1} ${i === 3 ? LONG_WORD : ""}`.trim().slice(0, 80) })) },
      { type: "media", layout: "grid", items: [{ src: "ui/tall.png", label: "A tall screenshot" }, { src: "ui/wide.png", label: "A wide banner" }, { src: "ui/tiny.png", label: "A tiny icon" }, { src: "ui/missing.png", label: "Moved since" }, ...Array.from({ length: 8 }, (_, i) => ({ src: `ui/after-${i + 1}.png`, label: `Screen ${i + 1}` }))] },
      { type: "table", columns: ["Row", ...Array.from({ length: 7 }, (_, j) => `Option ${j + 1} with a longer header`)], rows: Array.from({ length: 50 }, (_, i) => [`Row ${i + 1} ${i === 2 ? LONG_WORD : ""}`.trim(), ...Array.from({ length: 7 }, (_, j) => j === 2 ? { state: ["done", "failed", "running", "todo", "skipped", "warning"][i % 6] } : j === 5 ? (i * 37.5).toFixed(1) + " ms" : `cell ${i}.${j}`)]) },
      { type: "facts", items: Array.from({ length: 12 }, (_, i) => [`Fact ${i + 1}${i === 4 ? ` ${LONG_WORD}` : ""}`.slice(0, 40), i === 2 ? LONG_WORD.repeat(2).slice(0, 200) : i === 3 ? FACT_200 : `${(i + 1) * 1234} rows`, i % 4 === 0 ? "good" : i % 4 === 1 ? "bad" : undefined].filter(Boolean)) },
      { type: "list", items: Array.from({ length: 30 }, (_, i) => ({ text: `Step ${i + 1}${i === 1 ? ` ${LONG_WORD}` : ""}`.slice(0, 300), state: ["done", "running", "failed", "warning", "todo", "skipped"][i % 6], detail: i % 3 ? undefined : "Some detail about the step.", refs: i === 1 ? [`src/${LONG_WORD}.ts:12`, "https://example.com/acme/a/very/long/path/that/keeps/going/on/and/on"] : undefined, tag: i === 0 ? "tag" : undefined, at: i % 2 ? "09:0" + (i % 10) : undefined })) },
      { type: "chart", kind: "line", labels: Array.from({ length: 60 }, (_, i) => `t${i}`), series: [{ name: "Rows", values: Array.from({ length: 60 }, (_, i) => Math.round(1000 * Math.sin(i / 8) ** 2 + i * 20)) }], unit: "rows" },
      { type: "code", ref: "src/long.ts:1-60", lang: "ts", diff: true, mark: [5], text: Array.from({ length: 60 }, (_, i) => i === 3 ? `+ const ${LONG_WORD} = ${LONG_WORD}` : i % 7 === 0 ? `- old line ${i}` : `  line ${i} of the excerpt`).join("\n") },
      { type: "files", items: Array.from({ length: 20 }, (_, i) => i === 0 ? { url: "https://example.com/acme/a/very/long/path/that/keeps/going/on/and/on/and/on/and/on/report", label: LONG_WORD.slice(0, 120) } : { path: i === 1 ? "ui/gone-for-good.md" : `ui/after-${(i % 12) + 1}.png`, note: i === 2 ? LONG_WORD.slice(0, 200) : undefined }) }] },
  ];
};

/**
 * What an agent shows (`--only cards`, docs/cards.md): every card at every width the workspace view supports (phones
 * 360 and 390, the side panel at 400, the tab at about 1000, 1440 and 1900, Home's pane), light and dark; folded; the
 * ⋯ menu and Remove; Open large; a phone opening the pointed card from its question with the answers docked; the phone
 * before/after viewer. Each shot runs the guard: no page or card overflows sideways, nothing inside a card runs past
 * its edge (a table's own scroller aside), every folded card fits its height budget. Writes cards.json.
 */
async function cardsShots({ shoot, call, seeded }) {
  const checkout = seeded.workspaces.find(w => w.key === "cards-checkout");
  const live = seeded.workspaces.find(w => w.key === "cards-live");
  const spec = CARD_STATES[0];
  await writeCardFixtures(join(tmpdir(), "follow-up-shots-fixture", "app"));
  // The old card first, nine days back (it starts folded with its date); then every other card now.
  const clock = JSON.parse(await fs.readFile(clockFile, "utf8")); const nowFake = Math.round(clock.fake + (Date.now() - clock.real) * clock.rate);
  await setDaemonClock(nowFake - 9 * 24 * 3600_000);
  await call("follow.show", { agentId: checkout.agentId, id: "notes", title: "Release notes draft", blocks: [{ type: "text", md: "The notes for the checkout release, as of last week." }, { type: "list", items: [{ state: "done", text: "Draft" }, { state: "done", text: "Review" }] }] });
  await setDaemonClock(nowFake);
  for (const c of cardSpecs()) { const r = await call("follow.show", { agentId: checkout.agentId, ...c }); log(`cards: showed ${c.id} (${r.blocks} blocks, ${r.bytes} bytes${r.notes.length ? `; ${r.notes.join("; ")}` : ""})`); }
  await call("follow.ask-question", { agentId: checkout.agentId, title: "Ship the dark slides", question: "Ship the dark slides?", options: [{ letter: "A", label: "Ship it" }, { letter: "B", label: "Changes first" }], recommend: "A", links: [{ card: "renders" }] });
  // The live matrix: its agent is in a turn, and it changed a row (the blue edge).
  const matrix = cardSpecs().find(c => c.id === "matrix");
  await call("follow.show", { agentId: live.agentId, id: "matrix", title: matrix.title, blocks: matrix.blocks });
  await call("follow.show", { agentId: live.agentId, id: "matrix", blocks: [{ ...matrix.blocks[0], id: matrix.blocks[0].id ?? "b1" }] }).catch(() => undefined);
  const results = [];
  const guard = name => async page => {
    await page.waitForTimeout(600);
    const g = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const cards = [];
      for (const card of document.querySelectorAll("[data-shown-card]")) {
        if (!card.getClientRects().length || !card.checkVisibility()) continue;
        const r = card.getBoundingClientRect();
        const view = card.closest('[data-testid^="follow-up-view-"]') ?? document.body; const vr = view.getBoundingClientRect();
        let worst = 0, who = null;
        for (const el of card.querySelectorAll("*")) {
          if (!el.getClientRects().length) continue;
          let p = el.parentElement, clipped = false;
          while (p && p !== card) { const s = getComputedStyle(p); if (["auto", "scroll", "hidden", "clip"].includes(s.overflowX)) { clipped = true; break; } p = p.parentElement; }
          if (clipped) continue;
          const over = el.getBoundingClientRect().right - r.right;
          if (over > worst) { worst = over; who = `${el.tagName} ${(el.textContent || "").slice(0, 40)}`; }
        }
        // Where the worst one sits: each ancestor up to the card with its width and overflow, so a failure says which box let it out.
        let chain = "";
        if (worst > 1) { const el = [...card.querySelectorAll("*")].find(e => `${e.tagName} ${(e.textContent || "").slice(0, 40)}` === who && Math.abs(e.getBoundingClientRect().right - r.right - worst) < 0.5); for (let p = el?.parentElement, n = 0; p && p !== card && n < 8; p = p.parentElement, n++) { const s = getComputedStyle(p); chain += ` < ${p.tagName}[w${Math.round(p.getBoundingClientRect().width)} ox:${s.overflowX} ${s.display}${s.flexDirection === "row" ? " row" : ""}]`; } }
        // A table marked as scrolling sideways must hold a real scroller whose content is wider than it (else its last columns are cut, unreachable).
        const stuck = [...card.querySelectorAll('[aria-label$="scrolls sideways"]')].filter(t => ![...t.querySelectorAll("*")].some(e => ["auto", "scroll"].includes(getComputedStyle(e).overflowX) && e.scrollWidth > e.clientWidth + 1)).length;
        cards.push({ id: card.dataset.shownCard, folded: card.dataset.folded === "1", budget: Number(card.dataset.budget), width: Math.round(r.width), laidOut: Number(card.dataset.laidOut), height: Math.round(r.height), past: Math.round(r.right - Math.min(vr.right, vw)), overflow: Math.round(worst), who: who && `${who}${chain}`, stuck });
      }
      return { page: document.documentElement.scrollWidth - vw, cards };
    });
    const bad = [];
    if (g.page > 0) bad.push(`the page scrolls sideways by ${g.page}px`);
    for (const c of g.cards) {
      if (c.past > 1) bad.push(`${c.id} runs ${c.past}px past the view`);
      if (c.overflow > 1) bad.push(`${c.id}: ${c.who} runs ${c.overflow}px past the card`);
      if (c.stuck) bad.push(`${c.id}: ${c.stuck} wide table(s) can't scroll sideways (card ${c.width}px, laid out for ${c.laidOut}px)`);
      if (c.folded && c.height > c.budget) bad.push(`${c.id} is ${c.height}px tall folded (budget ${c.budget})`);
    }
    results.push({ shot: name, cards: g.cards.length, ok: !bad.length, bad, sizes: g.cards.map(c => `${c.id}:${c.width}x${c.height}${c.folded ? " folded" : ""}`) });
    log(`cards ${name}: ${g.cards.length} cards ${bad.length ? `FAILED ${bad.join("; ")}` : "ok"}`);
    if (!g.cards.length) throw new Error(`${name}: no card on screen`);
  };
  const card = (page, id) => page.locator(`[data-shown-card="${id}"]`).filter({ visible: true }).first();
  // A card is framed when its title row is in the top half of the view, or the page is scrolled as far as it goes and
  // the title row is on screen (a card near the end can't reach the top).
  const framed = (page, id) => card(page, id).evaluate(el => {
    let sc = el.parentElement;
    while (sc && !(sc.scrollHeight > sc.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
    const top = el.getBoundingClientRect().top;
    const atEnd = !sc || sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2;
    return (top >= -1 && top < innerHeight / 2) || (atEnd && top >= -1 && top < innerHeight - 120);
  });
  // The view's columns re-place cards as their heights are measured (media, the Chat card's turn), so wait until every
  // card has stood still for a second (four looks 250 ms apart, at most 15 s) before framing one.
  const settled = async page => {
    let last = ""; let still = 0;
    for (let i = 0; i < 60 && still < 4; i++) {
      const now = await page.evaluate(() => [...document.querySelectorAll("[data-shown-card]")].map(e => { const r = e.getBoundingClientRect(); return `${e.dataset.shownCard}:${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.height)}`; }).join("|"));
      still = now === last ? still + 1 : 0; last = now;
      await page.waitForTimeout(250);
    }
  };
  // Scrolls the card to the top and checks it stays framed across two looks (a card that settles late, the Chat
  // card's turn loading, can pull the view after one scrollIntoView and the shot would frame the wrong cards).
  const toCard = async (page, id) => {
    await card(page, id).waitFor({ timeout: 60_000 });
    await settled(page);
    for (let i = 0; i < 8; i++) {
      await card(page, id).evaluate(el => el.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(500);
      if (await framed(page, id)) { await page.waitForTimeout(400); if (await framed(page, id)) return; }
    }
    fail(`cards: ${id} won't stay framed at the top of the view`);
  };
  /** The guard's last look before the shot: the card the shot names is still framed. */
  const stillFramed = async (page, id, shot) => { if (!(await framed(page, id))) fail(`cards guard: ${shot}: the named card ${id} isn't framed`); };
  const foldAll = async (page, want) => {
    for (const b of await page.locator("[data-shown-card] [aria-expanded]").all()) if (await b.isVisible() && (await b.getAttribute("aria-expanded")) !== String(want)) { await b.click(); await page.waitForTimeout(80); }
  };
  const tab = async (page, width) => {
    await page.setViewportSize({ width, height: 1000 });
    await openChat(page, spec.title, spec.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await card(page, "renders").waitFor({ timeout: 60_000 });
  };
  const sidePanel = async page => {
    await page.setViewportSize({ ...DESKTOP, height: 1000 });
    await openChat(page, spec.title, spec.prompt);
    await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
    await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
    await card(page, "renders").waitFor({ timeout: 60_000 });
  };
  const phoneHome = async (page, size) => {
    await openHome(page); await page.setViewportSize(size); await (await homeRow(page, spec.title)).click();
    await card(page, "renders").waitFor({ timeout: 60_000 });
  };
  // 2.6.0's notes image (`--shot '^notes-cards'`): the workspace view's tab at about 1000 wide, the benchmark card (bars
  // and a table) cropped to the card; CHANGELOG.md pins it to a commit, never main.
  await shoot("notes-cards", { width: 1320, height: 900 }, "dark", async page => {
    await tab(page, 1320); await page.setViewportSize({ width: 1320, height: 900 });
    await toCard(page, "perf"); await guard("notes-cards")(page);
    // The card alone, with a little of the view around it (the column beside it holds the stress-test card).
    const b = await card(page, "perf").boundingBox();
    return { x: b.x - 12, y: Math.max(0, b.y - 12), width: b.width + 24, height: Math.min(900 - Math.max(0, b.y - 12), b.height + 24) };
  }, { scale: 2 });
  const IDS = ["renders", "queue", "perf", "matrix", "migrate", "findings", "report", "limits", "notes"];
  const viewerResults = []; let reopenViewer = async () => {};
  /** The open viewer: topmost at its four corners and centre, covering the window, its Previous/Next at the bottom. */
  const viewerHit = page => page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].filter(d => d.checkVisibility());
    const dialog = dialogs.at(-1); const W = innerWidth, H = innerHeight; const bad = [];
    if (!dialog) return { ok: false, bad: ["no viewer on screen"] };
    const r = dialog.getBoundingClientRect();
    if (r.left > 1 || r.top > 1 || r.right < W - 1 || r.bottom < H - 1) bad.push(`covers ${Math.round(r.left)},${Math.round(r.top)} to ${Math.round(r.right)},${Math.round(r.bottom)} of ${W}x${H}`);
    for (const [x, y, at] of [[3, 3, "top left"], [W - 3, 3, "top right"], [3, H - 3, "bottom left"], [W - 3, H - 3, "bottom right"], [W / 2, H / 2, "centre"]]) {
      const el = document.elementFromPoint(x, y);
      if (!el || !dialog.contains(el)) bad.push(`${at}: ${el ? `${el.tagName} "${(el.textContent || "").slice(0, 30)}"` : "nothing"} is on top`);
    }
    const nav = [...dialog.querySelectorAll('[aria-label="Previous"],[aria-label="Next"]')].map(b => b.getBoundingClientRect());
    for (const b of nav) if (b.bottom < H - 120 || b.top > H) bad.push(`Previous/Next at ${Math.round(b.top)} of ${H}`);
    const img = [...dialog.querySelectorAll("img")].map(i => i.getBoundingClientRect()).find(i => i.width > 40);
    if (img && (img.left < -1 || img.right > W + 1 || img.top < -1 || img.bottom > H + 1)) bad.push(`image cropped: ${Math.round(img.left)},${Math.round(img.top)} to ${Math.round(img.right)},${Math.round(img.bottom)}`);
    return { ok: !bad.length, bad, rect: [r.left, r.top, r.width, r.height].map(Math.round), nav: nav.length };
  });
  /** After the frame: the arrows step a gallery, Esc closes, and the X closes once it's open again. */
  const viewerKeys = async (page, kind, reopen) => {
    const bad = []; const title = () => page.locator('[role="dialog"][aria-modal="true"]').last().innerText().catch(() => "");
    const open = () => page.locator('[role="dialog"][aria-modal="true"]').filter({ visible: true }).count();
    if (kind !== "single") { const before = await title(); await page.keyboard.press("ArrowRight"); await page.waitForTimeout(300); if ((await title()) === before) bad.push("ArrowRight didn't step"); await page.keyboard.press("ArrowLeft"); await page.waitForTimeout(300); if ((await title()) !== before) bad.push("ArrowLeft didn't step back"); }
    await page.keyboard.press("Escape"); await page.waitForTimeout(400);
    if (await open()) bad.push("Esc didn't close it");
    else { await reopen(); await page.getByRole("button", { name: "Close" }).last().click(); await page.waitForTimeout(400); if (await open()) bad.push("Close didn't close it"); }
    // A click outside the image (the dimmed backdrop, the window's bottom left corner) closes it too.
    if (!(await open())) { await reopen(); const vp = page.viewportSize(); await page.mouse.click(6, vp.height - 6); await page.waitForTimeout(400); if (await open()) bad.push("a click outside didn't close it"); }
    return { keys: bad.length ? bad : "ok" };
  };
  for (const theme of ["light", "dark"]) {
    // The tab: window less Paseo's sidebar (320): about 1000, 1440 and 1900 wide (two, two and three columns).
    for (const width of [1320, 1760, 2220]) {
      await shoot(`cards-tab-${width - 320}-${theme}`, { width, height: 1000 }, theme, async page => { await tab(page, width); await guard(`tab-${width - 320}-${theme}`)(page); });
      await shoot(`cards-tab-${width - 320}-folded-${theme}`, { width, height: 1000 }, theme, async page => { await tab(page, width); await foldAll(page, false); await toCard(page, "renders"); await guard(`tab-${width - 320}-folded-${theme}`)(page); }, { after: page => foldAll(page, true) });
    }
    for (const id of ["limits", "report", "findings"]) await shoot(`cards-tab-1000-${id}-${theme}`, { width: 1320, height: 1000 }, theme, async page => { await tab(page, 1320); await toCard(page, id); await guard(`tab-1000-${id}-${theme}`)(page); await stillFramed(page, id, `tab-1000-${id}-${theme}`); });
    await shoot(`cards-panel-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => { await sidePanel(page); await guard(`panel-${theme}`)(page); });
    for (const id of IDS) await shoot(`cards-panel-${id}-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => { await sidePanel(page); await toCard(page, id); await guard(`panel-${id}-${theme}`)(page); await stillFramed(page, id, `panel-${id}-${theme}`); });
    await shoot(`cards-panel-folded-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => { await sidePanel(page); await foldAll(page, false); await toCard(page, "renders"); await guard(`panel-folded-${theme}`)(page); }, { after: page => foldAll(page, true) });
    await shoot(`cards-home-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => { await openHome(page); await (await homeRow(page, spec.title)).click(); await card(page, "renders").waitFor({ timeout: 60_000 }); await guard(`home-${theme}`)(page); });
    for (const phone of [{ width: 360, height: 780 }, PHONE]) for (const id of IDS) {
      await shoot(`cards-phone-${phone.width}-${id}-${theme}`, phone, theme, async page => { await phoneHome(page, phone); await toCard(page, id); await guard(`phone-${phone.width}-${id}-${theme}`)(page); await stillFramed(page, id, `phone-${phone.width}-${id}-${theme}`); });
    }
    await shoot(`cards-phone-360-folded-${theme}`, { width: 360, height: 780 }, theme, async page => { await phoneHome(page, { width: 360, height: 780 }); await foldAll(page, false); await toCard(page, "renders"); await guard(`phone-360-folded-${theme}`)(page); }, { after: page => foldAll(page, true) });
    // The live matrix (green "live"), on the workspace whose agent is in a turn.
    await shoot(`cards-live-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => {
      await page.setViewportSize({ ...DESKTOP, height: 1000 });
      await openChat(page, CARD_STATES[1].title, CARD_STATES[1].prompt);
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
      await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
      await toCard(page, "matrix"); await guard(`live-${theme}`)(page);
    });
    // The ? beside ⋯ (card-hint): at rest, then its words shown, in the tab at 1440x900, the side panel and a phone
    // (tapped: no hover). `--only cards --shot card-hint` shoots just these.
    const hintQ = page => page.getByRole("button", { name: /^About README slides/ }).filter({ visible: true }).first();
    const hintWords = page => page.getByText(/made this to show you its work/).filter({ visible: true }).first();
    const hintShots = [["tab", DESKTOP, async page => { await tab(page, DESKTOP.width); await page.setViewportSize(DESKTOP); }], ["panel", DESKTOP, async page => { await sidePanel(page); await page.setViewportSize(DESKTOP); }], ["phone", PHONE, page => phoneHome(page, PHONE)]];
    for (const [where, size, open] of hintShots) {
      // The phone shots run with touch (no hover there: a tap pins the words); the hover shot keeps the pointer on the ?.
      const touch = where === "phone" ? { mobile: true } : {};
      await shoot(`card-hint-${where}-rest-${theme}`, size, theme, async page => { await open(page); await toCard(page, "renders"); await hintQ(page).waitFor(); }, touch);
      await shoot(`card-hint-${where}-shown-${theme}`, size, theme, async page => {
        await open(page); await toCard(page, "renders");
        if (where === "phone") await hintQ(page).tap(); else { await hintQ(page).hover(); page.keepPointer = true; page.keepFocus = true; }
        await hintWords(page).waitFor(); await page.waitForTimeout(300);
      }, touch);
    }
    // The ⋯ menu, then Remove: gone on the click, with Undo in the toast (every-remove-is-instant); put back after.
    await shoot(`cards-menu-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => { await sidePanel(page); await toCard(page, "perf"); await page.getByRole("button", { name: /^More actions for Checkout API latency/ }).first().click(); await page.getByText("Open large").first().waitFor(); });
    await shoot(`cards-removed-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => { await sidePanel(page); await toCard(page, "perf"); await page.getByRole("button", { name: /^More actions for Checkout API latency/ }).first().click(); await page.getByText("Remove", { exact: true }).first().click(); await page.getByText(/^Removed Checkout API latency/).first().waitFor(); },
      { after: async () => { await call("follow.card-act", { workspaceId: (await call("follow.list", {})).workspaces.find(w => w.title === spec.title).id, id: "perf", action: "undo" }); } });
    // Open large: the card's own screen, with the question docked under it.
    await shoot(`cards-large-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => { await sidePanel(page); await page.getByRole("button", { name: /^More actions for README slides/ }).first().click(); await page.getByText("Open large").first().click(); await page.locator('[data-shown-card="renders"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 }); await page.waitForTimeout(800); await guard(`large-${theme}`)(page); });
    // A phone: the question's card row opens the card full screen, its answers docked.
    await shoot(`cards-phone-question-${theme}`, PHONE, theme, async page => { await phoneHome(page, PHONE); await page.getByRole("link", { name: /^README slides, dark look/ }).filter({ visible: true }).first().click(); await page.locator('[data-shown-card="renders"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 }); await page.waitForTimeout(800); await guard(`phone-question-${theme}`)(page); });
    // The phone viewer: a pair, then held to see the before.
    await shoot(`cards-phone-viewer-${theme}`, { width: 360, height: 780 }, theme, async page => { await phoneHome(page, { width: 360, height: 780 }); await toCard(page, "renders"); await page.getByRole("button", { name: /^2 · Answer in seconds, after/ }).filter({ visible: true }).first().click(); await page.getByText("Press and hold the image").first().waitFor(); await page.waitForTimeout(800); });
    await shoot(`cards-phone-viewer-before-${theme}`, { width: 360, height: 780 }, theme, async page => { await phoneHome(page, { width: 360, height: 780 }); await toCard(page, "renders"); await page.getByRole("button", { name: /^2 · Answer in seconds, after/ }).filter({ visible: true }).first().click(); await page.getByRole("radio", { name: "Before" }).last().click(); await page.waitForTimeout(800); });
    // The viewer covers the window (a-full-window-layer-covers-the-window), wherever the card sits: the tab's left and
    // right columns at 1440x900 and 1280x800, the side panel, Home's pane and a phone; a single image (a files row), a
    // before/after pair and a gallery. `--only cards --shot card-viewer` shoots just these; writes card-viewer.json.
    const VIEWED = { single: ["report", /^Dashboard at peak$/], pair: ["renders", /^2 · Answer in seconds, after/], gallery: ["limits", /^A wide banner$/] };
    const viewerPlaces = [
      ...[DESKTOP, { width: 1280, height: 800 }].map(size => [`tab-${size.width}`, size, async page => { await tab(page, size.width); await page.setViewportSize(size); }]),
      ["panel", DESKTOP, sidePanel],
      ["home", DESKTOP, async page => { await openHome(page); await (await homeRow(page, spec.title)).click(); await card(page, "renders").waitFor({ timeout: 60_000 }); }],
      ["phone", PHONE, page => phoneHome(page, PHONE)],
    ];
    for (const [where, size, open] of viewerPlaces) for (const [kind, [id, name]] of Object.entries(VIEWED)) {
      if (where === "phone" && kind === "pair") continue; // cards-phone-viewer-* above
      const shot = `card-viewer-${where}-${kind}-${theme}`;
      await shoot(shot, size, theme, async page => {
        await open(page); await toCard(page, id);
        const opener = card(page, id).getByRole("button", { name }).filter({ visible: true }).first();
        reopenViewer = async () => { await opener.click(); await page.getByRole("button", { name: "Close" }).last().waitFor(); await page.waitForTimeout(300); };
        await opener.scrollIntoViewIfNeeded();
        const column = await card(page, id).evaluate(el => { const r = el.getBoundingClientRect(); const v = (el.closest('[data-testid^="follow-up-view-"]') ?? document.body).getBoundingClientRect(); return r.left + r.width / 2 < v.left + v.width / 2 ? "left" : "right"; });
        await opener.click();
        await page.getByRole("button", { name: "Close" }).last().waitFor();
        await page.waitForTimeout(600);
        viewerResults.push({ shot, column, ...(await viewerHit(page)) });
      }, { after: async page => { const r = viewerResults.at(-1); if (r?.shot === shot) Object.assign(r, await viewerKeys(page, kind, reopenViewer)); } });
    }
  }
  await fs.writeFile(join(out, "cards.json"), JSON.stringify(results, null, 2));
  if (viewerResults.length) {
    await fs.writeFile(join(out, "card-viewer.json"), JSON.stringify(viewerResults, null, 2));
    const vf = viewerResults.filter(r => r.bad?.length || (r.keys && r.keys !== "ok"));
    log(`card viewer: ${viewerResults.length - vf.length}/${viewerResults.length} ok`);
    if (vf.length) throw new Error(`card viewer: ${vf.map(f => `${f.shot}: ${[...(f.bad ?? []), ...(f.keys === "ok" ? [] : f.keys ?? [])].join("; ")}`).join(" | ")}`);
  }
  const failed = results.filter(r => !r.ok);
  log(`cards: ${results.length - failed.length}/${results.length} guard checks passed`);
  if (failed.length) throw new Error(`cards guard: ${failed.map(f => `${f.shot}: ${f.bad.join("; ")}`).join(" | ")}`);
}

/**
 * The agent card's one header line (`--only agent-card`, invariant 135): who and their state on the left, Chat's ?, caption,
 * fold and Open chat on the right, in the main tab (1440x900), the side panel and a 390x844 phone, light and dark. One
 * agent working (stated steps, "2 of 4"), folded and with the ? open; one idle; a main agent with a contributor, then
 * switched to the contributor, and in the side panel beside the contributor's chat (so the main agent's Chat shows);
 * then everything asleep after a daemon restart. Each shot fails when the card draws a second header line (a "Chat"
 * title), the fold or Open chat is missing, a phone target is under 44 px, or the page scrolls sideways.
 */
async function agentCardShots({ shoot, call, seeded, restart }) {
  const TAB = { width: 1440, height: 900 };
  const spec = key => AC_STATES.find(s => s.key === key);
  const fold = page => page.getByRole("button", { name: /^Chat(,|$)/ }).filter({ visible: true }).first();
  // --agent-card-before: the same shots on the old code (two header lines); the checks only log there.
  const fail = msg => { if (argv.includes("--agent-card-before")) console.log(`before: ${msg}`); else throw new Error(msg); };
  const check = name => async (page, { folded = false, chat = true, phone = false } = {}) => {
    if (chat) {
      await fold(page).waitFor({ timeout: 60_000 });
      if (folded && (await fold(page).getAttribute("aria-expanded")) !== "false") await fold(page).click();
      if (!folded && (await fold(page).getAttribute("aria-expanded")) === "false") await fold(page).click();
      await page.waitForTimeout(900);
      // One header line: no "Chat" title left over from the old second line, in any visible card.
      // ("Chat" inside the fold button names it; a "Chat" outside any button is the old title line.)
      const titles = await page.evaluate(() => [...document.querySelectorAll("div, span")].filter(n => n.childElementCount === 0 && n.textContent === "Chat" && n.getClientRects().length && !n.closest('[role="button"]')).length);
      if (titles) fail(`${name}: the card still draws a "Chat" title line`);
      if (!await page.getByRole("button", { name: /^Open .*'s chat$/ }).filter({ visible: true }).count()) fail(`${name}: no Open chat button`);
      if (phone) for (const b of [fold(page), page.getByRole("button", { name: /^Open .*'s chat$/ }).filter({ visible: true }).first(), page.getByRole("button", { name: /^About (Chat|this section)$/ }).filter({ visible: true }).first()]) {
        const box = await b.boundingBox(); if (box && (box.width < 44 || box.height < 44)) fail(`${name}: a header target is ${Math.round(box.width)}x${Math.round(box.height)}`);
      }
    } else await page.waitForTimeout(1500);
    if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`);
  };
  // A workspace with a contributor opens on whichever agent Paseo shows first: wait for either agent's prompt.
  const openWs = async (page, s) => {
    const row = page.getByText(s.title, { exact: true }).first();
    for (let i = 0; i < 4 && !await row.isVisible().catch(() => false); i++) { const more = page.getByText("Show more", { exact: true }).filter({ visible: true }).first(); if (!await more.isVisible().catch(() => false)) break; await more.click(); }
    await row.click({ timeout: 30000 });
    await [s.prompt, ...(s.helpers ?? []).map(h => h.prompt)].map(t => page.getByText(t).first()).reduce((a, b) => a.or(b)).first().waitFor();
  };
  const tab = (s, phone = false) => async page => {
    await page.setViewportSize(TAB); await openWs(page, s);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    if (phone) await page.setViewportSize(PHONE);
  };
  // `agentTab`: the agent tab to put the side panel beside (a contributor's), by its title.
  const panel = (s, agentTab = null) => async page => {
    await page.setViewportSize(TAB); await openWs(page, s);
    if (agentTab) { await page.mouse.move(900, 600); await page.getByText(agentTab).last().click({ force: true }); await page.waitForTimeout(800); }
    await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
    await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
    await page.locator('[data-testid="follow-up-view-panel"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
  };
  const crew = seeded.workspaces.find(w => w.key === "ac-crew");
  const helper = crew?.helpers?.[0];
  const hint = async page => { const q = page.getByRole("button", { name: /^About (Chat|this section)$/ }).filter({ visible: true }).first(); await q.hover(); await page.waitForTimeout(400); };
  const toHelper = async page => { await page.getByRole("button", { name: /Writing the ledger fixtures/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(1200); };
  const shots = asleep => [
    [`solo-working`, TAB, async page => { await tab(spec("ac-solo"))(page); await page.getByText("Capping the retry gap").filter({ visible: true }).first().waitFor({ timeout: 60_000 }); await check("solo-working")(page); }],
    [`solo-folded`, TAB, async page => { await tab(spec("ac-solo"))(page); await check("solo-folded")(page, { folded: true }); }],
    [`solo-hint`, TAB, async page => { await tab(spec("ac-solo"))(page); await check("solo-hint")(page); page.keepPointer = true; await hint(page); }],
    [`solo-phone`, PHONE, async page => { await tab(spec("ac-solo"), true)(page); await check("solo-phone")(page, { phone: true }); }],
    [`solo-phone-folded`, PHONE, async page => { await tab(spec("ac-solo"), true)(page); await check("solo-phone-folded")(page, { phone: true, folded: true }); }],
    [`solo-panel`, TAB, async page => { await panel(spec("ac-solo"))(page); await check("solo-panel")(page, { chat: false }); }],
    [`idle`, TAB, async page => { await tab(spec("ac-quiet"))(page); await check("idle")(page); }],
    [`idle-phone`, PHONE, async page => { await tab(spec("ac-quiet"), true)(page); await check("idle-phone")(page, { phone: true }); }],
    ...(helper ? [
      [`crew`, TAB, async page => { await tab(spec("ac-crew"))(page); await check("crew")(page); }],
      [`crew-switched`, TAB, async page => { await tab(spec("ac-crew"))(page); await check("crew-switched")(page); await toHelper(page); await check("crew-switched")(page); }],
      [`crew-panel`, TAB, async page => { await panel(spec("ac-crew"), helper.title)(page); await check("crew-panel")(page); }],
      [`crew-phone`, PHONE, async page => { await tab(spec("ac-crew"), true)(page); await check("crew-phone")(page, { phone: true }); }],
    ] : []),
  ].filter(([name]) => !asleep || ["solo-working", "solo-phone", "crew"].includes(name)).map(([name, size, drive]) => [asleep ? name.replace("solo-working", "solo").concat("-asleep") : name, size, drive]);
  for (const theme of ["light", "dark"]) for (const [name, size, drive] of shots(false)) await shoot(`ac-${name}-${theme}`, size, theme, drive);
  await restart();
  for (const theme of ["light", "dark"]) for (const [name, size, drive] of shots(true)) await shoot(`ac-${name}-${theme}`, size, theme, drive);
}
/**
 * The workspace view (`--only workspace-view`, one-workspace-view): one view in Home's pane, the side panel and the main
 * tab, every width tier (Home's pane at 430, 600, 820 and 1280; the tab at about 850, 1000, 1250 and 1900; the side
 * panel), light and dark, and the phone. Each shot reads the view's own width and fails when its tier's column count
 * or the Chat section are missing, or the page scrolls sideways.
 */
async function workspaceViewShots({ shoot, call, seeded, cli, plugin }) {
  const spec = WORKSPACES.find(w => w.key === "billing");
  const agent = seeded.workspaces.find(w => w.key === "billing").agentId;
  const view = (page, place) => page.locator(`[data-testid="follow-up-view-${place}"]`).filter({ visible: true }).first();
  const check = (name, place) => async page => {
    const v = view(page, place); await v.waitFor({ timeout: 60_000 });
    // Beside the main agent's own chat the side panel leaves Chat out (a-chat-beside-isn-t-repeated).
    if (place === "panel") { await page.waitForTimeout(1500); if (await v.getByRole("button", { name: /^Chat(,|$)/ }).filter({ visible: true }).count()) throw new Error(`${name}: Chat shows beside its own agent's chat`); }
    else await page.getByRole("button", { name: /^Chat(,|$)/ }).filter({ visible: true }).first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(800);
    const width = Math.round((await v.boundingBox()).width);
    console.log(`${name}: ${place} view ${width}px wide`);
    if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`);
  };
  const homePane = async (page, want) => {
    await openHome(page); await (await homeRow(page, "Billing retries")).click();
    const split = await page.locator('[data-testid="follow-up-home-split"]').boundingBox();
    const fraction = Math.min(0.8, Math.max(0.2, want / split.width));
    await actPlanned(call, agent, "set_display", { values: { home_detail_fraction: Number(fraction.toFixed(3)) } });
    // The width applies on the next load (Home reads Display once as it opens).
    await page.waitForTimeout(800); await openHome(page); await (await homeRow(page, "Billing retries")).click();
  };
  for (const theme of ["light", "dark"]) {
    // Home's list keeps its minimum width, so the wider panes need a wider window.
    for (const [want, width] of [[430, 1440], [600, 1440], [820, 1720], [1280, 2140]]) {
      const size = { width, height: 1000 };
      await shoot(`wv-home-${want}-${theme}`, size, theme, async page => { await page.setViewportSize(size); await homePane(page, want); await check(`wv-home-${want}`, "home")(page); });
    }
    await shoot(`wv-panel-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => {
      await page.setViewportSize({ ...DESKTOP, height: 1000 });
      await openChat(page, spec.title, spec.prompt);
      // The header button opens the tab; the side panel is its own command.
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
      await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
      await check("wv-panel", "panel")(page);
    });
    // The tab is the window less Paseo's sidebar (320).
    for (const width of [1170, 1320, 1570, 2220]) {
      await shoot(`wv-tab-${width}-${theme}`, { width, height: 1000 }, theme, async page => {
        await page.setViewportSize({ width, height: 1000 });
        await openChat(page, spec.title, spec.prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        await check(`wv-tab-${width}`, "tab")(page);
      });
    }
    await shoot(`wv-home-phone-${theme}`, PHONE, theme, async page => {
      await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, "Billing retries")).click();
      await check("wv-home-phone", "home")(page);
    });
  }
  // 2.6.0's notes image (`--shot '^notes-view'`): the workspace view in its tab, window 1440 wide, from the
  // top; CHANGELOG.md pins it to a commit, never main. Last, as the installed copy says 2.6.0 for it (the header shows
  // the version, and a notes image never shows a prerelease), then goes back.
  const installed = (await cli("plugin", "ls")).find(row => row.id === "follow-up")?.path ?? plugin;
  const pkgPath = join(installed, "package.json"); const pkgText = await fs.readFile(pkgPath, "utf8");
  const setVersion = async version => {
    await fs.writeFile(pkgPath, JSON.stringify({ ...JSON.parse(pkgText), version }, null, 2)); await cli("plugin", "reload", "follow-up");
    let seen = null;
    await until(() => `the ${version} worker (it reports ${seen})`, async () => (seen = (await call("follow.release-notes", {}).catch(() => ({ version: null }))).version) === version, { tries: 120, every: 500 });
  };
  const notesView = !argv.includes("--shot") || new RegExp(argv[argv.indexOf("--shot") + 1]).test("notes-view");
  if (notesView) await setVersion("2.6.0");
  await shoot("notes-view", { width: 1440, height: 900 }, "dark", async page => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openChat(page, spec.title, spec.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await check("notes-view", "tab")(page); await page.waitForTimeout(1500);
    const b = await view(page, "tab").boundingBox();
    // Down to the question's More context: a full-height crop filled What's new's whole first screen at 1440.
    return { x: b.x, y: b.y, width: b.width, height: Math.min(512, b.height) };
  }, { scale: 2 });
  if (notesView) await setVersion(JSON.parse(pkgText).version);
  await actPlanned(call, agent, "set_display", { values: { home_detail_fraction: 0.42 } });
}
/**
 * Needs-you rows (`--only needs-you-rows`, invariant 249 one-ask-reads-the-same-everywhere, PR #498), review only:
 * acme-coupon-expiry's Done check is answered, then asked again (the new check out with its agent); acme-invoice-pdf's
 * main agent gets a note from its Letterhead assets agent and works on; the six backlog workspaces turn Auto-send on
 * over conflicts they already had; Display's Project filter hides the ops project. Then Home at 1440 (folded and with the backlog line open), Home's detail pane on
 * acme-reminder-emails' Action brief, Follow-up's sidebar view, Home on a 390 phone, and the new workspace view as a
 * tab (acme-shipping-rules, acme-invoice-pdf) and as the side panel (acme-invoice-pdf), light and dark, each in the full
 * Paseo window. Logs every Needs-you count and row line it can read; fails only on sideways scroll, so the same set
 * records main's UI as "before".
 */
async function needsYouRowsShots({ shoot: shootAny, call, seeded, home }) {
  const shoot = (name, vp, theme, drive) => shootAny(name, vp, theme, drive, { init: () => { try { localStorage.setItem("@paseo:plugin-execution-approval-bypass", "true"); } catch { /* none */ } } });
  const ws = key => seeded.workspaces.find(w => w.key === key);
  const spec = key => NEEDS_YOU_ROWS_STATES.find(w => w.key === key);
  const workspace = async id => (await call("follow.list", {})).workspaces.find(x => x.id === id);
  const setScript = async (agentId, steps) => {
    const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8"));
    scripts[`agent:${agentId}`] = steps;
    await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
  };
  // 2. The Done check: sent, answered without a declaration (doneCheckResult), then Ask again (retry_batch), whose
  // new check stays out while the agent works on it.
  const finish = ws("nr-finish");
  let check = null;
  await until("acme-coupon-expiry's Done check", async () => {
    await call("follow.refresh", {});
    check = (await workspace(finish.workspaceId))?.batches.find(b => b.tasks.some(t => t.kind === "completion") && ["pending", "sending", "sent"].includes(b.state));
    return !!check;
  }, { tries: 120, every: 500 });
  // The agent answers the check through acknowledge_batch, as the check message asks, without declaring Done.
  await setScript(finish.agentId, [rpc("follow.acknowledge", { batchId: check.id, outcome: "completed", result: "Not yet: the email telling customers their code expired isn't written." }),
    msg("Not yet: the email telling customers their code expired isn't written.")]);
  if (check.state === "pending") await call("follow.send", { workspaceId: finish.workspaceId, batchId: check.id });
  let settled = null;
  await until("acme-coupon-expiry's check answered", async () => {
    const w = await workspace(finish.workspaceId);
    settled = w?.doneCheckResult ?? null;
    return !!settled && (await client.fetchAgent(finish.agentId)).agent?.status === "idle";
  }, { tries: 240, every: 500 });
  log(`nr-finish: Done check answered (${JSON.stringify(settled)})`);
  await setScript(finish.agentId, [think("Write the expiry email, then check the workspace again."), { hold: true }]);
  await call("follow.control", { workspaceId: finish.workspaceId, retryBatchId: settled.batchId });
  await until("acme-coupon-expiry's check out again", async () => {
    const w = await workspace(finish.workspaceId);
    const out = w?.batches.filter(b => b.tasks.some(t => t.kind === "completion")).at(-1);
    return !w?.doneCheckResult && ["sending", "sent"].includes(out?.state);
  }, { tries: 120, every: 500 });
  // 5. Another agent's note to acme-invoice-pdf's main agent (Paseo's envelope), which works on while its review ask stays open.
  const review = ws("nr-review");
  const helper = review.helpers[0];
  await setScript(review.agentId, [think("Swap the logo in the PDF template for the exported files."), bash("pnpm test invoices/pdf", "pass 14"), { hold: true }]);
  await client.sendMessage(review.agentId, `<paseo-system kind="agent-message" source-agent-id="${helper.agentId}" source-agent-title="${helper.title}">\nThe logo is exported as logo.svg and logo@2x.png in assets/brand; the PDF can use the SVG.\n</paseo-system>`, { messageId: "shots-nr-review-helper-note" });
  await until("acme-invoice-pdf working on the note", async () => ["running", "initializing"].includes((await client.fetchAgent(review.agentId)).agent?.status), { tries: 120, every: 500 });
  // 3. The fresh-install backlog: each workspace's conflict repair is already waiting when Auto-send comes on.
  for (const [i] of NEEDS_YOU_ROWS_BACKLOG.entries()) {
    const w = ws(`nr-bl-${i + 1}`);
    await until(`${w.title}'s repair`, async () => { await call("follow.refresh", {}); return !!(await workspace(w.workspaceId))?.batches.some(b => b.state === "pending"); }, { tries: 120, every: 500 });
    await call("follow.control", { workspaceId: w.workspaceId, enable_auto_sends: true });
  }
  // The baseline is taken on the workspace's next full pass. follow.refresh doesn't wait, and a refresh that arrives
  // while another pass runs folds into it (Engine.tick), so refresh one workspace still missing it per try.
  let missingBase = [];
  await until(() => `the backlog's baseline (missing ${missingBase.join(", ")})`, async () => {
    const list = (await call("follow.list", {})).workspaces;
    missingBase = NEEDS_YOU_ROWS_BACKLOG.map((_, i) => ws(`nr-bl-${i + 1}`)).filter(w => !list.find(x => x.id === w.workspaceId)?.autoSendsBaseline?.keys?.length);
    if (missingBase.length) await call("follow.refresh", { workspaceId: missingBase[0].workspaceId });
    missingBase = missingBase.map(w => w.title);
    return !missingBase.length;
  }, { tries: 240, every: 1000 });
  // 1. Display's Project filter keeps app and web, so acme-nightly-export's question (ops) is hidden: every Needs-you
  // count should leave it out. (A background workspace has no main agent Follow-up can activate, so a filter stands in.)
  await actPlanned(call, review.agentId, "set_display", { values: { home_view: { projects: ["app", "web"] } } });
  await inboxTicks(null, 2);
  const rows = (await call("follow.inbox-list", {})).rows.filter(r => r.needs);
  log(`nr: flagged agent rows: ${rows.map(r => `${r.workspaceTitle ?? r.title} (${r.status}, ${r.needs.reasons.map(x => x.reason).join("+")}${r.brief ? `, ${r.brief.kind}` : ""})`).join("; ")}`);

  const size = { ...DESKTOP, height: 1000 };
  const park = async (page, vp) => { page.keepPointer = true; await page.mouse.move(Math.round(vp.width / 2), 6); await page.waitForTimeout(500); };
  // Every number and Needs-you line the page shows: the strip, group headers, the sidebar's badges, row lines.
  const report = async (page, name) => {
    const seen = await page.evaluate(() => [...document.querySelectorAll("[aria-label]")].filter(el => el.getClientRects().length)
      .map(el => el.getAttribute("aria-label")).filter(l => /needs you|repairs? waiting|running|No ask stated|checking|#\d+/i.test(l)).slice(0, 40));
    log(`${name}: ${[...new Set(seen)].join(" | ") || "nothing labelled"}`);
    if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`);
  };
  // a-row-never-clips-a-chip: no drawn chip is cut by its rail, and no row's chips, "+N" or running mark is drawn over
  // its time (rowchips' CDP measure), on Home, the sidebar view and a phone. Phones draw no rail (chips sit on their
  // own line under the row's words), so there a rail cuts nothing; the time is still checked.
  const clipCheck = async (page, name) => {
    const rows = await cdpRowChips(page, { rowsWithTime: true });
    const sidebar = rows.filter(r => r.row.x2 <= 400).length;
    const checks = [
      ["no visible chip is cut by its rail", rows.filter(r => r.cut.length).map(r => ({ row: r.label, cut: r.cut }))],
      [`no row's chips, "+N" or running mark covers its time`, rows.filter(r => r.overTime.length).map(r => ({ row: r.label, over: r.overTime }))],
    ];
    for (const [what, bad] of checks) {
      const okay = rows.length > 0 && !bad.length;
      if (!okay) failures.push(`needs-you-rows: ${name}: ${what}`);
      log(`${name} check ${okay ? "ok" : "FAILED"}: ${what} ${JSON.stringify({ rows: rows.length, sidebarRows: sidebar, rails: rows.filter(r => r.total).length, running: rows.filter(r => r.running).length, more: rows.filter(r => r.moreBox).length, bad })}`);
    }
  };
  // A workspace opens on whichever agent tab Paseo picks; the main agent's tab holds its prompt.
  const openWorkspace = async (page, key) => {
    const s = spec(key);
    await page.getByText(s.title, { exact: true }).first().click({ timeout: 30_000 });
    const prompt = page.getByText(s.prompt).filter({ visible: true }).first();
    if (!await prompt.waitFor({ timeout: 5000 }).then(() => true, () => false)) {
      for (const el of await page.getByText(s.title, { exact: true }).filter({ visible: true }).all()) {
        const b = await el.boundingBox(); if (b && b.x > 400 && b.y > 46 && b.y < 95) { await el.click(); break; }
      }
      // A long chat (acme-invoice-pdf's, after the other agent's note) scrolls its first prompt out of view.
      await prompt.waitFor({ timeout: 8000 }).catch(() => page.waitForTimeout(1500));
    }
  };
  const sidebarView = async (page, on) => {
    await page.goto(`${ORIGIN}/settings/sidebar`);
    await page.getByText("Default view", { exact: true }).first().click();
    await page.getByText(on ? "Follow-up: Needs you" : "Workspaces", { exact: true }).last().click();
  };
  for (const theme of ["light", "dark"]) {
    await shoot(`nr-home-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openHome(page);
      await (await homeRow(page, spec("nr-chip").title)).waitFor(); await park(page, size); await report(page, `nr-home-1440-${theme}`); await clipCheck(page, `nr-home-1440-${theme}`);
    });
    await shoot(`nr-home-backlog-open-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openHome(page);
      await (await homeRow(page, spec("nr-chip").title)).waitFor();
      const line = page.getByText(/repairs? waiting for your OK/).filter({ visible: true }).first();
      if (await line.waitFor({ timeout: 5000 }).then(() => true, () => false)) { await line.click(); await page.waitForTimeout(800); } else log(`nr-home-backlog-open-1440-${theme}: no backlog line`);
      await park(page, size); await report(page, `nr-home-backlog-open-1440-${theme}`);
    });
    await shoot(`nr-home-action-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openHome(page);
      await (await homeRow(page, spec("nr-action").title)).click();
      await page.getByText("Check the reminder emails in production after #479").filter({ visible: true }).first().waitFor({ timeout: 30_000 }).catch(() => log(`nr-home-action-1440-${theme}: the Action brief's ask isn't on screen`));
      await page.waitForTimeout(1500); await park(page, size); await report(page, `nr-home-action-1440-${theme}`);
      const done = await page.getByRole("button", { name: /^Done\b/ }).filter({ visible: true }).count();
      log(`nr-home-action-1440-${theme}: ${done} visible Done button(s)`);
    });
    await shoot(`nr-sidebar-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await sidebarView(page, true); await openHome(page);
      await page.getByTestId("plugin-sidebar-view").getByRole("button", { name: new RegExp(`^${spec("nr-chip").title}`) }).first().waitFor({ timeout: 60_000 });
      await park(page, size); await report(page, `nr-sidebar-1440-${theme}`); await clipCheck(page, `nr-sidebar-1440-${theme}`);
    });
    await shoot(`nr-phone-390-${theme}`, PHONE, theme, async page => {
      await openHome(page); await page.setViewportSize(PHONE);
      await (await homeRow(page, spec("nr-chip").title)).waitFor(); await page.waitForTimeout(600); await report(page, `nr-phone-390-${theme}`); await clipCheck(page, `nr-phone-390-${theme}`);
    });
  }
  // Trial pauses: its row keeps "#341" in the Action's words, on Home at 1440 and on a phone.
  const trialRow = async page => { const row = await homeRow(page, spec("nr-trial").title); await row.waitFor(); await row.scrollIntoViewIfNeeded(); return row; };
  for (const theme of ["light", "dark"]) {
    await shoot(`nr-trial-home-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openHome(page); const row = await trialRow(page);
      log(`nr-trial-home-1440-${theme}: row "${(await row.getAttribute("aria-label")) ?? (await row.textContent())}"`);
      await park(page, size); await report(page, `nr-trial-home-1440-${theme}`);
    });
    await shoot(`nr-trial-phone-390-${theme}`, PHONE, theme, async page => {
      await openHome(page); await page.setViewportSize(PHONE); const row = await trialRow(page); await page.waitForTimeout(600);
      log(`nr-trial-phone-390-${theme}: row "${(await row.getAttribute("aria-label")) ?? (await row.textContent())}"`);
      await report(page, `nr-trial-phone-390-${theme}`);
    });
  }
  // The new workspace view (Display enable_new_workspace_view), on through set_display as an agent's would; off after.
  const setView = on => actPlanned(call, review.agentId, "set_display", { values: { enable_new_workspace_view: on } });
  // view-r's packed workspace (Retry failed card payments at checkout), set up as viewRShots does: the spec and its cards.
  const packed = seeded.workspaces.find(w => w.key === R_STATES[0].key);
  await writeCardFixtures(join(tmpdir(), "follow-up-shots-fixture", "app"));
  await call("follow.workspace-spec", { workspaceId: packed.workspaceId, action: "set", url: "https://docs.acme.dev/payments/checkout-retry-spec", title: "Checkout retry spec" });
  for (let i = 0; i < 60; i++) { const w = (await call("follow.get", { workspaceId: packed.workspaceId }))?.workspace; if ((w?.questions ?? []).filter(q => !q.answer).length >= 3 && (w?.obligations ?? []).length >= 4) break; await new Promise(r => setTimeout(r, 1000)); }
  const clock = JSON.parse(await fs.readFile(clockFile, "utf8")); const nowFake = Math.round(clock.fake + (Date.now() - clock.real) * clock.rate);
  for (const [id, title, hours, blocks] of [...R_CARDS()].sort((a, b) => b[2] - a[2])) {
    await setDaemonClock(nowFake - Math.round(hours * 3600_000));
    await call("follow.show", { agentId: packed.agentId, id, title, blocks });
  }
  await setDaemonClock(nowFake);
  await setView(true);
  const index = page => page.locator('[data-testid="follow-up-index"]').filter({ visible: true }).first();
  const sections = async (page, name) => {
    const heads = await index(page).getByRole("button").evaluateAll(els => els.map(el => el.getAttribute("aria-label") ?? el.textContent ?? "").filter(Boolean).slice(0, 14));
    log(`${name}: index ${heads.join(" | ") || "empty"}`);
    const header = await page.getByText(/\bneeds? you\b/i).filter({ visible: true }).allTextContents().catch(() => []);
    log(`${name}: "need you" texts ${JSON.stringify([...new Set(header)].slice(0, 6))}`);
  };
  const asTab = (key, name, theme) => shoot(name, size, theme, async page => {
    await page.setViewportSize(size); await openWorkspace(page, key);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await page.locator('[data-testid="follow-up-view-tab"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
    await index(page).waitFor({ timeout: 60_000 }); await page.waitForTimeout(2000); await park(page, size);
    await sections(page, name); await report(page, name);
  });
  // The packed workspace's default tab and phone (Needs you: Send 2 repairs and #2152's conflict), as viewRShots shoots them.
  const reader = page => page.locator('[data-testid="follow-up-reader"]').filter({ visible: true }).first();
  for (const theme of ["light", "dark"]) {
    await shoot(`nr-r-default-tab-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await page.getByText(R_STATES[0].title, { exact: true }).first().click({ timeout: 30_000 }); await page.waitForTimeout(1500);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.locator('[data-testid="follow-up-view-tab"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 }); await page.waitForTimeout(2500);
      await reader(page).getByRole("radio", { name: /^A\. / }).first().waitFor({ timeout: 20_000 }).catch(() => log(`nr-r-default-tab-1440-${theme}: Q1's options not on screen`));
      await park(page, size); await sections(page, `nr-r-default-tab-1440-${theme}`); await report(page, `nr-r-default-tab-1440-${theme}`);
    });
    await shoot(`nr-r-default-phone-390-${theme}`, PHONE, theme, async page => {
      await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, R_STATES[0].title)).click();
      await page.locator('[data-testid="follow-up-view-home"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 }); await page.waitForTimeout(2000);
      await sections(page, `nr-r-default-phone-390-${theme}`); await report(page, `nr-r-default-phone-390-${theme}`);
    });
  }
  // f. A Send row that carries a brief folded into it (Follow-up's own "Merge conflict to fix on #N" review brief rides on
  // the conflict repair's Send row): the reader shows the brief's words under the Send head (follow-up-r-folded-brief).
  // No seed here reaches it yet: view-r's packed workspace has the "Merge conflict to fix on #2152" flag, but its agent's
  // own "Nothing needed" brief wins, so nothing folds; a conflict with no ask of the agent's own (tried) is never flagged,
  // and a backlog conflict has no flag. So this shot opens the Send row and says whether the words are there (no fail).
  const foldCandidates = [{ title: R_STATES[0].title, agentId: packed.agentId, tag: "" }];
  const inbox = (await call("follow.inbox-list", {})).rows;
  for (const f of foldCandidates) {
    const r = inbox.find(x => x.agentId === f.agentId);
    log(`nr-r-send-reader: ${f.title}: row ${JSON.stringify(r ? { status: r.status, needs: r.needs?.reasons.map(x => `${x.reason}:${x.detail ?? ""}`) ?? null, brief: r.brief ? { kind: r.brief.kind, source: r.brief.source, ask: r.brief.ask?.ask ?? r.brief.ask } : null } : null)}`);
  }
  for (const theme of ["light", "dark"]) {
    let found = false;
    for (const [i, f] of foldCandidates.entries()) {
      if (found) break;
      const name = `nr-r-send-reader-${f.tag}1440-${theme}`;
      await shoot(name, size, theme, async page => {
        await page.setViewportSize(size);
        if (f.key) await openWorkspace(page, f.key); else { await page.getByText(f.title, { exact: true }).first().click({ timeout: 30_000 }); await page.waitForTimeout(1500); }
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        await index(page).waitFor({ timeout: 60_000 }); await page.waitForTimeout(1500);
        await index(page).getByText(/^Send \d+ repairs?/).first().click({ timeout: 20_000 });
        await reader(page).getByText(/^Send \d+ repairs?/).first().waitFor({ timeout: 20_000 });
        const words = reader(page).locator('[data-testid="follow-up-r-folded-brief"]').filter({ visible: true }).first();
        found = await words.waitFor({ timeout: 10_000 }).then(() => true, () => false);
        const text = found ? (await words.textContent())?.trim() : null;
        log(`${name}: ${found ? "the folded brief's words under the Send row" : "no folded brief under the Send row"} ${JSON.stringify({ text })}`);
        await page.waitForTimeout(800); await park(page, size); await sections(page, name);
      });
    }
    log(`nr-r-send-reader-1440-${theme}: ${found ? "a reader shows the folded brief's words under its Send row" : "NOT REACHED: no seed folds a brief into a Send row"}`);
  }
  for (const theme of ["light", "dark"]) {
    await asTab("nr-decision", `nr-newview-decision-tab-1440-${theme}`, theme);
    await asTab("nr-review", `nr-newview-review-tab-1440-${theme}`, theme);
    await asTab("nr-trial", `nr-newview-trial-tab-1440-${theme}`, theme);
    await shoot(`nr-newview-trial-panel-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openWorkspace(page, "nr-trial");
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
      await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
      await page.locator('[data-testid="follow-up-view-panel"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await index(page).waitFor({ timeout: 60_000 }); await page.waitForTimeout(2000); await park(page, size);
      await sections(page, `nr-newview-trial-panel-1440-${theme}`); await report(page, `nr-newview-trial-panel-1440-${theme}`);
    });
    await shoot(`nr-newview-review-panel-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openWorkspace(page, "nr-review");
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
      await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
      const panel = page.locator('[data-testid="follow-up-view-panel"]').filter({ visible: true }).first();
      await panel.waitFor({ timeout: 60_000 });
      await index(page).waitFor({ timeout: 60_000 }); await page.waitForTimeout(2000);
      // The panel's chat, down to the other agent's note.
      const note = panel.getByText(/logo is exported/).first();
      if (await note.count()) await note.scrollIntoViewIfNeeded().catch(() => {}); else log(`nr-newview-review-panel-1440-${theme}: the note isn't in the panel`);
      const from = await panel.getByText(/From /).allTextContents().catch(() => []);
      log(`nr-newview-review-panel-1440-${theme}: sender lines ${JSON.stringify(from.slice(0, 4))}`);
      await page.waitForTimeout(600); await park(page, size); await sections(page, `nr-newview-review-panel-1440-${theme}`); await report(page, `nr-newview-review-panel-1440-${theme}`);
    });
  }
  await setView(false);
}
/**
 * Chore cards (`--only chore-cards`, invariant 252 plain-words-are-drawn-never-stored), review only: Home's Needs you at
 * 1440 and on a 390 phone, each card in Home's detail pane at both widths, and the new workspace view's reader for the
 * waiting Done check. Selects rows by workspace title only, so the same shot records the base's words as "before".
 */
async function choreCardShots({ shoot: shootAny, call, seeded, home }) {
  const shoot = (name, vp, theme, drive) => shootAny(name, vp, theme, drive, { init: () => { try { localStorage.setItem("@paseo:plugin-execution-approval-bypass", "true"); } catch { /* none */ } } });
  const ws = key => seeded.workspaces.find(w => w.key === key);
  const spec = key => CHORE_STATES.find(w => w.key === key);
  const workspace = async id => (await call("follow.list", {})).workspaces.find(x => x.id === id);
  const setScript = async (agentId, steps) => {
    const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8"));
    scripts[`agent:${agentId}`] = steps;
    await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
  };
  const idle = async id => (await client.fetchAgent(id)).agent?.status === "idle";
  const queued = async (key, kind) => {
    let batch = null;
    await until(`${key}'s ${kind}`, async () => {
      await call("follow.refresh", {});
      batch = (await workspace(ws(key).workspaceId))?.batches.find(b => b.state === "pending" && b.tasks.some(t => t.kind === kind));
      return !!batch;
    }, { tries: 120, every: 500 });
    return batch;
  };
  // Send the queued message, then answer it as its agent would (acknowledge_batch).
  const answered = async (key, kind, answer) => {
    const w = ws(key), batch = await queued(key, kind);
    await setScript(w.agentId, [msg("Checked.")]);
    await call("follow.send", { workspaceId: w.workspaceId, batchId: batch.id });
    await until(`${key} sent`, async () => ["sent", "sending"].includes((await workspace(w.workspaceId))?.batches.find(b => b.id === batch.id)?.state), { tries: 120, every: 500 });
    await call("follow.acknowledge", { agentId: w.agentId, batchId: batch.id, ...answer });
    await until(`${key} answered`, () => idle(w.agentId), { tries: 120, every: 500 });
  };
  await queued("cc-waiting", "completion");
  await answered("cc-blocked", "completion", { outcome: "blocked", result: "The release note for the new expiry rule isn't written, and I can't publish it." });
  await answered("cc-settled", "completion", { outcome: "completed", result: "Not yet: the plan rename still needs the help page update." });
  await answered("cc-person", "conflict", { outcome: "blocked", humanOnly: true, result: "Both sides changed the storage region. Only its owner can pick one." });
  await answered("cc-stuck", "conflict", { outcome: "blocked", result: "The conflict needs a database login I don't have." });
  // The developer's Stop on a running turn pauses the workspace. Past Follow-up's own send window, so it reads as a Stop.
  const paused = ws("cc-paused");
  await setScript(paused.agentId, [think("Reproduce the webhook retry first."), { hold: true }]);
  await client.sendMessage(paused.agentId, "Try the retry once more.");
  await until("cc-paused running", async () => (await client.fetchAgent(paused.agentId)).agent?.status === "running", { tries: 120, every: 500 });
  await new Promise(r => setTimeout(r, 20_000));
  await client.cancelAgent(paused.agentId);
  await until("cc-paused held", async () => { await call("follow.refresh", {}); return !!(await workspace(paused.workspaceId))?.hold; }, { tries: 120, every: 500 });
  await inboxTicks(null, 2);
  const size = { ...DESKTOP, height: 1000 };
  const park = async (page, vp) => { page.keepPointer = true; await page.mouse.move(Math.round(vp.width / 2), 6); await page.waitForTimeout(500); };
  const noOverflow = async (page, name) => { if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`); };
  const report = async (page, name) => {
    const seen = await page.evaluate(() => [...document.querySelectorAll("[aria-label]")].filter(el => el.getClientRects().length).map(el => el.getAttribute("aria-label"))
      .filter(l => /finish|confirm|check|agent|paused|repair|blocked|person|fix/i.test(l)).slice(0, 60));
    log(`${name}: ${[...new Set(seen)].join(" | ") || "nothing labelled"}`);
    await noOverflow(page, name);
  };
  // The settled check asks nothing, so its row sits in Quiet, folded by default (and by project): open the folds first.
  const rowOf = async (page, key) => {
    if (key === "cc-settled") {
      const fold = page.getByRole("button", { name: /^Quiet, \d+\. (Expand|Collapse)$/i }).filter({ visible: true }).first();
      await fold.waitFor(); if (await fold.getAttribute("aria-expanded") !== "true") await fold.click(); await page.waitForTimeout(300);
      const project = page.getByRole("button", { name: new RegExp(`^${spec(key).project}, \\d+\\. Expand$`) }).filter({ visible: true }).first();
      if (await project.count()) { await project.click(); await page.waitForTimeout(300); }
    }
    const row = await homeRow(page, spec(key).title); await row.scrollIntoViewIfNeeded(); return row;
  };
  await shoot("cc-home-1440", size, "light", async page => { await page.setViewportSize(size); await openHome(page); await (await homeRow(page, spec("cc-waiting").title)).waitFor(); await page.waitForTimeout(1500); await park(page, size); await report(page, "cc-home-1440"); });
  await shoot("cc-home-390", PHONE, "light", async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, spec("cc-waiting").title)).waitFor(); await page.waitForTimeout(1500); await report(page, "cc-home-390"); });
  for (const key of ["cc-waiting", "cc-blocked", "cc-person", "cc-stuck", "cc-paused", "cc-settled"]) {
    await shoot(`${key}-1440`, size, "light", async page => { await page.setViewportSize(size); await openHome(page); await (await rowOf(page, key)).click(); await page.waitForTimeout(2500); await park(page, size); await report(page, `${key}-1440`); });
    await shoot(`${key}-390`, PHONE, "light", async page => { await openHome(page); await page.setViewportSize(PHONE); await (await rowOf(page, key)).click(); await page.waitForTimeout(2500); await report(page, `${key}-390`); });
  }
  // The new workspace view: the waiting check's row in the index and its reader.
  const setView = on => actPlanned(call, ws("cc-waiting").agentId, "set_display", { values: { enable_new_workspace_view: on } });
  await setView(true);
  for (const [vp, tag] of [[size, "1440"], [PHONE, "390"]]) {
    await shoot(`cc-newview-waiting-${tag}`, vp, "light", async page => {
      await openHome(page); await page.setViewportSize(vp); await (await homeRow(page, spec("cc-waiting").title)).click(); await page.waitForTimeout(2500);
      const row = page.locator('[data-testid="follow-up-index"]').filter({ visible: true }).first().getByRole("button", { name: /finish/i }).filter({ hasNotText: "Needs you" }).first();
      if (await row.waitFor({ timeout: 10_000 }).then(() => true, () => false)) { await row.click(); await page.waitForTimeout(1200); } else log(`cc-newview-waiting-${tag}: no row`);
      if (tag === "1440") await park(page, vp);
      await report(page, `cc-newview-waiting-${tag}`);
    });
  }
  await setView(false);
}
/**
 * Running and needs you at once (`--only running-needs`, invariant 240 running-and-needs-you-are-separate), review only:
 * acme-refunds asks for a review while its main agent and a second root agent run, so its Needs-you row says
 * "· 2 running" and the second agent's Working row folds into it; acme-invoices' PR is ready to merge while its agent
 * runs ("· 1 running"); acme-tax-rates needs you and is idle (no mark); acme-search is a plain Working row and
 * acme-webhooks waits. Home at 1440, Follow-up's sidebar view, the workspace view as the side panel and as a tab for
 * acme-refunds, and Home on a 390 phone, light and dark, each in the full Paseo window. Logs each surface's marks
 * ("N running" after a row's line); fails only on sideways scroll, so the same shot records main's UI as "before".
 */
async function runningNeedsShots({ shoot: shootAny, call, seeded, home }) {
  // Paseo 0.19 asks "Allow plugin in this app?" in a fresh browser (invariant 214); the developer has allowed Follow-up.
  const shoot = (name, vp, theme, drive) => shootAny(name, vp, theme, drive, { init: () => { try { localStorage.setItem("@paseo:plugin-execution-approval-bypass", "true"); } catch { /* none */ } } });
  const busy = seeded.workspaces.find(w => w.key === "rn-busy");
  const spec = RUNNING_NEEDS_STATES.find(w => w.key === "rn-busy");
  // The second agent messages the main agent, which works again while its review ask stays open: another agent's
  // message (Paseo's envelope) never clears a flag, as the developer's own message would.
  const helper = busy.helpers[0];
  const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8"));
  scripts[`agent:${busy.agentId}`] = [think("Wire the refund ledger entry while the reason list is reviewed."), bash("pnpm test refunds/ledger", "pass 12"), { hold: true }];
  await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
  await client.sendMessage(busy.agentId, `<paseo-system kind="agent-message" source-agent-id="${helper.agentId}" source-agent-title="${helper.title}">\nThe refund email template is in; it reads the reason from the ledger entry, so that can go next.\n</paseo-system>`, { messageId: "shots-rn-busy-helper-note" });
  let seen = null;
  await until(() => `acme-refunds' ask on its running row (last: ${JSON.stringify(seen)})`, async () => {
    const r = (await call("follow.inbox-list", {})).rows.find(x => x.agentId === busy.agentId);
    seen = r ? { status: r.status, needs: r.needs?.reasons.map(x => x.reason) ?? null, brief: r.brief ? `${r.brief.kind}/${r.brief.source}/${r.brief.state}` : null } : null;
    return !!r?.needs && ["running", "initializing"].includes(r.status);
  }, { tries: 120, every: 500 });
  await inboxTicks(null, 1);
  const size = { ...DESKTOP, height: 1000 };
  // Off every row and sidebar entry: a hovered sidebar workspace draws its hover card (host and path).
  const park = async (page, vp) => { page.keepPointer = true; await page.mouse.move(Math.round(vp.width / 2), 6); await page.waitForTimeout(500); };
  const report = async (page, name) => {
    const marks = await page.evaluate(() => [...document.querySelectorAll('[id^="follow-up-row-"], [data-testid="plugin-sidebar-view"] [role="button"]')]
      .filter(el => el.getClientRects().length).map(el => el.getAttribute("aria-label") ?? "").filter(l => /\d+ running/.test(l)).map(l => l.split(". ").slice(0, 1).concat(l.match(/\d+ running/)[0]).join(": ")));
    log(`${name}: ${marks.length ? marks.join(" | ") : "no running marks"}`);
    if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`);
  };
  // The workspace opens on whichever agent tab Paseo picks; the main agent's tab holds its prompt.
  const openBusy = async page => {
    await page.getByText(spec.title, { exact: true }).first().click({ timeout: 30_000 });
    const prompt = page.getByText(spec.prompt).filter({ visible: true }).first();
    if (!await prompt.waitFor({ timeout: 5000 }).then(() => true, () => false)) {
      for (const el of await page.getByText(spec.title, { exact: true }).filter({ visible: true }).all()) {
        const b = await el.boundingBox(); if (b && b.x > 400 && b.y > 46 && b.y < 95) { await el.click(); break; }
      }
      await prompt.waitFor({ timeout: 30_000 });
    }
  };
  const sidebarView = async (page, on) => {
    await page.goto(`${ORIGIN}/settings/sidebar`);
    await page.getByText("Default view", { exact: true }).first().click();
    await page.getByText(on ? "Follow-up: Needs you" : "Workspaces", { exact: true }).last().click();
  };
  for (const theme of ["light", "dark"]) {
    await shoot(`rn-home-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openHome(page);
      await (await homeRow(page, spec.title)).waitFor(); await park(page, size); await report(page, `rn-home-1440-${theme}`);
    });
    await shoot(`rn-sidebar-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await sidebarView(page, true); await openHome(page);
      await page.getByTestId("plugin-sidebar-view").getByRole("button", { name: new RegExp(`^${spec.title}`) }).first().waitFor({ timeout: 60_000 });
      await park(page, size); await report(page, `rn-sidebar-1440-${theme}`);
    });
    await shoot(`rn-panel-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openBusy(page);
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
      await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
      await page.locator('[data-testid="follow-up-view-panel"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(1200); await park(page, size); await report(page, `rn-panel-1440-${theme}`);
    });
    await shoot(`rn-tab-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openBusy(page);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.locator('[data-testid="follow-up-view-tab"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(1200); await park(page, size); await report(page, `rn-tab-1440-${theme}`);
    });
    await shoot(`rn-phone-390-${theme}`, PHONE, theme, async page => {
      await openHome(page); await page.setViewportSize(PHONE);
      await (await homeRow(page, spec.title)).waitFor(); await page.waitForTimeout(600); await report(page, `rn-phone-390-${theme}`);
    });
  }
  // The new workspace view (Display enable_new_workspace_view, #489) for acme-refunds: its Needs-you section and the
  // Agents row's running count, as the side panel and as the tab. On through set_display, as an agent's would; off after.
  const setView = on => actPlanned(call, busy.agentId, "set_display", { values: { enable_new_workspace_view: on } });
  await setView(true);
  const index = page => page.locator('[data-testid="follow-up-index"]').filter({ visible: true }).first();
  const sections = async (page, name) => {
    const heads = await index(page).getByRole("button").evaluateAll(els => els.map(el => el.getAttribute("aria-label") ?? el.textContent ?? "").filter(t => /^(Needs you|Agents)\b/.test(t)).slice(0, 4));
    log(`${name}: ${heads.join(" | ") || "no Needs you / Agents headers"}`);
  };
  for (const theme of ["light", "dark"]) {
    await shoot(`rn-newview-panel-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openBusy(page);
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
      await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
      await page.locator('[data-testid="follow-up-view-panel"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await index(page).waitFor({ timeout: 60_000 }); await page.waitForTimeout(2000); await park(page, size);
      await sections(page, `rn-newview-panel-1440-${theme}`); await report(page, `rn-newview-panel-1440-${theme}`);
    });
    await shoot(`rn-newview-tab-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openBusy(page);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.locator('[data-testid="follow-up-view-tab"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await index(page).waitFor({ timeout: 60_000 }); await page.waitForTimeout(2000); await park(page, size);
      await sections(page, `rn-newview-tab-1440-${theme}`); await report(page, `rn-newview-tab-1440-${theme}`);
    });
  }
  await setView(false);
  // The brief's headline counts running workspaces only once Needs you is empty: every Needs-you row goes to Later
  // (the row menu's Later: agent rows through inbox-act, a workspace-only row through its workspace's snooze) while
  // the held turns keep running, then Home's brief pane at 1440.
  const until_ = "2026-03-05T09:00:00.000Z";
  const flagged = (await call("follow.inbox-list", {})).rows.filter(r => r.needs && !r.snooze).map(r => r.agentId);
  if (flagged.length) await call("follow.inbox-act", { action: "snooze", agentIds: flagged, until: until_ });
  for (const key of ["rn-merge", "rn-idle", "rn-busy"]) {
    const w = seeded.workspaces.find(x => x.key === key);
    await call("follow.control", { workspaceId: w.workspaceId, snooze: { until: until_ } }).catch(error => log(`rn-brief: ${key} workspace snooze: ${error.message}`));
  }
  await until("every Needs-you agent row in Later", async () => !(await call("follow.inbox-list", {})).rows.some(r => r.needs && !r.snooze), { tries: 120, every: 500 });
  const statuses = (await call("follow.inbox-list", {})).rows.filter(r => ["running", "initializing"].includes(r.status)).map(r => `${r.workspaceTitle ?? r.title}${r.snooze ? " (Later)" : ""}`);
  log(`rn-brief: running agents: ${statuses.join(", ")}`);
  // The headline says "Nothing needs you. N running." only with no calendar read today (dailyBrief's meetings null);
  // the fake meeting source's empty list makes it the day line ("No meetings today"). Clear the morning read's saved
  // calendar, as a host with no calendar source has it.
  const rankerFile = join(home, "plugin-data", "follow-up", "ranker.json");
  const ranker = await fs.readFile(rankerFile, "utf8").then(JSON.parse, () => null);
  if (ranker) { await fs.writeFile(`${rankerFile}.tmp`, JSON.stringify({ ...ranker, calendar: null })); await fs.rename(`${rankerFile}.tmp`, rankerFile); }
  log(`rn-brief: ranker.json calendar was ${ranker ? JSON.stringify(ranker.calendar)?.slice(0, 120) : "absent"}; now null`);
  await inboxTicks(null, 1);
  for (const theme of ["light", "dark"]) {
    await shoot(`rn-brief-1440-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openHome(page);
      await page.getByText("Nothing needs you", { exact: false }).filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(1200); await park(page, size);
      // The brief pane's headline (the right pane) and the Morning brief row's line, whatever they say.
      const said = await page.evaluate(() => [...document.querySelectorAll('[role="heading"], h1, h2')].filter(el => el.getClientRects().length && el.getBoundingClientRect().left > 1150).map(el => el.textContent.trim()).slice(0, 2));
      const row = await page.getByText("Morning brief", { exact: true }).filter({ visible: true }).first().evaluate(el => el.parentElement?.parentElement?.textContent?.trim() ?? "").catch(() => "");
      log(`rn-brief-1440-${theme}: brief pane "${said.join(" / ")}"; brief row "${row}"`); await report(page, `rn-brief-1440-${theme}`);
    });
  }
}
/**
 * Where a picked row opens (`--only side-panel`, invariant 135) at 1280, light and dark: the workspace view's tab alone
 * (a view open), and the agent's chat with Follow-up docked in the side panel after a chat open from Follow-up's
 * sidebar list, Home's Open, Home's pane More → Open chat and the tab's Open chat. Each fails when a chat open shows the
 * tab, or leaves the side panel without Follow-up. Then the tab with the side panel opened beside it.
 */
async function sidePanelShots({ shoot, call, seeded }) {
  const spec = WORKSPACES.find(w => w.key === "billing");
  const agent = seeded.workspaces.find(w => w.key === "billing").agentId;
  const size = { width: 1280, height: 900 };
  const shown = (page, place) => page.locator(`[data-testid="follow-up-view-${place}"]`).filter({ visible: true });
  const sidebarList = async page => {
    await page.goto(`${ORIGIN}/settings/sidebar`);
    await page.getByText("Default view", { exact: true }).first().click();
    await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
    await openHome(page); await page.setViewportSize(size);
    const view = page.getByTestId("plugin-sidebar-view");
    await view.getByRole("button", { name: new RegExp(`^${spec.title}`) }).first().waitFor({ timeout: 60_000 });
    return view;
  };
  // The chat is on screen: its first prompt, or (a chat already scrolled to its end) its composer.
  const chatShown = page => page.getByText(spec.prompt).or(page.getByPlaceholder(/^Message the agent/)).filter({ visible: true });
  const chatWithSide = async (page, name) => {
    await chatShown(page).first().waitFor({ timeout: 60_000 });
    await shown(page, "panel").first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1200);
    if (await shown(page, "tab").count()) throw new Error(`${name}: a chat open showed the Follow-up tab`);
    if (!await chatShown(page).count()) throw new Error(`${name}: the chat isn't showing`);
    if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`);
  };
  for (const theme of ["light", "dark"]) {
    await actPlanned(call, agent, "set_display", { values: { open_workspace_on: "view" } });
    await shoot(`side-tab-alone-${theme}`, size, theme, async page => {
      const view = await sidebarList(page);
      await view.getByRole("button", { name: new RegExp(`^${spec.title}`) }).first().click();
      await shown(page, "tab").first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(1200);
      if (await shown(page, "panel").count()) throw new Error("side-tab-alone: a view open docked the side panel too");
    });
    await actPlanned(call, agent, "set_display", { values: { open_workspace_on: "chat" } });
    await shoot(`side-chat-sidebar-${theme}`, size, theme, async page => {
      const view = await sidebarList(page);
      await view.getByRole("button", { name: new RegExp(`^${spec.title}`) }).first().click();
      await chatWithSide(page, "side-chat-sidebar");
    });
    await shoot(`side-chat-home-${theme}`, size, theme, async page => {
      await openHome(page); await page.setViewportSize(size); await (await homeRow(page, spec.title)).click();
      await page.getByRole("button", { name: "Open", exact: true }).filter({ visible: true }).first().click();
      await chatWithSide(page, "side-chat-home");
    });
    // Every other Open chat runs the same plan (2.6.0-beta.12: the pane's More opened the chat alone, live only).
    await shoot(`side-chat-home-menu-${theme}`, size, theme, async page => {
      await openHome(page); await page.setViewportSize(size); await (await homeRow(page, spec.title)).click();
      await page.getByRole("button", { name: "More actions for this workspace" }).filter({ visible: true }).first().click({ timeout: 30_000 });
      await page.getByRole("menuitem", { name: /^Open chat/ }).filter({ visible: true }).first().click({ timeout: 30_000 });
      await chatWithSide(page, "side-chat-home-menu");
    });
    await actPlanned(call, agent, "set_display", { values: { open_workspace_on: "view" } });
    await shoot(`side-chat-from-tab-${theme}`, size, theme, async page => {
      const view = await sidebarList(page);
      await view.getByRole("button", { name: new RegExp(`^${spec.title}`) }).first().click();
      await shown(page, "tab").first().waitFor({ timeout: 60_000 });
      await shown(page, "tab").getByRole("button", { name: "Open chat", exact: true }).first().click({ timeout: 30_000 });
      await chatWithSide(page, "side-chat-from-tab");
    });
    await shoot(`side-tab-and-panel-${theme}`, size, theme, async page => {
      await page.setViewportSize(size);
      await openChat(page, spec.title, spec.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await shown(page, "tab").first().waitFor({ timeout: 60_000 });
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
      await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
      // Q198: the tab is on screen, so the side panel's copy is one line, never the view twice.
      await page.getByTestId("follow-up-view-panel-in-tab").filter({ visible: true }).first().waitFor({ timeout: 60_000 }); await page.waitForTimeout(1200);
      if (await shown(page, "panel").count()) throw new Error("side-tab-and-panel: the side panel repeats the view the tab shows");
    });
    // The chat in front of the tab: the side panel draws the full view again. The tab is opened from ⌘K, then the
    // sidebar list's row (open on chat) brings the chat to the front with the panel docked.
    await actPlanned(call, agent, "set_display", { values: { open_workspace_on: "chat" } });
    await shoot(`side-chat-with-tab-${theme}`, size, theme, async page => {
      const view = await sidebarList(page);
      const row = () => view.getByRole("button", { name: new RegExp(`^${spec.title}`) }).first();
      await row().click();
      await chatWithSide(page, "side-chat-with-tab (first open)");
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open for this workspace");
      await page.getByText("Follow-up: open for this workspace").first().waitFor(); await page.keyboard.press("Enter");
      await shown(page, "tab").first().waitFor({ timeout: 60_000 });
      await page.getByTestId("follow-up-view-panel-in-tab").filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await row().click();
      await chatWithSide(page, "side-chat-with-tab");
      if (await page.getByTestId("follow-up-view-panel-in-tab").filter({ visible: true }).count()) throw new Error("side-chat-with-tab: the panel stayed one line with the tab hidden");
    });
  }
}
/**
 * The 2.6 feature switches (`--only feature-switches`, settings-turn-features-off-for-agents): Settings → Agents →
 * Questions' Agent cards and Questions you ask in chat, and Settings → Chats & display → Show Follow-up beside the chat, desktop 1440 and 390, light and dark;
 * then each feature off: a workspace with cards shows none in Home's pane (desktop and phone), and with the chat setting
 * and Show Follow-up beside the chat off a sidebar row opens the chat alone (desktop: a phone never docks). Each shot
 * fails on what the switch should have removed, and on sideways scroll.
 */
async function featureSwitchShots({ shoot, call, seeded }) {
  const checkout = seeded.workspaces.find(w => w.key === "cards-checkout");
  const spec = CARD_STATES[0];
  await writeCardFixtures(join(tmpdir(), "follow-up-shots-fixture", "app"));
  for (const c of cardSpecs().slice(0, 2)) await call("follow.show", { agentId: checkout.agentId, ...c });
  const vis = (page, text) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  const noSideways = async (page, name) => { if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`); };
  const set = values => actPlanned(call, checkout.agentId, "set_display", { values });
  for (const theme of ["light", "dark"]) for (const [device, size] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    await set({ enable_cards: true, enable_chat_questions: true, enable_dock_beside_chat: true });
    await shoot(`fs-settings-agents-${device}-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openSettingsAt(page, "display", size);
      await vis(page, "Agent cards").waitFor({ timeout: 60_000 });
      await vis(page, "In your chats").evaluate(el => el.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(600); await noSideways(page, "fs-settings-agents");
    });
    await shoot(`fs-settings-display-${device}-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openSettingsAt(page, "display", size);
      await vis(page, "Show Follow-up beside the chat").waitFor({ timeout: 60_000 });
      await vis(page, "Opening from the sidebar and Home").evaluate(el => el.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(600); await noSideways(page, "fs-settings-display");
    });
    await set({ enable_cards: false, enable_chat_questions: false });
    await shoot(`fs-cards-off-settings-${device}-${theme}`, size, theme, async page => {
      await page.setViewportSize(size); await openSettingsAt(page, "display", size);
      await vis(page, "Agent cards").waitFor({ timeout: 60_000 });
      await vis(page, "In your chats").evaluate(el => el.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(600);
    });
    await shoot(`fs-cards-off-home-${device}-${theme}`, size, theme, async page => {
      await openHome(page); await page.setViewportSize(size); await (await homeRow(page, spec.title)).click();
      await page.locator('[data-testid^="follow-up-view-"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(2500);
      if (await page.locator("[data-shown-card]").filter({ visible: true }).count()) throw new Error("fs-cards-off-home: a card is drawn with cards off");
      await noSideways(page, "fs-cards-off-home");
    });
  }
  // A sidebar row on the chat setting, Show Follow-up beside the chat off: the chat alone (a phone never docks).
  const shown = (page, place) => page.locator(`[data-testid="follow-up-view-${place}"]`).filter({ visible: true });
  for (const theme of ["light", "dark"]) {
    await set({ open_workspace_on: "chat", enable_dock_beside_chat: false });
    await shoot(`fs-dock-off-desktop-${theme}`, DESKTOP, theme, async page => {
      await openHome(page); await page.setViewportSize(DESKTOP); await (await homeRow(page, spec.title)).click();
      await page.getByRole("button", { name: "Open", exact: true }).filter({ visible: true }).first().click();
      await page.getByText(spec.prompt).or(page.getByPlaceholder(/^Message the agent/)).filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(2000);
      if (await shown(page, "panel").count()) throw new Error("fs-dock-off: the side panel docked with Show Follow-up beside the chat off");
      if (await shown(page, "tab").count()) throw new Error("fs-dock-off: a chat open showed the tab");
      await noSideways(page, "fs-dock-off");
    });
  }
  await set({ open_workspace_on: "view", enable_dock_beside_chat: true, enable_cards: true, enable_chat_questions: true });
}
/**
 * More config options (`--only config-options`, off-means-fully-off): Settings → Chats & display (In your chats, Where it
 * shows) and Settings → Agents (Summaries with its switch and cost), all on and then off; Billing retries' chat with
 * the panel docked beside it (desktop) and alone (phone) with the pill and the chat's cards on, then Cards in chats and
 * the pill off; the panel's Spec, agent and recovery card with and without its Summary row; Home's row menu with and
 * without Rewrite summary; and the new workspace view (beta) docked beside the chat, on and off. Desktop 1440 and 390, light and dark. Each off shot fails on what the switch should remove,
 * and every shot on sideways scroll.
 */
async function configOptionShots({ shoot, call, seeded }) {
  const billing = seeded.workspaces.find(w => w.key === "billing");
  const spec = WORKSPACES.find(w => w.key === "billing");
  const set = values => actPlanned(call, billing.agentId, "set_display", { values });
  const ON = { enable_summaries: true, enable_chat_cards: true, enable_composer_pill: true, enable_new_workspace_view: false };
  const OFF = { enable_summaries: false, enable_chat_cards: false, enable_composer_pill: false };
  const vis = (page, text) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  const noSideways = async (page, name) => { if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`); };
  const pill = page => page.getByRole("button", { name: /^Follow-up · / }).filter({ visible: true });
  // The chat's Follow-up cards: the brief card's lines, and the repair and answer cards' headers.
  const cards = page => page.getByText(/^(Needs you: |Waiting on your answer to |No ask stated|Finished|Decision|Follow-up sent |Your answer)/).filter({ visible: true });
  for (const theme of ["light", "dark"]) for (const [device, size] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    for (const [state, values] of [["on", ON], ["off", OFF]]) {
      await set(values);
      await shoot(`cfg-settings-chats-${state}-${device}-${theme}`, size, theme, async page => {
        await page.setViewportSize(size); await openSettingsAt(page, "display", size);
        await vis(page, "Cards in chats").waitFor({ timeout: 60_000 });
        await vis(page, "In your chats").evaluate(el => el.scrollIntoView({ block: "start" }));
        await page.waitForTimeout(600); await noSideways(page, "cfg-settings-chats");
      });
      await shoot(`cfg-settings-agents-${state}-${device}-${theme}`, size, theme, async page => {
        await page.setViewportSize(size); await openSettingsAt(page, "agents", size);
        await page.getByText(/^Up to 6 short calls an hour/).filter({ visible: true }).first().waitFor({ timeout: 60_000 });
        await vis(page, "Summaries").evaluate(el => { el.scrollIntoView({ block: "start" }); for (let p = el.parentElement; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight && getComputedStyle(p).overflowY !== "visible") { p.scrollTop -= 120; break; } });
        await page.waitForTimeout(600); await noSideways(page, "cfg-settings-agents");
      });
      // Shipping PRs → Review comments, first: every choice (Fix and reply, Fix only, Off), once per device and theme.
      // Fix with (the command) follows it, and hides under Off.
      if (state === "on") for (const choice of ["reply", "fix", "off"]) {
        await actPlanned(call, billing.agentId, "set_pr_workflow", { reviewComments: choice });
        const label = { reply: "Fix and reply", fix: "Fix only", off: "Off" }[choice];
        await shoot(`cfg-shipping-${choice}-${device}-${theme}`, size, theme, async page => {
          await page.setViewportSize(size); await openSettingsAt(page, "following", size);
          const ship = vis(page, "Ship PRs with");
          await ship.waitFor({ timeout: 60_000 });
          await ship.evaluate(el => el.scrollIntoView({ block: "center" }));
          await vis(page, "Review comments").waitFor();
          await page.getByText(label, { exact: true }).filter({ visible: true }).first().waitFor();
          const fixWith = await vis(page, "Fix with").count();
          if (choice === "off" && fixWith) throw new Error("cfg-shipping-off: Fix with shows under Off");
          if (choice !== "off" && !fixWith) throw new Error(`cfg-shipping-${choice}: no Fix with row`);
          await page.waitForTimeout(600); await noSideways(page, "cfg-shipping");
        });
      }
      await actPlanned(call, billing.agentId, "set_pr_workflow", { reviewComments: "reply" });
      await shoot(`cfg-chat-${state}-${device}-${theme}`, size, theme, async page => {
        await page.setViewportSize(DESKTOP); await openChat(page, spec.title, spec.prompt);
        // Paseo's own chat, nothing of Follow-up's docked (the panel has its own shot below).
        if (device === "phone") await page.setViewportSize(PHONE);
        await page.getByPlaceholder(/^(Message the agent|Message, @files)/).filter({ visible: true }).first().waitFor({ timeout: 60_000 });
        await page.waitForTimeout(2500);
        if (state === "on") { await pill(page).first().waitFor({ timeout: 30_000 }); if (!await cards(page).count()) throw new Error("cfg-chat-on: no Follow-up card in the chat"); }
        else { if (await pill(page).count()) throw new Error("cfg-chat-off: the pill shows with it off"); if (await cards(page).count()) throw new Error(`cfg-chat-off: a Follow-up card shows with Cards in chats off: ${await cards(page).first().innerText()}`); }
        await noSideways(page, "cfg-chat");
      });
      await shoot(`cfg-panel-${state}-${device}-${theme}`, size, theme, async page => {
        await page.setViewportSize(DESKTOP); await openChat(page, spec.title, spec.prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        if (device === "phone") await page.setViewportSize(PHONE);
        const fold = page.getByRole("button", { name: /^Spec, agent and recovery/ }).filter({ visible: true }).first();
        await fold.waitFor({ timeout: 60_000 }); await fold.evaluate(el => el.scrollIntoView({ block: "start" }));
        if (!await vis(page, "Main agent").count()) await fold.click();
        await vis(page, "Main agent").waitFor({ timeout: 30_000 });
        await page.waitForTimeout(800);
        const summaryRow = await page.getByText("Summary", { exact: true }).filter({ visible: true }).count();
        if (state === "off" && summaryRow) throw new Error("cfg-panel-off: the Summary row shows with Summaries off");
        if (state === "on" && !summaryRow) throw new Error("cfg-panel-on: no Summary row");
        await noSideways(page, "cfg-panel");
      });
      // The new workspace view (beta, #489) with the switches on and off: off, no pill, no chat card, no Summary.
      await set({ ...values, enable_new_workspace_view: true });
      await shoot(`cfg-newview-${state}-${device}-${theme}`, size, theme, async page => {
        await page.setViewportSize(DESKTOP); await openChat(page, spec.title, spec.prompt);
        await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
        if (device === "phone") await page.setViewportSize(PHONE);
        await page.waitForTimeout(2500);
        await page.getByText(/^Needs you$/i).filter({ visible: true }).first().waitFor({ timeout: 30_000 });
        if (state === "off" && await pill(page).count()) throw new Error("cfg-newview-off: the pill shows with it off");
        if (state === "off" && await cards(page).count()) throw new Error("cfg-newview-off: a Follow-up card shows with Cards in chats off");
        if (await page.getByText(/^Summary$|Writing a summary/).filter({ visible: true }).count() && state === "off") throw new Error("cfg-newview-off: a Summary shows");
        await noSideways(page, "cfg-newview");
      });
      await set({ ...values, enable_new_workspace_view: false });
      if (device === "desktop") await shoot(`cfg-menu-${state}-${theme}`, size, theme, async page => {
        await openHome(page); await page.setViewportSize(size);
        await (await homeRow(page, spec.title)).click({ button: "right", position: { x: 160, y: 18 } });
        const menu = page.getByRole("menu", { name: `Actions for ${spec.title}` }).filter({ visible: true }).first();
        await menu.waitFor({ timeout: 30_000 }); await page.waitForTimeout(400);
        const rewrite = await menu.getByText("Rewrite summary", { exact: true }).count();
        if (state === "off" && rewrite) throw new Error("cfg-menu-off: Rewrite summary is offered with Summaries off");
        if (state === "on" && !rewrite) throw new Error("cfg-menu-on: no Rewrite summary");
      });
    }
  }
  await set(ON);
}
/**
 * The reply box's `/` list (`--only slash-commands`, docs/client.md#slash-commands): Home's pane for a workspace, `/`
 * typed in its reply box, desktop and phone, light and dark: every command, filtered, no match, and an agent never seen
 * loaded. The list is seeded as the agent's saved list (`commands.json`), so no agent is asked or woken. Each shot fails
 * when the rows are missing, the field lost focus, or the page scrolls sideways; the pick shot checks Enter put the
 * command in the box.
 */
async function slashCommandShots({ shoot, seeded, home, restart }) {
  const billing = seeded.workspaces.find(w => w.key === "billing").agentId;
  const at = new Date().toISOString();
  const commands = [
    { name: "review", description: "Review the current branch for bugs", argumentHint: "[pr]" },
    { name: "compact", description: "Clear history but keep a summary in context", argumentHint: "<instructions>" },
    { name: "security-review", description: "Complete a security review of pending changes", argumentHint: "" },
    { name: "pr-comments", description: "Get comments from a GitHub pull request", argumentHint: "" },
    { name: "init", description: "Initialize a new CLAUDE.md file", argumentHint: "" },
    { name: "acme-release", description: "Cut a release of example/app with notes", argumentHint: "<version>", kind: "skill" },
    { name: "simplify", description: "Review changed code for reuse and quality", argumentHint: "", kind: "skill" },
    { name: "loop", description: "Run a prompt on a recurring interval", argumentHint: "[interval] <prompt>", kind: "skill" },
  ];
  await fs.writeFile(join(home, "plugin-data", "follow-up", "commands.json"), JSON.stringify({ agents: { [billing]: { commands, at } } }));
  const box = page => page.getByLabel(/^Reply to /).filter({ visible: true }).first();
  const rows = page => page.getByRole("button", { name: /^\// }).filter({ visible: true });
  const open = (title, typed, want) => async page => {
    await openHome(page); await (await homeRow(page, title)).click();
    const field = box(page); await field.waitFor({ timeout: 60_000 }); await field.click(); await field.pressSequentially(typed);
    if (want === "rows") await rows(page).first().waitFor({ timeout: 15_000 });
    else await page.getByText(want).filter({ visible: true }).first().waitFor({ timeout: 15_000 });
    if (!await field.evaluate(el => el === document.activeElement)) throw new Error(`${typed}: the field lost focus`);
    if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${typed}: scrolls sideways`);
  };
  for (const theme of ["light", "dark"]) {
    for (const [tag, size] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      const fit = drive => async page => { await page.setViewportSize(size); await drive(page); };
      await shoot(`slash-all-${tag}-${theme}`, size, theme, fit(async page => {
        await open("Billing retries", "/", "rows")(page);
        await page.waitForTimeout(300);
        const best = rows(page).filter({ hasText: "/review" }).first();
        if (await best.getAttribute("aria-selected") !== "true") throw new Error("/review, the first command, isn't the highlighted row");
        const [b, list] = [await best.boundingBox(), await page.getByRole("list", { name: "Agent commands" }).filter({ visible: true }).first().boundingBox()];
        if (!b || !list || b.y < list.y || b.y + b.height > list.y + list.height + 1) throw new Error("the highlighted row isn't in view");
      }));
      await shoot(`slash-filter-${tag}-${theme}`, size, theme, fit(async page => {
        await open("Billing retries", "/re", "rows")(page);
        await page.keyboard.press("ArrowUp");
      }));
      await shoot(`slash-nomatch-${tag}-${theme}`, size, theme, fit(open("Billing retries", "/zzz", "No command matches /zzz")));
    }
  }
  await shoot("slash-picked-desktop-light", DESKTOP, "light", async page => {
    await open("Billing retries", "/sec", "rows")(page);
    await page.keyboard.press("Enter");
    const value = await box(page).inputValue();
    if (value !== "/security-review ") throw new Error(`Enter put "${value}" in the box`);
    if (await rows(page).count()) throw new Error("the list stayed open after the pick");
  });
  // the-slash-list-floats: the list floats over the chat above the box. Opening it leaves the card (or pane) holding the
  // box the same size and the field where it was, and the list stays inside the nearest edge that clips it and the
  // visible viewport. `--before` logs what breaks instead of failing, for the before shots.
  // The card holding the box: the agent card, or on a phone (Home's dock) the page. Field offsets are measured inside
  // it, so a pane that scrolls the focused field into view doesn't read as the list moving it.
  const geometry = page => box(page).evaluate(field => {
    const card = field.closest("[data-follow-agent-card]") ?? document.documentElement;
    const rect = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; };
    const c = rect(card), f = rect(field);
    const list = [...document.querySelectorAll('[data-testid="slash-list"]')].find(el => el.getClientRects().length);
    const vv = window.visualViewport;
    return { card: c, field: f, offset: f.top - c.top, list: list ? rect(list) : null, viewTop: vv?.offsetTop ?? 0, viewBottom: vv ? vv.offsetTop + vv.height : innerHeight };
  });
  const floats = (name, typed = "/", { side } = {}) => async page => {
    page.keepFocus = true;
    const field = box(page); await field.waitFor({ timeout: 60_000 }); await field.click(); await page.waitForTimeout(600);
    const was = await geometry(page);
    await field.pressSequentially(typed); await rows(page).first().waitFor({ timeout: 15_000 }).catch(e => { if (!argv.includes("--before")) throw e; }); await page.waitForTimeout(300);
    const now = await geometry(page);
    const broken = [];
    if (Math.abs(now.card.height - was.card.height) > 0.5) broken.push(`the card grew ${Math.round(now.card.height - was.card.height)}px when the list opened`);
    if (Math.abs(now.offset - was.offset) > 0.5) broken.push(`the field moved ${Math.round(now.offset - was.offset)}px in the card`);
    if (!now.list) broken.push("no floating list");
    else {
      // Above the box: inside the card's top and the viewport. Below it (no room above): inside the viewport.
      const under = now.list.top >= now.field.bottom;
      if (side && side !== (under ? "below" : "above")) broken.push(`the list opened ${under ? "below" : "above"} the box, not ${side}`);
      if (!under && now.list.top < Math.max(now.card.top, now.viewTop) - 0.5) broken.push(`the list draws ${Math.round(Math.max(now.card.top, now.viewTop) - now.list.top)}px past the card's top`);
      if (!under && now.list.bottom > now.field.top) broken.push("the list covers the field");
      if (under && now.list.bottom > now.viewBottom + 0.5) broken.push("the list runs past the bottom of the screen");
      // Nothing paints over it: the list's own rows are what's on top at its middle.
      if (!await page.evaluate(() => { const l = [...document.querySelectorAll('[data-testid="slash-list"]')].find(el => el.getClientRects().length); const r = l.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!hit && l.contains(hit); })) broken.push("something paints over the list");
    }
    if (!await field.evaluate(el => el === document.activeElement)) broken.push("the field lost focus");
    if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) broken.push("scrolls sideways");
    console.log(`${name}: card ${Math.round(was.card.height)}→${Math.round(now.card.height)}px, list ${now.list ? Math.round(now.list.height) : 0}px tall ${now.list && now.list.top >= now.field.bottom ? "below" : "above"}, ${broken.length ? broken.join("; ") : "floats"}`);
    if (broken.length && !argv.includes("--before")) throw new Error(`${name}: ${broken.join("; ")}`);
  };
  const homeAt = (width, title = "Billing retries") => async page => { await page.setViewportSize({ width, height: 900 }); await openHome(page); await (await homeRow(page, title)).click(); };
  // Scrolls the pane until the box sits `room` px under the scroll view's top: a chat with little room above.
  const cramp = room => page => page.evaluate(want => {
    const field = document.activeElement;
    for (let el = field.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) {
        el.scrollTop += field.getBoundingClientRect().top - el.getBoundingClientRect().top - want; return;
      }
    }
  }, room);
  for (const theme of ["light", "dark"]) {
    for (const width of [1280, 1440]) await shoot(`slash-float-home-${width}-${theme}`, { width, height: 900 }, theme, async page => { await homeAt(width)(page); await floats(`slash-float-home-${width}-${theme}`)(page); });
    // The workspace view's tab beside Paseo's sidebar, its box scrolled near the top of the column: fewer than three
    // rows fit above and the column is free below, so the list opens below the box, over the cards after it.
    await shoot(`slash-float-tab-1280-${theme}`, { width: 1280, height: 900 }, theme, async page => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await openChat(page, "Billing retries", WORKSPACES.find(w => w.key === "billing").prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.locator('[data-testid="follow-up-view-tab"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      const field = box(page); await field.waitFor({ timeout: 60_000 }); await field.click(); await cramp(70)(page); await page.waitForTimeout(300);
      await floats(`slash-float-tab-1280-${theme}`, "/", { side: argv.includes("--before") ? undefined : "below" })(page);
      if (theme === "dark" && !argv.includes("--before")) {
        // Below the box ↓ moves down the rows, away from the best match at the top.
        await page.keyboard.press("ArrowDown");
        const first = await rows(page).first().getAttribute("aria-selected");
        if (first === "true") throw new Error("ArrowDown below the box didn't move off the top row");
        await page.keyboard.press("ArrowUp");
      }
    });
    // `/` mid-message, after a space (the-slash-list-floats): skills only, and a pick keeps the words before it.
    await shoot(`slash-float-midmessage-1440-${theme}`, { width: 1440, height: 900 }, theme, async page => {
      await homeAt(1440)(page);
      await floats(`slash-float-midmessage-1440-${theme}`, "Check the retry first, then /")(page);
      if (argv.includes("--before")) return;
      const names = await rows(page).allInnerTexts();
      if (names.some(n => /\/(review|compact|init)\b/.test(n))) throw new Error(`mid-message lists a command, not only skills: ${names.join(", ")}`);
      if (theme === "dark") {
        await page.keyboard.type("sim"); await page.keyboard.press("Enter");
        const value = await box(page).inputValue();
        if (value !== "Check the retry first, then /simplify ") throw new Error(`the mid-message pick left "${value}"`);
        await page.keyboard.type("/");
        await rows(page).first().waitFor({ timeout: 15_000 });
        await page.keyboard.press("Escape");
        if (await rows(page).count()) throw new Error("Esc didn't close the mid-message list");
        await page.keyboard.type("lo");
        // Typing on after Esc reopens it, filtered to the new word.
        await rows(page).filter({ hasText: "/loop" }).first().waitFor({ timeout: 15_000 }).catch(async e => {
          console.log("slash-float-midmessage: no list after Esc and typing on", JSON.stringify(await page.evaluate(() => ({ value: document.activeElement?.value, at: document.activeElement?.selectionStart, tag: document.activeElement?.tagName, lists: [...document.querySelectorAll('[data-testid="slash-list"]')].map(el => el.textContent) }))));
          throw e;
        });
      }
    });
    // Little room above: the box scrolled up near the pane's top, so the list caps its height to the room.
    await shoot(`slash-float-cramped-1440-${theme}`, { width: 1440, height: 900 }, theme, async page => {
      await homeAt(1440)(page); const field = box(page); await field.waitFor({ timeout: 60_000 }); await field.click(); await cramp(150)(page); await page.waitForTimeout(300);
      await floats(`slash-float-cramped-1440-${theme}`)(page);
    });
    // A phone with its keyboard up (as keyboard-room draws it: the visual viewport shrinks to 508 over the page).
    await shoot(`slash-float-phone-kb-${theme}`, PHONE, theme, async page => {
      await page.setViewportSize(PHONE); await openHome(page); await (await homeRow(page, "Billing retries")).click();
      const field = box(page); await field.waitFor({ timeout: 60_000 }); await field.click();
      page.keepFocus = true;
      await page.evaluate(top => {
        Object.defineProperty(VisualViewport.prototype, "height", { configurable: true, get() { return top; } });
        const k = document.createElement("div"); k.setAttribute("aria-hidden", "true");
        Object.assign(k.style, { position: "fixed", left: "0", right: "0", top: `${top}px`, bottom: "0", zIndex: "2147483647", pointerEvents: "none",
          background: "repeating-linear-gradient(90deg, #8e8e93 0 34px, #6c6c70 34px 39px)", opacity: "0.94", display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", font: "600 15px system-ui" });
        k.textContent = "keyboard"; document.body.appendChild(k); window.visualViewport.dispatchEvent(new Event("resize"));
      }, 508);
      await page.waitForTimeout(900);
      await floats(`slash-float-phone-kb-${theme}`)(page);
    });
  }
  // After a daemon restart no agent is loaded: Invoice PDFs, never seen loaded, has no list and says why (asking would
  // load it); Billing retries answers from the list it gave while loaded.
  await restart();
  for (const theme of ["light", "dark"]) {
    await shoot(`slash-unloaded-desktop-${theme}`, DESKTOP, theme, open("Invoice PDFs", "/", "Commands show once this agent is running"));
    await shoot(`slash-saved-desktop-${theme}`, DESKTOP, theme, open("Billing retries", "/", "rows"));
  }
  await shoot("slash-unloaded-phone-dark", PHONE, "dark", async page => { await page.setViewportSize(PHONE); await open("Invoice PDFs", "/", "Commands show once this agent is running")(page); });
}
/**
 * Every panel section folds (`--only panel-folds`, panel-sections-fold): one workspace's panel with every section
 * open (also from the top), every one folded, and a mix, desktop light and dark, and the phone (larger view) dark.
 * Every fold arrow has one size, color and place. Enter folds and opens
 * a header, and a fold survives a reload. Folds are set by the header buttons' own aria-expanded.
 */
async function panelFoldShots({ shoot }) {
  const spec = NEEDS_YOU_STATES.find(s => s.key === "ny-tasks");
  const TALL = { width: DESKTOP.width, height: 1400 };
  const TITLES = ["Needs you", "Your questions", "Messages to the agent", "Pull requests", "Agent's tasks", "Activity", "Spec, agent and recovery"];
  const header = (page, title) => page.getByRole("button", { name: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\']/g, "\\$&")}(,|$)`) }).filter({ visible: true }).first();
  const setFolds = async (page, want) => {
    for (const title of TITLES) {
      const h = header(page, title);
      if (!await h.count()) continue;
      const open = want[title] ?? want.all;
      if ((await h.getAttribute("aria-expanded")) !== String(open)) await h.click();
      await page.waitForFunction(([name, v]) => [...document.querySelectorAll("[aria-expanded]")].some(el => (el.getAttribute("aria-label") ?? "").startsWith(name) && el.getAttribute("aria-expanded") === v), [title, String(open)]);
    }
  };
  // capture opens every page at DESKTOP: the tall desktop shots resize here (the phone ones resize after).
  const panel = async page => {
    await page.setViewportSize(TALL);
    await openChat(page, spec.title, spec.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await header(page, "Needs you").waitFor({ timeout: 60_000 });
  };
  const noSideways = name => async page => { if (await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error(`${name} scrolls sideways`); };
  // Every fold arrow alike and in one place (panel-sections-fold): the same size and color, at the button's end, the
  // same distance from its right edge, so it sits just before any controls the section has (Activity's tabs).
  const sameArrows = name => async page => {
    const arrows = await page.evaluate(() => [...document.querySelectorAll('[data-fold-chevron="end"]')].filter(el => el.getClientRects().length).map(el => {
      const r = el.getBoundingClientRect(), b = el.closest("[aria-expanded]").getBoundingClientRect();
      return { label: el.closest("[aria-expanded]").getAttribute("aria-label"), w: r.width, h: r.height, gap: Math.round(b.right - r.right), color: getComputedStyle(el.querySelector("svg") ?? el).color + (el.querySelector("svg")?.getAttribute("stroke") ?? "") };
    }));
    const cut = await page.evaluate(() => [...document.querySelectorAll("[aria-expanded] div")].filter(el => el.getClientRects().length && el.closest('[aria-expanded]').querySelector('[data-fold-chevron="end"]') && !el.children.length && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).fontWeight === "600").map(el => el.textContent));
    // A title cut to "Acti…" by its header's controls (a summary may ellipsize by design).
    if (cut.length) throw new Error(`${name}: a fold header's title is cut: ${cut.join(", ")}`);
    if (arrows.length < 5) throw new Error(`${name}: only ${arrows.length} fold arrows`);
    for (const a of arrows) if (Math.abs(a.w - 14) > 0.5 || Math.abs(a.h - 14) > 0.5 || a.gap !== arrows[0].gap || a.color !== arrows[0].color)
      throw new Error(`${name}: ${a.label}'s arrow differs (${JSON.stringify(a)} vs ${JSON.stringify(arrows[0])})`);
  };
  // The panel from its top: its scroll area back to 0.
  const toTop = async page => {
    await page.evaluate(() => { for (let el = document.querySelector('[data-fold-chevron="end"]'); el; el = el.parentElement) if (el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) el.scrollTop = 0; });
    await page.waitForTimeout(300);
  };
  const MIX = { all: false, "Needs you": true, "Agent's tasks": true, "Pull requests": true };
  for (const theme of ["light", "dark"]) {
    await shoot(`pf-open-${theme}`, TALL, theme, async page => { await panel(page); await setFolds(page, { all: true }); await sameArrows("pf-open")(page); });
    // From the top, open: Needs you, Your questions and Pull requests.
    await shoot(`pf-open-top-${theme}`, TALL, theme, async page => {
      await panel(page); await setFolds(page, { all: true }); await toTop(page);
      for (const title of ["Needs you", "Your questions", "Pull requests"]) {
        const box = await header(page, title).boundingBox();
        if (!box || box.y < 0 || box.y + box.height > TALL.height) throw new Error(`pf-open-top: ${title} isn't in view (${JSON.stringify(box)})`);
      }
    });
    await shoot(`pf-folded-${theme}`, TALL, theme, async page => { await panel(page); await setFolds(page, { all: false }); });
    await shoot(`pf-mix-${theme}`, TALL, theme, async page => { await panel(page); await setFolds(page, MIX); await sameArrows("pf-mix")(page); });
  }
  await shoot("pf-phone-dark", PHONE, "dark", async page => {
    await panel(page);
    await page.setViewportSize(PHONE);
    await header(page, "Needs you").waitFor({ timeout: 60_000 });
    await setFolds(page, { all: true }); await sameArrows("pf-phone")(page);
    await setFolds(page, { all: false, "Needs you": true });
    await noSideways("pf-phone")(page);
  });
  await shoot("pf-phone-folded-dark", PHONE, "dark", async page => {
    await panel(page);
    await page.setViewportSize(PHONE);
    await header(page, "Needs you").waitFor({ timeout: 60_000 });
    await setFolds(page, { all: false });
    await noSideways("pf-phone-folded")(page);
  });
  // The keyboard: Enter folds Needs you and opens it again; a fold survives a reload.
  await shoot("pf-keys-light", TALL, "light", async page => {
    await panel(page); await setFolds(page, { all: true });
    const needs = header(page, "Needs you");
    const expanded = want => page.waitForFunction(v => [...document.querySelectorAll("[aria-expanded]")].some(el => (el.getAttribute("aria-label") ?? "").startsWith("Needs you") && el.getAttribute("aria-expanded") === v), want, { timeout: 5000 });
    const where = () => page.evaluate(() => { const a = document.activeElement; return `${a?.tagName} ${a?.getAttribute("aria-label")} expanded=${a?.getAttribute("aria-expanded")}`; });
    await needs.focus(); await page.keyboard.press("Enter");
    await expanded("false").catch(async e => { throw new Error(`Enter didn't fold Needs you (focus: ${await where()}): ${e.message}`); });
    await needs.focus(); await page.keyboard.press("Enter");
    await expanded("true").catch(async e => { throw new Error(`Enter didn't open Needs you again (focus: ${await where()}): ${e.message}`); });
    await setFolds(page, { all: true, "Pull requests": false });
    await page.reload();
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().waitFor({ timeout: 60_000 });
    if (!await header(page, "Needs you").count()) await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await header(page, "Pull requests").waitFor({ timeout: 60_000 });
    if ((await header(page, "Pull requests").getAttribute("aria-expanded")) !== "false") throw new Error("the Pull requests fold didn't survive a reload");
  });
}
/** Images in agent text (`--only chat-images`): Home's pane, the side panel and a phone, light and dark, then the viewer. */
async function chatImageShots({ shoot }) {
  const spec = CHAT_IMG_STATES[0];
  const steps = page => page.getByRole("button", { name: /^Chat(,|$)/ }).filter({ visible: true }).first();
  const ready = name => async page => {
    await steps(page).waitFor({ timeout: 60_000 });
    if ((await steps(page).getAttribute("aria-expanded")) === "false") await steps(page).click();
    const view = page.locator('[data-testid^="follow-up-view-"]').filter({ visible: true }).first();
    const thumb = view.getByRole("button", { name: "View image" }).filter({ visible: true }).first();
    await thumb.waitFor({ timeout: 60_000 }); await thumb.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid^="follow-up-view-"] img')].some(i => i.complete && i.naturalWidth > 0), null, { timeout: 30_000 });
    await page.waitForTimeout(600);
    const raw = await view.getByText(/!\[|paseo-attachments|example\.com\/acme/).filter({ visible: true }).count();
    if (raw) throw new Error(`${name}: a raw image link is still in the Chat section`);
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) throw new Error(`${name} scrolls sideways`);
    return thumb;
  };
  for (const theme of ["light", "dark"]) {
    await shoot(`chat-images-home-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => { await openHome(page); await (await homeRow(page, spec.title)).click(); await ready("chat-images-home")(page); });
    await shoot(`chat-images-panel-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => {
      await openChat(page, spec.title, spec.prompt.replace(/\n[\s\S]*/, ""));
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
      await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
      await ready("chat-images-panel")(page);
    });
    await shoot(`chat-images-phone-${theme}`, PHONE, theme, async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, spec.title)).click(); await ready("chat-images-phone")(page); });
    // The reply's chips, scrolled into view: the remote image's link and the cleared attachment's inert chip.
    for (const [name, vp] of [["chips-panel", { ...DESKTOP, height: 1000 }], ["chips-phone", PHONE]]) {
      await shoot(`chat-images-${name}-${theme}`, vp, theme, async page => {
        await openHome(page); if (vp === PHONE) await page.setViewportSize(PHONE); await (await homeRow(page, spec.title)).click(); await ready(`chat-images-${name}`)(page);
        const chip = page.locator('[aria-label*="no longer on this machine"]').filter({ visible: true }).last();
        await chip.waitFor({ timeout: 30_000 }); await chip.evaluate(el => el.scrollIntoView({ block: "center" })); await page.waitForTimeout(500);
        if (!(await page.getByRole("link", { name: "Open image: the checkout spacing spec" }).filter({ visible: true }).count())) throw new Error(`chat-images-${name}: the remote chip isn't a link`);
      });
    }
    await shoot(`chat-images-viewer-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => {
      await openHome(page); await (await homeRow(page, spec.title)).click();
      const thumb = await ready("chat-images-viewer")(page); await thumb.click();
      await page.getByRole("button", { name: "Close image" }).first().waitFor({ timeout: 15_000 }); await page.waitForTimeout(500);
    });
  }
}
/**
 * No raw Markdown mark in Follow-up's view (agent-text-renders-its-markdown): no backtick and no `**` in any visible
 * text, Home's rows and the workspace view's Chat section, Needs you, Tasks and Activity alike. Only Follow-up's
 * screens: Paseo's own chat shows the developer's prompt as typed.
 */
async function rawMarks(page, name) {
  const raw = await page.locator('[data-testid^="follow-up-view-"], [data-testid="follow-up-home-split"]').evaluateAll(views => views.flatMap(v => (v.innerText || "").split("\n")).filter(l => /`|\*\*/.test(l)));
  if (raw.length) throw new Error(`${name}: raw Markdown on screen: ${raw.slice(0, 3).join(" | ")}`);
}
/**
 * The Chat section with Markdown (`--only steps-md`): Home's pane and the side panel, desktop and 390x844, light and
 * dark; then the same workspace's Needs you question and Activity's task-done note (agent-text-renders-its-markdown).
 */
async function stepsMarkdownShots({ shoot }) {
  const spec = STEPS_MD_STATES[0];
  const steps = page => page.getByRole("button", { name: /^Chat(,|$)/ }).filter({ visible: true }).first();
  const ready = name => async page => {
    await steps(page).waitFor({ timeout: 60_000 });
    if ((await steps(page).getAttribute("aria-expanded")) === "false") await steps(page).click();
    await page.getByText("Rebased", { exact: false }).filter({ visible: true }).first().waitFor({ timeout: 60_000 });
    const more = page.getByRole("button", { name: "Show the whole message" }).filter({ visible: true }).last();
    if (await more.count()) await more.click();
    const code = page.getByText("caps the gap between retries", { exact: false }).filter({ visible: true }).first();
    await code.waitFor({ timeout: 60_000 }); await code.scrollIntoViewIfNeeded(); await page.waitForTimeout(800);
    await rawMarks(page, name);
    const over = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    if (over) throw new Error(`${name} scrolls sideways`);
  };
  for (const theme of ["light", "dark"]) {
    await shoot(`steps-md-home-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => { await openHome(page); await (await homeRow(page, spec.title)).click(); await ready("steps-md-home")(page); });
    await shoot(`steps-md-panel-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => {
      await openChat(page, spec.title, spec.prompt);
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
      await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
      await ready("steps-md-panel")(page);
    });
    await shoot(`steps-md-phone-${theme}`, PHONE, theme, async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, spec.title)).click(); await ready("steps-md-phone")(page); });
    // Needs you's question, then Activity's task-done note, in Home's pane and on a phone.
    for (const [where, size] of [["home", { ...DESKTOP, height: 1000 }], ["phone", PHONE]]) {
      const open = async page => { await openHome(page); if (where === "phone") await page.setViewportSize(PHONE); await (await homeRow(page, spec.title)).click(); };
      await shoot(`steps-md-ask-${where}-${theme}`, size, theme, async page => {
        await open(page);
        const title = page.locator('[data-testid^="follow-up-view-"]').getByText(/Default for maxBackoffMs/).filter({ visible: true }).first();
        await title.waitFor({ timeout: 60_000 }); await title.scrollIntoViewIfNeeded(); await page.waitForTimeout(600);
        await rawMarks(page, `steps-md-ask-${where}`);
        // Inline code draws in a real monospace: "iiii" as wide as "MMMM" in the chip's computed font.
        const mono = await title.evaluate(el => {
          const chip = [...el.querySelectorAll("*")].find(n => /monospace/.test(getComputedStyle(n).fontFamily));
          if (!chip) return "no code chip";
          const cs = getComputedStyle(chip);
          const width = t => { const s = document.createElement("span"); s.style.cssText = `font-family:${cs.fontFamily};font-size:${cs.fontSize};position:absolute;visibility:hidden;white-space:pre`; s.textContent = t; document.body.append(s); const w = s.getBoundingClientRect().width; s.remove(); return w; };
          const [i, m] = [width("iiii"), width("MMMM")];
          return Math.abs(i - m) < 0.5 ? null : `proportional (${cs.fontFamily}: iiii ${i.toFixed(1)} vs MMMM ${m.toFixed(1)})`;
        });
        if (mono) throw new Error(`steps-md-ask-${where}: inline code is ${mono}`);
      });
      await shoot(`steps-md-activity-${where}-${theme}`, size, theme, async page => {
        await open(page);
        const view = page.locator('[data-testid^="follow-up-view-"]');
        const head = view.getByRole("button", { name: /^Activity(,|$)/ }).filter({ visible: true }).first();
        await head.waitFor({ timeout: 60_000 });
        if ((await head.getAttribute("aria-expanded")) === "false") await head.click();
        const done = view.getByText(/Task done · Cap RetryQueue/).filter({ visible: true }).first();
        await done.waitFor({ timeout: 60_000 }); await done.scrollIntoViewIfNeeded(); await page.waitForTimeout(600);
        await rawMarks(page, `steps-md-activity-${where}`);
      });
    }
  }
}
/**
 * A question with a numbered list and nested bullets (`--only md-list`, rich-text-caller-style-is-the-outer-box), in
 * Home's pane and the side panel at 1440 and on a 390x844 phone, light and dark. A shot fails when an item's words start
 * more than 24 px after its marker (2.6.0-rc.0 drew them halfway across) or the page scrolls sideways.
 */
async function mdListShots({ shoot }) {
  const spec = MD_LIST_STATES[0];
  const ready = name => async page => {
    const view = page.locator('[data-testid^="follow-up-view-"]').filter({ visible: true }).first();
    const first = view.getByText("invoice index rebuilds", { exact: false }).filter({ visible: true }).first();
    await first.waitFor({ timeout: 60_000 }); await first.scrollIntoViewIfNeeded(); await page.waitForTimeout(600);
    const gaps = await view.evaluate(el => [...el.querySelectorAll('[role="list"]')].flatMap(list => [...list.children].map(row => {
      const [marker, words] = row.children; if (!marker || !words) return null;
      // The marker's ink, not its box: on 2.6.0-rc.0 the box itself grew to half the row.
      const ink = range => { const r = document.createRange(); r.selectNodeContents(range); return r.getBoundingClientRect(); };
      const m = ink(marker); const w = ink(words);
      return { item: (words.textContent ?? "").slice(0, 30), gap: Math.round(w.left - m.right) };
    })).filter(Boolean));
    if (!gaps.length) throw new Error(`${name}: no list rows on screen`);
    const far = gaps.filter(g => g.gap > 24);
    if (far.length) throw new Error(`${name}: an item's words start far from its marker: ${JSON.stringify(far)}`);
    const over = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    if (over) throw new Error(`${name} scrolls sideways`);
  };
  for (const theme of ["light", "dark"]) {
    await shoot(`md-list-home-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => { await openHome(page); await (await homeRow(page, spec.title)).click(); await ready("md-list-home")(page); });
    await shoot(`md-list-panel-${theme}`, { ...DESKTOP, height: 1000 }, theme, async page => {
      await openChat(page, spec.title, spec.prompt);
      await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
      await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
      await ready("md-list-panel")(page);
    });
    await shoot(`md-list-phone-${theme}`, PHONE, theme, async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, spec.title)).click(); await ready("md-list-phone")(page); });
  }
}
/**
 * The Chat section (`--only chat-section`, invariant 135): the body at its steady height in the main tab and on a phone's
 * Home, at the newest step; the developer's long message opened with Show more; and one turn read back with Show earlier
 * messages. Light and dark. A shot fails when the steps' box changes height between them or the page scrolls sideways.
 */
async function chatSectionShots({ shoot }) {
  const spec = RS_STATES[0];
  const TAB = { width: 1320, height: 1000 };
  const steps = page => page.getByRole("button", { name: /^Chat(,|$)/ }).filter({ visible: true }).first();
  const box = page => page.locator("[data-follow-steps]").filter({ visible: true }).first();
  const heights = {};
  const settle = name => async page => {
    await steps(page).waitFor({ timeout: 60_000 });
    if ((await steps(page).getAttribute("aria-expanded")) === "false") await steps(page).click();
    await page.getByText("Done, the export no longer times out", { exact: false }).filter({ visible: true }).first().waitFor({ timeout: 60_000 }).catch(() => undefined);
    await page.waitForTimeout(900);
    const b = await box(page).boundingBox().catch(() => null);
    if (b) { const key = name.replace(/-(light|dark)$/, "").replace(/-(more|earlier)$/, ""); heights[key] ??= Math.round(b.height); if (Math.abs(heights[key] - Math.round(b.height)) > 1) throw new Error(`${name}: the steps' box is ${Math.round(b.height)} px, was ${heights[key]}`); console.log(`${name}: steps box ${Math.round(b.height)} px`); }
    if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`);
  };
  const tab = async page => { await page.setViewportSize(TAB); await openChat(page, spec.title, spec.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); };
  const home = async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, spec.title)).click(); };
  const toTop = async page => { await box(page).evaluate(el => { const sc = [el, ...el.querySelectorAll("*")].find(n => n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)); if (sc) sc.scrollTop = 0; }); await page.waitForTimeout(400); };
  const more = async page => { await toTop(page); const b = box(page).getByRole("button", { name: "Show the whole message" }).first(); if (await b.count()) { await b.click(); await page.waitForTimeout(400); } await toTop(page); };
  const earlier = async page => { await toTop(page); const b = box(page).getByRole("button", { name: "Show earlier messages" }).first(); await b.click(); await page.waitForTimeout(1500); await toTop(page); };
  const opener = async (page, name) => { if (!await page.getByRole("button", { name: /^Open .*'s chat$/ }).filter({ visible: true }).count()) throw new Error(`${name}: no Open chat button in Chat's header`); };
  const panelBeside = async page => {
    await page.setViewportSize(TAB); await openChat(page, spec.title, spec.prompt);
    await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
    await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
    const v = page.locator('[data-testid="follow-up-view-panel"]').filter({ visible: true }).first(); await v.waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1500);
    if (await v.getByRole("button", { name: /^Chat(,|$)/ }).filter({ visible: true }).count()) throw new Error("chat-panel-beside: Chat shows beside its own agent's chat");
  };
  for (const theme of ["light", "dark"]) {
    await shoot(`chat-panel-beside-${theme}`, TAB, theme, panelBeside);
    await shoot(`chat-tab-${theme}`, TAB, theme, async page => { await tab(page); await settle(`chat-tab-${theme}`)(page); await opener(page, `chat-tab-${theme}`); });
    await shoot(`chat-tab-more-${theme}`, TAB, theme, async page => { await tab(page); await settle(`chat-tab-more-${theme}`)(page); await more(page); });
    await shoot(`chat-tab-earlier-${theme}`, TAB, theme, async page => { await tab(page); await settle(`chat-tab-earlier-${theme}`)(page); await earlier(page); });
    await shoot(`chat-phone-${theme}`, PHONE, theme, async page => { await home(page); await settle(`chat-phone-${theme}`)(page); await opener(page, `chat-phone-${theme}`); await box(page).evaluate(el => el.scrollIntoView({ block: "center" })); });
    await shoot(`chat-phone-more-${theme}`, PHONE, theme, async page => { await home(page); await settle(`chat-phone-more-${theme}`)(page); await box(page).evaluate(el => el.scrollIntoView({ block: "center" })); await more(page); });
  }
}
/**
 * The agent peek (`--only peek`, invariant 137): the panel's agent line and Home's row, hovered for the 350 ms intent,
 * show the agent's turn; a permission shows Deny and Allow; a finished turn reads Idle; Home's selected row has no peek
 * (its pane shows the turn); a phone's tap opens the sheet with one Open chat. Light and dark.
 */
async function peekShots({ shoot }) {
  const TALL = { width: DESKTOP.width, height: 1000 };
  const peek = page => page.locator("[data-follow-peek]").first();
  const hoverOpen = async (page, target) => {
    await target.waitFor({ timeout: 60_000 });
    page.keepPointer = true; // the peek closes when the pointer leaves its line, as it should
    await target.hover();
    await peek(page).waitFor({ timeout: 15_000 }).catch(async error => {
      const seen = await page.evaluate(() => ({ floating: document.querySelectorAll("[data-floating-owner]").length, peek: document.querySelectorAll("[data-follow-peek]").length }));
      throw new Error(`no peek after hovering (${JSON.stringify(seen)}): ${error.message}`);
    });
    await page.waitForTimeout(1200);
    if (!await peek(page).isVisible()) throw new Error("the peek closed by itself while the pointer rested on its line");
  };
  const line = (page, text) => page.getByText(text).filter({ visible: true }).first();
  // The side panel, beside the agent's chat. On Paseo 0.17+ the header's Follow-up button opens the Follow-up tab,
  // whose agent card shows the turn and marks the agent on screen app-wide, so it rightly never peeks while that tab is
  // open (shared/peek.ts timelineOnScreen). The side panel is its own ⌘K command there and marks nothing; open only it.
  // Older hosts have no such command: their header button opens the side panel.
  const sideView = page => page.locator('[data-testid="follow-up-view-panel"]').filter({ visible: true }).first();
  const panel = async (page, spec) => {
    await openChat(page, spec.title, spec.prompt);
    await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
    const command = page.getByText("Follow-up: open in the side panel").first();
    if (await command.waitFor({ timeout: 5000 }).then(() => true, () => false)) await page.keyboard.press("Enter");
    else { await page.keyboard.press("Escape"); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); }
    await sideView(page).waitFor({ timeout: 60_000 });
  };
  const sideLine = (page, text) => sideView(page).getByText(text).filter({ visible: true }).first();
  for (const theme of ["light", "dark"]) {
    await shoot(`peek-panel-live-${theme}`, TALL, theme, async page => { await panel(page, PEEK_STATES[0]); await hoverOpen(page, sideLine(page, "Capping the retry gap")); });
    await shoot(`peek-panel-permission-${theme}`, TALL, theme, async page => {
      await panel(page, PEEK_STATES[1]); await hoverOpen(page, sideLine(page, "Rebuilding the bundle"));
      await peek(page).getByText("Allow", { exact: true }).waitFor({ timeout: 30_000 });
    });
    await shoot(`peek-panel-done-${theme}`, TALL, theme, async page => { await panel(page, PEEK_STATES[2]); await hoverOpen(page, sideLine(page, "Fixing the flaky test")); });
    await shoot(`peek-home-${theme}`, DESKTOP, theme, async page => {
      await openHome(page);
      await hoverOpen(page, await homeRow(page, PEEK_STATES[0].title));
    });
    await shoot(`peek-panel-phone-${theme}`, PHONE, theme, async page => {
      // A phone's tap on a side-panel line opens the peek as a sheet. On 0.17+ the side panel opened by command
      // doesn't come along to the phone width: reopen it with Paseo's panel toggle (the Follow-up tab would show the
      // turn itself, so no sheet there). 0.15/0.16: the side panel's larger view.
      await panel(page, PEEK_STATES[0]);
      const larger = page.getByRole("button", { name: "Open the larger view", exact: true }).last();
      if (await larger.isVisible()) await larger.click();
      await page.setViewportSize(PHONE); await page.waitForTimeout(800);
      const toggle = page.locator('[data-testid="workspace-explorer-toggle"]').filter({ visible: true }).first();
      if (!await sideView(page).isVisible() && await toggle.isVisible()) await toggle.click();
      const onPanel = await sideView(page).waitFor({ timeout: 30_000 }).then(() => true, () => false);
      const target = onPanel ? sideLine(page, "Capping the retry gap") : line(page, "Capping the retry gap");
      await target.waitFor({ timeout: 60_000 });
      // Only the sheet's Open chat counts: the chat header has a button of the same name, and Paseo's phone sheet carries
      // no role="dialog" to scope by (2026-11-29: the sheet opened and a dialog-scoped wait still timed out). So the tap
      // must add an Open chat that wasn't on screen before it.
      const openChats = page.getByRole("button", { name: "Open chat" }).filter({ visible: true });
      const before = await openChats.count();
      await target.click();
      // Fails while the agent card's row select wins over the phone peek tap (`linePress`, invariant 183).
      const deadline = Date.now() + 30_000;
      while (await openChats.count() <= before) {
        if (Date.now() > deadline) throw new Error(`tapping the side panel's agent line opened no peek sheet (no new Open chat; ${before} before the tap)`);
        await page.waitForTimeout(250);
      }
      await page.waitForTimeout(1200);
      if (await openChats.count() !== before + 1) throw new Error("the phone sheet shows Open chat more than once");
    });
  }
  // Invariant 151 (an-open-peek-closes-when-the-pointer-is-away): open, then the pointer up to the Home title: closed within
  // a second. This harness freezes the page's clock (page.clock), which hides the early-timer race the invariant
  // guards; tests/agent-peek.test.ts holds the race, and the live-sized replay is described there.
  const away = async page => { const b = await (await homeRow(page, PEEK_STATES[0].title)).boundingBox(); const t = await page.getByText("Home", { exact: true }).first().boundingBox(); await page.mouse.move(b.x + 80, b.y - 4, { steps: 2 }); await page.mouse.move(t.x + 8, t.y + t.height / 2, { steps: 12 }); };
  const closedAfter = async (page, what) => {
    await page.waitForTimeout(1000);
    const open = await page.locator("[data-follow-peek]").count();
    log(`peek-close check ${open ? "FAILED" : "ok"}: ${what}`);
    if (open) failures.push(`peek-close: ${what}: the peek stayed open 1 s after the pointer left the row and the peek`);
  };
  for (const theme of ["light", "dark"]) {
    await shoot(`peek-close-open-${theme}`, DESKTOP, theme, async page => { await openHome(page); await hoverOpen(page, await homeRow(page, PEEK_STATES[0].title)); });
    await shoot(`peek-close-left-${theme}`, DESKTOP, theme, async page => {
      await openHome(page); await hoverOpen(page, await homeRow(page, PEEK_STATES[0].title));
      await away(page); page.keepPointer = true; await closedAfter(page, `left (${theme})`);
    });
  }
  // Q180 A: the selected row's pane already draws its turn, so hovering it opens nothing.
  await shoot("peek-home-selected-light", DESKTOP, "light", async page => {
    await openHome(page);
    const row = await homeRow(page, PEEK_STATES[0].title);
    await row.click(); await page.waitForTimeout(800); await row.hover(); await page.waitForTimeout(1200);
    if (await page.locator("[data-follow-peek]").count()) throw new Error("the selected row peeked although its pane shows its turn");
  });
}
/**
 * Scheduled tasks (`--only scheduled-tasks`, a-scheduled-task-arrives-once-at-its-time): the Tasks card with a time
 * still to send, one sent and one not sent (and why), the live line naming the check-back time; Send on a schedule's
 * At a time (opened on the task's time, and a time it refuses); Home's Waiting row. Desktop and phone, light and dark.
 * The sent and not-sent marks are written into state.json while the plugin is off, as the worker records them.
 */
async function scheduledShots({ shoot, seeded, call, cli }) {
  const spec = SCHEDULED_STATES[0];
  const w = seeded.workspaces.find(x => x.key === spec.key);
  await cli("plugin", "disable", "follow-up");
  await new Promise(r => setTimeout(r, 4000));
  const stateFile = join(home, "plugin-data", "follow-up", "state.json");
  const saved = JSON.parse(await fs.readFile(stateFile, "utf8"));
  const stored = saved.workspaces.find(x => x.id === w.workspaceId);
  const now = Date.parse(stored.updatedAt);
  const iso = ms => new Date(ms).toISOString();
  for (const o of stored.obligations) {
    if (o.title.startsWith("Tell the docs team")) o.trigger = { event: "at", delayDays: 0, at: iso(now - 50 * 60_000), queuedAt: iso(now - 50 * 60_000), sentAt: iso(now - 49 * 60_000) };
    if (o.title.startsWith("Rerun the smoke test")) o.trigger = { event: "at", delayDays: 0, at: iso(now - 20 * 60_000), notSent: "the agent was archived" };
  }
  await fs.writeFile(stateFile, JSON.stringify(saved));
  await cli("plugin", "enable", "follow-up").catch(error => { if (!/DAEMON_REQUEST_TIMEOUT/.test(`${error?.stdout ?? ""}${error?.message ?? ""}`)) throw error; });
  await until("Follow-up back with the scheduled marks", async () => {
    try { const r = await call("follow.get", { workspaceId: w.workspaceId }); return r.workspace.obligations.some(o => o.trigger?.notSent); } catch { return false; }
  }, { tries: 600, every: 500 });
  const TALL = { width: DESKTOP.width, height: 1100 };
  const fold = page => page.getByRole("button", { name: /^Agent's tasks, / }).filter({ visible: true }).last();
  const expand = async page => {
    await fold(page).waitFor({ timeout: 60_000 });
    if ((await fold(page).getAttribute("aria-expanded")) !== "true") await fold(page).click();
    await page.getByText(/^Didn't go out · /).filter({ visible: true }).first().waitFor({ timeout: 30_000 });
  };
  const panel = async page => { await page.setViewportSize(TALL); await openChat(page, spec.title, spec.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await expand(page); };
  const larger = async page => {
    await openChat(page, spec.title, spec.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await page.setViewportSize(PHONE); await expand(page);
  };
  const sheet = async page => {
    await page.getByRole("button", { name: /^Task: Recheck the CDN serves 1\.4\.0/ }).filter({ visible: true }).first().click();
    await page.getByText("Send on a schedule…").filter({ visible: true }).first().click();
    await page.getByRole("radio", { name: "At a time", exact: true }).filter({ visible: true }).first().waitFor();
    await page.getByText(/^Sends .*, your time$/).filter({ visible: true }).first().waitFor();
  };
  const refuse = async page => { await page.getByLabel("Send at, date and time").filter({ visible: true }).first().fill("next tuesday"); await page.getByText(/^Write a time like 14:30/).filter({ visible: true }).first().waitFor(); };
  const noSideways = name => async page => { if (await page.evaluate(() => document.documentElement.scrollWidth) > PHONE.width) throw new Error(`${name} scrolls sideways`); };
  for (const theme of ["light", "dark"]) {
    await shoot(`sc-panel-${theme}`, TALL, theme, async page => { await panel(page); await page.getByText(/checks back /).filter({ visible: true }).first().waitFor(); });
    await shoot(`sc-phone-${theme}`, PHONE, theme, async page => { await larger(page); await fold(page).evaluate(el => el.scrollIntoView({ block: "start" })); await noSideways("sc-phone")(page); });
    await shoot(`sc-sheet-${theme}`, TALL, theme, async page => { await panel(page); await sheet(page); });
    await shoot(`sc-sheet-refused-${theme}`, TALL, theme, async page => { await panel(page); await sheet(page); await refuse(page); });
    await shoot(`sc-sheet-phone-${theme}`, PHONE, theme, async page => { await larger(page); await sheet(page); await noSideways("sc-sheet-phone")(page); });
    await shoot(`sc-sheet-refused-phone-${theme}`, PHONE, theme, async page => { await larger(page); await sheet(page); await refuse(page); });
    await shoot(`sc-home-${theme}`, DESKTOP, theme, async page => { await openHome(page); await page.getByText(/Recheck the CDN serves 1\.4\.0 · checks back /).filter({ visible: true }).first().waitFor({ timeout: 60_000 }); });
    await shoot(`sc-home-phone-${theme}`, PHONE, theme, async page => { await openHome(page); await page.setViewportSize(PHONE); const line = page.getByText(/checks back /).first(); await line.waitFor({ state: "attached", timeout: 60_000 }); await line.evaluate(el => el.scrollIntoView({ block: "center" })); await line.waitFor({ timeout: 10_000 }); await noSideways("sc-home-phone")(page); });
  }
}
/**
 * Settings, one tab per category (Paseo 0.16+, client/settings-screens.ts), or Follow-up's own tabs on 0.15: every
 * category on desktop and 390 px, light and dark, and the links into it (the version mark opens General; ⌘K's
 * "Follow-up: settings" reopens the category last shown). Run on each host: HARNESS_PASEO=0.15.4, 0.16, and 0.17 via
 * PATH. Writes settings-tabs.json; any failed check fails the run.
 */
/**
 * Settings → Morning brief (docs/morning-brief.md#settings), every state, desktop and phone, light and dark: the
 * Sources card (all read; one failed with Retry, one waiting for a sign-in, mail off until turned on), every plan state
 * (found, the channel picker open, not found, a failed search, a pasted link, off, nothing picked) and the Linear queue
 * section. The fake mcpproxy's servers are fictional and found by their tools (sources-fixture.json changes their state). Fictional only: alice, #planning, made-up artifact links. The chat search is the fake mcpproxy's
 * (chat-fixture.json); the plan's title and item count are seeded as the ranker's plan read (ranker.json), with its
 * last run in the future so no scheduled ranking calls a model.
 */
/**
 * Compass (docs/compass.md), desktop and phone, light and dark: the card with one source read (dana's DM, fictional),
 * its editor open, a new source's presets, the one line when the Summaries provider has no guard, and Home's AI-priority
 * reason line naming Compass. The fake mcpproxy's chat has a history read; the fake claude makes two notes quoting her.
 */
async function compassShots({ shoot, call, home, seeded }) {
  await fs.writeFile(join(home, "sources-fixture.json"), JSON.stringify({ compass: true }));
  await call("follow.brief-sources", { check: true });
  const states = async (name, drive, { phoneOnly = false } = {}) => {
    for (const theme of ["light", "dark"]) for (const [device, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      if (phoneOnly && device !== "phone") continue;
      await shoot(`compass-${name}-${device}-${theme}`, viewport, theme, async page => {
        await page.setViewportSize(viewport);
        await openSettingsAt(page, "brief", viewport);
        const head = page.getByText("What sets your priorities", { exact: true }).first();
        await head.waitFor();
        await head.evaluate(e => e.scrollIntoView({ block: "start" }));
        await drive?.(page);
        // The settings tab strip is wider than the column, so opening a tab can leave the page scrolled sideways.
        await head.evaluate(e => { for (let n = e.parentElement; n; n = n.parentElement) n.scrollLeft = 0; });
        await page.waitForTimeout(300);
        if (viewport.width < 768) return undefined;
        const back = await page.getByText(/Back to plugins/).first().boundingBox().catch(() => null);
        const x = back ? Math.max(0, Math.floor(back.x) - 32) : 400;
        return { x, y: 0, width: viewport.width - x, height: viewport.height };
      });
    }
  };
  await states("empty", page => page.getByText("Nobody sets your priorities here yet").first().waitFor());
  await call("follow.set-compass", { source: { label: "Dana · product", who: { kind: "person", person: { id: "UDANA00001", name: "dana" } }, places: [{ kind: "conversation", sub: "dm", id: "UDANA00001", name: "dana" }],
    roles: ["priorities", "plan"], instructions: "P0 means today, P1 this week. A demo date is a deadline. Ignore hiring talk." } });
  await call("follow.set-compass", { instructions: "'The retry work' is APP-142. Customer asks wait for the plan unless they name a date.", glossary: [{ words: "the retry work", means: { issue: "APP-142" } }] });
  await call("follow.read-compass", {});
  await states("card", page => page.getByText(/2 notes live/).first().waitFor({ timeout: 30_000 }));
  await states("notes", async page => { await page.getByRole("button", { name: /Show Dana · product's notes/ }).first().click(); await page.getByText(/Until /).first().waitFor(); });
  await states("editor", async page => { await page.getByRole("button", { name: /Show Dana · product's notes/ }).first().click(); await page.getByRole("button", { name: "Edit Dana · product" }).first().click(); await page.getByText("How to read this", { exact: true }).first().waitFor(); });
  await states("add", async page => { await page.getByRole("button", { name: "Add a source" }).first().click(); await page.getByText("Start from", { exact: true }).first().waitFor(); }, { phoneOnly: true });
  // One place for priority inputs: the built-in inputs follow the sources in the same list, each with its role; the
  // Linear queue's states open behind its chevron.
  await states("inputs", async page => {
    const row = page.getByText("Your Linear queue", { exact: true }).first();
    await row.waitFor({ timeout: 20_000 });
    await page.getByRole("button", { name: /Show Your Linear queue's setting/ }).first().click();
    await page.getByText("Counts as the queue", { exact: true }).first().waitFor();
    await row.evaluate(e => e.scrollIntoView({ block: "start" }));
  });
  await states("when", async page => { const h = page.getByText("When", { exact: true }).first(); await h.waitFor(); await h.evaluate(e => e.scrollIntoView({ block: "start" })); });
  await call("follow.set-agent-setting", { role: "about", entry: { provider: "gemini", model: null } });
  await states("blocked", page => page.getByText(/Compass doesn't read on Gemini/).first().waitFor());
  await call("follow.set-agent-setting", { role: "about", entry: null });
  // Home's AI-priority reason line naming Compass (the ranker is off in the shots; the priorities write is its store's).
  const billing = seeded.workspaces.find(w => w.key === "billing");
  await actPlanned(call, billing.agentId, "set_display", { values: { home_sort: "priority" } });
  await actPlanned(call, billing.agentId, "set_priorities", { priorities: [{ workspace: billing.workspaceId, score: 96, reason: "Dana: acme demo Thu, APP-142 first", sources: [{ kind: "compass", label: "Dana · product" }] }], replace: false });
  // Pinned context on screen: a note pinned by hand joins the read's, so Why it matters folds one ("+1 more").
  await call("follow.compass-note", { action: "pin", workspace: billing.workspaceId, what: "client call Tue: retries must be in", strength: "high" });
  for (const theme of ["light", "dark"]) for (const [device, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    await shoot(`compass-reason-${device}-${theme}`, viewport, theme, async page => { await page.setViewportSize(viewport); await openHome(page); await page.getByText("Dana: acme demo Thu, APP-142 first").first().waitFor({ timeout: 20_000 }); });
  }
  // The panel's Why it matters (desktop: the panel beside the chat; phone: Home's detail), then its notes and ⋯ open.
  const why = page => page.getByText("Why it matters", { exact: true }).filter({ visible: true }).first();
  const openWhy = async (page, viewport) => {
    if (viewport.width < 768) {
      await openHome(page); await page.setViewportSize(viewport);
      await (await homeRow(page, "Billing retries")).click();
    } else {
      await openChat(page, "Billing retries", WORKSPACES.find(w => w.key === "billing").prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    }
    await why(page).waitFor({ timeout: 30_000 });
    // The panel's header is sticky: scroll the box's top just below it, never under it.
    await why(page).evaluate(e => { e.scrollIntoView({ block: "start" }); for (let n = e.parentElement; n; n = n.parentElement) if (n.scrollHeight > n.clientHeight && getComputedStyle(n).overflowY !== "visible") { n.scrollTop = Math.max(0, n.scrollTop - 24); break; } });
    await page.waitForTimeout(400);
  };
  for (const theme of ["light", "dark"]) for (const [device, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    await shoot(`compass-why-${device}-${theme}`, viewport, theme, page => openWhy(page, viewport));
    await shoot(`compass-why-open-${device}-${theme}`, viewport, theme, async page => {
      await openWhy(page, viewport);
      await page.getByRole("button", { name: /^\+\d+ more/ }).filter({ visible: true }).first().click();
      await page.getByRole("button", { name: "More actions for this note", exact: true }).filter({ visible: true }).first().click();
      await page.getByText("Tell the agent", { exact: true }).filter({ visible: true }).first().waitFor();
      await page.waitForTimeout(300);
    });
  }
  // Catch up: the billing card's head gains one muted Compass line.
  for (const [device, viewport, theme] of [["desktop", DESKTOP, "light"], ["phone", PHONE, "dark"]]) {
    await shoot(`compass-catchup-${device}-${theme}`, viewport, theme, async page => {
      await openHome(page); await page.setViewportSize(viewport);
      await page.getByRole("button", { name: /^Catch up on \d+ asks? that need you/ }).filter({ visible: true }).first().click();
      const line = () => page.getByText(/^Compass · /).filter({ visible: true }).first();
      for (let i = 0; !(await line().isVisible()); i++) {
        if (i > 30) throw new Error("compass: no Catch up card shows a Compass line");
        await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click();
        await page.waitForTimeout(250);
      }
      await page.waitForTimeout(800);
    });
  }
}

/**
 * Compass PR 5 (`--only compass-readers`, docs/compass.md#readers): every reader in Settings → Compass, desktop and
 * phone, light and dark. Sources of every kind in one list (a person's DM, everyone in a team channel, a Linear
 * project, a notes file on this machine, the calendar), the eight presets, the doc and file pickers, the tracker picker
 * over the queue's own projects, and Connections with a failing input. Fictional names only: Dana, #platform-team,
 * acme, a file under the harness's own home.
 */
async function compassReadersShots({ shoot, call, home }) {
  const data = join(home, "plugin-data", "follow-up");
  const queue = briefSinceQueue();
  for (const [key, project, milestone] of [["ACME-177", "Billing reliability", "Sprint 14"], ["ACME-142", "Billing reliability", "Sprint 14"], ["ACME-151", "Billing reliability", null], ["ACME-158", "Search", "Sprint 14"]]) Object.assign(queue.sweeps[0].issues[key], { project, milestone });
  await fs.writeFile(join(data, "linear-queue.json"), JSON.stringify(queue));
  const notesFile = join(home, "now.md");
  await fs.writeFile(notesFile, "# This week\n\n- ! renewal deck for acme\n\n# Later\n\nclean up the backlog\n");
  await fs.writeFile(join(home, "sources-fixture.json"), JSON.stringify({ compass: true, docs: true, calendar: true }));
  await call("follow.brief-sources", { check: true });
  const states = async (name, drive, { phoneOnly = false, at = "What sets your priorities" } = {}) => {
    for (const theme of ["light", "dark"]) for (const [device, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      if (phoneOnly && device !== "phone") continue;
      await shoot(`compass-readers-${name}-${device}-${theme}`, viewport, theme, async page => {
        await page.setViewportSize(viewport);
        await openSettingsAt(page, "brief", viewport);
        const head = page.getByText("What sets your priorities", { exact: true }).first();
        await head.waitFor();
        await head.evaluate(e => e.scrollIntoView({ block: "start" }));
        await drive?.(page);
        if (at !== "What sets your priorities") await page.getByText(at).last().evaluate(e => e.scrollIntoView({ block: "center" }));
        await head.evaluate(e => { for (let n = e.parentElement; n; n = n.parentElement) n.scrollLeft = 0; });
        await page.waitForTimeout(300);
        if (viewport.width < 768) return undefined;
        const back = await page.getByText(/Back to plugins/).first().boundingBox().catch(() => null);
        const x = back ? Math.max(0, Math.floor(back.x) - 32) : 400;
        return { x, y: 0, width: viewport.width - x, height: viewport.height };
      });
    }
  };
  // The presets, all offered: a chat, a docs tool, the queue and a calendar are here.
  await states("add", async page => { await page.getByRole("button", { name: "Add a source" }).first().click(); await page.getByText("Start from", { exact: true }).first().waitFor(); });
  // A doc: the docs tool's search, and a file on this machine checked first.
  await states("doc", async page => {
    await page.getByRole("button", { name: "Add a source" }).first().click();
    await page.getByRole("radio", { name: "A doc or notes" }).first().click();
    await page.getByRole("button", { name: "A file on this machine" }).first().click();
    const field = page.getByLabel("File path").first();
    await field.fill(notesFile); await field.press("Enter");
    await page.getByText("A file on this machine", { exact: true }).nth(1).waitFor({ timeout: 20_000 });
  });
  await states("tracker", async page => {
    await page.getByRole("button", { name: "Add a source" }).first().click();
    await page.getByRole("radio", { name: "A tracker project" }).first().click();
    await page.getByRole("button", { name: "Pick a project or label" }).first().click();
    await page.getByLabel("Search trackers").first().fill("Bill");
    await page.getByText(/Linear project · 3 of your issues/).first().waitFor({ timeout: 20_000 });
  });
  const set = source => call("follow.set-compass", { source });
  // The compass shots, when they ran first in this harness, already added Dana.
  if (!only.includes("compass")) await set({ label: "Dana · product", who: { kind: "person", person: { id: "UDANA00001", name: "Dana" } }, places: [{ kind: "conversation", sub: "dm", id: "UDANA00001", name: "Dana" }], roles: ["priorities", "plan"] });
  await set({ label: "Platform team", who: { kind: "anyone" }, places: [{ kind: "conversation", sub: "channel", id: "CPLAT00001", name: "platform-team" }], roles: ["priorities"], instructions: "Only the two leads, or messages with 'priority:'." });
  await set({ label: "Billing reliability", who: { kind: "anyone" }, places: [{ kind: "tracker", scope: "project", id: "linear:project:Billing reliability", name: "Billing reliability" }], roles: ["priorities"] });
  const file = (await call("follow.compass-find", { kind: "file", query: notesFile })).results[0].place;
  await set({ label: "Now", who: { kind: "me" }, places: [file], roles: ["self", "plan"], instructions: "A line starting with ! is urgent." });
  await set({ label: "Calendar deadlines", who: { kind: "me" }, places: [{ kind: "calendar", id: "primary", name: "Your calendar", filter: "with-guests" }], roles: ["deadlines"] });
  await call("follow.read-compass", {});
  await states("card", page => page.getByText(/Billing reliability · 3 notes live|3 notes live/).first().waitFor({ timeout: 30_000 }));
  await states("open", async page => { await page.getByRole("button", { name: /Show Billing reliability's notes/ }).first().click(); await page.getByText(/Webhook retries ignore/).first().waitFor(); });
  // Connections with a failing input: one count, the failure stays on its row above.
  await fs.writeFile(join(home, "sources-fixture.json"), JSON.stringify({ compass: true, docs: true, calendar: true, upstreams: { calendar: { connected: false, health: { level: "unhealthy", summary: "connection refused", action: null } } } }));
  await call("follow.brief-sources", { check: true });
  await new Promise(r => setTimeout(r, 1500));
  await states("connections", page => page.getByText(/needs? attention above/).first().waitFor({ timeout: 20_000 }), { at: /needs? attention above/ });
}

/**
 * Compass PR 4 (`--only compass-suggest`, docs/compass.md#suggestions-issues-nobodys-on): Nobody's on it in Needs you
 * (a raise and a Compass ask side by side), New's My issues with Compass's suggestions first, the brief's one Since
 * block, and Settings → Compass → When with the daytime read. The queue is briefSinceQueue's; compass.json is seeded
 * (readDay today, so no read replaces it). Fictional people and keys only.
 */
async function compassSuggestShots({ shoot, call, home, seeded }) {
  const data = join(home, "plugin-data", "follow-up");
  const now = BASE + VIEW;
  const iso = t => new Date(t).toISOString();
  const day = t => new Intl.DateTimeFormat("en-CA", { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
  await fs.writeFile(join(home, "sources-fixture.json"), JSON.stringify({ compass: true }));
  await call("follow.brief-sources", { check: true });
  const view = await call("follow.set-compass", { source: { label: "Dana · product", who: { kind: "person", person: { id: "UDANA00001", name: "Dana" } }, places: [{ kind: "conversation", sub: "dm", id: "UDANA00001", name: "Dana" }], roles: ["priorities"] } });
  const src = view.settings.sources[0].id;
  await new Promise(r => setTimeout(r, 1500)); // the new place's first read lands before the seed replaces its notes
  const billing = seeded.workspaces.find(w => w.key === "billing");
  const at = iso(now - 3600_000);
  const n = (id, over) => ({ id, source: src, place: "conversation:UDANA00001", role: "priorities", by: { id: "UDANA00001", name: "Dana" }, at, link: "https://chat.example/archives/D1/p1", quote: null, what: "", keys: [], kind: "issue",
    strength: "normal", until: null, untilWords: null, state: "live", endedAt: null, supersededBy: null, match: { score: 0, how: "none" }, restatedAt: at, ...over });
  const notes = [
    n("n-renewal", { what: "acme renewal call", keys: ["ACME-177"], quote: "ACME-177 has to be fixed before the acme renewal call on Friday", strength: "high", until: day(now + 2 * 86_400_000), untilWords: "Friday", match: { issue: "ACME-177", score: 1, how: "key" } }),
    n("n-rotate", { what: "before the audit", keys: ["OPS-12"], quote: "OPS-12 should happen before the audit", match: { issue: "OPS-12", score: 1, how: "key" } }),
    n("n-sso", { what: "SSO for acme", keys: ["ACME-40"], quote: "acme keeps asking about SSO, ACME-40", strength: "low", match: { issue: "ACME-40", score: 1, how: "key" } }),
    n("n-billing", { kind: "workspace", what: "retries for the client call", quote: "the retry work is really important for the client call", strength: "high", until: day(now + 86_400_000), untilWords: "tomorrow", match: { workspace: billing.workspaceId, score: 0.7, how: "title" } }),
    n("n-okta", { what: "Okta SSO", state: "retracted", endedAt: iso(now - 1800_000), quote: "Okta SSO can wait" }),
    n("n-deck", { kind: "event", what: "the board deck", quote: "can you look at the board deck numbers" }),
  ];
  const seed = async () => {
    await fs.writeFile(join(data, "linear-queue.json"), JSON.stringify(briefSinceQueue()));
    await fs.writeFile(join(data, "compass.json"), JSON.stringify({ version: 1, cursors: {}, notes, day: null, readDay: day(now), lastRead: { at, trigger: "morning", ok: true, notes: 4, error: null }, refused: [], removed: [], dayReadAt: iso(now) }));
    await page0();
  };
  // A seed is read on the next read of each store; poke the home feed's answer so the push carries it.
  const page0 = () => call("follow.priorities", {}).catch(() => undefined);
  const each = async (name, drive, devices = [["desktop", DESKTOP], ["phone", PHONE]]) => {
    for (const theme of ["light", "dark"]) for (const [device, viewport] of devices) {
      await seed();
      await shoot(`cs-${name}-${device}-${theme}`, viewport, theme, async page => {
        await page.setViewportSize(viewport);
        const clip = await drive(page, viewport.width < 768, viewport);
        await page.waitForTimeout(500);
        return clip;
      });
    }
  };
  // Needs you: the raise (ACME-142) and Dana's urgent ask (ACME-177), one row kind; hover reveals the x.
  await each("needs", async (page, phone) => {
    await openHome(page);
    const row = page.getByLabel(/^Needs you: ACME-177, nobody's on it/).filter({ visible: true }).first();
    await row.waitFor({ timeout: 30_000 });
    await page.getByLabel(/^Needs you: ACME-142, nobody's on it/).filter({ visible: true }).first().waitFor();
    if (!phone) await row.hover();
  });
  // The brief: one Since block, Compass's lines first.
  await each("since", async (page, phone) => {
    await openHome(page);
    if (phone) await page.getByText("Morning brief", { exact: true }).filter({ visible: true }).first().click();
    const head = page.getByText(/· Dana, your Linear queue$/).filter({ visible: true }).first();
    await head.waitFor({ timeout: 30_000 });
    await head.evaluate(e => e.scrollIntoView({ block: "start" }));
  });
  // New: My issues with OPS-12 moved up with its reason, ACME-177 and ACME-40 joining with the compass glyph.
  const dialog = page => page.locator('[role="dialog"][aria-label="Dispatch"]').filter({ visible: true }).first();
  await each("new", async (page, phone) => {
    await openHome(page);
    await page.getByRole("button", { name: /^Dispatch( \(.+\))?$/ }).filter({ visible: true }).last().click();
    await dialog(page).waitFor();
    await dialog(page).getByText("Dana: before the audit").filter({ visible: true }).first().waitFor({ timeout: 30_000 });
    // Desktop: select OPS-12 (an issue the fake Linear has) so the preview shows its actions and {why}.
    if (!phone) await dialog(page).getByRole("button", { name: /^OPS-12 Rotate/ }).first().click();
  });
  // Settings → Compass → When: the morning read, then During the day and Issues nobody's on.
  await each("when", async (page, phone, viewport) => {
    await openSettingsAt(page, "brief", viewport);
    const h = page.getByText("During the day", { exact: true }).first();
    await h.waitFor({ timeout: 30_000 });
    await page.getByText("When", { exact: true }).first().evaluate(e => e.scrollIntoView({ block: "start" }));
    if (phone) return undefined;
    const back = await page.getByText(/Back to plugins/).first().boundingBox().catch(() => null);
    const x = back ? Math.max(0, Math.floor(back.x) - 32) : 400;
    return { x, y: 0, width: viewport.width - x, height: viewport.height };
  });
}

async function morningBriefShots({ shoot, call, home }) {
  const A1 = "https://claude.ai/artifact/0a1b2c3d-week-plan", A2 = "https://claude.ai/artifact/7e6f5a4b-week-plan";
  const setChat = v => fs.writeFile(join(home, "chat-fixture.json"), JSON.stringify(v));
  const setSources = v => fs.writeFile(join(home, "sources-fixture.json"), JSON.stringify(v));
  let ranHealth = { health: {}, errors: {} };
  const seedRead = (url, title, items, ago = 2 * 3600_000) => fs.writeFile(join(home, "plugin-data", "follow-up", "ranker.json"), JSON.stringify({ version: 1, lastHash: null, lastRunAt: "2099-01-01T00:00:00.000Z", lastModelAt: null, day: null, runsToday: 0, ...ranHealth, notStarted: [], last: null, slackSince: null,
    planning: { url, at: new Date(BASE + VIEW - ago).toISOString(), value: { title, url, items: Array.from({ length: items }, (_, i) => ({ level: "milestone", title: `Milestone ${i + 1}`, keys: i < items - 3 ? [`ACME-${200 + i}`] : [] })) } }, prev: {}, model: null }));
  // Sources sit above the plan: the plan's states scroll to it; the Sources states stay at the top.
  const states = async (name, drive, { top = false } = {}) => {
    for (const theme of ["light", "dark"]) for (const [device, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      await shoot(`mb-${name}-${device}-${theme}`, viewport, theme, async page => {
        await page.setViewportSize(viewport);
        await openSettingsAt(page, "brief", viewport);
        const plan = page.getByText("This week's plan", { exact: true }).first();
        await plan.waitFor();
        if (!top) await plan.evaluate(e => e.scrollIntoView({ block: "start" }));
        await drive?.(page);
        await page.waitForTimeout(300);
        // Desktop: only Follow-up's pane, from "Back to plugins" (the host's settings sidebar beside it isn't ours).
        if (viewport.width < 768) return undefined;
        const back = await page.getByText(/Back to plugins/).first().boundingBox().catch(() => null);
        const x = back ? Math.max(0, Math.floor(back.x) - 32) : 400;
        return { x, y: 0, width: viewport.width - x, height: viewport.height };
      });
    }
  };
  // This week's plan comes from Compass: none until a source posts it; dana's DM (the fake history read) shares A1.
  await setSources({ compass: true });
  await states("plan-no-source", page => page.getByText("No source posts the plan").first().waitFor());
  await seedRead(A1, "Week of Mar 2", 18);
  await call("follow.set-compass", { source: { label: "Dana · product", who: { kind: "person", person: { id: "UDANA00001", name: "dana" } }, places: [{ kind: "conversation", sub: "dm", id: "UDANA00001", name: "dana" }], roles: ["priorities", "plan"] } });
  await call("follow.read-compass", {});
  await states("plan-found", page => page.getByText("Week of Mar 2").first().waitFor({ timeout: 30_000 }));
  // The plan's line under the source that posted it, at the top of the list.
  await states("plan-source", page => page.getByText(/Shared this week.s plan/).first().waitFor({ timeout: 30_000 }), { top: true });
  // The built-in inputs, in the same list: every source read (opening Settings asks the fake mcpproxy again).
  const sourcesReady = page => page.getByText(/^Checked /).first().waitFor({ timeout: 15_000 });
  const inputs = page => page.getByText("Your Linear queue", { exact: true }).first().evaluate(e => e.scrollIntoView({ block: "start" }));
  ranHealth = { health: { linear: "ok", slack: "ok", github: "ok", calendar: "ok", planning: "ok" }, errors: {} };
  await seedRead(A1, "Week of Mar 2", 18);
  await setSources({ compass: true, linear: true });
  await call("follow.sweep-queue", {});
  await states("sources", async page => { await sourcesReady(page); await inputs(page); }, { top: true });
  // One read failed (Retry), one server waiting for a sign-in, and mail there but off until turned on.
  ranHealth = { health: { linear: "ok", slack: "failed", github: "ok", planning: "ok" }, errors: { slack: "mcpproxy couldn't run the chat search." } };
  await seedRead(A1, "Week of Mar 2", 18);
  await setSources({ compass: true, linear: true, mail: true, upstreams: { calendar: { connected: false, authenticated: false, oauth: {} } } });
  await states("sources-failing", async page => { await sourcesReady(page); await page.getByText("mcpproxy couldn't run the chat search.").first().waitFor(); await inputs(page); }, { top: true });
  // Ask: a server no recipe fits (the tracker) shows Preview; the preview (the fake claude plans one read and sums it up)
  // shows what it would add, with Turn on.
  ranHealth = { health: { linear: "ok", slack: "ok", github: "ok", calendar: "ok", planning: "ok" }, errors: {} };
  await seedRead(A1, "Week of Mar 2", 18);
  await setSources({ compass: true, linear: true, ask: true });
  const trackerRow = page => page.getByText("tracker", { exact: true }).first().evaluate(e => e.scrollIntoView({ block: "center" }));
  await states("ask-off", async page => { await sourcesReady(page); await page.getByRole("button", { name: /Preview what Ask would read from tracker/ }).first().waitFor(); await trackerRow(page); }, { top: true });
  await call("follow.brief-sources", { check: true });
  await new Promise(r => setTimeout(r, 1500));
  await call("follow.set-brief-sources", { preview: "mcp:tracker" });
  await states("ask-preview", async page => { await sourcesReady(page); await page.getByText(/would add these 2 to today.s brief/).first().waitFor({ timeout: 30_000 }); await trackerRow(page); }, { top: true });
  await setSources({ compass: true });
  ranHealth = { health: {}, errors: {} };
  await call("follow.set-brief-plan", { link: A2, mode: "link" });
  // Read a minute after it was pasted (the daemon's clock is BASE + VIEW).
  await seedRead(A2, "Week 10 plan", 14, -60_000);
  await states("plan-pasted", page => page.getByText("Week 10 plan").first().waitFor());
  await call("follow.set-brief-plan", { mode: "off" });
  await states("plan-off", page => page.getByText("No plan", { exact: true }).first().waitFor());
  await states("when", async page => { const h = page.getByText("Workdays", { exact: true }).first(); await h.waitFor(); await h.scrollIntoViewIfNeeded(); await page.mouse.wheel(0, 600); });
  await briefSinceShots({ shoot, call, home });
}

/**
 * The brief's Since block, the queue screen and decision Q8's raised item (docs/morning-brief.md#in-the-brief), desktop
 * and phone, light and dark. The queue is seeded as linear-queue.json (the store reads a changed file again): a sweep
 * last Friday and one this morning, with the log between them, so "since" is Friday's sweep. Fictional keys only.
 */
function briefSinceQueue() {
  const now = BASE + VIEW, fri = now - 5 * 86_400_000, today = now - 3600_000;
  const iso = t => new Date(t).toISOString();
  const day = t => new Intl.DateTimeFormat("en-CA", { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
  const due = d => day(now + d * 86_400_000);
  const i = (key, title, priority, state, stateType, dueOn = null) => ({ key, title, priority, state, stateType, due: dueOn, team: "Acme", project: null, milestone: null, url: `https://linear.example/acme/issue/${key}`, updatedAt: iso(today) });
  const filler = Array.from({ length: 9 }, (_, n) => i(`ACME-${190 + n}`, ["Empty state for the reports list", "Sort invoices by due date", "Typo in the billing settings help text", "Export filters to CSV", "Keyboard focus ring on the date picker", "Paginate the audit log", "Trim whitespace in coupon codes", "Show the plan's renewal date", "Dark mode for the receipts page"][n], 4, "Backlog", "backlog"));
  const now_ = [
    i("ACME-177", "Webhook retries ignore the per-endpoint limit", 1, "Todo", "unstarted", due(2)),
    i("ACME-142", "Retry failed charges with exponential backoff", 2, "Todo", "unstarted"),
    i("ACME-151", "Export the audit log as CSV from the admin page", 2, "In Progress", "started", due(1)),
    i("ACME-158", "Search filters lose their state after Back", 3, "In Progress", "started"),
    i("APP-151", "Dunning email copy for failed renewals", 3, "Todo", "unstarted"),
    i("APP-139", "Rate-limit webhook retries per endpoint", 4, "Backlog", "backlog"),
    i("ACME-181", "Typo in the coupon help text", 4, "Backlog", "backlog"), i("ACME-182", "Empty state for the payouts list", 4, "Backlog", "backlog"), i("ACME-183", "Sort refunds by date", 4, "Backlog", "backlog"),
    ...filler,
    i("ACME-201", "Tidy the old billing feature flags", 0, "Backlog", "backlog"), i("ACME-202", "Rename the invoices table columns", 0, "Backlog", "backlog"),
  ];
  // Who opened each and when (the row's "opened by Dana · 12 days ago"): by you (the viewer, user-alice), by someone
  // else, no creator known (only the age), a due date plus a creator, and old issues that read as a date.
  const opened = {
    "ACME-177": [0.2, "Dana", "user-dana"], "ACME-142": [12, "Alice", "user-alice"], "ACME-151": [3, "Sam", "user-sam"], "ACME-158": [1, null, null],
    "APP-151": [40, "Dana", "user-dana"], "APP-139": [400, "Sam", "user-sam"], "ACME-201": [500, null, null], "ACME-202": [30, "Alice", "user-alice"],
  };
  for (const x of now_) { const [days, creator, creatorId] = opened[x.key] ?? [6, "Sam", "user-sam"]; Object.assign(x, { createdAt: iso(now - days * 86_400_000), creator, creatorId }); }
  const facts = x => ({ priority: x.priority, due: x.due, state: x.state });
  const before = now_.filter(x => !["ACME-177", "ACME-181", "ACME-182", "ACME-183"].includes(x.key)).map(x => x.key === "ACME-142" ? { ...x, priority: 4 } : x.key === "APP-139" ? { ...x, priority: 3 } : x.key === "ACME-151" ? { ...x, due: due(-1) } : x);
  before.push(i("ACME-120", "Retry receipts for refunded charges", 3, "In Progress", "started"), i("ACME-131", "Move the tax table to settings", 4, "Todo", "unstarted"));
  const byKey = list => Object.fromEntries(list.map(x => [x.key, x]));
  const prev = byKey(before);
  const log = [];
  for (const x of now_) { const b = prev[x.key]; if (!b) log.push({ at: iso(today), key: x.key, title: x.title, url: x.url, before: null, after: facts(x), left: null }); else if (JSON.stringify(facts(b)) !== JSON.stringify(facts(x))) log.push({ at: iso(today), key: x.key, title: x.title, url: x.url, before: facts(b), after: facts(x), left: null }); }
  log.push({ at: iso(today), key: "ACME-120", title: prev["ACME-120"].title, url: prev["ACME-120"].url, before: facts(prev["ACME-120"]), after: null, left: { cause: "done", state: "Done", to: null } });
  log.push({ at: iso(today), key: "ACME-131", title: prev["ACME-131"].title, url: prev["ACME-131"].url, before: facts(prev["ACME-131"]), after: null, left: { cause: "reassigned", state: null, to: "bob" } });
  return { version: 1, sweeps: [{ at: iso(today), complete: true, pages: 4, issues: byKey(now_) }, { at: iso(fri), complete: true, pages: 4, issues: prev }], log,
    last: { at: iso(today), trigger: "morning", ok: true, complete: true, pages: 4, reads: 2, durationMs: 4200, error: null, total: now_.length },
    seen: null, morningDay: day(now), viewer: "user-alice", dismissed: [] };
}
async function briefSinceShots({ shoot, call, home }) {
  const file = join(home, "plugin-data", "follow-up", "linear-queue.json");
  // Two issues already have a workspace (a linked Linear key; keys the fake Linear knows), so the queue shows its workspace chip, the filters'
  // counts differ, and the brief says "<workspace> has it".
  const { workspaces } = await call("follow.list", {});
  for (const [key, title] of [["APP-139", "Webhook signing"], ["APP-151", "Invoice PDFs"]]) {
    const w = workspaces.find(x => x.title === title);
    if (w) await call("follow.set-linked-items", { workspaceId: w.id, action: "add", ref: key }).catch(e => log(`brief-since: couldn't link ${key}: ${e.message}`));
  }
  const seed = () => fs.writeFile(file, JSON.stringify(briefSinceQueue()));
  const each = async (name, drive) => {
    for (const theme of ["light", "dark"]) for (const [device, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      await seed();
      await shoot(`mb-${name}-${device}-${theme}`, viewport, theme, async page => {
        await page.setViewportSize(viewport);
        await openHome(page);
        await drive(page, viewport.width < 768);
        await page.waitForTimeout(400);
      });
    }
  };
  // Phones: the brief is its own row on Home's list; the Since block sits under the headline.
  const brief = async (page, phone) => {
    if (phone) await page.getByText("Morning brief", { exact: true }).filter({ visible: true }).first().click();
    const head = page.getByText(/your Linear queue$/).filter({ visible: true }).first();
    await head.waitFor({ timeout: 20_000 });
    await head.evaluate(e => e.scrollIntoView({ block: "start" }));
  };
  await each("since", brief);
  await each("queue-screen", async (page, phone) => {
    await brief(page, phone);
    await page.getByRole("link", { name: /Open your Linear queue/ }).filter({ visible: true }).first().click();
    await page.getByText("Your Linear queue", { exact: true }).filter({ visible: true }).first().waitFor();
    await page.getByText(/^Urgent · 1$/).filter({ visible: true }).first().waitFor();
  });
  // The raised issue is the first row of Needs you; hovering it reveals its x (invariant 59).
  await each("raised", async (page, phone) => {
    const row = page.getByLabel(/^Needs you: ACME-142, nobody's on it/).filter({ visible: true }).first();
    await row.waitFor({ timeout: 20_000 });
    if (!phone) await row.hover();
  });
}

/**
 * The daily brief (docs/morning-brief.md#the-daily-brief, invariant 197): Home's brief pane with today's meetings,
 * the day line and Needs you today, desktop and phone, light and dark. The meetings are seeded as ranker.json's
 * `calendar` (what the morning read keeps; the brief reads no calendar of its own) on the view's own day, and the queue
 * as linear-queue.json, so a raised issue nobody's on heads the list. Fictional titles only.
 */
async function dailyBriefShots({ shoot, home, call, seeded }) {
  const dir = join(home, "plugin-data", "follow-up");
  const now = BASE + VIEW;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  // Meetings as offsets from the view's start of day in the host's zone (the clock the worker reads).
  const midnight = now - (now - new Date(`${day}T00:00:00`).getTime());
  const at = (h, m = 0) => new Date(midnight + (h * 60 + m) * 60_000).toISOString();
  const events = [
    { title: "Standup", start: at(9, 30), end: at(9, 45), url: "https://calendar.example.com/e/standup" },
    { title: "Pricing review", start: at(11), end: at(12), url: "https://calendar.example.com/e/pricing" },
    { title: "Platform sync", start: at(16, 30), end: at(17), url: null },
  ];
  const seed = async () => {
    let state = {}; try { state = JSON.parse(await fs.readFile(join(dir, "ranker.json"), "utf8")); } catch { /* fresh */ }
    await fs.writeFile(join(dir, "ranker.json"), JSON.stringify({ version: 1, lastHash: null, lastRunAt: null, lastModelAt: null, day: null, runsToday: 0, health: {}, notStarted: [], last: null, slackSince: null, errors: {}, planning: null, prev: {}, model: null,
      ...state, calendar: { day, at: new Date(now - 3 * 3600_000).toISOString(), events } }));
    await fs.writeFile(join(dir, "linear-queue.json"), JSON.stringify(briefSinceQueue()));
  };
  // Off (today's view), then on (Display enable_new_workspace_view, set the way an agent sets it): the brief is Home's,
  // the same either way, and with the setting on a phone's Needs you today line opens its workspace in the new view.
  const agentId = seeded.workspaces[0].agentId;
  for (const on of [false, true]) {
    if (on) await actPlanned(call, agentId, "set_display", { values: { enable_new_workspace_view: true } });
    for (const theme of ["light", "dark"]) for (const [device, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) await briefShot(on, theme, device, viewport);
    for (const theme of ["light", "dark"]) if (on) await seed(), await shoot(`daily-brief-on-line-phone-${theme}`, PHONE, theme, async page => {
      await page.setViewportSize(PHONE);
      await openHome(page);
      await page.getByText("Morning brief", { exact: true }).filter({ visible: true }).first().click();
      await page.getByText(/^Needs you today · \d+$/).filter({ visible: true }).first().waitFor({ timeout: 20_000 });
      await page.getByText("Search filters", { exact: true }).filter({ visible: true }).first().click();
      await page.locator('[data-testid="follow-up-view-home"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      const inNew = await page.locator('[data-testid="follow-up-index"], [data-testid="follow-up-reader"]').filter({ visible: true }).count();
      if (!inNew) failures.push(`daily-brief-on-line-phone-${theme}: the line didn't open the new workspace view`);
      await page.waitForTimeout(1500);
    });
  }
  await actPlanned(call, agentId, "set_display", { values: { enable_new_workspace_view: false } });
  async function briefShot(on, theme, device, viewport) {
    await seed();
    await shoot(`daily-brief${on ? "-on" : ""}-${device}-${theme}`, viewport, theme, async page => {
      await page.setViewportSize(viewport);
      await openHome(page);
      if (viewport.width < 768) await page.getByText("Morning brief", { exact: true }).filter({ visible: true }).first().click();
      await page.getByText(viewport.width < 768 ? /^Needs you today · \d+$/ : /^Already sorted$/).filter({ visible: true }).first().waitFor({ timeout: 20_000 });
      await page.getByLabel(/^Today's meetings:/).filter({ visible: true }).first().waitFor({ timeout: 20_000 });
      await page.waitForTimeout(400);
      // A Since line's ⋯ never wraps onto a line of its own: it shares a line with the last action button.
      const more = await page.getByRole("button", { name: /^More ways to start / }).filter({ visible: true }).first().boundingBox();
      const last = await page.getByRole("button", { name: /^Plan as artifact/ }).filter({ visible: true }).first().boundingBox();
      if (!more || !last) throw new Error("daily-brief: no Since line actions to check");
      const mid = b => b.y + b.height / 2;
      if (Math.abs(mid(more) - mid(last)) > 4) failures.push(`daily-brief-${device}-${theme}: ⋯ wrapped onto its own line`);
      await page.mouse.move(Math.round(viewport.width / 2), 8);
    });
  }
}

async function settingsTabsShots({ shoot, out }) {
  const checks = [];
  const check = (name, okay, detail = {}) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`settings-tabs: ${name}`); log(`settings-tabs check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  const shape = page => page.evaluate(() => ({
    native: [...document.querySelectorAll('[data-testid^="plugin-settings-tab-"]')].filter(e => e.offsetParent).map(e => e.textContent.trim()),
    inner: [...document.querySelectorAll('[role="tablist"] [role="tab"]')].filter(e => e.offsetParent).map(e => e.textContent.trim()),
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  }));
  const selected = page => page.evaluate(() => {
    const native = [...document.querySelectorAll('[data-testid^="plugin-settings-tab-"]')].find(e => e.offsetParent && (e.getAttribute("aria-selected") === "true" || e.getAttribute("aria-checked") === "true" || e.closest("[aria-selected=true]")));
    const inner = [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].find(e => e.offsetParent);
    return (native ?? inner)?.textContent.trim() ?? null;
  });
  const order = Object.values(SETTINGS_TITLES);
  // 0.16+: from Paseo's plugin page's left edge ("Back to plugins"), so its tabs show whole; 0.15: Follow-up's pane.
  const settingsClip = async (page, vp) => {
    // Wait for the page: a missing anchor fails the shot rather than cropping at a guess.
    const back = nativeSettingsTabs ? await page.getByText("Back to plugins").filter({ visible: true }).first().boundingBox({ timeout: 15000 }) : null;
    if (nativeSettingsTabs && !back) throw new Error("settings-tabs: no \"Back to plugins\" to crop from");
    const x = back ? Math.max(0, Math.floor(back.x) - 32) : 400;
    return { x, y: 0, width: vp.width - x, height: vp.height };
  };
  for (const theme of ["light", "dark"]) for (const [size, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) for (const category of Object.keys(SETTINGS_SCREENS)) {
    await shoot(`st-${category}-${size}-${theme}`, vp, theme, async page => {
      await page.setViewportSize(vp);
      await openSettingsAt(page, category, vp);
      await page.waitForTimeout(800);
      const got = await shape(page);
      if (nativeSettingsTabs) {
        check(`${size} ${theme} ${category}: Paseo's tabs are the ${order.length} categories in order`, JSON.stringify(got.native) === JSON.stringify(order), got);
        check(`${size} ${theme} ${category}: Follow-up draws no tabs of its own`, got.inner.length === 0, got);
      } else if (vp.width >= 768) check(`${size} ${theme} ${category}: 0.15 keeps Follow-up's own tabs`, JSON.stringify(got.inner) === JSON.stringify(order), got);
      check(`${size} ${theme} ${category}: no horizontal page scroll`, !got.overflowX, got);
      // Only Follow-up's settings: the host settings sidebar beside it names the machine.
      return vp.width >= 768 ? await settingsClip(page, vp) : undefined;
    });
  }
  // Links into settings: the version mark on Home opens General, ⌘K reopens the last category (Reviewers here).
  await shoot("st-links-check", DESKTOP, "dark", async page => {
    await openSettingsAt(page, "reviewers", DESKTOP); await page.waitForTimeout(800);
    await openHome(page);
    await page.getByRole("button", { name: /^Follow-up version / }).filter({ visible: true }).first().click();
    await page.waitForTimeout(1500);
    check("the version mark opens General", /\/plugins\/follow-up\/projects$/.test(new URL(page.url()).pathname) && (!nativeSettingsTabs || await selected(page) === "General"), { url: new URL(page.url()).pathname, selected: await selected(page) });
    await openSettingsAt(page, "reviewers", DESKTOP); await page.waitForTimeout(800);
    await openHome(page);
    await page.keyboard.press("Control+k"); await page.waitForTimeout(400);
    await page.keyboard.type("Follow-up: settings"); await page.waitForTimeout(500); await page.keyboard.press("Enter"); await page.waitForTimeout(1500);
    const path = new URL(page.url()).pathname;
    check("⌘K Follow-up: settings reopens Reviewers", nativeSettingsTabs ? path.endsWith("/plugins/follow-up/reviewers") : await page.getByRole("tab", { name: /^Reviewers/, selected: true }).filter({ visible: true }).count() > 0, { url: path, selected: await selected(page) });
    return settingsClip(page, DESKTOP);
  });
  await fs.writeFile(join(out, "settings-tabs.json"), JSON.stringify(checks, null, 2));
  log(`settings-tabs: ${checks.filter(c => c.ok).length}/${checks.length} checks passed`);
}
/** A fictional deploy check (Q55 mocks): the values live in host settings, set by an agent. */
const DEPLOY_FIXTURE = { gcpProject: "acme-prod", serviceLabel: "rollout-group=app", servicePrefix: "acme-service-app-", roles: ["backend", "web", "worker"], registry: "us-central1-docker.pkg.dev", imagePath: "acme-prod/acme-docker", images: ["prod-app-backend", "prod-app-web"] };
async function deployCheckShots({ shoot, call }) {
  // Settings → Following → PR workflow → Repositories → example/app, scrolled to its Deploy check row: set up, then not.
  const fold = async (page, vp) => {
    await page.setViewportSize(vp);
    await openSettingsAt(page, "following", vp);
    const header = page.getByRole("button", { name: /^example\/app, / }).filter({ visible: true }).first();
    await header.waitFor();
    if (await header.getAttribute("aria-expanded") !== "true") await header.click();
    const label = page.getByText("Deploy check", { exact: true }).filter({ visible: true }).first();
    await label.waitFor();
    await label.evaluate(el => el.scrollIntoView({ block: "center" }));
    // Only Follow-up's own pane: the host settings sidebar beside it names the machine.
    return vp.width >= 768 ? { x: 400, y: 0, width: vp.width - 400, height: vp.height } : undefined;
  };
  for (const theme of ["light", "dark"]) for (const [size, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    await call("follow.set-pr-workflow", { repo: "example/app", deploy: DEPLOY_FIXTURE });
    await shoot(`deploy-set-${size}-${theme}`, vp, theme, page => fold(page, vp));
    await call("follow.set-pr-workflow", { repo: "example/app", deploy: null });
    await shoot(`deploy-none-${size}-${theme}`, vp, theme, page => fold(page, vp));
  }
}
/**
 * who-merges (a-pr-you-cant-merge-never-asks-you): a PR in a repository the developer can only read reads "Maintainers
 * merge" in its workspace's Pull requests and its sheet says who it waits on, with no Merge; a merge row carries "Let the
 * agent merge in example/app". Desktop and phone, light and dark. Checks: no Merge offered for #290 anywhere on screen,
 * and no horizontal overflow; writes who-merges.json.
 */
async function whoMergesShots({ shoot }) {
  const [outside, merge] = WHO_MERGES_STATES;
  const results = [];
  const visible = l => l.filter({ visible: true }).first();
  const overflow = page => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  const open = async (page, vp, title) => { await openHome(page); await page.setViewportSize(vp); await (await homeRow(page, title)).click(); };
  for (const theme of ["light", "dark"]) for (const [size, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    await shoot(`wm-merge-row-${size}-${theme}`, vp, theme, async page => {
      await open(page, vp, merge.title);
      await visible(page.getByRole("button", { name: "Let the agent merge in example/app" })).waitFor({ timeout: 60000 });
      results.push({ shot: `wm-merge-row-${size}-${theme}`, link: true, overflow: await overflow(page) });
    });
    await shoot(`wm-outside-row-${size}-${theme}`, vp, theme, async page => {
      await open(page, vp, outside.title);
      await visible(page.getByText("Waits on maintainers")).waitFor({ timeout: 60000 });
      const merges = await page.getByRole("button", { name: /Merge.*#?290/ }).filter({ visible: true }).count();
      results.push({ shot: `wm-outside-row-${size}-${theme}`, mergeButtons: merges, overflow: await overflow(page) });
    });
    await shoot(`wm-outside-sheet-${size}-${theme}`, vp, theme, async page => {
      await open(page, vp, outside.title);
      await visible(page.getByRole("button", { name: /^Pull request 290: / })).click();
      await visible(page.getByText("Waits on acme/plugin-registry's maintainers. Your GitHub access there can't merge it.")).waitFor({ timeout: 60000 });
      const merges = await page.getByRole("button", { name: /Merge.*#?290/ }).filter({ visible: true }).count();
      results.push({ shot: `wm-outside-sheet-${size}-${theme}`, mergeButtons: merges, overflow: await overflow(page) });
    });
  }
  await fs.writeFile(join(out, "who-merges.json"), JSON.stringify(results, null, 2));
  const bad = results.filter(r => r.overflow || r.mergeButtons);
  if (bad.length) fail(`who-merges: ${JSON.stringify(bad)}`);
}
async function reviewModeShots({ shoot, call }) {
  // The Needs-you reviewers row with its quiet link, then the undo bar after it; the Settings fold with the Review menu
  // open on a No review repository. Desktop and phone, light and dark. Each shot puts example/app back to Team review.
  const title = REVIEW_MODE_STATES[0].title;
  const team = () => call("follow.set-pr-workflow", { repo: "example/app", review: null });
  const link = page => page.getByRole("button", { name: "Let the agent merge in example/app" }).filter({ visible: true }).first();
  const row = async (page, vp) => { await openHome(page); if (vp) await page.setViewportSize(vp); await (await homeRow(page, title)).click(); await link(page).waitFor(); };
  const fold = async (page, vp) => {
    await page.setViewportSize(vp);
    await openSettingsAt(page, "following", vp);
    const header = page.getByRole("button", { name: /^example\/app, / }).filter({ visible: true }).first();
    await header.waitFor();
    if (await header.getAttribute("aria-expanded") !== "true") await header.click();
    await page.getByRole("button", { name: /^Review for example\/app/ }).filter({ visible: true }).first().click();
    const menu = page.getByRole("menu", { name: "Review for example/app" }).first();
    await menu.waitFor();
    await menu.evaluate(el => el.scrollIntoView({ block: "center" }));
    // Only Follow-up's own pane: the host settings sidebar beside it names the machine.
    return vp.width >= 768 ? { x: 400, y: 0, width: vp.width - 400, height: vp.height } : undefined;
  };
  for (const theme of ["light", "dark"]) for (const [size, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    await team();
    await shoot(`rm-row-${size}-${theme}`, vp, theme, page => row(page, vp));
    // The workspace panel (phone: the flag pill's sheet, the same Needs-you list): one reviewers ask, naming Ravi, count 1.
    await shoot(`rm-panel-${size}-${theme}`, vp, theme, async page => {
      await page.setViewportSize(DESKTOP); await openChat(page, title, REVIEW_MODE_STATES[0].prompt);
      if (size === "phone") { await page.setViewportSize(PHONE); await page.getByRole("button", { name: /^Follow-up · / }).last().click(); }
      else await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await link(page).waitFor();
    });
    // The undo bar lasts 10 s and settle() can take longer, so the drive captures it itself (rm-toast: the ask gone from
    // Needs you, the header and Home at once). Then it taps Undo, waits for the bar to leave and the ask to come back
    // (the inbox forgets the withdrawn reviewers key; the daemon re-asks on its next tick), and the shot is rm-undo.
    await shoot(`rm-undo-${size}-${theme}`, vp, theme, async page => {
      await row(page, vp); await link(page).click();
      const bar = page.getByText("example/app: no review. The agent merges its own PRs once checks pass.").filter({ visible: true }).first();
      await bar.waitFor();
      await link(page).waitFor({ state: "hidden", timeout: 5000 });
      await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(300);
      await fs.writeFile(join(out, `follow-up-rm-toast-${size}-${theme}.png`), await page.screenshot({ animations: "disabled", caret: "hide" }));
      await page.getByRole("button", { name: /^Undo\b.*: example\/app: no review/ }).filter({ visible: true }).first().click();
      await bar.waitFor({ state: "hidden", timeout: 15000 });
      await link(page).waitFor({ timeout: 60000 });
      await page.getByText("Add reviewers to #246: Ravi").filter({ visible: true }).first().waitFor({ timeout: 60000 });
    });
    await team();
    await call("follow.set-pr-workflow", { repo: "example/app", review: "none" });
    await shoot(`rm-settings-${size}-${theme}`, { width: vp.width, height: size === "phone" ? 1100 : 1000 }, theme, page => fold(page, { width: vp.width, height: size === "phone" ? 1100 : 1000 }));
  }
  await team();
}
/**
 * own-answer (one-answer-flow-for-every-question): writing your own answer, and a note on a picked option, in the
 * panel and Home's Needs you (desktop and phone) and the dialog; plus the two-question card. Light and dark.
 * `--own-answer-before` drives the old form (a note field shown before any pick: type into it with nothing picked)
 * and prefixes each shot `before-`, for the PR's before and after.
 */
async function ownAnswerShots({ shoot }) {
  const before = argv.includes("--own-answer-before");
  const name = n => `${before ? "before-" : ""}oa-${n}`;
  const OWN = "Show the key itself, and log it so we add the translation.";
  const NOTE = "Only in production; staging should show the key.";
  const TALL = { width: DESKTOP.width, height: 1000 };
  const lone = pick("ny-lone"), two = pick("ny-two");
  const visible = l => l.filter({ visible: true }).first();
  const panel = (s, wait) => async page => { await page.setViewportSize(TALL); await openChat(page, s.title, s.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await visible(page.getByText(wait)).waitFor(); };
  const homePhone = (s, wait) => async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, s.title)).click(); await visible(page.getByText(wait)).waitFor(); };
  const dialog = (s, wait) => async page => {
    await panel(s, wait)(page);
    await visible(page.getByRole("tab", { name: /^Questions/ })).click();
    await visible(page.getByRole("button", { name: /^Q1, Missing keys/ })).click();
    await visible(page.getByRole("dialog")).waitFor();
  };
  const scope = page => page.getByRole("dialog").count().then(n => n ? page.getByRole("dialog").last() : page);
  const own = async page => {
    const root = await scope(page);
    if (before) { await visible(root.getByLabel("Note for the agent about Q1, optional")).fill(OWN); return; }
    await visible(root.getByRole("radio", { name: /^Something else/ })).click();
    await visible(root.getByLabel("Your answer to Q1, required")).fill(OWN);
  };
  const note = async page => {
    const root = await scope(page);
    await visible(root.getByRole("radio", { name: /^A\. The English text/ })).click();
    if (!before) await visible(root.getByRole("button", { name: "Add a note for the agent about Q1" })).click();
    await visible(root.getByLabel(before ? "Note for the agent about Q1, optional" : "Note for the agent, sent with A on Q1, optional")).fill(NOTE);
  };
  for (const theme of ["light", "dark"]) {
    await shoot(name(`own-panel-${theme}`), TALL, theme, async page => { await panel(lone, "Missing keys")(page); await own(page); });
    await shoot(name(`note-panel-${theme}`), TALL, theme, async page => { await panel(lone, "Missing keys")(page); await note(page); });
    if (!before) await shoot(name(`picked-panel-${theme}`), TALL, theme, async page => { await panel(lone, "Missing keys")(page); await visible(page.getByRole("radio", { name: /^A\. The English text/ })).click(); });
    await shoot(name(`own-home-phone-${theme}`), PHONE, theme, async page => { await homePhone(lone, "Missing keys")(page); await own(page); });
    await shoot(name(`note-home-phone-${theme}`), PHONE, theme, async page => { await homePhone(lone, "Missing keys")(page); await note(page); });
    await shoot(name(`own-dialog-${theme}`), DESKTOP, theme, async page => { await dialog(lone, "Missing keys")(page); await own(page); });
    await shoot(name(`two-panel-${theme}`), TALL, theme, panel(two, "Limit scope"));
    await shoot(name(`two-home-phone-${theme}`), PHONE, theme, homePhone(two, "Limit scope"));
  }
}

/**
 * optimistic-answers (answering-is-optimistic, invariant 138): the panel's question before Send (Something else, words
 * typed), right after Send while the server hasn't replied (the request held on the page's daemon socket: the question
 * is gone and every count dropped), and a send that fails (the request dropped, then the socket closed: the question is
 * back with its pick and words, Not sent and Retry, and the toast). Desktop light and dark, Home on a phone dark, and
 * the chat's brief card before and right after a lettered tap.
 */
async function optimisticAnswerShots({ shoot }) {
  const OWN = "Show the key itself, and log it so we add the translation.";
  const TALL = { width: DESKTOP.width, height: 1000 };
  const lone = pick("ny-lone");
  // A decision card in the chat with no tracked question behind it (pick-notes' fixture): a tap answers the brief itself.
  const card = pick("pn-one");
  const visible = l => l.filter({ visible: true }).first();
  // An answer goes out as follow.answer-question (a question) or follow.brief-action (a chat card's own decision).
  const holds = text => { const s = typeof text === "string" ? text : Buffer.from(text).toString("latin1"); return s.includes("follow.answer-question") || s.includes("follow.brief-action"); };
  // The page's daemon socket: an answer's request is held (never reaches the daemon) or dropped and the socket closed.
  const proxy = mode => ws => {
    const server = ws.connectToServer();
    server.onMessage(m => ws.send(m));
    ws.onMessage(m => {
      if (!holds(m)) { server.send(m); return; }
      if (mode === "fail") setTimeout(() => { void ws.close({ code: 1011, reason: "harness: connection lost" }); }, 400);
    });
  };
  const panel = async page => { await page.setViewportSize(TALL); await openChat(page, lone.title, lone.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await visible(page.getByText("Missing keys")).waitFor(); };
  const homePhone = async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, lone.title)).click(); await visible(page.getByText("Missing keys")).waitFor(); };
  const own = async page => { await visible(page.getByRole("radio", { name: /^Something else/ })).click(); await visible(page.getByLabel("Your answer to Q1, required")).fill(OWN); };
  const send = async page => { await visible(page.getByRole("button", { name: "Send your Q1 answer to the agent" })).click(); };
  const gone = async page => { await page.waitForTimeout(300); if (await page.getByLabel("Your answer to Q1, required").filter({ visible: true }).count()) throw new Error("optimistic-answers: the question is still on screen after Send"); };
  const failed = async page => { await visible(page.getByText(/^Not sent ·/)).waitFor({ timeout: 90_000 }); await visible(page.getByText(/^Not sent ·/)).scrollIntoViewIfNeeded(); await page.waitForTimeout(600); if (await page.getByText("Q1 not sent", { exact: true }).filter({ visible: true }).count()) throw new Error("optimistic-answers: the failure toast covers a card that already says Not sent"); if (await page.getByLabel("Your answer to Q1, required").filter({ visible: true }).inputValue() !== OWN) throw new Error("optimistic-answers: the words didn't come back"); };
  for (const theme of ["light", "dark"]) {
    await shoot(`opt-before-panel-${theme}`, TALL, theme, async page => { await panel(page); await own(page); });
    await shoot(`opt-after-panel-${theme}`, TALL, theme, async page => { await panel(page); await own(page); await send(page); await gone(page); }, { ws: proxy("hold") });
    await shoot(`opt-failed-panel-${theme}`, TALL, theme, async page => { await panel(page); await own(page); await send(page); await failed(page); }, { ws: proxy("fail") });
  }
  await shoot("opt-before-home-phone-dark", PHONE, "dark", async page => { await homePhone(page); await own(page); });
  await shoot("opt-after-home-phone-dark", PHONE, "dark", async page => { await homePhone(page); await own(page); await send(page); await gone(page); }, { ws: proxy("hold") });
  await shoot("opt-failed-home-phone-dark", PHONE, "dark", async page => { await homePhone(page); await own(page); await send(page); await failed(page); }, { ws: proxy("fail") });
  // The chat's brief card: a lettered tap, and the card reads answered while the request is still held.
  for (const theme of ["light", "dark"]) {
    await shoot(`opt-chat-before-${theme}`, DESKTOP, theme, async page => { await openChat(page, card.title, card.prompt); await visible(page.getByRole("button", { name: /^Answer A: / })).waitFor(); });
    await shoot(`opt-chat-after-${theme}`, DESKTOP, theme, async page => {
      await openChat(page, card.title, card.prompt);
      await visible(page.getByRole("button", { name: /^Answer A: / })).click();
      await page.waitForTimeout(300);
      if (await page.getByRole("button", { name: /^Answer A: / }).filter({ visible: true }).count()) throw new Error("optimistic-answers: the chat card still offers A after the tap");
    }, { ws: proxy("hold") });
  }
}

/**
 * more-context (more-context-is-the-same-on-every-surface): More context on a question outside Catch up, on the
 * panel's Needs you card (desktop), Home's detail pane (desktop) and Home on a phone, light and dark: closed (the quiet
 * link), open (I don't get it first, then your own words), pending (asked from the panel, shown everywhere) and replied
 * (the answer through follow.context-reply as the asked agent, shown everywhere).
 */
async function moreContextShots({ shoot, call }) {
  const TALL = { width: DESKTOP.width, height: 1000 };
  const lone = pick("ny-lone");
  const visible = l => l.filter({ visible: true }).first();
  const surfaces = {
    panel: [TALL, async page => { await page.setViewportSize(TALL); await openChat(page, lone.title, lone.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await visible(page.getByText("Missing keys")).waitFor(); }],
    home: [DESKTOP, async page => { await openHome(page); await (await homeRow(page, lone.title)).click(); await visible(page.getByText("Missing keys")).waitFor(); }],
    "home-phone": [PHONE, async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, lone.title)).click(); await visible(page.getByText("Missing keys")).waitFor(); }],
  };
  const link = page => visible(page.getByRole("button", { name: "More context on Q1" }));
  const settle = async (page, l) => { await l.scrollIntoViewIfNeeded(); await page.waitForTimeout(500); };
  const each = async (state, then) => { for (const theme of ["light", "dark"]) for (const [where, [frame, open]] of Object.entries(surfaces)) await shoot(`mc-${state}-${where}-${theme}`, frame, theme, async page => { await open(page); await then(page); }); };
  await each("closed", async page => settle(page, await link(page)));
  await each("open", async page => { await (await link(page)).click(); await settle(page, visible(page.getByLabel("What do you want to know?"))); });
  // What happens while the agent answers sits behind the ? beside the panel's title: hover on desktop, a tap on a phone.
  // Home on a phone doesn't open the sheet in this harness (Home's phone pane doesn't scroll), so the hint's phone shot
  // is the panel on a phone, the same card.
  const hintSurfaces = { panel: surfaces.panel, home: surfaces.home, "panel-phone": [PHONE, async page => { await openChat(page, lone.title, lone.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await page.setViewportSize(PHONE); await visible(page.getByText("Missing keys")).waitFor(); }] };
  const eachHint = async then => { for (const theme of ["light", "dark"]) for (const [where, [frame, open]] of Object.entries(hintSurfaces)) await shoot(`mc-hint-${where}-${theme}`, frame, theme, async page => { await open(page); await then(page); }); };
  await eachHint(async page => {
    await (await link(page)).click(); await settle(page, visible(page.getByLabel("What do you want to know?")));
    // A click pins it (a tap on a phone), so the bubble stays open for the shot; hover shows the same bubble.
    page.keepFocus = true;
    await visible(page.locator("[data-catch-up-more]").getByRole("button", { name: "About More context" })).click();
    await visible(page.getByText(/^Keep going meanwhile/)).waitFor(); await page.waitForTimeout(300);
    // The bubble sits over the ask chips under the title, never over the field it is about.
    const bubble = await visible(page.getByText(/^Keep going meanwhile/)).boundingBox(), field = await visible(page.getByLabel("What do you want to know?")).boundingBox();
    if (bubble && field && bubble.y + bubble.height > field.y) throw new Error("mc-hint: the bubble covers the ask field");
  });
  // Asked once, from the panel: every surface shows it pending.
  await shoot("mc-ask-panel-dark", TALL, "dark", async page => {
    await surfaces.panel[1](page); await (await link(page)).click();
    await visible(page.getByRole("button", { name: /^Ask the agent/ })).click();
    await settle(page, visible(page.getByText(/the answer shows here when it comes/)));
  });
  const asked = (await call("follow.context-list", {})).requests.filter(r => r.state === "asking").at(-1);
  if (!asked) throw new Error("more-context: the ask from the panel wasn't recorded");
  if (!/^ws:.*\|Q1$/.test(asked.cardKey)) throw new Error(`more-context: the panel asked under ${asked.cardKey}, not the question's own card`);
  await each("pending", async page => settle(page, visible(page.getByText(/the answer shows here when it comes/))));
  await call("follow.context-reply", { agentId: asked.askedOf, requestId: asked.id, text: "Both languages are missing the key only for strings added this sprint. **The English text** keeps the page readable for customers; **the key itself** makes the gap obvious to translators but shows raw ids like checkout.total to users. Most teams show English in production and the key in staging." });
  await each("replied", async page => settle(page, visible(page.getByText(/Most teams show English in production/))));
}

/**
 * your-questions (docs/needs-you.md#your-questions): the Your questions card in the panel and Home's detail pane (an
 * answer to read, one still asking, the history), Reply's field, the history (in the card on desktop, a sheet on a
 * phone), Catch up's answer card and the chat's "Your question" chip, desktop and 390×844, light and dark. Seeded through
 * follow.context-ask as the developer and follow.context-reply as the asked agent: three answered and closed (two Done,
 * one a task), one to read, and one still asking.
 */
async function yourQuestionsShots({ shoot, call, seeded, home, cli }) {
  const billing = seeded.workspaces.find(w => w.key === "billing");
  const spec = WORKSPACES.find(w => w.key === "billing");
  const TALL = { width: DESKTOP.width, height: 1100 };
  const scriptsFile = join(home, "fixture-scripts.json");
  const agentSays = async steps => { const scripts = JSON.parse(await fs.readFile(scriptsFile, "utf8")); scripts[`agent:${billing.agentId}`] = steps; await fs.writeFile(scriptsFile, JSON.stringify(scripts)); };
  const question = async id => (await call("follow.context-list", { workspaceId: billing.workspaceId })).requests.find(r => r.id === id);
  const ask = async text => (await call("follow.context-ask", { workspaceId: billing.workspaceId, ask: text, via: "field" })).request;
  // The harness's crawling clock holds the queue's send, so each answer comes as the asked agent's context_reply (the
  // path a real agent takes), and the chat gets the question's own message straight from the CLI (what the queue sends).
  const answer = (r, text) => call("follow.context-reply", { agentId: r.askedOf, requestId: r.id, text });
  for (const [text, reply, then] of [
    ["Is the dead-letter queue shared with refunds?", "No. Refunds have their own queue (refunds-dlq); billing retries only ever write to charges-dlq.", "done"],
    ["What happens to a charge that fails after the third try?", "It stays declined, the dunning email goes out, and the charge moves to charges-dlq for a person to look at.", "task"],
    ["Which alert fires if the retry worker stops?", "RetryWorkerStalled, after 10 minutes without a heartbeat. It pages the billing on-call.", "done"],
  ]) {
    const r = await ask(text);
    await answer(r, reply);
    await call("follow.question-action", { id: r.id, action: then });
  }
  const A1 = "Because the payment gateway already retries for 60 s on its side. A fixed 30 s gap keeps us inside its idempotency window; exponential backoff would push the third try to 120 s, after the key expires, and could charge twice.\n\nIf you want exponential anyway, cap it at 45 s. That's a one-line change in `retry-policy.ts`.";
  const q1 = await ask("Why does the retry use a fixed 30 s gap instead of exponential backoff?");
  // The message agentQuestionPrompt writes for a developer's first question (shared/your-questions.ts; this script runs
  // under plain node, so it mirrors the one format here: keep the two in step).
  const prompt = r => `Your question (${r.id}) · answer with context_reply:\n${r.ask}`;
  await agentSays([{ item: { type: "assistant_message", text: A1 } }]);
  const promptFile = join(home, "yq-prompt.txt");
  await fs.writeFile(promptFile, prompt(q1));
  await cli("send", billing.agentId, "--prompt-file", promptFile, "--no-wait");
  await answer(q1, A1);
  // Still asking: queued behind the agent's turn.
  await ask("Does #143 need a data migration, or is the new column nullable?");
  const visible = l => l.filter({ visible: true }).first();
  const card = page => visible(page.locator("[data-your-questions]"));
  const ready = async page => { await visible(page.getByText(/fixed 30 s gap keeps us/)).waitFor({ timeout: 60_000 }); };
  const askField = page => visible(card(page).getByLabel("Ask the main agent", { exact: true }).and(page.locator("textarea, input")));
  /** A fake alert screenshot drawn on a canvas in the page, as the file the chooser hands over (fictional names only). */
  const alertShot = async page => ({ name: "retry-alert.png", mimeType: "image/png", buffer: Buffer.from(await page.evaluate(() => {
    const c = document.createElement("canvas"); c.width = 640; c.height = 400; const g = c.getContext("2d");
    g.fillStyle = "#f6f7f9"; g.fillRect(0, 0, 640, 400); g.fillStyle = "hsl(4 70% 46%)"; g.fillRect(0, 0, 640, 44);
    g.fillStyle = "#fff"; g.font = "600 18px sans-serif"; g.fillText("acme · RetryWorkerStalled", 18, 28);
    for (let b = 0; b < 14; b++) { const h = 20 + ((b * 41) % 160); g.fillStyle = `hsl(4 60% ${48 + (b % 3) * 8}%)`; g.fillRect(120 + b * 34, 356 - h, 22, h); }
    return c.toDataURL("image/png").split(",")[1];
  }), "base64") });
  const panel = async page => { await page.setViewportSize(TALL); await openChat(page, spec.title, spec.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await ready(page); await card(page).scrollIntoViewIfNeeded(); };
  const panelPhone = async page => { await openChat(page, spec.title, spec.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await page.setViewportSize(PHONE); await ready(page); await card(page).evaluate(el => el.scrollIntoView({ block: "start" })); };
  // `top`: Needs you's end above the card's start, so the pane's order shows (the workspace's own Needs you first).
  const homeAt = async (page, vp, { top = false } = {}) => { await openHome(page); if (vp !== DESKTOP) await page.setViewportSize(vp); await (await homeRow(page, spec.title)).click(); await ready(page); await card(page).evaluate((el, top) => { el.scrollIntoView({ block: "start" }); if (!top) return; let p = el.parentElement; while (p && p.scrollHeight <= p.clientHeight) p = p.parentElement; if (p) p.scrollTop -= 360; }, top); };
  const noOverflow = async (page, name) => { const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); if (o > 1) throw new Error(`${name} scrolls sideways (${o}px)`); };
  // keepFocus: the reply field keeps its focus for the shot, so the pane shows what typing looks like (the dock steps
  // aside and the field with its Send scrolls into view, invariant 43).
  const reply = async page => { page.keepFocus = true; await visible(page.getByRole("button", { name: "Reply", exact: true })).click(); await visible(page.getByLabel("Your reply")).fill("Cap it at 45 s and open a PR"); await page.waitForTimeout(800); };
  // Desktop unfolds the history in the card: scroll so its row is at the top and the opened list shows under it.
  const history = async page => { const row = visible(page.getByRole("button", { name: /^History, \d+ questions?/ })); await row.click(); await visible(page.getByLabel("Search questions and answers")).waitFor(); if (page.viewportSize().width > PHONE.width) await row.evaluate(el => el.scrollIntoView({ block: "start" })); await page.waitForTimeout(400); };
  const catchUp = async (page, vp) => {
    await openHome(page); if (vp === PHONE) await page.setViewportSize(PHONE);
    await page.getByRole("button", { name: /^Catch up on \d+ asks? that need you/ }).filter({ visible: true }).first().click();
    await page.getByRole("heading", { name: /^Catch up/ }).filter({ visible: true }).first().waitFor();
    for (let i = 0; !(await visible(page.locator("[data-catch-up-card]").getByText(/fixed 30 s gap keeps us/)).isVisible()); i++) {
      if (i > 40) throw new Error("your-questions: no Catch up card shows the answer");
      await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click();
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(400);
  };
  // The question's message stays Paseo's own user row, so it starts its own turn and shows under "Collapse turns".
  const chat = async (page, vp) => { await openChat(page, spec.title, spec.prompt); if (vp === PHONE) await page.setViewportSize(PHONE); const msg = visible(page.getByText(/^Your question \(ctx-[0-9a-f]{8}\) · answer with context_reply:/)); await msg.waitFor({ timeout: 60_000 }); await msg.evaluate(el => el.scrollIntoView({ block: "center" })); await page.waitForTimeout(400); };
  for (const theme of ["light", "dark"]) {
    const each = async (name, vp, drive) => shoot(`yq-${name}-${theme}`, vp, theme, async page => { await drive(page); await noOverflow(page, name); });
    await each("panel-desktop", TALL, panel);
    await each("panel-phone", PHONE, panelPhone);
    await each("home-desktop", TALL, page => homeAt(page, TALL, { top: true }));
    await each("home-phone", PHONE, page => homeAt(page, PHONE));
    await each("reply-desktop", TALL, async page => { await panel(page); await reply(page); });
    await each("reply-phone", PHONE, async page => { await homeAt(page, PHONE); await reply(page); });
    await each("history-desktop", TALL, async page => { await panel(page); await history(page); });
    await each("history-phone", PHONE, async page => { await homeAt(page, PHONE); await history(page); });
    await each("catchup-desktop", DESKTOP, page => catchUp(page, DESKTOP));
    await each("catchup-phone", PHONE, page => catchUp(page, PHONE));
    await each("chat-desktop", DESKTOP, page => chat(page, DESKTOP));
    await each("chat-phone", PHONE, page => chat(page, PHONE));
    // The compact field (2026-11-27): Add image is an icon inside the field and the hint is behind the header's ?.
    for (const [dev, vp, open] of [["desktop", TALL, panel], ["phone", PHONE, panelPhone]]) {
      await each(`empty-${dev}`, vp, async page => { await open(page); await askField(page).evaluate(el => el.scrollIntoView({ block: "center" })); await page.waitForTimeout(300); });
      await each(`typing-${dev}`, vp, async page => { await open(page); page.keepFocus = true; await askField(page).fill("Does the retry worker log the gateway's request id?"); await page.waitForTimeout(500); });
      await each(`image-${dev}`, vp, async page => {
        await open(page); await askField(page).fill("Is this the alert you meant?");
        const add = visible(card(page).getByRole("button", { name: "Add image" }));
        const [chooser] = await Promise.all([page.waitForEvent("filechooser"), add.click()]);
        await chooser.setFiles(await alertShot(page));
        await visible(card(page).getByRole("button", { name: /^Remove .+\.png$/ })).waitFor();
        await askField(page).evaluate(el => el.scrollIntoView({ block: "center" })); await page.waitForTimeout(400);
      });
      await each(`hint-${dev}`, vp, async page => {
        await open(page);
        const q = visible(card(page).getByRole("button", { name: "About Your questions" }));
        await q.evaluate(el => el.scrollIntoView({ block: "center" }));
        page.keepFocus = true; await q.click();
        await visible(page.getByText(/^The answer lands here\./)).waitFor();
        // Scrolled again after the tap: the card's header mid-screen, the bubble above it and the ask field below in view.
        await q.evaluate(el => el.scrollIntoView({ block: "center" })); await page.waitForTimeout(400);
        const box = async l => (await l.boundingBox()) ?? { y: -1, height: 0 };
        const vh = page.viewportSize().height, bubble = await box(visible(page.getByText(/^The answer lands here\./))), field = await box(askField(page));
        if (bubble.y < 0 || field.y + field.height > vh) throw new Error(`yq-hint-${dev}: the bubble or the ask field is off screen`);
        if (bubble.y + bubble.height > field.y) throw new Error(`yq-hint-${dev}: the bubble covers the ask field`);
      });
    }
  }
  // Last, since it changes the agent's state: the main agent mid-turn (a held turn), so Paseo's directory has the
  // workspace running and the still-queued question says why it waits.
  await agentSays([{ hold: true }]);
  const holdFile = join(home, "yq-hold.txt");
  await fs.writeFile(holdFile, "Carry on with the dunning email.");
  await cli("send", billing.agentId, "--prompt-file", holdFile, "--no-wait");
  for (const theme of ["light", "dark"]) await shoot(`yq-midturn-phone-${theme}`, PHONE, theme, async page => {
    await panelPhone(page);
    await visible(page.getByText(/· the agent is mid-turn$/)).waitFor({ timeout: 90_000 });
    await visible(page.getByText(/· the agent is mid-turn$/)).evaluate(el => el.scrollIntoView({ block: "center" }));
    await noOverflow(page, "midturn-phone");
  });
}

/**
 * chat-questions (docs/needs-you.md#your-questions, "Asked in chat"): the developer asks the billing agent something in
 * its chat; the fixture agent calls note_question first (the RPC as that agent, and the tool call in its timeline),
 * holds its turn at a gate (Asking), then answers and ends the turn (turn-end capture: "Answered · in chat"). The chat's
 * "Added to Your questions" row and the Your questions card, desktop and 390×844, light and dark, each state.
 */
async function chatQuestionsShots({ shoot, call, seeded, home, cli }) {
  const billing = seeded.workspaces.find(w => w.key === "billing");
  const spec = WORKSPACES.find(w => w.key === "billing");
  const TALL = { width: DESKTOP.width, height: 1100 };
  const ASK = "How do you think we should handle hotfixes for billing? How do the other example repos do it? What do you think?";
  const NOTED = "How do you think we should handle hotfixes for billing? How do the other example repos do it?";
  const ANSWER = "The other two repos cut a `hotfix/*` branch from the deployed tag, merge it to main after the deploy, and skip the release train. I'd do the same here, with one change: require the on-call reviewer, since billing touches money.\n\nThe tag matters: main may already hold work that isn't ready, and a hotfix cut from main would ship it.\n\nSo: branch from the tag, one reviewer, deploy, then merge back.";
  // The second question is answered while its chat is on screen, so it counts as read at once (client/chat-seen.tsx).
  const ASK2 = "Why does billing retry for 60 seconds?";
  const ANSWER2 = "Because the payment gateway retries for 60 s itself; a shorter wait would double-charge.";
  const scriptsFile = join(home, "fixture-scripts.json");
  const scripts = JSON.parse(await fs.readFile(scriptsFile, "utf8").catch(() => "{}"));
  scripts[ASK] = [
    rpc("follow.note-question", { question: NOTED }),
    tool("mcp__paseo__follow_note_question", { type: "unknown", input: { question: NOTED }, output: { content: [{ type: "text", text: JSON.stringify({ requestId: "ctx-0c4f1a2e", already: false }) }] } }),
    tool("Read", { type: "read", filePath: "docs/release.md" }),
    { gate: "cq" },
    { item: { type: "assistant_message", text: ANSWER } },
  ];
  scripts[ASK2] = [
    rpc("follow.note-question", { question: ASK2 }),
    tool("mcp__paseo__follow_note_question", { type: "unknown", input: { question: ASK2 }, output: { content: [{ type: "text", text: JSON.stringify({ requestId: "ctx-5e7d2b19", already: false }) }] } }),
    { gate: "cq2" },
    { item: { type: "assistant_message", text: ANSWER2 } },
  ];
  await fs.writeFile(scriptsFile, JSON.stringify(scripts));
  const askFile = join(home, "cq-ask.txt");
  await fs.writeFile(askFile, ASK);
  await cli("send", billing.agentId, "--prompt-file", askFile, "--no-wait");
  await until("chat question at its gate", () => fs.access(join(home, "fixture-gated-cq")).then(() => true, () => false));
  const rows = async () => (await call("follow.context-list", { workspaceId: billing.workspaceId })).requests.filter(r => r.via === "chat");
  const row = async () => (await rows()).find(r => r.ask === NOTED);
  await until("chat question recorded", async () => (await row())?.state === "asking");
  const visible = l => l.filter({ visible: true }).first();
  const card = page => visible(page.locator("[data-your-questions]"));
  const noOverflow = async (page, name) => { const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); if (o > 1) throw new Error(`${name} scrolls sideways (${o}px)`); };
  // A finished turn folds its steps ("Read 1 file") like every step, so the answered shot opens the fold.
  const chat = async (page, vp, folded = false) => { await openChat(page, spec.title, spec.prompt); if (vp === PHONE) await page.setViewportSize(PHONE); if (folded) await visible(page.getByText(/^Read 1 file$/)).click(); const line = visible(page.getByText("Added to Your questions", { exact: true })); await line.waitFor({ timeout: 60_000 }); await line.evaluate(el => el.scrollIntoView({ block: "center" })); await page.waitForTimeout(400); };
  const panel = async (page, vp, text) => {
    if (vp !== PHONE) await page.setViewportSize(TALL);
    await openChat(page, spec.title, spec.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    if (vp === PHONE) await page.setViewportSize(PHONE);
    const line = visible(card(page).getByText(text));
    await line.waitFor({ timeout: 60_000 });
    await line.evaluate(el => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(400);
  };
  const states = [["asking", /^Asking · in chat · /], ["answered", /^Answered · in chat · /]];
  for (const [state, line] of states) {
    if (state === "answered") {
      await fs.writeFile(join(home, "fixture-gate-cq"), "");
      await until("chat question answered", async () => (await row())?.state === "chat" && !!(await row())?.answer);
    }
    for (const theme of ["light", "dark"]) {
      const each = async (name, vp, drive) => shoot(`cq-${state}-${name}-${theme}`, vp, theme, async page => { await drive(page); await noOverflow(page, name); });
      await each("chat-desktop", DESKTOP, page => chat(page, DESKTOP, state === "answered"));
      await each("chat-phone", PHONE, page => chat(page, PHONE, state === "answered"));
      await each("panel-desktop", TALL, page => panel(page, TALL, line));
      await each("panel-phone", PHONE, page => panel(page, PHONE, line));
      // The kept answer clamps to 3 lines; Read all opens the rest in place.
      if (state === "answered") for (const [name, vp] of [["readall-desktop", TALL], ["readall-phone", PHONE]]) await each(name, vp, async page => {
        await panel(page, vp, line);
        const more = visible(card(page).getByRole("button", { name: "Read all of the answer" }));
        await more.waitFor({ timeout: 10_000 });
        await more.click();
        await visible(card(page).getByRole("button", { name: "Show less of the answer" })).waitFor({ timeout: 10_000 });
        await page.waitForTimeout(300);
      });
    }
  }
  // The first answer landed with no chat on screen: it stays unread (D3) until the developer writes in that chat again.
  if ((await row())?.readAt) throw new Error("chat-questions: the first answer, which landed with no chat on screen, was read");
  // Seen: the chat stays on screen while the second question's answer lands, so it is read at once. Paseo 0.15 has no
  // composers, so its client can't tell which chat is on screen and skips this (HARNESS_PASEO=0.16 runs it).
  const paseoVersion = execFileSync("paseo", ["--version"], { encoding: "utf8" }).match(/\d+\.\d+/)?.[0] ?? "0.0";
  if (Number(paseoVersion.split(".")[1]) < 16 && paseoVersion.startsWith("0.")) { log(`chat-questions: seen check skipped on Paseo ${paseoVersion} (no composers)`); return; }
  await shoot("cq-seen-chat-desktop-light", DESKTOP, "light", async page => {
    await openChat(page, spec.title, spec.prompt);
    await fs.writeFile(askFile, ASK2);
    await cli("send", billing.agentId, "--prompt-file", askFile, "--no-wait");
    await until("second chat question asking", async () => (await rows()).find(r => r.ask === ASK2)?.state === "asking");
    await page.waitForTimeout(1500);
    await fs.writeFile(join(home, "fixture-gate-cq2"), "");
    await until("second chat answer read while its chat is on screen", async () => !!(await rows()).find(r => r.ask === ASK2)?.readAt);
    await visible(page.getByText(ANSWER2, { exact: true })).waitFor({ timeout: 30_000 });
  });
  const settled = await row();
  if (settled.answer?.startsWith("The other two repos") !== true) throw new Error(`chat-questions: capture kept ${JSON.stringify(settled.answer?.slice(0, 80))}`);
}

/**
 * paste-images (every-agent-field-takes-images, docs/client.md#pasted-images): New with two pasted images, the
 * Overseer's reply box with one, a question's own answer with one, and the refusal past the cap (seven at once), desktop
 * and 390x844, light and dark. The images are fake app screenshots drawn on a canvas in the page, never anything from
 * the machine; each paste is a real ClipboardEvent on the field. The fixture provider counts as taking images here
 * (FOLLOW_UP_HARNESS_IMAGE_PROVIDERS, honoured only under the temp dir). Writes paste-images.json with every check.
 */
/**
 * attach-images (every-agent-field-takes-images): the Add image button on every kind of field, desktop light and
 * 390×844 dark. New's task field (inline, before ⌘V), a question's own answer (under the field), then a real pick
 * through the browser's file chooser (Playwright answers it with a canvas-drawn screenshot) showing its thumbnail, and
 * the Overseer's reply box (beside Send) with Home's search asking the Overseer (at its end), six pasted and Add image
 * pressed at the cap. Checks: the chooser takes only image types, several at once; a pick adds a thumbnail to its own
 * field; at the cap no picker opens and the line says why; no horizontal overflow. Writes `attach-images.json`.
 */
async function attachImagesShots({ shoot, call }) {
  const checks = [];
  const check = (name, okay, detail = {}) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`attach-images: ${name}`); log(`attach-images check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  const visible = l => l.filter({ visible: true }).first();
  const lone = pick("ny-lone");
  const thumbs = page => page.getByRole("button", { name: /^Remove .+\.png$/ }).filter({ visible: true });
  const noOverflow = async (page, name) => { const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); check(`${name}: no horizontal overflow`, o <= 1, { overflow: o }); };
  /** A fake app screenshot, drawn on a canvas in the page, as the file the chooser hands over. */
  const screenshotFile = async (page, name) => ({ name, mimeType: "image/png", buffer: Buffer.from(await page.evaluate(() => {
    const c = document.createElement("canvas"); c.width = 640; c.height = 400; const g = c.getContext("2d");
    g.fillStyle = "#f6f7f9"; g.fillRect(0, 0, 640, 400); g.fillStyle = "hsl(152 45% 28%)"; g.fillRect(0, 0, 640, 44);
    g.fillStyle = "#fff"; g.font = "600 18px sans-serif"; g.fillText("acme · staging keys", 18, 28);
    for (let b = 0; b < 12; b++) { const h = 30 + ((b * 37) % 150); g.fillStyle = `hsl(152 60% ${50 + (b % 3) * 8}%)`; g.fillRect(180 + b * 35, 356 - h, 22, h); }
    return c.toDataURL("image/png").split(",")[1];
  }), "base64") });
  /** Clicks the Add image button and answers the browser's chooser; returns what the chooser asked for. */
  const pickThrough = async (page, button, name) => {
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), button.click()]);
    const accept = await chooser.element().evaluate(el => el.getAttribute("accept"));
    await chooser.setFiles(await screenshotFile(page, name));
    return { accept, multiple: chooser.isMultiple() };
  };
  await call("follow.overseer-start", {});
  for (const [device, vp, theme] of [["desktop", DESKTOP, "light"], ["phone", PHONE, "dark"]]) {
    const phone = vp.width < 768;
    const name = state => `ai-${state}-${device}-${theme}`;
    await shoot(name("new"), vp, theme, async page => {
      await openHome(page); if (phone) { await page.setViewportSize(vp); await page.waitForTimeout(300); }
      await page.getByRole("button", { name: /^Dispatch( \(.+\))?$/ }).filter({ visible: true }).last().click();
      const dialog = visible(page.locator('[role="dialog"][aria-label="Dispatch"]'));
      await dialog.waitFor();
      check(`${device} ${theme}: New's task field has Add image`, await dialog.getByRole("button", { name: "Add image" }).filter({ visible: true }).count() === 1);
      await page.waitForTimeout(400); await noOverflow(page, name("new"));
    });
    await shoot(name("question"), vp, theme, async page => {
      await openHome(page); if (phone) { await page.setViewportSize(vp); await page.waitForTimeout(300); }
      await (await homeRow(page, lone.title)).click(); await visible(page.getByText("Missing keys")).waitFor();
      await visible(page.getByRole("radio", { name: /^Something else/ })).click();
      const field = visible(page.getByLabel("Your answer to Q1, required"));
      await field.fill("Show the key, like this screenshot from staging.");
      // The answer's own Add image (Home's search has one too while it asks the Overseer): the one in the field's form.
      const form = field.locator("xpath=ancestor::*[.//*[@role='button' and @aria-label='Add image']][1]");
      const add = form.getByRole("button", { name: "Add image" }).first();
      const asked = await pickThrough(page, add, "staging-keys.png");
      check(`${device} ${theme}: the chooser takes image types only, several at once`, asked.accept === "image/png,image/jpeg,image/gif,image/webp" && asked.multiple, asked);
      const x = form.getByRole("button", { name: "Remove staging-keys.png" });
      await x.waitFor();
      check(`${device} ${theme}: a pick adds its thumbnail to that field, and nowhere else`, await thumbs(page).count() === 1 && await form.getByRole("button", { name: /^Remove / }).count() === 1);
      await x.evaluate(el => el.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(400); await noOverflow(page, name("question"));
    });
    await shoot(name("overseer"), vp, theme, async page => {
      await openHome(page); if (phone) { await page.setViewportSize(vp); await page.waitForTimeout(300); }
      await visible(page.getByRole("button", { name: /^Overseer\. / })).click();
      const reply = visible(page.getByRole("textbox", { name: "Reply to the Overseer" }));
      await reply.waitFor();
      const box = reply.locator("xpath=ancestor::*[.//*[@aria-label='Send']][1]");
      check(`${device} ${theme}: the Overseer's reply box has Add image beside Send`, await box.getByRole("button", { name: "Add image", exact: true }).count() === 1);
      if (!phone) check(`${device} ${theme}: Home's search asking the Overseer has Add image for the Overseer`, await page.getByRole("button", { name: "Add image for the Overseer" }).filter({ visible: true }).count() === 1);
      // At the cap: six pasted, then Add image opens no picker and says why on the box's line.
      await reply.fill("Six screenshots of the billing chart");
      await reply.evaluate(async el => {
        const data = new DataTransfer();
        for (let i = 0; i < 6; i++) {
          const c = document.createElement("canvas"); c.width = 320; c.height = 200; const g = c.getContext("2d");
          g.fillStyle = "#f6f7f9"; g.fillRect(0, 0, 320, 200); g.fillStyle = `hsl(${[214, 152, 28, 280, 350, 190][i]} 50% 45%)`; g.fillRect(0, 0, 320, 28);
          for (let b = 0; b < 8; b++) g.fillRect(40 + b * 32, 180 - (20 + ((b * 29 + i * 17) % 110)), 18, 20 + ((b * 29 + i * 17) % 110));
          data.items.add(new File([await new Promise(r => c.toBlob(r, "image/png"))], `billing-${i + 1}.png`, { type: "image/png" }));
        }
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      });
      // The thumbnails and the line sit in the composer above the field's row (box is that row).
      await visible(page.getByRole("button", { name: "Remove billing-6.png" })).waitFor();
      let opened = false; page.once("filechooser", () => { opened = true; });
      await box.getByRole("button", { name: "Add image", exact: true }).click();
      const line = visible(page.getByText("6 images is the most one message takes. Nothing was added."));
      await line.waitFor();
      await page.waitForTimeout(300);
      check(`${device} ${theme}: Add image at the cap opens no picker and says why`, !opened && await line.isVisible());
      await page.waitForTimeout(400); await noOverflow(page, name("overseer"));
    });
  }
  await fs.writeFile(join(out, "attach-images.json"), JSON.stringify({ checks }, null, 2));
}

async function pasteImagesShots({ shoot, call }) {
  const checks = [];
  const check = (name, okay, detail = {}) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`paste-images: ${name}`); log(`paste-images check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  const visible = l => l.filter({ visible: true }).first();
  const lone = pick("ny-lone");
  /** Pastes fake app screenshots into the field: each a canvas-drawn dashboard (title bar, sidebar, cards, a chart). */
  const paste = (field, names) => field.evaluate(async (el, names) => {
    const shot = (i, name) => new Promise(resolve => {
      const c = document.createElement("canvas"); c.width = 640; c.height = 400; const g = c.getContext("2d");
      const hue = [214, 152, 28, 280, 350, 190, 60][i % 7];
      g.fillStyle = "#f6f7f9"; g.fillRect(0, 0, 640, 400);
      g.fillStyle = `hsl(${hue} 45% 28%)`; g.fillRect(0, 0, 640, 44);
      g.fillStyle = "#fff"; g.font = "600 18px sans-serif"; g.fillText(`acme · ${name.replace(/\.png$/, "")}`, 18, 28);
      g.fillStyle = "#e3e6eb"; g.fillRect(0, 44, 140, 356);
      for (let r = 0; r < 6; r++) { g.fillStyle = r === 1 ? `hsl(${hue} 60% 85%)` : "#cfd4db"; g.fillRect(16, 66 + r * 34, 108, 14); }
      for (let k = 0; k < 3; k++) { g.fillStyle = "#fff"; g.fillRect(160 + k * 156, 64, 140, 72); g.fillStyle = `hsl(${hue} 55% ${40 + k * 10}%)`; g.font = "700 26px sans-serif"; g.fillText(String([128, 42, 7][k]), 176 + k * 156, 112); }
      g.fillStyle = "#fff"; g.fillRect(160, 152, 452, 224);
      for (let b = 0; b < 12; b++) { const h = 30 + ((b * 37 + i * 23) % 150); g.fillStyle = `hsl(${hue} 60% ${50 + (b % 3) * 8}%)`; g.fillRect(180 + b * 35, 356 - h, 22, h); }
      c.toBlob(resolve, "image/png");
    });
    const data = new DataTransfer();
    for (const [i, name] of names.entries()) data.items.add(new File([await shot(i, name)], name, { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, names);
  const thumbs = page => page.getByRole("button", { name: /^Remove .+\.png$/ }).filter({ visible: true });
  const noOverflow = async (page, name) => { const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); check(`${name}: no horizontal overflow`, o <= 1, { overflow: o }); };
  const settle = async page => { await page.waitForTimeout(600); };

  // The Overseer, started on the fixture provider: its pane's reply box.
  await call("follow.overseer-start", {});
  const NEW_FIELD = "Task";
  for (const theme of ["light", "dark"]) for (const [device, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    const phone = vp.width < 768;
    const name = state => `pi-${state}-${device}-${theme}`;
    await shoot(name("new"), vp, theme, async page => {
      await openHome(page); if (phone) { await page.setViewportSize(vp); await page.waitForTimeout(300); }
      await page.getByRole("button", { name: /^Dispatch( \(.+\))?$/ }).filter({ visible: true }).last().click();
      const dialog = visible(page.locator('[role="dialog"][aria-label="Dispatch"]'));
      await dialog.waitFor();
      const field = visible(dialog.getByRole("textbox", { name: NEW_FIELD }));
      await field.fill("The revenue chart overlaps its legend at narrow widths. Screenshots attached.");
      await paste(field, ["revenue-chart.png", "legend-overlap.png"]);
      await visible(dialog.getByRole("button", { name: "Remove legend-overlap.png" })).waitFor();
      check(`${device} ${theme}: New shows both thumbnails`, await thumbs(page).count() === 2);
      // The source card (desktop) or the bar's line (phone) counts them once the plan re-renders.
      const counted = await page.getByText(/· 2 images/).filter({ visible: true }).first().waitFor({ timeout: 5000 }).then(() => true, () => false);
      check(`${device} ${theme}: New's summary counts the images`, counted);
      await settle(page); await noOverflow(page, name("new"));
    });
    await shoot(name("overseer"), vp, theme, async page => {
      await openHome(page); if (phone) { await page.setViewportSize(vp); await page.waitForTimeout(300); }
      await visible(page.getByRole("button", { name: /^Overseer\. / })).click();
      const field = visible(page.getByRole("textbox", { name: "Reply to the Overseer" }));
      await field.waitFor();
      await field.fill("Ask the billing agent why the chart looks like this");
      await paste(field, ["billing-chart.png"]);
      await visible(page.getByRole("button", { name: "Remove billing-chart.png" })).waitFor();
      check(`${device} ${theme}: the Overseer's reply shows one thumbnail`, await thumbs(page).count() === 1);
      // A click on the thumbnail shows it larger; the X closes it and the image stays attached.
      await visible(page.getByRole("button", { name: /^View billing-chart\.png/ })).click();
      const viewer = page.getByRole("dialog", { name: /^billing-chart\.png/ });
      await viewer.waitFor();
      check(`${device} ${theme}: a thumbnail opens the viewer`, await viewer.count() > 0);
      await page.getByRole("button", { name: "Close image" }).click();
      await viewer.waitFor({ state: "detached" });
      check(`${device} ${theme}: closing the viewer keeps the image`, await thumbs(page).count() === 1);
      await settle(page); await noOverflow(page, name("overseer"));
    });
    const ownAnswer = async page => {
      await openHome(page); if (phone) { await page.setViewportSize(vp); await page.waitForTimeout(300); }
      await (await homeRow(page, lone.title)).click(); await visible(page.getByText("Missing keys")).waitFor();
      await visible(page.getByRole("radio", { name: /^Something else/ })).click();
      const field = visible(page.getByLabel("Your answer to Q1, required"));
      await field.fill("Show the key, like this screenshot from staging.");
      return field;
    };
    await shoot(name("question"), vp, theme, async page => {
      const field = await ownAnswer(page);
      await field.focus();
      await paste(field, ["staging-keys.png"]);
      const x = visible(page.getByRole("button", { name: "Remove staging-keys.png" }));
      await x.waitFor();
      // Centred: the phone dock covers the page's last rows, where the thumbnail would sit.
      await x.evaluate(el => el.scrollIntoView({ block: "center" }));
      check(`${device} ${theme}: the question's answer shows one thumbnail`, await thumbs(page).count() === 1);
      await settle(page); await noOverflow(page, name("question"));
    });
    await shoot(name("refusal"), vp, theme, async page => {
      const field = await ownAnswer(page);
      await field.focus();
      await paste(field, ["one.png", "two.png", "three.png", "four.png", "five.png", "six.png", "seven.png"]);
      const line = visible(page.getByText("6 images is the most one message takes."));
      await line.waitFor();
      // Centred, as a focused field sits: the phone dock covers the page's last rows.
      await line.evaluate(el => el.scrollIntoView({ block: "center" }));
      check(`${device} ${theme}: seven at once is refused with the reason, and none is added`, await thumbs(page).count() === 0);
      await settle(page); await noOverflow(page, name("refusal"));
    });
  }
  await fs.writeFile(join(out, "paste-images.json"), JSON.stringify({ checks }, null, 2));
}

/**
 * dismiss (dismissing-anything-in-needs-you-sends-the-agent-nothing): the small x on every Needs-you item. In the panel:
 * an agent's Action brief at rest (no x) and hovered (the x beside its age), the question card's x (no Dismiss link in
 * its quiet row), and a merge row's x; after Dismiss, the toast with Undo; Catch up's card with its x always shown; Home's
 * detail pane on a phone, x always there. Armed (the first click: the red Dismiss pill in place) on a merge row, a brief,
 * Catch up's card (⇧D) and a phone; after the second click, the toast with Undo. Light and dark. Every dismissal is undone through follow.dismiss before the
 * next shot, and the run fails if any dismissal queued a message.
 */
/**
 * instant-remove (every-remove-is-instant): click -> gone for every remove in the UI, per surface. A shown card's
 * ⋯ → Remove (side panel, the workspace view's tab, Home's detail pane) and the Needs-you x (a question, a PR's
 * receipt, an agent's ask). Each measures from the final click (the confirm) until the item's node leaves the page
 * or stops showing, in page time (rAF), then presses the toast's Undo and measures until it shows again ("… undo").
 * Home's "Nobody's on it" row (a raised issue, briefSinceQueue's ACME-142) too. Writes instant-remove.json; logs
 * SLOW over 250 ms.
 */
async function instantRemoveShots({ shoot, call, seeded, out, home }) {
  const TALL = { width: DESKTOP.width, height: 1000 };
  const checkout = seeded.workspaces.find(w => w.key === "cards-checkout"); const spec = CARD_STATES[0];
  const CARDS = [["perf", "Checkout API latency"], ["queue", "Retry queue"], ["notes", "Release notes draft"]];
  for (const [id, title] of CARDS) await call("follow.show", { agentId: checkout.agentId, id, title, blocks: [{ type: "text", md: `What ${title.toLowerCase()} looks like today.` }] });
  const results = [];
  const visible = l => l.filter({ visible: true }).first();
  /**
   * The watch, in the page, from the next click: `dom` is when the DOM first reads `done` (a MutationObserver, so it is
   * the code's time, before any paint), `frame` the first animation frame after the click, `shown` the first frame
   * that reads `done` (what the developer sees), `long` main-thread tasks over 50 ms since the click. When `dom` is a few
   * ms and `shown` ≈ `frame`, the change was on the click and any wait is the browser's frame, not the code.
   */
  const arm = (page, handle, src, arg) => page.evaluate(([node, src, a]) => {
    const done = new Function("node", "a", `return (${src})(node, a)`).bind(null, node, a);
    const w = window.__w = { t0: null, dom: null, frame: null, shown: null, long: 0 };
    document.addEventListener("click", () => { w.t0 ??= performance.now(); }, { capture: true, once: true });
    try { window.__lt?.disconnect(); window.__lt = new PerformanceObserver(l => { for (const e of l.getEntries()) if (w.t0 != null && e.startTime + e.duration >= w.t0) w.long += e.duration; }); window.__lt.observe({ type: "longtask" }); } catch {}
    // The first frame after the click, as Chrome's Long Animation Frames see it (frames over 50 ms): where its time went.
    w.loaf = null;
    try { window.__lf?.disconnect(); window.__lf = new PerformanceObserver(l => { for (const e of l.getEntries()) if (w.t0 != null && e.startTime + e.duration >= w.t0 && !w.loaf) w.loaf = { start: Math.round(e.startTime - w.t0), duration: Math.round(e.duration), render: Math.round(e.renderStart ? e.startTime + e.duration - e.renderStart : 0), layout: Math.round(e.styleAndLayoutStart ? e.startTime + e.duration - e.styleAndLayoutStart : 0), blocking: Math.round(e.blockingDuration ?? 0), scripts: (e.scripts ?? []).slice(0, 3).map(x => `${x.invokerType}:${x.invoker} ${Math.round(x.duration)}`) }; }); window.__lf.observe({ type: "long-animation-frame" }); } catch {}
    window.__mo?.disconnect();
    window.__mo = new MutationObserver(() => { if (w.t0 != null && w.dom == null && done()) { w.dom = performance.now() - w.t0; window.__mo.disconnect(); } });
    window.__mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    const look = () => { if (w.t0 != null && w.frame == null) w.frame = performance.now() - w.t0; if (w.t0 != null && done()) { w.shown = performance.now() - w.t0; w.dom ??= w.shown; return; } requestAnimationFrame(look); };
    requestAnimationFrame(look);
  }, [handle, src, arg]);
  const settleWatch = async page => { await page.waitForFunction(() => window.__w?.shown != null, null, { timeout: 15_000 }).catch(() => undefined); return page.evaluate(() => ({ ...window.__w })); };
  const goneSrc = (node => !node.isConnected || !node.checkVisibility()).toString();
  /** Arms the watch on `el` (a handle), clicks `click`, and returns the watch for the node gone or hidden. */
  const timeGone = async (page, el, click) => { await arm(page, el, goneSrc, null); await click(); return settleWatch(page); };
  /** Clicks the newest toast's Undo and returns the watch for `back(null, arg)` holding. */
  const timeBack = async (page, back, arg) => {
    const undo = page.getByRole("button", { name: /^Undo\b/ }).filter({ visible: true }).last();
    await undo.waitFor({ timeout: 15_000 });
    await arm(page, null, back.toString(), arg); await undo.click(); return settleWatch(page);
  };
  /** How many visible elements hold `words` with no child that does (the item's own text node, wherever it shows). */
  const holding = (_n, a) => [...document.querySelectorAll("body *")].filter(e => e.checkVisibility() && (e.textContent || "").includes(a.words) && ![...e.children].some(k => (k.textContent || "").includes(a.words))).length >= a.base;
  const round = v => v == null ? null : Math.round(v);
  const record = (surface, w) => { const r = { surface, dom: round(w?.dom), frame: round(w?.frame), shown: round(w?.shown), long: round(w?.long), loaf: w?.loaf ?? null }; results.push(r); log(`instant-remove ${surface}: dom ${r.dom ?? "-"} ms, first frame ${r.frame ?? "-"} ms, shown ${r.shown ?? "never (15 s)"} ms, long tasks ${r.long ?? 0} ms${r.loaf ? `, long frame ${JSON.stringify(r.loaf)}` : ""}`); };
  const wsId = async title => (await call("follow.list", {})).workspaces.find(w => w.title === title).id;
  const cardRemove = async (page, surface, id, title) => {
    const node = await visible(page.locator(`[data-shown-card="${id}"]`)).elementHandle({ timeout: 60_000 });
    await node.evaluate(el => el.scrollIntoView({ block: "center" })); await page.waitForTimeout(600);
    await visible(page.getByRole("button", { name: new RegExp(`^More actions for ${title}`) })).click();
    // main: Remove opens a confirm step and the danger button removes; since every-remove-is-instant the item itself does.
    const item = visible(page.getByText("Remove", { exact: true }));
    await item.waitFor();
    const ms = await timeGone(page, node, async () => {
      await item.click();
      const confirm = page.getByRole("alertdialog").getByRole("button", { name: "Remove" });
      if (await confirm.isVisible().catch(() => false) || await confirm.waitFor({ timeout: 300 }).then(() => true, () => false)) {
        await page.evaluate(() => { window.__w.t0 = null; document.addEventListener("click", () => { window.__w.t0 ??= performance.now(); }, { capture: true, once: true }); });
        await confirm.click();
      }
    });
    record(surface, ms);
    await page.waitForTimeout(400);
    record(`${surface} undo`, await timeBack(page, (_n, a) => [...document.querySelectorAll(`[data-shown-card="${a.id}"]`)].some(e => e.checkVisibility()), { id }));
    await page.waitForTimeout(400);
    // The Undo didn't land (a run on code without it): put it back so the next shot starts the same.
    await call("follow.card-act", { workspaceId: await wsId(spec.title), id, action: "undo" }).catch(() => undefined);
  };
  const openPanel = async page => {
    await page.setViewportSize(TALL); await openChat(page, spec.title, spec.prompt);
    await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
    await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
  };
  const openTab = async page => { await page.setViewportSize({ width: 1320, height: 1000 }); await openChat(page, spec.title, spec.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); };
  const openHomePane = async page => { await openHome(page); await page.setViewportSize(TALL); await (await homeRow(page, spec.title)).click(); };
  if (!process.env.IR_ONLY) await shoot("ir-card-panel", TALL, "light", async page => { await openPanel(page); await cardRemove(page, "card, side panel", "perf", "Checkout API latency"); });
  if (!process.env.IR_ONLY) await shoot("ir-card-tab", { width: 1320, height: 1000 }, "light", async page => { await openTab(page); await cardRemove(page, "card, workspace tab", "queue", "Retry queue"); });
  if (!process.env.IR_ONLY) await shoot("ir-card-home", TALL, "light", async page => { await openHomePane(page); await cardRemove(page, "card, Home detail pane", "notes", "Release notes draft"); });
  // The Needs-you x: two clicks in place; the item is the nearest box around the x that holds its text.
  const DX = [["dismiss x, question", "ny-lone", /^Remove Q1/, "When a key is missing in both"], ["dismiss x, PR receipt", "mc-receipts", /^Remove #255/, "#255 is approved"], ["dismiss x, agent's ask", "ny-other", /^Remove the agent's ask/, "Approve the staging export bucket"]];
  const all = [...NEEDS_YOU_STATES, ...MERGE_CLICK_STATES];
  const runs = Number(process.env.IR_REPEAT || 1);
  for (const [surface, key, name, words] of DX.filter(d => !process.env.IR_ONLY || process.env.IR_ONLY.split(",").includes(d[1])).flatMap(d => Array.from({ length: runs }, () => d))) {
    const w = all.find(x => x.key === key);
    await shoot(`ir-${key}`, TALL, "light", async page => {
      await page.setViewportSize(TALL); await openChat(page, w.title, w.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      const text = visible(page.getByText(words)); await text.waitFor({ timeout: 60_000 }); await text.hover();
      await visible(page.getByRole("button", { name })).click();
      await visible(page.getByRole("button", { name: /^Keep / })).waitFor();
      const armed = visible(page.getByRole("button", { name }));
      const item = await armed.evaluateHandle((btn, t) => { let n = btn.parentElement; while (n && !(n.textContent || "").includes(t)) n = n.parentElement; return n; }, words);
      const base = await page.evaluate(w => [...document.querySelectorAll("body *")].filter(e => e.checkVisibility() && (e.textContent || "").includes(w) && ![...e.children].some(k => (k.textContent || "").includes(w))).length, words);
      // IR_DEBUG: what the watched node says 60 ms after the click (the row, or what took its place).
      const probe = process.env.IR_DEBUG ? (async () => { await page.waitForTimeout(60); log(`instant-remove ${surface} at 60 ms:`, await item.evaluate(n => n && n.isConnected ? `${n.checkVisibility()} ${(n.textContent || "").slice(0, 200)}` : "gone").catch(e => e.message)); })() : null;
      record(surface, await timeGone(page, item, () => armed.click()));
      await probe;
      await page.waitForTimeout(400);
      record(`${surface} undo`, await timeBack(page, holding, { words, base }));
      await page.waitForTimeout(400);
    });
    const id = await wsId(w.title);
    const ws = (await call("follow.list", {})).workspaces.find(x => x.id === id);
    if (key === "ny-lone") await call("follow.dismiss", { workspaceId: id, key: "question:Q1", undo: true }).catch(() => undefined);
    else if (key === "ny-other") await call("follow.dismiss", { agentId: ws.mainAgentId, undo: true }).catch(() => undefined);
    else for (const d of ws.dismissed ?? []) await call("follow.dismiss", { workspaceId: id, key: d.key, undo: true }).catch(() => undefined);
  }
  // Home's "Nobody's on it" row: a raised issue with no workspace (the queue is briefSinceQueue's; ACME-142 is raised).
  if (!process.env.IR_ONLY || process.env.IR_ONLY.split(",").includes("nobody")) for (let i = 0; i < runs; i++) {
    await fs.writeFile(join(home, "plugin-data", "follow-up", "linear-queue.json"), JSON.stringify(briefSinceQueue()));
    await call("follow.priorities", {}).catch(() => undefined);
    await shoot("ir-nobody", TALL, "light", async page => {
      await openHome(page); await page.setViewportSize(TALL);
      const row = visible(page.getByLabel(/^Needs you: ACME-142, nobody's on it/)); await row.waitFor({ timeout: 30_000 }); await row.hover();
      const x = visible(page.getByRole("button", { name: /^Remove ACME-142/ }));
      await x.click(); await visible(page.getByRole("button", { name: /^Keep / })).waitFor();
      record("Nobody's on it row, Home", await timeGone(page, await row.elementHandle(), () => visible(page.getByRole("button", { name: /^Remove ACME-142/ })).click()));
      await page.waitForTimeout(400);
      record("Nobody's on it row, Home undo", await timeBack(page, () => [...document.querySelectorAll('[aria-label^="Needs you: ACME-142, nobody\'s on it"]')].some(e => e.checkVisibility())));
      await page.waitForTimeout(400);
    });
    await call("follow.dismiss", { issue: "ACME-142", undo: true }).catch(() => undefined);
  }
  await fs.writeFile(join(out, "instant-remove.json"), JSON.stringify(results, null, 2));
  const slow = results.filter(r => r.dom == null || r.dom > 100);
  if (slow.length) log(`instant-remove: SLOW (DOM over 100 ms) ${slow.map(r => `${r.surface} ${r.dom ?? "never"} ms`).join("; ")}`);
}

async function dismissShots({ shoot, call }) {
  const TALL = { width: DESKTOP.width, height: 1000 };
  const brief = pick("ny-other"), lone = pick("ny-lone"), merge = pick("mc-receipts");
  const visible = l => l.filter({ visible: true }).first();
  const list = async () => (await call("follow.list", {})).workspaces;
  const wsOf = async title => (await list()).find(w => w.title === title);
  const queued = async () => { let n = 0; for (const t of [brief.title, lone.title, merge.title]) n += (await call("follow.queue-list", { workspaceId: (await wsOf(t)).id })).items.length; return n; };
  const before = await queued();
  // Put back whatever a shot dismissed, so the next shot starts from the same Needs you.
  const restore = async () => {
    const q = (await wsOf(lone.title)).questions.find(q => q.id === "Q1");
    if (q.closed) await call("follow.dismiss", { workspaceId: (await wsOf(lone.title)).id, key: "question:Q1", undo: true });
    const m = await wsOf(merge.title);
    for (const d of m.dismissed ?? []) await call("follow.dismiss", { workspaceId: m.id, key: d.key, undo: true });
    const b = await wsOf(brief.title);
    await call("follow.dismiss", { agentId: b.mainAgentId, undo: true }).catch(() => undefined);
  };
  const panel = async (page, w, text) => { await page.setViewportSize(TALL); await openChat(page, w.title, w.prompt); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await visible(page.getByText(text)).waitFor(); };
  const x = (page, name) => visible(page.getByRole("button", { name }));
  const away = async page => { await page.mouse.move(2, 2); await page.waitForTimeout(400); };
  const BRIEF_X = /^Remove the agent's ask/, Q_X = /^Remove Q1/, MERGE_X = /^Remove #255/;
  for (const theme of ["light", "dark"]) {
    await shoot(`dx-brief-rest-${theme}`, TALL, theme, async page => { await panel(page, brief, "Approve the staging export bucket"); await away(page); });
    await shoot(`dx-brief-hover-${theme}`, TALL, theme, async page => { await panel(page, brief, "Approve the staging export bucket");
      // The panel's copy (the chat has the same card): point at its header, left of its x, so the x shows unhovered. The
      // x draws once the live check says the ask is still open, so wait for it.
      const box = await (await page.waitForFunction(min => { for (const e of document.querySelectorAll('[aria-label^="Remove the agent\'s ask"]')) { const r = e.getBoundingClientRect(); if (r.x > min) return { x: r.x, y: r.y, height: r.height }; } return null; }, TALL.width - 320)).jsonValue();
      await page.mouse.move(box.x - 150, box.y + box.height / 2); page.keepPointer = true; await page.waitForTimeout(400); });
    await shoot(`dx-question-${theme}`, TALL, theme, async page => { await panel(page, lone, "Missing keys"); await visible(page.getByText(/When a key is missing in both/)).hover(); await (await x(page, Q_X)).waitFor(); page.keepPointer = true; await page.waitForTimeout(300); });
    await shoot(`dx-merge-${theme}`, TALL, theme, async page => { await panel(page, merge, "#255 is approved"); await visible(page.getByText("#255 is approved")).hover(); await (await x(page, MERGE_X)).waitFor(); page.keepPointer = true; await page.waitForTimeout(300); });
    // Two clicks in place (dismiss-takes-two-clicks-in-place): the first arms the x into the red pill, the second
    // dismisses. The run fails if one click dismissed anything.
    const arm = async (page, name) => { await (await x(page, name)).click(); await visible(page.getByRole("button", { name: /^Keep / })).waitFor(); page.keepPointer = true; page.keepFocus = true; await page.waitForTimeout(300); };
    await shoot(`dx-merge-armed-${theme}`, TALL, theme, async page => { await panel(page, merge, "#255 is approved"); await visible(page.getByText("#255 is approved")).hover(); await arm(page, MERGE_X); });
    await shoot(`dx-brief-armed-${theme}`, TALL, theme, async page => { await panel(page, brief, "Approve the staging export bucket"); await visible(page.getByText("Approve the staging export bucket")).hover(); await arm(page, BRIEF_X); });
    await shoot(`dx-undo-${theme}`, TALL, theme, async page => {
      await panel(page, brief, "Approve the staging export bucket"); await visible(page.getByText("Approve the staging export bucket")).hover();
      await arm(page, BRIEF_X);
      if (await page.getByText(/^Removed the agent's ask\./).count()) throw new Error("dismiss: one click dismissed");
      await (await x(page, BRIEF_X)).click(); await visible(page.getByText(/^Removed the agent's ask\. The agent wasn't messaged\.$/)).waitFor(); await page.waitForTimeout(300);
    });
    await restore();
    await shoot(`dx-catch-up-${theme}`, DESKTOP, theme, async page => {
      await openHome(page);
      await page.getByRole("button", { name: /^Catch up on \d+ asks? that need you/ }).filter({ visible: true }).first().click();
      for (let i = 0; !(await page.locator("[data-catch-up-card]").getByText("#255 is approved").filter({ visible: true }).first().isVisible()); i++) {
        if (i > 40) throw new Error("dismiss: no Catch up card for #255");
        await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(250);
      }
      await away(page);
    });
    await shoot(`dx-catch-up-armed-${theme}`, DESKTOP, theme, async page => {
      await openHome(page);
      await page.getByRole("button", { name: /^Catch up on \d+ asks? that need you/ }).filter({ visible: true }).first().click();
      for (let i = 0; !(await page.locator("[data-catch-up-card]").getByText("#255 is approved").filter({ visible: true }).first().isVisible()); i++) {
        if (i > 40) throw new Error("dismiss: no Catch up card for #255");
        await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(250);
      }
      // ⇧D presses the card's x: once arms it.
      await page.keyboard.press("Shift+D"); await visible(page.getByRole("button", { name: /^Keep / })).waitFor(); page.keepFocus = true; await page.waitForTimeout(300);
    });
    await shoot(`dx-phone-armed-${theme}`, PHONE, theme, async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, brief.title)).click(); await (await x(page, BRIEF_X)).scrollIntoViewIfNeeded(); await arm(page, BRIEF_X); });
    await shoot(`dx-phone-undo-${theme}`, PHONE, theme, async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, brief.title)).click(); await (await x(page, BRIEF_X)).scrollIntoViewIfNeeded(); await arm(page, BRIEF_X);
      await (await x(page, BRIEF_X)).click(); await visible(page.getByText(/^Removed the agent's ask\. The agent wasn't messaged\.$/)).waitFor(); await page.waitForTimeout(300); });
    await restore();
    await shoot(`dx-phone-${theme}`, PHONE, theme, async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, brief.title)).click(); await (await x(page, BRIEF_X)).scrollIntoViewIfNeeded(); await page.waitForTimeout(500); });
    await restore();
  }
  if (await queued() !== before) throw new Error("dismiss: a dismissal queued a message for an agent");
}

/**
 * dock-in-view (a-focused-field-and-its-send-stay-in-view): Home's detail pane on a phone while typing, the keyboard
 * down (390x844) and up (390x508: the page resized for it, as `interactive-widget=resizes-content` does). Writing your
 * own answer, a note on a picked option, and a decision card's Something else. The field keeps focus for the shot
 * (page.keepFocus), since the dock yields only while a field has it. `--dock-before` names the shots `before-`.
 */
async function dockInViewShots({ shoot }) {
  const before = argv.includes("--dock-before");
  const name = n => `${before ? "before-" : ""}dv-${n}`;
  const KB_UP = { width: PHONE.width, height: 508 };
  const lone = pick("ny-lone"), card = pick("pn-one");
  const visible = l => l.filter({ visible: true }).first();
  const open = (s, wait) => async page => { await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, s.title)).click(); await visible(page.getByText(wait)).waitFor(); };
  const keyboard = async (page, up) => { page.keepFocus = true; if (up) await page.setViewportSize(KB_UP); await page.waitForTimeout(800); };
  const own = async page => {
    await visible(page.getByRole("radio", { name: /^Something else/ })).click();
    await visible(page.getByLabel("Your answer to Q1, required")).fill("Show the key itself, and log it so we add the translation.");
  };
  const note = async page => {
    await visible(page.getByRole("radio", { name: /^A\. The English text/ })).click();
    await visible(page.getByRole("button", { name: "Add a note for the agent about Q1" })).click();
    await visible(page.getByLabel("Note for the agent, sent with A on Q1, optional")).fill("Only in production; staging should show the key.");
  };
  const cardOwn = async page => {
    await visible(page.getByRole("radio", { name: /^Something else/ })).click();
    await visible(page.getByLabel(/^Your answer.*required$/)).fill("Write UTF-8 with the BOM, so Excel opens it right.");
  };
  for (const theme of ["light", "dark"]) for (const [kb, frame] of [["kb-down", PHONE], ["kb-up", KB_UP]]) {
    await shoot(name(`own-${kb}-${theme}`), frame, theme, async page => { await open(lone, "Missing keys")(page); await own(page); await keyboard(page, kb === "kb-up"); });
    await shoot(name(`note-${kb}-${theme}`), frame, theme, async page => { await open(lone, "Missing keys")(page); await note(page); await keyboard(page, kb === "kb-up"); });
    await shoot(name(`card-${kb}-${theme}`), frame, theme, async page => { await open(card, "Which encoding should the export use?")(page); await cardOwn(page); await keyboard(page, kb === "kb-up"); });
  }
}

/**
 * search-wrap (a-placeholder-never-wraps, invariant 153): Home's search on a phone, 360 and 390 wide, at the normal
 * font and a large one (Android's font size; `text-size-adjust: 130%` in Chromium as a phone browser grows every
 * text and no box, as the system font scale does), light and dark. Checks each one-line field's placeholder fits its
 * text room in the drawn font (the browser's own measure); writes `search-wrap.json`, a misfit fails the run.
 * `--search-wrap-before` names the shots `before-` and records without failing. The web clips where Android wraps:
 * only a phone shows the wrap itself.
 */
async function searchWrapShots({ shoot, out }) {
  const before = argv.includes("--search-wrap-before");
  const checks = [];
  for (const width of [360, 390]) for (const scale of [1, 1.3]) for (const theme of ["light", "dark"]) {
    const name = `${before ? "before-" : ""}search-wrap-${width}-${scale === 1 ? "font100" : "font130"}-${theme}`;
    // A rule on every element: react-native-web's reset pins text-size-adjust to 100% on the page's own elements.
    const init = `document.addEventListener("DOMContentLoaded", () => { const s = document.createElement("style"); s.textContent = "* { -webkit-text-size-adjust: ${scale * 100}% !important; text-size-adjust: ${scale * 100}% !important; }"; document.head.appendChild(s); });`;
    await shoot(name, { width, height: 844 }, theme, async page => {
      await openHome(page); await page.setViewportSize({ width, height: 844 });
      const search = page.locator('[data-follow-up-search="1"]').filter({ visible: true }).first();
      await search.waitFor();
      await page.waitForTimeout(600);
      const fields = await page.evaluate(() => [...document.querySelectorAll("input")].filter(i => i.getClientRects().length && i.placeholder).map(i => {
        const css = getComputedStyle(i);
        const ctx = document.createElement("canvas").getContext("2d"); ctx.font = css.font;
        const room = i.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
        return { placeholder: i.placeholder, label: i.getAttribute("aria-label"), fontSize: css.fontSize, room: Math.round(room), text: Math.ceil(ctx.measureText(i.placeholder).width), fits: ctx.measureText(i.placeholder).width <= room + 0.5, height: i.getBoundingClientRect().height };
      }));
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      checks.push({ name, width, scale, theme, fields, overflow });
      if (!before && (overflow || fields.some(f => !f.fits))) throw new Error(`${name}: ${overflow ? "horizontal overflow" : `placeholder over its room: ${JSON.stringify(fields.filter(f => !f.fits))}`}`);
      const box = await page.locator('[data-follow-up-search="1"]').filter({ visible: true }).first().boundingBox();
      return { x: 0, y: 0, width, height: Math.min(844, Math.ceil((box?.y ?? 0) + (box?.height ?? 0) + 260)) };
    }, { init, mobile: true });
  }
  await fs.writeFile(join(out, `${before ? "before-" : ""}search-wrap.json`), JSON.stringify(checks, null, 2));
}

/**
 * strip-wrap (nothing-hides-past-the-edge, invariant 155): Home's status strip on a phone, 360 and 390 wide, at the
 * normal font and a large one (search-wrap's text-size-adjust), light and dark. Checks every chip of the strip lies
 * inside the viewport and the strip has nothing scrolled out of sight; writes `strip-wrap.json`, a chip past the edge
 * fails the run. `--strip-wrap-before` names the shots `before-` and records without failing.
 */
async function stripWrapShots({ shoot, out }) {
  const before = argv.includes("--strip-wrap-before");
  const checks = [];
  for (const width of [360, 390]) for (const scale of [1, 1.3]) for (const theme of ["light", "dark"]) {
    const name = `${before ? "before-" : ""}strip-wrap-${width}-${scale === 1 ? "font100" : "font130"}-${theme}`;
    const init = `document.addEventListener("DOMContentLoaded", () => { const s = document.createElement("style"); s.textContent = "* { -webkit-text-size-adjust: ${scale * 100}% !important; text-size-adjust: ${scale * 100}% !important; }"; document.head.appendChild(s); });`;
    await shoot(name, { width, height: 844 }, theme, async page => {
      await openHome(page); await page.setViewportSize({ width, height: 844 });
      const strip = page.locator('[aria-label="Status"]').filter({ visible: true }).first();
      await strip.waitFor();
      await page.waitForTimeout(600);
      const result = await strip.evaluate(el => {
        const vw = window.innerWidth;
        const scroller = [el, ...el.querySelectorAll("*")].find(n => n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflowX !== "visible");
        const chips = [...el.querySelectorAll('[role="button"]')].map(b => { const r = b.getBoundingClientRect(); return { label: b.getAttribute("aria-label"), left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top) }; });
        return { vw, hidden: scroller ? scroller.scrollWidth - scroller.clientWidth : 0, chips, past: chips.filter(c => c.right > vw || c.left < 0).map(c => c.label), lines: new Set(chips.map(c => c.top)).size };
      });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      checks.push({ name, width, scale, theme, ...result, overflow });
      if (!before && (overflow || result.past.length || result.hidden > 0)) throw new Error(`${name}: ${JSON.stringify({ past: result.past, hidden: result.hidden, overflow })}`);
      const box = await strip.boundingBox();
      return { x: 0, y: 0, width, height: Math.min(844, Math.ceil((box?.y ?? 0) + (box?.height ?? 0) + 140)) };
    }, { init, mobile: true });
  }
  await fs.writeFile(join(out, `${before ? "before-" : ""}strip-wrap.json`), JSON.stringify(checks, null, 2));
}

/**
 * keyboard-room (the-keyboard-never-covers-a-field): a phone keyboard that overlays the page, as iOS and Android do in
 * Paseo's edge-to-edge app: the visual viewport shrinks to 508 over an unchanged 390x844 page, and a block stands in
 * for the keys. The Overseer's reply box, and an answer field in the workspace view's tab at phone width.
 * `--keyboard-before` names the shots `before-`.
 */
async function keyboardRoomShots({ shoot, call, home }) {
  const before = argv.includes("--keyboard-before");
  const name = n => `${before ? "before-" : ""}kb-${n}`;
  const KEYS_TOP = 508;
  const visible = l => l.filter({ visible: true }).first();
  const keys = async page => {
    page.keepFocus = true;
    await page.evaluate(top => {
      Object.defineProperty(VisualViewport.prototype, "height", { configurable: true, get() { return top; } });
      const k = document.createElement("div");
      k.setAttribute("aria-hidden", "true");
      Object.assign(k.style, { position: "fixed", left: "0", right: "0", top: `${top}px`, bottom: "0", zIndex: "2147483647", pointerEvents: "none",
        background: "repeating-linear-gradient(90deg, #8e8e93 0 34px, #6c6c70 34px 39px)", opacity: "0.94", display: "flex", alignItems: "center", justifyContent: "center",
        color: "#fff", font: "600 15px system-ui" });
      k.textContent = "keyboard";
      document.body.appendChild(k);
      window.visualViewport.dispatchEvent(new Event("resize"));
    }, KEYS_TOP);
    await page.waitForTimeout(900);
  };
  // The Overseer, asked from Home's search, its answer scripted (as the gallery does).
  const started = await call("follow.overseer-start", {});
  const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8").catch(() => "{}"));
  scripts[`agent:${started.agentId}`] = [{ item: { type: "assistant_message", text: "Two workspaces wait on review. Billing retries needs a fix first; Onboarding email has a merge conflict." } }];
  await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
  let asked = false;
  const overseer = async page => {
    await openHome(page); await page.setViewportSize(PHONE);
    if (!asked) {
      const search = visible(page.getByPlaceholder(/^Search/));
      await search.click(); await search.fill("What's blocked on review?");
      await visible(page.getByRole("button", { name: "Ask the Overseer: What's blocked on review?" })).click();
      asked = true;
    } else await visible(page.getByRole("button", { name: /^Overseer\. / })).click();
    await visible(page.getByText(/^Two workspaces wait on review/)).waitFor({ timeout: 60000 });
    await visible(page.getByLabel(/^Reply to /)).fill("And which one should I review first?");
    await keys(page);
  };
  const lone = pick("ny-lone");
  const view = async page => {
    await openChat(page, lone.title, lone.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await page.setViewportSize(PHONE);
    await visible(page.getByTestId("follow-up-view-tab")).waitFor();
    await visible(page.getByText("Missing keys")).waitFor();
    await visible(page.getByRole("radio", { name: /^Something else/ })).click();
    await visible(page.getByLabel("Your answer to Q1, required")).fill("Show the key itself, and log it so we add the translation.");
    await keys(page);
  };
  for (const theme of ["light", "dark"]) {
    await shoot(name(`overseer-${theme}`), PHONE, theme, overseer);
    await shoot(name(`view-${theme}`), PHONE, theme, view);
  }
}

/**
 * enter-send (docs/client.md#keyboard-send): Enter in Follow-up's message boxes behaves like Paseo's composer. On the
 * Overseer's reply box (a ReplyBox, as under Recent steps) and a question's Something else field: on desktop, Enter
 * sends and Shift+Enter adds a line; with Paseo's stored "Send with" set to ⌘↵ (`@paseo:app-settings` sendShortcut
 * "mod-enter", written into localStorage as Paseo 0.17+ does, read on the next press with no reload) Enter adds a line
 * and Ctrl+Enter sends; an unreadable value falls back to Enter; Enter with nothing typed and an IME composition's
 * Enter never send; on a phone Enter adds a line. Renders the reply box with a two-line message, light and dark.
 * Writes `enter-send.json`; a failed check fails the run.
 */
async function enterSendShots({ shoot, call, home, out }) {
  const checks = [];
  const check = (name, okay, detail = {}) => { checks.push({ name, ok: !!okay, ...detail }); if (!okay) failures.push(`enter-send: ${name}`); log(`enter-send check ${okay ? "ok" : "FAILED"}: ${name} ${JSON.stringify(detail)}`); };
  const visible = l => l.filter({ visible: true }).first();
  const settle = async (page, ok) => { for (let i = 0; i < 30; i++) { if (await ok()) return true; await page.waitForTimeout(150); } return false; };
  const KEY = "@paseo:app-settings";
  const setting = (page, value) => page.evaluate(([key, value]) => {
    if (value === undefined) { localStorage.removeItem(key); return; }
    if (value === "garbage") { localStorage.setItem(key, "{not json"); return; }
    let cur = {}; try { cur = JSON.parse(localStorage.getItem(key) ?? "{}") ?? {}; } catch { /* replaced below */ }
    localStorage.setItem(key, JSON.stringify({ ...cur, sendShortcut: value }));
  }, [KEY, value]);
  const started = await call("follow.overseer-start", {});
  const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8").catch(() => "{}"));
  scripts[`agent:${started.agentId}`] = [{ item: { type: "assistant_message", text: "Two workspaces wait on review. Billing retries needs a fix first; Onboarding email has a merge conflict." } }];
  await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
  let asked = false;
  const overseer = async (page, vp = DESKTOP) => {
    await openHome(page); await page.setViewportSize(vp);
    if (!asked) {
      const search = visible(page.getByPlaceholder(/^Search/));
      await search.click(); await search.fill("What's blocked on review?");
      await visible(page.getByRole("button", { name: "Ask the Overseer: What's blocked on review?" })).click();
      asked = true;
    } else await visible(page.getByRole("button", { name: /^Overseer\. / })).click();
    await visible(page.getByText(/^Two workspaces wait on review/)).waitFor({ timeout: 60000 });
    return visible(page.getByLabel(/^Reply to /));
  };
  // After a send, wait out SubmitScope's double-press guard (600 ms) so the next press is a new one.
  const sent = async (page, box) => { const ok = await settle(page, async () => await box.inputValue() === ""); await page.waitForTimeout(700); return ok; };
  const kept = async (page, box, want) => { await page.waitForTimeout(700); return await box.inputValue() === want; };
  await shoot("enter-send-check", DESKTOP, "dark", async page => {
    const box = await overseer(page);
    // Paseo's default (nothing stored): Enter sends, Shift+Enter adds a line.
    await setting(page, undefined);
    await box.click(); await box.fill("");
    await page.keyboard.press("Enter");
    check("empty box: Enter sends nothing and stays a new line", await kept(page, box, "\n"), { value: await box.inputValue() });
    await box.fill("Which one first?");
    await page.keyboard.press("Shift+Enter");
    check("Shift+Enter adds a line", await kept(page, box, "Which one first?\n"), { value: await box.inputValue() });
    await page.keyboard.type("Billing or onboarding?");
    await page.keyboard.press("Enter");
    check("setting missing: Enter sends", await sent(page, box), { value: await box.inputValue() });
    await visible(page.getByText("Billing or onboarding?")).waitFor({ timeout: 20000 }).then(() => true, () => false)
      .then(ok => check("the sent words reach the Overseer's chat, both lines", ok));
    // IME: a composition's Enter (isComposing, and Safari's keyCode 229) never sends.
    await box.fill("にほんご");
    await box.evaluate(el => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })); el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true })); });
    check("IME composition's Enter doesn't send", await kept(page, box, "にほんご"), { value: await box.inputValue() });
    // Paseo set to ⌘↵, read on the next press with no reload.
    await setting(page, "mod-enter");
    await box.fill("Second");
    await page.keyboard.press("Enter");
    check("setting mod-enter: Enter adds a line, no reload", await kept(page, box, "Second\n"), { value: await box.inputValue() });
    await page.keyboard.press("Control+Enter");
    check("setting mod-enter: Ctrl+Enter sends", await sent(page, box), { value: await box.inputValue() });
    // Back to Enter, then an unreadable blob: Enter (the default).
    await setting(page, "enter");
    await box.fill("Third"); await page.keyboard.press("Enter");
    check("setting enter: Enter sends", await sent(page, box), { value: await box.inputValue() });
    await setting(page, "garbage");
    await box.fill("Fourth"); await page.keyboard.press("Enter");
    check("setting unreadable: falls back to Enter sends", await sent(page, box), { value: await box.inputValue() });
    await setting(page, undefined);
    // A question's Something else answer (questions.tsx): Enter sends the answer.
    const lone = pick("ny-lone");
    await openChat(page, lone.title, lone.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await visible(page.getByText("Missing keys")).waitFor();
    await visible(page.getByRole("radio", { name: /^Something else/ })).click();
    const answer = visible(page.getByLabel("Your answer to Q1, required"));
    await answer.fill("Show the key itself");
    await page.keyboard.press("Shift+Enter"); await page.keyboard.type("and log it.");
    check("Something else: Shift+Enter adds a line", await answer.inputValue() === "Show the key itself\nand log it.", { value: await answer.inputValue() });
    await page.keyboard.press("Enter");
    const gone = await settle(page, async () => await page.getByLabel("Your answer to Q1, required").filter({ visible: true }).count() === 0);
    const q = gone ? null : await answer.inputValue().catch(() => null);
    check("Something else: Enter sends the answer", gone, { value: q });
  });
  // Phone: Enter is a new line whatever the setting.
  await shoot("enter-send-phone-check", PHONE, "light", async page => {
    const box = await overseer(page, PHONE);
    await setting(page, "enter");
    await box.click(); await box.fill("On a phone");
    await page.keyboard.press("Enter");
    check("phone: Enter adds a line", await kept(page, box, "On a phone\n"), { value: await box.inputValue() });
  });
  for (const theme of ["light", "dark"]) await shoot(`enter-send-reply-${theme}`, DESKTOP, theme, async page => {
    const box = await overseer(page);
    await box.click(); await box.fill("Which one should I review first?");
    await page.keyboard.press("Shift+Enter"); await page.keyboard.type("Billing or onboarding?");
  });
  await fs.writeFile(join(out, "enter-send.json"), JSON.stringify(checks, null, 2));
}

/**
 * The Overseer's pane on Home (`--only overseer-pane`, invariant 1): Recent steps' read, never a Load button. Empty (just
 * started), running (a turn held at a fixture gate), loaded (its answer, live) and unloaded (after a daemon restart, its
 * saved transcript on disk), desktop and 390×844, light and dark. Fails if any state offers to load the conversation,
 * or if the unloaded pane isn't drawn from the saved transcript. Fictional names only.
 */
async function overseerPaneShots({ shoot, call, home }) {
  const visible = l => l.filter({ visible: true }).first();
  const ask = "What's blocked on review?";
  const answer = "Two workspaces wait on review. Billing retries needs a fix first; Onboarding email has a merge conflict.";
  const started = await call("follow.overseer-start", {});
  const id = started.agentId;
  const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8").catch(() => "{}"));
  scripts[`agent:${id}`] = [bash("gh pr list --search review-requested:@me", "#41 Billing retries\n#44 Onboarding email"), { gate: "overseer-pane" }, { item: { type: "assistant_message", text: answer } }];
  await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
  const open = (wait, size) => async page => {
    await openHome(page); if (size) await page.setViewportSize(size);
    await visible(page.getByRole("button", { name: /^Overseer\. / })).click();
    await visible(wait(page)).waitFor({ timeout: 60_000 });
    await page.waitForTimeout(800);
    if (await page.getByText(/Load (recent steps|the conversation)/i).count()) throw new Error("the Overseer pane offers to load its conversation");
    if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error("the Overseer pane scrolls sideways");
  };
  const all = async (state, wait) => {
    for (const theme of ["light", "dark"]) {
      await shoot(`overseer-pane-${state}-${theme}`, DESKTOP, theme, open(wait));
      await shoot(`overseer-pane-${state}-phone-${theme}`, PHONE, theme, open(wait, PHONE));
    }
  };
  await all("empty", page => page.getByText(/^Nothing yet\. Ask it what needs you/));
  await call("follow.overseer-ask", { text: ask });
  for (let i = 0; !(await fs.stat(join(home, "fixture-gated-overseer-pane")).then(() => true, () => false)); i++) { if (i > 240) throw new Error("the Overseer's turn never reached its gate"); await new Promise(r => setTimeout(r, 250)); }
  await all("running", page => page.getByText("gh pr list --search review-requested:@me"));
  await fs.writeFile(join(home, "fixture-gate-overseer-pane"), "");
  await all("loaded", page => page.getByText(answer));
  // Unloaded: a daemon restart leaves the Overseer closed (not loaded). Its record points at a Claude transcript on disk,
  // which is what an unloaded Claude Overseer reads (server/transcript.ts); the pane must draw it, never load the agent.
  daemon.kill("SIGTERM");
  for (let i = 0; i < 100 && daemon.exitCode === null; i++) await new Promise(r => setTimeout(r, 100));
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  const agents = join(home, "agents");
  let record = null;
  for (const d of await fs.readdir(agents)) { const f = join(agents, d, `${id}.json`); if (await fs.stat(f).then(() => true, () => false)) record = f; }
  if (!record) throw new Error("no record for the Overseer");
  const raw = JSON.parse(await fs.readFile(record, "utf8"));
  const sessionId = "overseer-pane-saved";
  await fs.writeFile(record, JSON.stringify({ ...raw, provider: "claude", persistence: { ...(raw.persistence ?? {}), sessionId, nativeHandle: sessionId } }));
  const dir = join(home, ".claude", "projects", "overseer-pane");
  await fs.mkdir(dir, { recursive: true });
  const at = new Date(BASE + VIEW - 2 * 3600_000).toISOString();
  const lines = [
    { type: "user", timestamp: at, message: { role: "user", content: "Which PRs are waiting on me?" } },
    { type: "assistant", timestamp: at, message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "gh pr list --search review-requested:@me" } }] } },
    { type: "user", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "#41 Billing retries\n#44 Onboarding email" }] } },
    { type: "assistant", timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "Two: Billing retries (#41) and Onboarding email (#44). Billing retries is smaller; review it first." }] } },
  ];
  await fs.writeFile(join(dir, `${sessionId}.jsonl`), lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  await respawnDaemon();
  for (let i = 0; ; i++) { try { await call("follow.inbox-list", {}); break; } catch { if (i > 240) throw new Error("the worker did not come back"); await new Promise(r => setTimeout(r, 250)); } }
  await all("unloaded", page => page.getByText(/^Saved chat/));
}

function pick(key) { const w = [...NEEDS_YOU_STATES, ...PICK_NOTES, ...MERGE_CLICK_STATES].find(x => x.key === key); return { title: w.title, prompt: w.prompt }; }

/**
 * gallery (docs/screenshots/gallery/, `npm run shots:gallery`): one current render of every main surface, desktop light
 * and 390×844 dark, under stable names (`gallery-<surface>-<device>-<theme>`; scripts/gallery-shots.sh drops the
 * prefixes and writes INDEX.md). Synthetic data only. The sidebar view needs Paseo 0.16+; on 0.15 it is skipped.
 *
 * frames (README images, `npm run shots:readme`): 16:9 frames of the app in context, Paseo's sidebar visible, as
 * light/dark pairs (`frame-<surface>-<theme>`: Home, the sidebar view, the Overseer, a task waiting on a deploy), the
 * the README's Catch up on a phone (`catch-up-phone-<theme>`), and the slide set's sources for scripts/cover.mjs
 * (`cover-home`, Home in dark, and the `slide-*` crops, all dark).
 */
const FRAME = { width: 1600, height: 900 };
/**
 * dialog-fit (a-focused-field-and-its-send-stay-in-view, dialogs): each desktop dialog in a short window, 844×390 (a
 * landscape phone is the desktop tier) and 1280×600, light and dark. A dialog drawn through DialogFrame must show its
 * action row inside the window without any scroll: the named button's box is inside the viewport and is what the page
 * hits at its centre. The question dialog has no footer (its Send follows the field it sends) and Dispatch sizes its
 * own frame, so they're shot without the check. PR stats' Turn on sheet runs in `--only pr-stats-settings,dialog-fit`
 * (its seed). Writes `dialog-fit.json`: each shot's action box against the window.
 */
const DIALOG_FIT_SIZES = { landscape: { width: 844, height: 390 }, laptop: { width: 1280, height: 600 } };
const dialogFitSeen = {};
/** Adds this run's boxes to dialog-fit.json: the dialogs and PR stats' sheet render in separate runs (their CLIs differ). */
async function writeDialogFit() {
  const file = join(out, "dialog-fit.json");
  const before = await fs.readFile(file, "utf8").then(JSON.parse, () => ({}));
  await fs.writeFile(file, JSON.stringify({ ...before, ...dialogFitSeen }, null, 2));
}
async function footerInView(page, name, button) {
  const b = page.getByRole("button", { name: button }).filter({ visible: true }).last();
  await b.waitFor();
  const r = await b.evaluate(el => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { top: r.top, bottom: r.bottom, hit: !!hit && (el === hit || el.contains(hit)), vh: innerHeight }; });
  dialogFitSeen[name] = r;
  if (r.top < 0 || r.bottom > r.vh || !r.hit) throw new Error(`dialog-fit ${name}: ${button} is out of view (${Math.round(r.top)}–${Math.round(r.bottom)} in ${r.vh})`);
}
async function dialogFitShots({ shoot, billing }) {
  const openPanel = async page => {
    await openChat(page, "Billing retries", billing.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await page.getByRole("button", { name: /^Pull request 142: / }).first().waitFor();
  };
  const settle = async (page, vp) => { await page.setViewportSize(vp); await page.waitForTimeout(700); };
  const dialogs = [
    ["pr-sheet", /^Open .* (in Graphite|on GitHub)$/, async page => {
      await openPanel(page);
      await page.getByRole("button", { name: /^Pull request 142: / }).filter({ visible: true }).first().click();
      await page.getByText(/check.*failed.*test/i).filter({ visible: true }).first().waitFor();
    }],
    ["report", /^(Send to agent|Start agent and send|Start workspace and send|Open on GitHub)$/, async page => {
      await openPanel(page);
      await page.getByRole("button", { name: "More actions for this workspace" }).first().click();
      await page.getByRole("menuitem", { name: "Report an issue…" }).filter({ visible: true }).first().click();
      await page.getByText("About Billing retries", { exact: true }).last().waitFor();
    }],
    ["rename", /^(Rename|Try again)$/, async page => {
      await openHome(page);
      await (await homeRow(page, "Billing retries")).click({ button: "right", position: { x: 160, y: 18 } });
      await page.getByRole("menu", { name: "Actions for Billing retries" }).getByRole("menuitem", { name: "Rename title with AI…" }).click();
      await page.getByRole("textbox", { name: "New name" }).last().waitFor();
    }],
    ["question", null, async page => {
      await openPanel(page);
      await page.getByRole("tab", { name: /^Questions/ }).first().click();
      await page.getByRole("button", { name: /^Q1,/ }).first().click();
      await page.getByText("Should charges that fail with card_declined retry").last().waitFor();
    }],
    ["dispatch", null, async page => {
      await openHome(page);
      await page.getByRole("button", { name: new RegExp(`^${NEW_NAME}( \\(.+\\))?$`) }).filter({ visible: true }).last().click();
      await page.locator(`[role="dialog"][aria-label="${NEW_NAME}"]`).filter({ visible: true }).first().waitFor();
    }],
  ];
  for (const [size, vp] of Object.entries(DIALOG_FIT_SIZES)) for (const theme of ["light", "dark"]) for (const [key, button, open] of dialogs) {
    const name = `df-${key}-${size}-${theme}`;
    await shoot(name, vp, theme, async page => { await page.setViewportSize(DESKTOP); await open(page); await settle(page, vp); if (button) await footerInView(page, name, button); });
  }
  await writeDialogFit();
}

async function galleryShots({ shoot, call, home, billing }) {
  const G = only.includes("gallery"), F = only.includes("frames"), I = only.includes("i18n");
  // `--only i18n` (invariant 199): the Language setting and the moves it translates, at 1440 and 390, light and dark.
  const quad = async (name, drive, options) => { if (I) for (const vp of [DESKTOP, PHONE]) for (const theme of ["light", "dark"]) await shoot(`i18n-${name}-${vp.width}-${theme}`, vp, theme, async page => {
    const clip = await drive(page, vp);
    if (await page.evaluate(() => document.documentElement.scrollWidth) > vp.width) throw new Error(`i18n-${name}-${vp.width} scrolls sideways`);
    return clip;
  }, options); };
  // Only English ships, so the Language row is hidden; a render-only pseudo-locale (shared/i18n.ts localesNow) shows
  // it. Bracketed, so nobody mistakes it for a translation. (tests/i18n.test.ts proves the moves switch.)
  const renderLocale = `globalThis.__FOLLOW_UP_RENDER_LOCALES__ = { eo: { moves: { signOff: "[Ŝign off]", signOffNext: "[Ŝign off & next]", later: "[Later]", laterOpen: "[Later…]", laterSheet: "[Remind me later]" }, laterChoices: { hour: "[In 1 hour]", hourShort: "[1 hour]", tonight: "[Tonight 18:00]", tomorrow: "[Tomorrow 09:00]", nextEvent: "[Next event]" } } };`;
  const pair = async (name, drive, vp = FRAME) => { if (F) for (const theme of ["light", "dark"]) await shoot(`frame-${name}-${theme}`, vp, theme, page => drive(page, vp)); };
  const both = async (surface, drive, { desktop = DESKTOP, phone = PHONE, phoneDrive = drive, desktopOnly = false, scale } = {}) => {
    if (!G) return;
    await shoot(`gallery-${surface}-desktop-light`, desktop, "light", page => drive(page, desktop), scale ? { scale } : undefined);
    if (!desktopOnly) await shoot(`gallery-${surface}-phone-dark`, phone, "dark", async page => {
      const clip = await phoneDrive(page, phone);
      if (await page.evaluate(() => document.documentElement.scrollWidth) > phone.width) throw new Error(`gallery-${surface}-phone scrolls sideways`);
      return clip;
    });
  };
  // Captures open at desktop size (Paseo's phone layout needs Home first); a drive narrows or resizes to its frame.
  const narrow = async (page, vp) => { if (vp.width !== DESKTOP.width || vp.height !== DESKTOP.height) await page.setViewportSize(vp); };
  /**
   * A slide's crop: from the element whose own text is `top` (exact match first) down to the first element after it whose
   * text holds `bottom`, as wide as `top`'s nearest ancestor at least `minWidth` wide, padded. Scrolls it into view.
   */
  // `lastBottom`: the last match of `bottom` (every row of a group, whatever order equal times sort in).
  // `last`: the last exact match of `top` (Home's "Sending" group header, not the "2 Sending" count above the list).
  const region = (page, top, bottom, { minWidth = 300, padTop = 16, padBottom = 16, padX = 12, last = false, lastBottom = false } = {}) => page.evaluate(([top, bottom, minWidth, padTop, padBottom, padX, last, lastBottom]) => {
    const own = e => [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join("").trim();
    const shown = e => e.checkVisibility() && e.getClientRects().length;
    const all = [...document.querySelectorAll("body *")].filter(shown);
    const a = (last ? all.findLast(e => own(e) === top) : all.find(e => own(e) === top)) ?? all.find(e => own(e).includes(top));
    if (!a) throw new Error(`region: no visible "${top}"`);
    const after = all.filter(e => (a.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING) && own(e).includes(bottom));
    const b = lastBottom ? after.at(-1) : after[0];
    if (!b) throw new Error(`region: no visible "${bottom}" after "${top}"`);
    a.scrollIntoView({ block: "center" });
    let w = a; while (w.parentElement && w.getBoundingClientRect().width < minWidth) w = w.parentElement;
    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(), rw = w.getBoundingClientRect();
    const x = Math.max(0, rw.left - padX), y = Math.max(0, ra.top - padTop);
    return { x, y, width: Math.min(innerWidth - x, rw.width + 2 * padX), height: Math.min(innerHeight - y, rb.bottom + padBottom - y) };
  }, [top, bottom, minWidth, padTop, padBottom, padX, last, lastBottom]);
  // The bordered card around `text` (the nearest ancestor at least minWidth wide with side borders), with even padding:
  // a slide shows a whole card, not a slice of one with its border lines at the edges.
  const cardAround = (page, text, { pad = 16, minWidth = 280 } = {}) => page.evaluate(([text, pad, minWidth]) => {
    const own = e => [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join("").trim();
    const el = [...document.querySelectorAll("body *")].find(e => e.checkVisibility() && own(e) === text);
    if (!el) throw new Error(`cardAround: no visible "${text}"`);
    let c = el;
    const sided = e => { const st = getComputedStyle(e); return parseFloat(st.borderLeftWidth) > 0 && parseFloat(st.borderRightWidth) > 0; };
    while (c && !(c.getBoundingClientRect().width >= minWidth && sided(c))) c = c.parentElement;
    if (!c) throw new Error(`cardAround: no bordered card around "${text}"`);
    c.scrollIntoView({ block: "start" });
    const r = c.getBoundingClientRect();
    if (r.height + 2 * pad > innerHeight) throw new Error(`cardAround: "${text}"'s card is taller than the window`);
    const x = Math.max(0, r.left - pad), y = Math.max(0, r.top - pad);
    return { x, y, width: Math.min(innerWidth - x, r.width + 2 * pad), height: r.height + 2 * pad };
  }, [text, pad, minWidth]);
  const openPanel = async page => {
    await openChat(page, "Billing retries", billing.prompt);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await page.getByRole("button", { name: /^Pull request 142: / }).first().waitFor();
  };
  // Home: the list with Billing retries' question open beside it; on a phone, the list.
  const homeDrive = async (page, vp) => {
    await openHome(page); await narrow(page, vp);
    const row = await homeRow(page, "Billing retries");
    if (vp.width >= 768) { await row.click(); await page.getByText("Only network failures").first().waitFor(); }
  };
  await both("home", homeDrive);
  await pair("home", homeDrive);
  // The cover's Home: the Follow-up pane alone (Paseo's sidebar cropped off) in a 1280×1100 window, Billing retries'
  // question open beside the list, including Sending and Running below Needs you. At 4×, so the cover can show it larger than
  // 1:1 without stretching it, and its text still reads when the whole cover is scaled to a README column (about 830 px).
  const COVER = { width: 1280, height: 1100 };
  if (F) await shoot("cover-home", COVER, "dark", async page => {
    await homeDrive(page, COVER);
    const pane = await page.getByRole("textbox", { name: /^Search,? or ask the Overseer$/ }).first().evaluate(el => {
      for (let up = el.parentElement; up; up = up.parentElement) {
        const r = up.getBoundingClientRect();
        if (r.height >= innerHeight * 0.95 && r.right >= innerWidth - 2) return { x: r.x, y: r.y, width: r.width, height: r.height };
      }
      return null;
    });
    if (!pane || pane.x < 100) throw new Error(`cover-home: no Follow-up pane: ${JSON.stringify(pane)}`);
    // Sending, Running and Waiting all show below Needs you; the decision pane stays whole.
    const waiting = await page.evaluate(() => {
      const own = e => [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join("").trim();
      // The group header ("Waiting on others"), never the strip's "4 Waiting" count above the list.
      const header = [...document.querySelectorAll("body *")].find(e => e.checkVisibility() && /^Waiting on others$/i.test(own(e)));
      return header?.getBoundingClientRect().top ?? null;
    });
    if (waiting === null || waiting - pane.y < 500) throw new Error(`cover-home: no Waiting header below Sending and Running (${waiting})`);
    // The whole pane: the slide cuts it at its bottom edge, so the list runs off the slide through Waiting.
    return pane;
  }, { scale: 4 });
  // Slide sources: one element each, cropped tight at 8× so a slide can zoom it about 4× (filling the slide's sheet, as
  // Home fills the cover) and it still reads in Paseo's 288×180 media tile. Phone width where the element has a narrow form.
  const SLIDE = { scale: 8 };
  // A tall phone window, so the whole element fits above the bottom dock.
  const TALL = { width: PHONE.width, height: 1600 };
  // The decision as Home's pane shows it: the Needs you box, its Q1 card's question and lettered options, A marked
  // Recommended. (The chat folds its copy once Follow-up's turn-end check starts a new turn, and a folded card reads
  // without Recommended.) The card's context lines (the hold note, background, links) are hidden so the options fit.
  const DECISION = { width: 1920, height: 1300 };
  if (F) await shoot("slide-decision", DECISION, "dark", async page => {
    await homeDrive(page, DECISION);
    const question = "Should charges that fail with card_declined retry, or only network failures?";
    await page.getByText(question, { exact: true }).filter({ visible: true }).first().waitFor();
    await page.getByText("Recommended", { exact: true }).filter({ visible: true }).first().waitFor();
    return page.evaluate(question => {
      const own = e => [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join("").trim();
      const all = [...document.querySelectorAll("body *")].filter(e => e.checkVisibility());
      const q = all.find(e => own(e) === question);
      if (!q) throw new Error("slide-decision: no question");
      let box = q; while (box && !/^Needs you/.test(box.innerText ?? "")) box = box.parentElement;
      if (!box) throw new Error("slide-decision: no Needs you box around the question");
      const keep = e => e.contains(q) || /Only network failures/.test(e.innerText);
      for (const start of [/^The agent holds/, /^card_declined is about/, /^Retry notes/, /^About/, /^More context/]) {
        const el = all.find(e => box.contains(e) && start.test(own(e)));
        if (!el) continue;
        let row = el; while (row.parentElement && !keep(row.parentElement)) row = row.parentElement;
        row.style.display = "none";
      }
      const c = [...box.querySelectorAll("*")].find(e => e.checkVisibility() && own(e).startsWith("Highest recovery"));
      if (!c) throw new Error("slide-decision: no option C");
      const rb = box.getBoundingClientRect();
      let opt = c; while (opt.parentElement && opt.getBoundingClientRect().width < rb.width * 0.9) opt = opt.parentElement;
      const pad = 10, x = Math.max(0, rb.left - pad), y = Math.max(0, rb.top - pad);
      return { x, y, width: Math.min(innerWidth - x, rb.width + 2 * pad), height: opt.getBoundingClientRect().bottom + 5 - y };
    }, question);
  }, { scale: 4.5 });
  // Automatic repairs: Home's Sending group, each workspace's main agent already working on the repairs sent to it.
  if (F) await shoot("slide-repairs", TALL, "dark", async page => {
    await openHome(page); await narrow(page, TALL); await homeRow(page, "Saved views");
    return region(page, "Sending", "Main agent is working on", { minWidth: 360, padBottom: 38, last: true, lastBottom: true });
  }, SLIDE);
  // Automatic follow-ups: Invoice PDFs, whose failed check went back to its agent (the chat shows the repair it got,
  // the panel what was sent) and whose next task waits on the deploy.
  const invoices = WORKSPACES.find(w => w.key === "invoices");
  // `task`: the task row to open; `billingPanel`: the slide's Billing retries panel instead of Invoice PDFs.
  const tasksDrive = async (page, vp, { task, billingPanel = false }) => {
    if (billingPanel) await openPanel(page);
    else {
      await openChat(page, "Invoice PDFs", invoices.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByRole("button", { name: /^Pull request 188: / }).first().waitFor();
    }
    await narrow(page, vp);
    // The Tasks card can start folded (invariant 89); open it if the task's own row (its "After #N deploys" line) is
    // not showing yet, so the row shows, not just the header's line.
    const rows = () => page.getByText(new RegExp(`^${task}`)).filter({ visible: true });
    const open = () => page.getByText(/^After #\d+ deploys/).filter({ visible: true }).count();
    if (!(await open())) await page.getByText("Agent's tasks", { exact: true }).last().click();
    for (let i = 0; !(await open()); i++) { if (i > 20) throw new Error("deploy: the Tasks card didn't open"); await page.waitForTimeout(250); }
    await rows().last().evaluate(el => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(400);
  };
  const deployDrive = async (page, vp) => {
    await tasksDrive(page, vp, { task: "Send a test receipt from staging after the deploy" });
    // The frame is about the repair: hide Follow-up's card for the first turn's end above it (signed off, no ask), so
    // the chat reads prompt, reply, repair sent, agent on it.
    await page.evaluate(() => {
      const sent = [...document.querySelectorAll('[data-plugin-row="true"]')].find(r => r.textContent.includes("Follow-up sent a message"));
      for (const r of document.querySelectorAll('[data-plugin-row="true"]')) if (r !== sent && /No ask stated/.test(r.textContent) && (r.compareDocumentPosition(sent) & Node.DOCUMENT_POSITION_FOLLOWING)) r.style.display = "none";
    });
    await page.waitForTimeout(300);
  };
  await pair("deploy", deployDrive);
  if (F) await shoot("slide-deploy", DESKTOP, "dark", async page => { await tasksDrive(page, DESKTOP, { task: "Check retries in staging after the deploy", billingPanel: true }); return region(page, "Agent's tasks", "After #143 deploys", { minWidth: 280, padX: 10, padBottom: 34, lastBottom: true }); }, SLIDE);
  // The question as a decision card: Home's detail pane (desktop) and the phone's full-height detail.
  await both("decision-card", async (page, vp) => {
    await openHome(page); await narrow(page, vp);
    await (await homeRow(page, "Billing retries")).click();
    await page.getByText("Only network failures").first().waitFor();
    if (vp.width < 768) await clearDock(page, "Only network failures", "Sign off");
  }, { phoneDrive: async (page, vp) => { await openHome(page); await narrow(page, vp); await (await homeRow(page, "Billing retries")).click(); await page.getByText("Only network failures").first().waitFor(); await clearDock(page, "Only network failures", "Sign off"); } });
  // The workspace panel beside the chat; phones read a workspace in the larger view.
  await both("panel", async page => { await openPanel(page); }, { phoneDrive: async (page, vp) => {
    await openPanel(page);
    await page.getByRole("button", { name: /^Pull request 142: / }).last().waitFor();
    await page.setViewportSize(vp); await page.waitForTimeout(500);
  } });
  // The composer pill opened: the question and the workspace's other asks.
  await both("pill", async (page, vp) => {
    await openChat(page, "Billing retries", billing.prompt); await narrow(page, vp);
    await page.getByRole("button", { name: /^Follow-up · / }).last().click();
    await page.getByText("fail with card_declined retry").last().waitFor();
  });
  // The PR sheet for #142 (failed checks).
  // Narrow before opening the sheet, as a phone does: a sheet opened at desktop width doesn't survive the window
  // crossing the phone breakpoint, so opening it first and narrowing after shot the panel without it.
  await both("pr-sheet", async (page, vp) => {
    await openPanel(page); await narrow(page, vp); await page.waitForTimeout(400);
    await page.getByRole("button", { name: /^Pull request 142: / }).filter({ visible: true }).first().click();
    await page.getByText("Pull request #142").filter({ visible: true }).first().waitFor();
    await page.getByText(/check.*failed.*test/i).filter({ visible: true }).first().waitFor();
  });
  // Catch up, on the question card.
  const catchUp = async (page, vp) => {
    await openHome(page); await narrow(page, vp);
    await page.getByRole("button", { name: /^Catch up on \d+ asks? that need you/ }).filter({ visible: true }).first().click();
    await page.getByRole("heading", { name: /^Catch up/ }).filter({ visible: true }).first().waitFor();
    const card = () => page.locator("[data-catch-up-card]").getByText("fail with card_declined retry").filter({ visible: true }).first();
    for (let i = 0; !(await card().isVisible()); i++) {
      if (i > 30) throw new Error("gallery catch-up: no card shows the billing question");
      await page.getByRole("button", { name: /^Skip this (?!workspace)/ }).filter({ visible: true }).first().click();
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(1200);
  };
  await both("catch-up", catchUp);
  // The README's Catch up phone image is a light/dark <picture> pair; slide 6 takes its own sharper render below.
  if (F) for (const theme of ["light", "dark"]) await shoot(`catch-up-phone-${theme}`, PHONE, theme, page => catchUp(page, PHONE));
  if (F) await shoot("slide-catch-up", PHONE, "dark", page => catchUp(page, PHONE), { scale: 5 });
  // Settings → General.
  await both("settings", async (page, vp) => { await narrow(page, vp); await openSettingsAt(page, "general", vp); await page.waitForTimeout(600); });
  await quad("language", async (page, vp) => {
    await narrow(page, vp); await openSettingsAt(page, "general", vp);
    const row = page.getByText("Show Follow-up in", { exact: true }).filter({ visible: true }).first();
    await row.waitFor({ timeout: 60_000 }); await row.evaluate(el => el.scrollIntoView({ block: "center" })); await page.waitForTimeout(600);
  }, { init: renderLocale });
  await quad("moves-home", async (page, vp) => {
    await openHome(page); await narrow(page, vp);
    await (await homeRow(page, "Billing retries")).click();
    // Desktop: the pane head's Later… opens its times in place. Phone: the dock's Later opens the "Remind me later" sheet.
    const later = page.getByRole("button", { name: /^Later/ }).filter({ visible: true }).last();
    await later.waitFor(); await later.click();
    await page.getByText(vp.width < 768 ? "Remind me later" : "Tomorrow 09:00", { exact: true }).filter({ visible: true }).first().waitFor();
    await page.waitForTimeout(600);
  });
  await quad("moves-pill", async (page, vp) => {
    await openChat(page, "Billing retries", billing.prompt); await narrow(page, vp);
    await page.getByRole("button", { name: /^Follow-up · / }).last().click();
    const signOff = page.getByRole("button", { name: "Sign off & next" }).filter({ visible: true }).last();
    await signOff.waitFor(); await signOff.evaluate(el => el.scrollIntoView({ block: "center" })); await page.waitForTimeout(500);
  });
  // Dispatch, from Home: the Linear list and the first issue's preview. The button and dialog take their name from
  // shared/new-name.ts, so a rename can't leave this drive clicking a button that's gone.
  await both("new", async (page, vp) => {
    await openHome(page); await narrow(page, vp);
    await page.getByRole("button", { name: new RegExp(`^${NEW_NAME}( \\(.+\\))?$`) }).filter({ visible: true }).last().click();
    const dialog = page.locator(`[role="dialog"][aria-label="${NEW_NAME}"]`).filter({ visible: true }).first();
    await dialog.waitFor();
    await dialog.getByRole("button", { name: /^WEB-31 Invoice/ }).filter({ visible: true }).first().waitFor();
    await page.waitForTimeout(600);
  });
  // Dispatch's review set (`--dispatch-review`, with `--shot '^dispatch-'`): 1440, 1280 and 390, light and dark, with no
  // project picked (OPS-12 asks) and with one picked from the ask's own chip (the dock's on a phone, the card's on desktop).
  if (G && argv.includes("--dispatch-review")) for (const [width, height] of [[1440, 900], [1280, 800], [390, 844]]) for (const theme of ["light", "dark"]) for (const picked of [false, true]) {
    await shoot(`dispatch-${width}-${theme}${picked ? "-picked" : ""}`, { width, height }, theme, async page => {
      await openHome(page); await narrow(page, { width, height });
      await page.getByRole("button", { name: new RegExp(`^${NEW_NAME}( \\(.+\\))?$`) }).filter({ visible: true }).last().click();
      const dialog = page.locator(`[role="dialog"][aria-label="${NEW_NAME}"]`).filter({ visible: true }).first();
      await dialog.waitFor();
      // OPS has no rule and no history, so OPS-12 asks. On a phone a tap opens its preview; back shows the list screen
      // with OPS-12 still selected, whose bottom bar asks.
      await dialog.getByRole("button", { name: /^OPS-12 Rotate/ }).filter({ visible: true }).first().click();
      if (width < 768) await dialog.getByRole("button", { name: "Back to the list" }).filter({ visible: true }).first().click();
      await dialog.getByRole("button", { name: "Start in web" }).filter({ visible: true }).first().waitFor();
      if (picked) { await dialog.getByRole("button", { name: "Start in web" }).filter({ visible: true }).first().click(); await dialog.getByText(/^OPS-12 · web/).or(dialog.getByText("Workspace", { exact: true })).filter({ visible: true }).first().waitFor(); }
      await page.waitForTimeout(600);
      // Picked, the bar is live (web isn't a Git repository, so its folder is the default, never a worktree it refuses);
      // unpicked keeps the disabled look covered.
      if (picked && await dialog.getByText(/isn't a Git repository|Pick a project first/).filter({ visible: true }).count()) throw new Error(`dispatch-${width}: the picked plan is still blocked`);
      if (await page.evaluate(() => document.documentElement.scrollWidth) > width) throw new Error(`dispatch-${width} scrolls sideways`);
    });
  }
  // The sidebar view (Paseo 0.16+): Follow-up's list as Paseo's sidebar, with a chat beside it.
  const sidebarDrive = async (page, vp) => {
    await page.goto(`${ORIGIN}/settings/sidebar`);
    await page.getByText("Default view", { exact: true }).first().click();
    await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
    await openHome(page);
    const view = page.getByTestId("plugin-sidebar-view");
    await view.getByText("Billing retries").first().waitFor();
    await narrow(page, vp);
    await view.getByText("Billing retries").first().click();
    await page.getByText("Only network failures").first().waitFor();
  };
  if (!/(^|\D)0\.15\.\d+/.test(paseoVersion ?? "")) {
    if (G) await shoot("gallery-sidebar-desktop-light", SIDEBAR, "light", page => sidebarDrive(page, SIDEBAR));
    await pair("sidebar", sidebarDrive);
  }
  // The Overseer, asked from Home's search: the ask, its answer and the pinned row.
  const started = await call("follow.overseer-start", {});
  const answer = "Two workspaces wait on review. Billing retries: #142 failed its tests, so it needs a fix first. Onboarding email: #160 has a merge conflict and two open threads from Dana. Nothing else is blocked.";
  const scripts = JSON.parse(await fs.readFile(join(home, "fixture-scripts.json"), "utf8").catch(() => "{}"));
  scripts[`agent:${started.agentId}`] = [{ item: { type: "assistant_message", text: answer } }];
  await fs.writeFile(join(home, "fixture-scripts.json"), JSON.stringify(scripts));
  const question = "What's blocked on review?";
  let asked = false;
  // The harness's Overseer runs on the fixture provider (a test label) and adds its home ("overseer-home") to Paseo's
  // sidebar. Show the model a developer would see and hide that one project, as scripts/demo-video.mjs does.
  const tidyOverseer = page => page.evaluate(() => {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) if (/Followup-fixture/i.test(n.data)) n.data = n.data.replace(/Followup-fixture · Fixture|Followup-fixture/gi, "Claude · Opus");
    for (const row of document.querySelectorAll('[data-testid^="sidebar-project-row-"]')) {
      if (!(row.textContent ?? "").includes("overseer-home")) continue;
      const key = row.getAttribute("data-testid").slice("sidebar-project-row-".length);
      let block = row;
      for (let up = row.parentElement; up && up.querySelectorAll('[data-testid^="sidebar-project-row-"]').length === 1; up = up.parentElement) block = up;
      block.style.display = "none";
      for (const list of document.querySelectorAll(`[data-testid="sidebar-workspace-list-${key}"]`)) list.style.display = "none";
    }
  });
  const overseerDrive = async (page, vp) => {
    await openHome(page); await narrow(page, vp);
    if (!asked) {
      const search = page.getByPlaceholder(/^Search/).filter({ visible: true }).first();
      await search.click(); await search.fill(question);
      await page.getByRole("button", { name: `Ask the Overseer: ${question}` }).filter({ visible: true }).first().click();
      asked = true;
    } else await page.getByRole("button", { name: /^Overseer\. / }).filter({ visible: true }).first().click();
    await page.getByText(/^Two workspaces wait on review/).filter({ visible: true }).first().waitFor({ timeout: 60000 });
    await page.waitForTimeout(600);
    await tidyOverseer(page); await page.waitForTimeout(200);
  };
  await both("overseer", overseerDrive);
  await pair("overseer", overseerDrive);
  if (F) await shoot("slide-overseer", PHONE, "dark", async page => { await overseerDrive(page, PHONE); return region(page, question, "Two workspaces wait on review", { minWidth: 340, padTop: 44, padBottom: 28 }); }, SLIDE);
}

async function optimise(path, tool) {
  if (tool === "pngquant") await exec("pngquant", ["--force", "--skip-if-larger", "--quality", "70-95", "--strip", "--output", path, path]).catch(e => { if (e.code !== 98 && e.code !== 99) throw e; });
  if (tool === "oxipng") await exec("oxipng", ["-o", "4", "--strip", "safe", path]);
  return (await fs.stat(path)).size;
}

async function findOptimiser() {
  for (const tool of ["pngquant", "oxipng"]) if (await exec(tool, ["--version"], { timeout: 10000 }).then(() => true, () => false)) return tool;
  log("neither pngquant nor oxipng is on PATH; desktop shots use deviceScaleFactor 1.25 and Playwright's own PNGs");
  return null;
}

// ---------- What's new ----------
/** What's new is shot as an update to the CHANGELOG's newest stable from the stable before it (`whatsNewStables`). */
let WHATS_NEW_FROM = "1.4.0-beta.32";
let WHATS_NEW_TO = "2.0.0";
/** A stand-in `## 2.0.0` section, used when the CHANGELOG has none yet. */
const SAMPLE_2_0 = `## 2.0.0

- Home is one list of every workspace: what needs you first, then what Follow-up is fixing, what's running and what waits on others.
- Questions from agents come with lettered options and a recommendation. Your answer goes straight into the agent's chat.
- Follow-up sends review comments, conflicts and failed checks to the workspace's agent in one batch, and asks you only for decisions.
- The composer pill shows what needs you in the chat you're in.
- Getting started checks GitHub and the helper agents, and shows what Follow-up does on its own.
`;
/**
 * Review evidence for "What's new after every update" (not README images): the sheet after a minor update (2.0.1 to
 * 2.1.0, this repo's own 2.1.0 section) on desktop and phone, and Settings → General's switch on and off, desktop and
 * phone. The off state is set the way an agent would, through set_updates.
 */
async function whatsNewReview({ shoot, seeded, plugin, home, cli, call }) {
  const FROM = "2.0.1", TO = "2.1.0";
  const installed = (await cli("plugin", "ls")).find(row => row.id === "follow-up")?.path ?? plugin;
  const pkgPath = join(installed, "package.json");
  const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
  await fs.writeFile(pkgPath, JSON.stringify({ ...pkg, version: TO }, null, 2));
  await fs.writeFile(join(installed, "CHANGELOG.md"), await fs.readFile("CHANGELOG.md", "utf8"));
  await fs.writeFile(join(home, "plugin-data/follow-up/versions.json"), JSON.stringify({ running: FROM, previous: null, startedAt: null, hostSeen: FROM }));
  await cli("plugin", "reload", "follow-up");
  let seenVersion = null;
  await until(() => `the ${TO} worker (it reports ${seenVersion})`, async () => (seenVersion = (await call("follow.release-notes", {}).catch(() => ({ version: null }))).version) === TO, { tries: 120, every: 500 });
  const sheet = phone => async page => {
    await openHome(page, { keepDialogs: true });
    if (phone) await page.setViewportSize(PHONE);
    await page.getByText("What's new in Follow-up", { exact: true }).last().waitFor();
    await page.waitForFunction(() => [...document.images].every(i => i.complete), null, { timeout: 30000 });
  };
  await shoot("whats-new-minor", DESKTOP, "dark", sheet(false), { seen: FROM });
  await shoot("whats-new-minor-phone", PHONE, "light", sheet(true), { seen: FROM });
  const serverId = (await fs.readFile(join(home, "server-id"), "utf8")).trim();
  const LABEL = "Show What's new after updates";
  const general = phone => async page => {
    await page.goto(`${new URL(page.url()).origin}/settings/hosts/${serverId}/plugins/follow-up/projects`);
    if (phone) {
      await page.setViewportSize(PHONE);
      const row = page.getByText("General", { exact: true }).filter({ visible: true });
      await row.or(page.getByText(LABEL)).first().waitFor({ state: "visible" });
      if (!(await page.getByText(LABEL).first().isVisible())) await row.first().click();
    }
    const label = page.getByText(LABEL).first();
    await label.waitFor();
    await label.evaluate(el => el.scrollIntoView({ block: "center" }));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    if (overflow) throw new Error("horizontal overflow");
    return null;
  };
  await shoot("whats-new-setting-on", DESKTOP, "dark", general(false), { seen: TO });
  await shoot("whats-new-setting-on-phone", PHONE, "light", general(true), { seen: TO });
  await actPlanned(call, seeded.workspaces.find(w => w.key === "audit").agentId, "set_updates", { enable_whats_new: false });
  await shoot("whats-new-setting-off", DESKTOP, "dark", general(false), { seen: TO });
  await shoot("whats-new-setting-off-phone", PHONE, "light", general(true), { seen: TO });
}

/**
 * Invariant 198 (`install-scoped-reads-follow-the-installed-version`), end to end: a live update under an open web
 * client whose client code didn't change (an rc or beta becoming its stable). The app stays open across the update
 * (checked by a mark on window); What's new must open by itself on Home, and Settings → General → Release notes must
 * show the new version on top with its Installed tag. Invented versions and notes. Frames and `notes-after-update.json`
 * go to `--out`; fails when either surface still shows the old version's notes.
 */
async function notesAfterUpdate({ shoot, plugin, home, cli, call }) {
  const FROM = "9.1.0-beta.3", TO = "9.1.0";
  const CHANGELOG = `# Release notes

## 9.1.0 (2026-11-30)

Sample notes for a made-up minor.

- **Acme rows show their owner** next to the title, so you see who's on what at a glance.
- **Review asks wait for green checks** before they reach your reviewers.
- Plus many smaller fixes.

## 9.0.2 (2026-11-20)

A made-up patch.

- **The panel opens faster** on big workspaces.
`;
  const installed = (await cli("plugin", "ls")).find(row => row.id === "follow-up")?.path ?? plugin;
  const pkgPath = join(installed, "package.json");
  const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
  const install = async version => {
    await fs.writeFile(pkgPath, JSON.stringify({ ...pkg, version }, null, 2));
    await cli("plugin", "reload", "follow-up");
    let seen = null;
    await until(() => `the ${version} worker (it reports ${seen})`, async () => (seen = (await call("follow.release-notes", {}).catch(() => ({ version: null }))).version) === version, { tries: 240, every: 500 });
  };
  await fs.writeFile(join(installed, "CHANGELOG.md"), CHANGELOG);
  await fs.writeFile(join(home, "plugin-data/follow-up/versions.json"), JSON.stringify({ running: "9.0.2", previous: null, startedAt: null, hostSeen: "9.0.2" }));
  await install(FROM);
  const context = await browser.newContext({ viewport: DESKTOP, colorScheme: "dark", reducedMotion: "reduce", timezoneId: "UTC", locale: "en-US" });
  await context.addInitScript(INIT, { seen: "9.0.2" });
  // The app's connection drops while the update runs (2026-12-01 live: the relay connection dropped and came back
  // around the new worker's start), so the app learns of it from the reconnect, not from the catalog event.
  let blackout = false; const sockets = new Set();
  await context.routeWebSocket(/.*/, ws => {
    if (blackout) { ws.close(); return; }
    sockets.add(ws); ws.onClose(() => sockets.delete(ws));
    const server = ws.connectToServer();
    ws.onMessage(m => server.send(m));
    // What the app hears: the home feed's version, and every catalog change (diagnostics in the result).
    server.onMessage(m => {
      ws.send(m);
      const text = typeof m === "string" ? m : m.toString("utf8");
      if (text.includes("plugin_catalog_changed")) heard.push({ at: Date.now(), catalog: true });
      const v = text.includes('"usageLive"') ? [...text.matchAll(/"version":"([^"]+)"/g)].at(-1)?.[1] : null;
      if (v) heard.push({ at: Date.now(), version: v });
    });
  });
  const heard = [];
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const result = { from: FROM, to: TO, reloaded: null, homeOpened: false, homeTop: null, settingsTop: null };
  const sheetTitle = () => page.getByText(/^What's new in Follow-up/).filter({ visible: true }).first();
  // The first version header in the open sheet, as its accessibility label reads ("9.1.0, installed, November 30, 2026").
  const topHeader = () => page.evaluate(() => [...document.querySelectorAll('[role="heading"][aria-label]')].map(e => e.getAttribute("aria-label")).find(l => /^\d+\.\d+\.\d+/.test(l ?? "")) ?? null);
  const closeSheet = async () => { await page.keyboard.press("Escape"); await sheetTitle().waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {}); };
  try {
    await openHome(page);
    await page.getByText(`v${FROM}`, { exact: true }).first().waitFor();
    await page.waitForTimeout(1_500); // the release notes and onboarding reads land
    await page.evaluate(() => { window.__notesMark = "same-session"; });
    await shoot.now("notes-update-1-home-before", page, "dark");
    result.dropAt = Date.now(); blackout = true; for (const ws of [...sockets]) await ws.close().catch(() => {});
    await install(TO);
    blackout = false; result.backAt = Date.now();
    result.homeOpened = await sheetTitle().waitFor({ timeout: 30_000 }).then(() => true, () => false);
    result.reloaded = await page.evaluate(() => window.__notesMark !== "same-session");
    if (result.homeOpened) result.homeTop = await topHeader();
    await shoot.now("notes-update-2-home-after", page, "dark");
    if (result.homeOpened) await closeSheet();
    // Settings → General through the app (Home's version line), never a page load, then Release notes' See all.
    await page.getByText(/^v9\.1\.0/).first().click();
    await page.getByText("Release notes", { exact: true }).first().waitFor();
    await page.getByText("See all", { exact: true }).first().click();
    await sheetTitle().waitFor();
    await page.waitForTimeout(500);
    result.settingsTop = await topHeader();
    await shoot.now("notes-update-3-settings-after", page, "dark");
  } finally {
    result.heard = heard.slice(-12);
    await fs.writeFile(join(out, "notes-after-update.json"), JSON.stringify(result, null, 2));
    log("notes-after-update:", JSON.stringify(result));
    await context.close();
  }
  const fresh = top => !!top && top.startsWith(`${TO}, installed`);
  if (result.reloaded) throw new Error("notes-after-update: the page reloaded during the update, so nothing was proved");
  if (!result.homeOpened || !fresh(result.homeTop)) throw new Error(`notes-after-update: What's new didn't open on Home with ${TO} on top (${result.homeTop})`);
  if (!fresh(result.settingsTop)) throw new Error(`notes-after-update: Settings' Release notes read ${result.settingsTop}, not ${TO} installed`);
}

/** The stable versions a CHANGELOG has sections for, newest first (betas ship none). */
function whatsNewStables(changelog) {
  const versions = [...changelog.matchAll(/^## v?(\d+)\.(\d+)\.(\d+)(?=[ \t(]|$)/gm)].map(m => [+m[1], +m[2], +m[3]]);
  versions.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  const out = [...new Set(versions.map(v => v.join(".")))];
  if (out.length < 2) out.push(WHATS_NEW_FROM);
  return out;
}

/** The CHANGELOG for the What's new shot: --whats-new-changelog, else this repo's with a `## 2.0.0` section in front if it has none. */
async function whatsNewChangelog() {
  if (changelogArg) return fs.readFile(changelogArg, "utf8");
  const current = await fs.readFile("CHANGELOG.md", "utf8").catch(() => "# Release notes\n");
  if (/^## 2\.0\.0\b/m.test(current)) return current;
  const at = current.search(/^## /m);
  return at < 0 ? `${current.trimEnd()}\n\n${SAMPLE_2_0}` : `${current.slice(0, at)}${SAMPLE_2_0}\n${current.slice(at)}`;
}

// ---------- main ----------
const root = await fs.mkdtemp(join(tmpdir(), "follow-shots-"));
const home = join(root, "home"); const plugin = join(root, "plugin"); const fixture = join(root, "fixture"); const bin = join(root, "bin");
const clockFile = join(root, "clock-offset");
const attachDir = only.includes("chat-images") ? await writeAttachmentFixture() : null;
/**
 * A real attached screenshot for `--only chat-images`, where Paseo keeps one: a `paseo-attachments-<random>` folder in
 * the OS temp dir (follow.attachment-image reads nothing else), `<sha256>.png`
 * (a small drawn PNG: a fictional checkout card whose Pay button overlaps its total), filled into CHAT_IMG_STATES.
 */
async function writeAttachmentFixture() {
  const { deflateSync } = await import("node:zlib");
  const W = 360, H = 220;
  const px = Buffer.alloc((W * 4 + 1) * H);
  const rect = (x0, y0, x1, y1, [r, g, b]) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const o = y * (W * 4 + 1) + 1 + x * 4; px[o] = r; px[o + 1] = g; px[o + 2] = b; px[o + 3] = 255; } };
  rect(0, 0, W, H, [236, 239, 244]); rect(24, 20, W - 24, H - 20, [255, 255, 255]);
  rect(44, 44, 220, 58, [60, 66, 80]); rect(44, 72, 160, 82, [170, 176, 188]); rect(44, 92, 190, 102, [170, 176, 188]);
  rect(196, 132, 316, 150, [60, 66, 80]); rect(176, 140, 316, 180, [37, 99, 235]); rect(216, 154, 276, 166, [255, 255, 255]);
  rect(170, 126, 322, 128, [220, 38, 38]); rect(170, 186, 322, 188, [220, 38, 38]); rect(170, 126, 172, 188, [220, 38, 38]); rect(320, 126, 322, 188, [220, 38, 38]);
  const crc = b => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(px)), chunk("IEND", Buffer.alloc(0))]);
  const folder = await fs.mkdtemp(join(tmpdir(), "paseo-attachments-"));
  await fs.chmod(folder, 0o700);
  const file = join(folder, `${createHash("sha256").update(png).digest("hex")}.png`);
  await fs.writeFile(file, png, { mode: 0o600 });
  const gone = join(folder, `${createHash("sha256").update("cleared").digest("hex")}.png`);
  for (const s of CHAT_IMG_STATES) {
    s.prompt = s.prompt.replace("{{ATTACH}}", `file://${file}`);
    for (const step of s.steps) if (step.item?.text) step.item.text = step.item.text.replace("{{GONE}}", `file://${gone}`);
  }
  return folder;
}
/**
 * An agent tool, planned then confirmed. The worker reads a moved clock up to a beat late under load, so a plan made on
 * the old time can already read as expired on the new one: plan again (a fresh dry run), at most three times.
 */
async function actPlanned(call, agentId, tool, args) {
  for (let attempt = 1; ; attempt++) {
    const plan = await call("follow.agent-act", { agentId, tool, args });
    if (!plan.planId) return plan;
    try { return await call("follow.agent-act", { agentId, tool, args: { ...args, confirm: true, planId: plan.planId } }); }
    catch (error) { if (attempt >= 3 || !/plan expired/i.test(String(error?.message))) throw error; await new Promise(r => setTimeout(r, 500)); }
  }
}
/**
 * Moves the daemon's clock to `fakeMs` and waits until the worker has read it. From then on it crawls (1 ms per real
 * second, `rate`), so everything a phase creates or updates gets the same time to the second, however long it takes.
 */
async function setDaemonClock(fakeMs, rate = 0.001) {
  await fs.writeFile(clockFile, JSON.stringify({ fake: fakeMs, real: Date.now(), rate }));
  await new Promise(r => setTimeout(r, 300));
  // The daemon closes connections whose lease looks expired after the clock moves, so start a fresh one each time.
  if (daemonUrl) await connect();
}

let daemon; let client; let api; let browser; let daemonUrl = null;
/** Starts the isolated daemon again on the same home and port (the feeds check's daemon restart). */
let respawnDaemon = null;
/** The first worker crash in the harness daemon's log, or null (set once the daemon starts). */
let crashed = async () => null;
/** The fake GitHub's HTTPS server: closed in stopDaemon, or its listening socket keeps the run (and its harness slot) alive after "done". */
let github = null;
/** (Re)connects `client` and `api` to the isolated daemon. */
async function connect() {
  await api?.dispose?.()?.catch?.(() => {}); await client?.close().catch(() => {});
  client = new DaemonClient({ url: daemonUrl, clientId: "follow-shots", clientType: "cli", reconnect: { enabled: false }, suppressSendErrors: true });
  await client.connect();
  api = createPaseoApi(client);
}
const stopDaemon = async () => {
  await browser?.close().catch(() => {}); browser = null;
  await api?.dispose?.().catch?.(() => {}); await client?.close().catch(() => {}); client = null;
  await github?.close().catch(() => {}); github = null;
  if (daemon && daemon.exitCode === null) {
    daemon.kill("SIGTERM");
    for (let i = 0; i < 40 && daemon.exitCode === null; i++) await new Promise(r => setTimeout(r, 100));
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
  }
};
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { void stopDaemon().finally(() => Promise.all([fs.rm(root, { recursive: true, force: true }), attachDir ? fs.rm(attachDir, { recursive: true, force: true }) : null]).finally(() => process.exit(130))); });

const results = [];
try {
  await Promise.all([home, plugin, fixture, bin, out].map(p => fs.mkdir(p, { recursive: true })));
  const net = createServer(); await new Promise(r => net.listen(0, "127.0.0.1", r)); const port = net.address().port; await new Promise(r => net.close(r));
  const url = `ws://127.0.0.1:${port}/ws`;
  // A stranger's Paseo has its defaults: the agent MCP on, and Claude and Codex on, found on PATH or not. Each points at
  // this run's own path (the stand-in, or nothing), so the host's real CLI is never found.
  // Claude and Codex stay on (`real`) because their command is this run's own, never the host's.
  const onboardingProviders = variant ? Object.keys(PROVIDER_TOOLS) : [];
  await fs.writeFile(join(home, "config.json"), JSON.stringify(harnessConfig({ port, webUi: true, mcp: !!variant, real: onboardingProviders,
    providers: Object.fromEntries(onboardingProviders.map(id => [id, { command: { mode: "replace", argv: [join(variant.providers.includes(id) ? bin : join(root, "not-installed"), id)] } }])) })));
  const packed = JSON.parse((await exec("npm", ["pack", "--json", "--pack-destination", root], { timeout: 120000 })).stdout)[0];
  await exec("tar", ["-xzf", join(root, packed.filename), "--strip-components=1", "-C", plugin]);
  if (argv.includes("--menus-before")) {
    // Only the isolated packed copy changes: preserve main's original UI for before evidence while developing the fix.
    const archive = join(root, "menus-baseline.tar");
    await exec("git", ["archive", "--format=tar", `--output=${archive}`, arg("--menus-baseline-ref", "origin/main"), "client"]);
    await exec("tar", ["-xf", archive, "-C", plugin]);
  }
  if (asVersion) {
    const pkgPath = join(plugin, "package.json");
    await fs.writeFile(pkgPath, JSON.stringify({ ...JSON.parse(await fs.readFile(pkgPath, "utf8")), version: asVersion }, null, 2));
  }
  await fs.writeFile(join(fixture, "paseo-plugin.json"), JSON.stringify({ id: "followup-fixture", requirements: { paseo: ">=0.11.0" } }));
  await fs.writeFile(join(fixture, "index.server.ts"), await fs.readFile("scripts/fixture-provider.ts", "utf8"));
  await fs.writeFile(join(root, "clock.cjs"), CLOCK_PRELOAD);
  await fs.writeFile(join(home, "gh-fixture.json"), JSON.stringify({ ...pulls(), ...(only.includes("pr-scale") ? prScalePulls() : {}), ...(only.includes("pr-stats-settings") ? { _statsSearch: 1840 } : {}) }));
  if (only.includes("pr-stats-settings")) await seedPrStatsSettings(join(home, "plugin-data", "follow-up"));
  if (only.includes("pr-stats")) await seedPrStats(join(home, "plugin-data", "follow-up"));
  if (!variant || variant.gh) { await fs.writeFile(join(bin, "gh"), fakeGh(join(home, "gh-fixture.json"))); await fs.chmod(join(bin, "gh"), 0o700); }
  // Stand-ins Paseo finds on PATH (it only checks the binary resolves): never the host's real CLI, and they never run a model.
  for (const id of (variant?.providers ?? []).filter(p => p === "claude" || p === "codex")) { await fs.writeFile(join(bin, id), id === "codex" && variant.codexTrust ? codexHooksStandIn(variant.codexTrust) : `#!/bin/sh\ncase "$1" in --version|-v) echo "${id} 1.0.0 (stand-in)"; exit 0;; esac\nexec cat >/dev/null\n`); await fs.chmod(join(bin, id), 0o700); }
  // PR reads go over HTTPS (server/github-api.ts) to this fake, which answers with the same fixture gh.
  if (variant?.gh) {
    // A stranger's gh is signed in with an active account (gh auth token answers without --user) and knows who it is.
    await fs.rename(join(bin, "gh"), join(bin, "gh-fixture"));
    await fs.writeFile(join(bin, "gh"), `#!/bin/sh\nif [ "$1" = api ] && [ "$2" = user ]; then echo '{"login":"alice-example"}'; exit 0; fi\nexec ${JSON.stringify(join(bin, "gh-fixture"))} "$@"\n`); await fs.chmod(join(bin, "gh"), 0o700);
  }
  github = await fakeGithub({ dir: root, gh: join(bin, "gh"), ...(only.includes("pr-now") || only.includes("who-merges") || only.includes("view-r") || only.includes("needs-you-rows") ? { owners: ["example", "acme"] } : {}), ...(variant?.gh ? { handle: ({ path }) => path === "user" ? { status: 200, body: { login: "alice-example" } } : null } : {}) });
  if (variant?.gh) await fs.writeFile(join(root, "gh-auth"), `#!/bin/sh\n[ "$1" = auth ] && [ "$2" = token ] && echo fixture-token-example && exit 0\nexit 1\n`);
  // No mcpproxy for a stranger: harnessEnv's stub, which exits like a missing tool.
  const noMcpproxy = !!variant;
  await fs.writeFile(join(home, "linear-fixture.json"), JSON.stringify(linearIssues()));
  await fs.writeFile(join(home, "linear-list.json"), JSON.stringify(only.includes("new") || only.includes("compass-suggest") || only.includes("gallery") || only.includes("frames") ? newIssues() : []));
  if (!noMcpproxy) {
    await fs.writeFile(join(bin, "mcpproxy"), fakeMcpproxy(join(home, "linear-fixture.json"), join(home, "linear-list.json"))); await fs.chmod(join(bin, "mcpproxy"), 0o700);
    // A slip in the fake's template (an escape that lands as a real newline) fails every tool call as "couldn't run the
    // read", far from its cause: check the fake parses before any shot uses it.
    await exec(process.execPath, ["--check", join(bin, "mcpproxy")]);
  }
  if (argv.includes("--rename-review")) { await fs.writeFile(join(bin, "claude"), fakeClaude(join(home, "claude-mode"))); await fs.chmod(join(bin, "claude"), 0o700); }
  else if (only.includes("morning-brief")) { await fs.writeFile(join(bin, "claude"), fakeAskClaude()); await fs.chmod(join(bin, "claude"), 0o700); }
  else if (only.includes("compass") || only.includes("compass-suggest") || only.includes("compass-readers")) { await fs.writeFile(join(bin, "claude"), fakeCompassClaude()); await fs.chmod(join(bin, "claude"), 0o700); }
  // Real speed while the daemon starts and the plugin installs; seeding and shooting crawl (setDaemonClock).
  // It starts ten minutes before BASE, so the clock only ever moves forward.
  await fs.writeFile(clockFile, JSON.stringify({ fake: at(-10), real: Date.now(), rate: 1 }));
  // sending only: a fake cgroup at 10% of memory.high from the start (the governor finds its cgroup once), raised later.
  if (only.includes("sending") || only.includes("pr-stats-settings")) { process.env.FOLLOW_SHOTS_CGROUP = join(root, "cgroup.json"); await fs.writeFile(process.env.FOLLOW_SHOTS_CGROUP, JSON.stringify({ high: 1000, current: 100 })); }

  const env = harnessEnv(root, { home, strip: github.strip, set: { ...github.env, ...(process.env.FOLLOW_SHOTS_CGROUP ? { FOLLOW_SHOTS_CGROUP: process.env.FOLLOW_SHOTS_CGROUP } : {}), ...(argv.includes("--overseer-review") || PASTE_LIKE(only) || only.includes("overseer-pane") || only.includes("gallery") || only.includes("frames") ? { FOLLOW_UP_OVERSEER_PROVIDER: "followup-fixture/fixture" } : {}), ...(PASTE_LIKE(only) || only.includes("your-questions") ? { FOLLOW_UP_HARNESS_IMAGE_PROVIDERS: "followup-fixture" } : {}), ...(only.includes("whats-new") ? { FOLLOW_UP_UPDATES_DEMO: "1" } : {}), PASEO_DAEMON_URL: url, PASEO_SERVER_ID: "srv_followupshots", FIXTURE_MODEL_LABEL: "Agent", PASEO_RELAY_ENABLED: "false", PASEO_WEB_UI_ENABLED: "true", PATH: `${bin}:${process.env.PATH}`, ...(variant && !variant.gh ? { FOLLOW_UP_GH_BIN: join(root, "no-such-dir", "gh") } : {}), FOLLOW_SHOTS_CLOCK: clockFile, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${join(root, "clock.cjs")}`.trim(), TZ: "UTC" } });
  // No gh at all: harnessEnv stubs it with an exit-127 script, and a stranger's host has none.
  if (variant && !variant.gh) await fs.rm(join(root, ".harness-stubs", "gh"), { force: true });
  // A plugin install builds the plugin, which takes minutes on a busy machine; everything else answers in seconds.
  const cli = async (...args) => JSON.parse((await exec("paseo", ["--home", home, "--json", ...args], { env, timeout: args[1] === "install" ? 600000 : 120000, maxBuffer: 1 << 22 })).stdout);
  const daemonLog = openSync(join(root, "daemon.log"), "a");
  crashed = async () => daemonCrashes(await fs.readFile(join(root, "daemon.log"), "utf8").catch(() => ""))[0] ?? null;
  daemon = spawnDaemon(["daemon", "run", "--home", home], { env, stdio: ["ignore", daemonLog, daemonLog] });
  respawnDaemon = async () => {
    daemon = spawnDaemon(["daemon", "run", "--home", home], { env, stdio: ["ignore", daemonLog, daemonLog] });
    for (let i = 0; ; i++) {
      try { await cli("workspace", "ls"); break; }
      catch { if (daemon.exitCode !== null || i > 240) throw new Error(`the restarted daemon did not come up; see ${join(root, "daemon.log")}`); await new Promise(r => setTimeout(r, 250)); }
    }
    await connect();
  };
  for (let i = 0; ; i++) {
    try { await cli("workspace", "ls"); break; }
    catch { if (daemon.exitCode !== null) throw new Error(`isolated daemon exited; see ${join(root, "daemon.log")}`); if (i > 120) throw new Error("isolated daemon did not start"); await new Promise(r => setTimeout(r, 250)); }
  }
  if (!variant || variant.providers.includes("fixture")) await cli("plugin", "install", fixture);
  await cli("plugin", "install", plugin);
  // progress: Progress 1.17.1 beside Follow-up (packed with --ignore-scripts; its scripts never run).
  // progress: Progress beside Follow-up, from an unpacked package directory you give (its scripts never run).
  if (only.includes("progress")) { const pkg = arg("--progress-pkg", null); if (!pkg) fail("--only progress needs --progress-pkg <unpacked Progress package directory>"); await cli("plugin", "install", pkg); }
  daemonUrl = url; await connect();
  // A plugin reload (What's new) can drop the connection too: Follow-up RPCs reconnect once.
  const call = async (method, input) => {
    try { return await client.invokePluginRpc("follow-up", method, input); }
    catch (error) {
      if (!/clos|connect|socket|lease|transport/i.test(String(error?.message))) throw error;
      await connect();
      return client.invokePluginRpc("follow-up", method, input);
    }
  };
  ORIGIN = `http://127.0.0.1:${port}`; SERVER_ID = (await fs.readFile(join(home, "server-id"), "utf8")).trim();
  log(`isolated daemon on 127.0.0.1:${port} (${paseoVersion}), root ${root}`);

  const { chromium } = createRequire(join(process.env.PLAYWRIGHT_CORE, "package.json"))("playwright-core");
  // Headless Chromium hides scrollbars by default; the notes review shows them, as the notes' bar is part of the review.
  browser = await launchBrowser(chromium, { executablePath: process.env.CHROMIUM, headless: true, ...(argv.includes("--notes-review") ? { ignoreDefaultArgs: ["--hide-scrollbars"] } : {}) });
  // A font without a bold face drew every semibold regular on the phone (invariant 120): refuse to render on one.
  const fontProblem = await fontWeightProblem(browser);
  if (fontProblem) throw new Error(fontProblem);
  const shoot = makeShooter({ browser, port, out, scheme, optimiser, results, crashed });

  // setup: setup's popup on this fresh install (its welcome page), before anything is seeded.
  if (only.includes("setup")) await shoot("setup", { width: 1440, height: 900 }, "dark", async page => {
    await openHome(page, { keepDialogs: true });
    // Under reduced motion (the context's) StepFade shows the page at once, so there is no fade to wait out.
    await page.getByText("Welcome to Follow-up").first().waitFor();
  });
  // setup-popup: setup's popup on this fresh install: the welcome page, the one step (top and end), the done page and
  // Close, desktop and 390x844, light and dark.
  if (only.includes("setup-popup")) {
    // Closed before done: once setup is finished, Set up again closed half way goes back to finished (invariant 244).
    const frames = [["welcome", null], ["setup", "setup"], ["setup-end", "setup"], ["closed", "setup"], ["done", "setup"]];
    for (const [frame, step] of frames) for (const [device, vp] of [["desktop", DESKTOP], ["phone", PHONE]]) for (const theme of ["light", "dark"]) {
      await shoot(`setup-popup-${frame}-${device}-${theme}`, vp, theme, async page => {
        await call("follow.set-onboarding", { action: "restart" });
        if (step) await call("follow.set-onboarding", { action: "step", step });
        await openHome(page, { keepDialogs: true });
        if (vp.width < 768) await page.setViewportSize(vp);
        if (frame === "welcome") await page.getByText("Welcome to Follow-up").first().waitFor();
        else await page.getByRole("progressbar").first().waitFor();
        if (step === "setup") await page.getByText("Checking…").first().waitFor({ state: "hidden", timeout: 30000 }).catch(() => {});
        // The step ends on where everything else is: scroll its last line into view.
        if (frame === "setup-end") { await page.getByText("Settings → Chats & display").filter({ visible: true }).last().waitFor(); await scrollStepToEnd(page); }
        // Close: the popup goes away and Home keeps its one Finish setup line.
        if (frame === "closed") { await page.getByLabel("Set up Follow-up").filter({ visible: true }).first().getByRole("button", { name: "Close", exact: true }).click(); await page.getByRole("button", { name: "Finish setup" }).filter({ visible: true }).first().waitFor(); }
        if (frame === "done") { await page.getByRole("button", { name: "Finish" }).filter({ visible: true }).click(); await page.getByText("You're set up").first().waitFor(); }
        await page.waitForTimeout(700);
      });
    }
    await call("follow.set-onboarding", { action: "restart" });
  }
  // setup-twice (setup-never-shows-twice, invariant 244): setup put away on the desktop, then Home loading on another
  // device (each shot is a fresh browser context, so a new device) must show Finish setup, never the popup; and a
  // finished setup must never pop on load, on either device.
  if (only.includes("setup-twice")) {
    for (const theme of ["light", "dark"]) await shoot(`setup-twice-closed-on-desktop-${theme}`, DESKTOP, theme, async page => {
      // Each shot reopens it: the last Close already put the host back to finished.
      await call("follow.set-onboarding", { action: "restart" });
      await openHome(page, { keepDialogs: true });
      // A finished setup reopened by Set up again (the setup-popup frames finished it), then closed on this device.
      await page.getByText("Welcome to Follow-up").first().waitFor();
      await page.getByRole("button", { name: "Close" }).filter({ visible: true }).first().click();
      await page.getByText("Welcome to Follow-up").first().waitFor({ state: "hidden" });
      await page.waitForTimeout(1500);
    });
    for (const [state, action] of [["closed", null], ["finished", "finish"]]) {
      if (action) await call("follow.set-onboarding", { action });
      for (const [device, vp] of [["phone", PHONE], ["desktop", DESKTOP]]) for (const theme of ["light", "dark"]) {
        await shoot(`setup-twice-${state}-next-load-${device}-${theme}`, vp, theme, async page => {
          await openHome(page, { keepDialogs: true });
          if (vp.width < 768) await page.setViewportSize(vp);
          // Long enough for the host's answer and the device document to arrive, and for a popup to open.
          await page.waitForTimeout(3000);
        });
      }
    }
    await call("follow.set-onboarding", { action: "restart" });
  }
  // The gallery's setup: the same welcome page, desktop light and phone dark.
  if (only.includes("gallery")) for (const [surface, vp, theme] of [["desktop-light", DESKTOP, "light"], ["phone-dark", PHONE, "dark"]]) await shoot(`gallery-setup-${surface}`, vp, theme, async page => {
    await openHome(page, { keepDialogs: true });
    if (vp.width < 768) await page.setViewportSize(vp);
    await page.getByText("Welcome to Follow-up").first().waitFor();
  });
  if (variant) await shootOnboarding({ shoot, call });
  else {
    await call("follow.set-onboarding", { action: "finish" });
    const seeded = await seed({ call, home });
    log(`seeded ${seeded.workspaces.length} synthetic workspaces`);
    if (keep) { console.log(JSON.stringify({ root, home, port, ...seeded })); log("--keep: daemon left running; Ctrl-C to stop it"); await new Promise(() => {}); }
    await setDaemonClock(BASE + VIEW);
    await shootAll({ shoot, seeded, call, plugin, home, cli });
  }
  if (failures.length) throw new Error(`${failures.length} shot(s) failed: ${failures.join(", ")}`);
  log(`done: ${results.length} image(s) in ${out}`);
} catch (error) {
  console.error(error?.stack ?? error);
  // Seeding against a crashed worker fails as a lost connection; name the crash.
  const crash = /the harness daemon crashed/.test(String(error?.message)) ? null : await crashed().catch(() => null);
  if (crash) console.error(`[shots] the harness daemon crashed: ${crash} (${join(root, "daemon.log")})`);
  process.exitCode = 1;
} finally {
  await stopDaemon();
  if (attachDir) await fs.rm(attachDir, { recursive: true, force: true });
  if (process.exitCode) log(`kept ${root} for the daemon log`); else await fs.rm(root, { recursive: true, force: true });
}
// Something (a held fixture turn's socket, the fake GitHub server) can keep the loop alive after the daemon is gone.
process.exit(process.exitCode ?? 0);

/** Menus at both sidebar edges, with host footer chrome present; --menus-before captures the regression. */
async function menuBoundsShots({ shoot }) {
  const results = [];
  for (const theme of ["light", "dark"]) for (const edge of ["bottom", "top"]) {
    await shoot(`menus-${argv.includes("--menus-before") ? "before" : "after"}-${edge}-${theme}`, { width: 1280, height: 720 }, theme, async page => {
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      const view = page.getByTestId("plugin-sidebar-view");
      const row = view.getByRole("button", { name: /^Billing retries/ }).first();
      await row.waitFor();
      await view.getByPlaceholder("Filter workspaces").fill("billing");
      await row.waitFor();
      // A synthetic footer sibling reserves the same space as a plugin footer, without installing another plugin.
      await view.evaluate(el => {
        const footer = document.createElement("div"); footer.dataset.menuTestFooter = "1";
        footer.textContent = "CPU 24%     RAM 48%     Disk 32%";
        footer.style.cssText = "height:64px;flex-shrink:0;position:relative;z-index:1;display:flex;align-items:center;justify-content:center;background:var(--unused, #777);color:white;font:12px system-ui";
        el.parentElement.appendChild(footer);
      });
      if (edge === "bottom") {
        await row.click({ button: "right", position: { x: 40, y: 12 } });
        const first = page.getByRole("menu", { name: "Actions for Billing retries" });
        await first.waitFor();
        const height = (await first.boundingBox()).height;
        await page.keyboard.press("Escape");
        await first.waitFor({ state: "hidden" });
        await page.clock.setFixedTime(BASE + VIEW + 1000); // A fresh gesture under this harness's frozen clock.
        await row.evaluate((el, height) => {
          const view = el.closest('[data-testid="plugin-sidebar-view"]').getBoundingClientRect();
          const r = el.getBoundingClientRect();
          // A real row click that fits in the window but whose old menu ran over the footer.
          const target = Math.min(view.bottom - 64, innerHeight - height - 24);
          el.style.marginTop = `${Math.max(0, target - r.y)}px`;
        }, height);
      }
      await row.scrollIntoViewIfNeeded();
      await row.click({ button: "right", position: { x: 40, y: 12 } });
      const menu = page.getByRole("menu", { name: "Actions for Billing retries" });
      await menu.waitFor();
      await page.waitForTimeout(200);
      const result = await menu.evaluate(el => {
        const r = el.getBoundingClientRect();
        const items = [...el.querySelectorAll('[role="menuitem"]')];
        return { rect: { x:r.x, y:r.y, right:r.right, bottom:r.bottom }, items: items.map(item => {
          const r = item.getBoundingClientRect(); const x = r.x + r.width/2, y = r.y + r.height/2;
          return { label:item.textContent, reachable: x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && item.contains(document.elementFromPoint(x,y)) };
        }) };
      });
      results.push({ theme, edge, ...result });
      page.keepFocus = true;
    });
  }
  if (!argv.includes("--menus-before")) {
    const bounded = async (page, popup, name) => {
      await popup.waitFor();
      await page.waitForFunction(el => {
        const r = el.getBoundingClientRect();
        return getComputedStyle(el).opacity === "1" && r.x >= 0 && r.y >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1;
      }, await popup.elementHandle(), { timeout: 5000 });
      const r = await popup.boundingBox(); const vp = page.viewportSize();
      if (r.x < 0 || r.y < 0 || r.x + r.width > vp.width + 1 || r.y + r.height > vp.height + 1) throw new Error(`${name} overflows: ${JSON.stringify(r)}`);
      results.push({ name, rect: r });
    };
    await shoot("menus-resize-dark", { width: 1280, height: 720 }, "dark", async page => {
      await openHome(page);
      const row = await homeRow(page, "Billing retries");
      await row.click({ button: "right", position: { x: 40, y: 12 } });
      const menu = page.getByRole("menu", { name: "Actions for Billing retries" });
      await bounded(page, menu, "Home row");
      await menu.getByRole("menuitem", { name: "Later", exact: true }).click();
      await bounded(page, menu, "expanded Later");
      await page.setViewportSize({ width: 900, height: 300 });
      await page.waitForTimeout(200);
      await bounded(page, menu, "resized expanded menu");
      const archive = menu.getByRole("menuitem", { name: "Archive workspace…" });
      await archive.scrollIntoViewIfNeeded();
      await archive.click();
      const confirm = page.getByRole("alertdialog", { name: "Archive workspace" });
      await bounded(page, confirm, "archive confirm");
      await page.keyboard.press("Escape");
      await menu.waitFor(); // Escape backs out of confirmation, rather than dismissing the entire menu.
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      await page.clock.setFixedTime(BASE + VIEW + 1000);
      await row.click({ button: "right", position: { x: 40, y: 12 } });
      await bounded(page, menu, "resized menu capture");
    });
    await shoot("menus-sort-light", { width: 1280, height: 720 }, "light", async page => {
      await openHome(page);
      await page.getByRole("button", { name: /^Sort:/ }).first().click();
      const sort = page.getByRole("menu", { name: "Sort workspaces" });
      await bounded(page, sort, "Home sort");
      await page.keyboard.press("Escape");
      await sort.waitFor({ state: "hidden" });
      const spec = WORKSPACES.find(w => w.key === "billing");
      await openChat(page, "Billing retries", spec.prompt);
      await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
      await page.getByRole("button", { name: "More actions for this workspace" }).first().click();
      await bounded(page, page.getByRole("menu", { name: "Actions for Billing retries" }), "panel More");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "More actions for this workspace" }).filter({ visible: true }).first().click();
      await bounded(page, page.getByRole("menu", { name: "Actions for Billing retries" }), "main tab More");
      await page.keyboard.press("Escape");
      await openHome(page);
      await page.getByRole("button", { name: /^Sort:/ }).first().click();
      await bounded(page, page.getByRole("menu", { name: "Sort workspaces" }), "Home sort capture");
    });
    await shoot("menus-catch-up-dark", DESKTOP, "dark", async page => {
      await openHome(page);
      await page.getByRole("button", { name: /^Catch up on \d+ asks? that need you/ }).filter({ visible: true }).first().click();
      await page.getByRole("heading", { name: /^Catch up/ }).filter({ visible: true }).first().waitFor();
      await page.getByRole("button", { name: "More context", exact: true }).filter({ visible: true }).first().click();
      await bounded(page, page.getByRole("dialog", { name: "More context", exact: true }), "Catch up More context");
      await page.keyboard.press("2");
      await page.waitForFunction(el => el.value === "Why does this matter, and what happens if it waits?",
        await page.getByLabel("What do you want to know?").elementHandle(), { timeout: 5000 });
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Later (L)", exact: true }).click();
      await bounded(page, page.getByRole("dialog", { name: "Later", exact: true }), "Catch up Later");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Show the keys (S)", exact: true }).click();
      await bounded(page, page.getByRole("dialog", { name: "Catch up keys", exact: true }), "Catch up keys");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "More context", exact: true }).filter({ visible: true }).first().click();
      await bounded(page, page.getByRole("dialog", { name: "More context", exact: true }), "Catch up More context capture");
    });
    await shoot("menus-review-light", DESKTOP, "light", async page => {
      await openSettingsAt(page, "following", DESKTOP);
      const header = page.getByRole("button", { name: /^example\/app, / }).filter({ visible: true }).first();
      await header.waitFor();
      if (await header.getAttribute("aria-expanded") !== "true") await header.click();
      await page.getByRole("button", { name: /^Review for example\/app/ }).filter({ visible: true }).first().click();
      await bounded(page, page.getByRole("menu", { name: "Review for example/app" }), "settings review");
    });
  }
  await fs.writeFile(join(out, "menu-bounds.json"), JSON.stringify(results, null, 2));
  if (!argv.includes("--menus-before") && results.some(r => r.items?.some(i => !i.reachable))) throw new Error("a menu item is hidden by host chrome or outside the viewport; see menu-bounds.json");
}

/**
 * needs-you-chips (invariant 200): the chip line and Read's full question card on desktop Home (1440), the sidebar view
 * (Paseo 0.16+, skipped on 0.15) and a phone (390x844), light and dark: at rest, the card open (Home's peek after Read,
 * the sheet on a phone and in the sidebar view, then scrolled to its options), and a pick held with its Undo (the
 * frame is taken mid-window; the shot itself is the row after Undo: chips back, nothing sent). Every pick is undone,
 * so the seeded questions stay open throughout.
 * With --gifs: one frame sequence per surface (row -> Read -> pick -> Undo) as gif-<name>/NNNN.png plus frames.json
 * ({file, ms}[]); any GIF encoder turns it into a GIF. Writes needs-you-chips.json (overflow checks).
 */
async function needsYouChipShots({ shoot: shootAny, call, seeded }) {
  // Paseo 0.19 asks "Allow plugin in this app?" in a fresh browser; the developer has allowed Follow-up already.
  // (An init runs in the page, so it can't call another: the GIF's cursor init sets the same key itself.)
  const TRUST = () => { try { localStorage.setItem("@paseo:plugin-execution-approval-bypass", "true"); } catch { /* none */ } };
  const shoot = Object.assign((name, vp, theme, drive, opts = {}) => shootAny(name, vp, theme, drive, { init: TRUST, ...opts }), { now: shootAny.now });
  const checks = [];
  const LONG_READ = /^Read Q1 in full: Where should exports/;
  const LONG_PICK = /^Answer Q1 with C, Stream exports/;
  const SHORT_READ = /^Read Q1 in full: Date in the export/;
  const UNDO = /^Undo: don't send/;
  const visible = l => l.filter({ visible: true }).first();
  const SURFACES = {
    home: { viewport: DESKTOP, open: async page => { await openHome(page); await page.setViewportSize(DESKTOP); await visible(page.getByRole("button", { name: LONG_READ })).waitFor({ timeout: 60_000 }); await page.waitForTimeout(700); return page; },
},
    phone: { viewport: PHONE, open: async page => { await openHome(page); await page.setViewportSize(PHONE); await visible(page.getByRole("button", { name: LONG_READ })).waitFor({ timeout: 60_000 }); await page.waitForTimeout(700); return page; },
},
    sidebar: { viewport: SIDEBAR, open: async page => {
      await page.goto(`${ORIGIN}/settings/sidebar`);
      await page.getByText("Default view", { exact: true }).first().click();
      await page.getByText("Follow-up: Needs you", { exact: true }).last().click();
      await openHome(page);
      await page.setViewportSize(SIDEBAR);
      const view = page.getByTestId("plugin-sidebar-view");
      await visible(view.getByRole("button", { name: LONG_READ })).waitFor({ timeout: 60_000 });
      // The chip line fits itself once measured: let it settle before a click lands on it.
      await page.waitForTimeout(700);
      return view;
    } },
  };
  const surfaces = Object.entries(SURFACES).filter(([name]) => name !== "sidebar" || paseo016);
  if (!paseo016) log("needs-you-chips: the sidebar view needs Paseo 0.16+ (HARNESS_PASEO=0.16); skipped");
  // Every option's letter disc stays round, even when its label is cut ("C · Stream exports to o…").
  const discs = async (page, name) => { const d = await page.locator('[aria-label^="Answer Q1 with"]').filter({ visible: true }).evaluateAll(es => es.map(e => { const r = e.firstElementChild?.getBoundingClientRect(); return r ? { w: Math.round(r.width), h: Math.round(r.height) } : null; }).filter(Boolean)); checks.push({ name: `discs-${name}`, d, ok: d.length > 0 && d.every(x => Math.abs(x.w - x.h) <= 1) }); };
  const overflow = async (page, name, width) => { const w = await page.evaluate(() => document.documentElement.scrollWidth); checks.push({ name, scrollWidth: w, width, ok: w <= width }); if (w > width) log(`needs-you-chips: ${name} scrolls sideways: ${w} > ${width}`); };
  /** Scrolls the open card's scroll box (the peek's or the sheet's) to its end, so the options and Send show. */
  const toEnd = async (card, frac = 1) => card.evaluate((el, f) => {
    const boxes = [];
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) if (e.scrollHeight > e.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)) { boxes.push(e); break; }
    for (const b of boxes) b.scrollTop = (b.scrollHeight - b.clientHeight) * f;
    return boxes.length;
  }, frac);
  // The card's own first words (the phone sheet has no dialog role): what Read waits on and where the scroll box is found from.
  const LONG_TEXT = /^Tenants on the Scale plan/, SHORT_TEXT = /^Should export files be named/;
  const cardText = (page, text) => visible(page.getByText(text));
  const read = async (page, scope, surface, name = LONG_READ) => {
    await visible(scope.getByRole("button", { name })).click();
    const card = cardText(page, name === LONG_READ ? LONG_TEXT : SHORT_TEXT);
    await card.waitFor({ timeout: 15_000 });
    await page.waitForTimeout(500);
    return card;
  };
  const closeCard = async (page, surface) => {
    if (surface === "home") { await page.keyboard.press("Escape"); return; }
    const close = page.getByRole("button", { name: /^Close/ }).filter({ visible: true });
    if (await close.count()) await close.last().click(); else await page.keyboard.press("Escape");
    await cardText(page, LONG_TEXT).waitFor({ state: "hidden", timeout: 5000 }).catch(() => undefined);
  };
  // --held-only: just the held and undone states (a change to what a held row shows).
  const heldOnly = argv.includes("--held-only");
  for (const [surface, { viewport, open }] of surfaces) for (const theme of ["light", "dark"]) {
    const tag = `${surface}-${theme}`;
    if (!heldOnly) await shoot(`nyc-${surface}-rest-${theme}`, viewport, theme, async page => { const scope = await open(page); await page.mouse.move(2, 2); await page.waitForTimeout(500); if (surface === "phone") await overflow(page, `rest-${tag}`, PHONE.width);
      // Read's target and its neighbours' boxes (hitSlop is not in the DOM box: client/row-chips.tsx adds 6 + 6 on touch).
      const boxes = await scope.locator('[aria-label^="Read Q1 in full"], [aria-label^="Answer Q1 with"]').evaluateAll(es => es.filter(e => e.getBoundingClientRect().width > 0).map(e => { const r = e.getBoundingClientRect(); return { label: e.getAttribute("aria-label").slice(0, 48), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; }));
      // A phone chip's target: its box plus the 6 + 6 hitSlop must reach 44 pt.
      await discs(page, tag);
      checks.push({ name: `boxes-${tag}`, boxes, ...(surface === "phone" ? { ok: boxes.length > 0 && boxes.every(b => b.h + 12 >= 44) } : {}) }); });
    if (!heldOnly) await shoot(`nyc-${surface}-read-${theme}`, viewport, theme, async page => { const scope = await open(page); await read(page, scope, surface); if (surface === "phone") await overflow(page, `read-${tag}`, PHONE.width); page.keepPointer = true; });
    if (!heldOnly) await shoot(`nyc-${surface}-read-end-${theme}`, viewport, theme, async page => { const scope = await open(page); const card = await read(page, scope, surface); await toEnd(card); await page.waitForTimeout(300); page.keepPointer = true; });
    // Held: the frame is taken the moment the row says "Sending C · … [Undo]"; the shot is the row after Undo.
    await shoot(`nyc-${surface}-undone-${theme}`, viewport, theme, async page => {
      const scope = await open(page);
      await visible(scope.getByRole("button", { name: LONG_PICK })).click();
      await visible(page.getByRole("button", { name: UNDO })).waitFor({ timeout: 4000 });
      await page.mouse.move(2, 2);
      await shoot.now(`nyc-${surface}-held-${theme}`, page, theme);
      // The held row's Undo is the only one, on every surface: no toast over the list.
      checks.push({ name: `held-no-toast-${tag}`, ok: !(await page.getByText(/^Answering Q1 with/).filter({ visible: true }).count()) });
      if (surface === "phone") {
        await overflow(page, `held-${tag}`, PHONE.width);
        const undo = await visible(scope.getByRole("button", { name: UNDO })).boundingBox();
        checks.push({ name: `undo-target-${tag}`, h: undo && Math.round(undo.height), ok: !!undo && undo.height + 12 >= 44 });
      }
      await visible(page.getByRole("button", { name: UNDO })).click();
      await visible(scope.getByRole("button", { name: LONG_PICK })).waitFor({ timeout: 4000 });
    });
  }
  // A 1280 window: no room beside the row, so the peek goes below or above it and must never cover the row or its chips.
  const LAPTOP = { width: 1280, height: 800 };
  if (!heldOnly) for (const theme of ["light", "dark"]) await shoot(`nyc-home1280-read-${theme}`, LAPTOP, theme, async page => {
    await openHome(page); await page.setViewportSize(LAPTOP);
    const readBtn = visible(page.getByRole("button", { name: LONG_READ })); await readBtn.waitFor({ timeout: 60_000 }); await page.waitForTimeout(700);
    await read(page, page, "home");
    const peek = await page.locator("[data-follow-peek]").first().boundingBox();
    const row = await page.locator("[id^='follow-up-row-']").filter({ has: page.getByRole("button", { name: LONG_READ }) }).first().boundingBox();
    const overlaps = !!peek && !!row && peek.y < row.y + row.height && row.y < peek.y + peek.height && peek.x < row.x + row.width && row.x < peek.x + peek.width;
    checks.push({ name: `peek-clear-of-row-1280-${theme}`, peek, row, ok: !overlaps });
    if (overlaps) log(`needs-you-chips: the 1280 peek covers its row (${theme})`);
    page.keepPointer = true;
  });
  // Read under the pointer at 1440: a link, never a filled pill (the rest peek may open beside it).
  if (!heldOnly) for (const theme of ["light", "dark"]) await shoot(`nyc-home-read-hover-${theme}`, DESKTOP, theme, async page => {
    await SURFACES.home.open(page);
    await visible(page.getByRole("button", { name: SHORT_READ })).hover(); await page.waitForTimeout(200);
    await shoot.now(`nyc-home-read-hover-${theme}`, page, theme);
    page.keepPointer = true;
  });
  // The short question's card too (two options: a short card, no scroll).
  if (!heldOnly) for (const [surface, { viewport, open }] of surfaces) await shoot(`nyc-${surface}-read-short-light`, viewport, "light", async page => { const scope = await open(page); await read(page, scope, surface, SHORT_READ); page.keepPointer = true; });
  // The new workspace view (Display enable_new_workspace_view, Paseo 0.16+): the same chip line on the index's Needs-you
  // question rows, in the tab at 1440, the side panel and the phone; at rest and with a pick held (no toast over the
  // list: the row's Undo is the only one). Read opens the row in the reader.
  if (paseo016) {
    const long = seeded.workspaces.find(w => w.key === "nyc-long");
    await actPlanned(call, long.agentId, "set_display", { values: { enable_new_workspace_view: true } });
    const TAB = { width: 1440, height: 900 };
    const view = (page, place) => page.locator(`[data-testid="follow-up-view-${place}"]`).filter({ visible: true }).first();
    const index = page => page.locator('[data-testid="follow-up-index"]').filter({ visible: true }).first();
    const rest = async page => { await page.mouse.move(Math.round(page.viewportSize().width / 2), 8); await page.waitForTimeout(500); };
    const openWs = async page => { await page.getByText("Large CSV exports", { exact: true }).first().click({ timeout: 30000 }); await page.waitForTimeout(1500); };
    const ready = async page => { await visible(index(page).getByRole("button", { name: LONG_PICK })).waitFor({ timeout: 60_000 }); await page.waitForTimeout(700); return index(page); };
    const OPEN = {
      tab: [TAB, async page => { await page.setViewportSize(TAB); await openWs(page); await page.getByRole("button", { name: "Follow-up", exact: true }).last().click(); await view(page, "tab").waitFor({ timeout: 60_000 }); return ready(page); }],
      panel: [TAB, async page => {
        await page.setViewportSize(TAB); await openWs(page);
        await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
        await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
        await view(page, "panel").waitFor({ timeout: 60_000 }); return ready(page);
      }],
      phone: [PHONE, async page => {
        await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, "Large CSV exports")).click();
        await view(page, "home").waitFor({ timeout: 60_000 }); return ready(page);
      }],
    };
    for (const [place, [vp, open]] of Object.entries(OPEN)) for (const theme of ["light", "dark"]) {
      if (!heldOnly) await shoot(`nyc-view-${place}-rest-${theme}`, vp, theme, async page => { await open(page); await rest(page); if (place === "phone") await overflow(page, `view-rest-${place}-${theme}`, PHONE.width); await discs(page, `view-${place}-${theme}`); });
      await shoot(`nyc-view-${place}-undone-${theme}`, vp, theme, async page => {
        const scope = await open(page);
        await visible(scope.getByRole("button", { name: LONG_PICK })).click();
        await visible(scope.getByRole("button", { name: UNDO })).waitFor({ timeout: 4000 });
        await rest(page);
        await shoot.now(`nyc-view-${place}-held-${theme}`, page, theme);
        checks.push({ name: `view-held-no-toast-${place}-${theme}`, ok: !(await page.getByText(/^Answering Q1 with/).filter({ visible: true }).count()) });
        await visible(scope.getByRole("button", { name: UNDO })).click();
        await visible(scope.getByRole("button", { name: LONG_PICK })).waitFor({ timeout: 4000 });
      });
    }
    // Read on the phone's index opens the row in the reader (the whole question there).
    if (!heldOnly) for (const theme of ["light", "dark"]) await shoot(`nyc-view-phone-read-${theme}`, PHONE, theme, async page => {
      const scope = await OPEN.phone[1](page);
      await visible(scope.getByRole("button", { name: LONG_READ })).click();
      await cardText(page, LONG_TEXT).waitFor({ timeout: 15_000 }); await page.waitForTimeout(500);
    });
    await actPlanned(call, long.agentId, "set_display", { values: { enable_new_workspace_view: false } });
  }
  await fs.writeFile(join(out, "needs-you-chips.json"), JSON.stringify(checks, null, 2));
  if (!argv.includes("--gifs")) return;

  // ---- GIF frames: row -> Read (the whole question) -> pick -> Undo, with a drawn cursor (Playwright's video has none).
  const cursor = () => {
    try { localStorage.setItem("@paseo:plugin-execution-approval-bypass", "true"); } catch { /* none */ }
    const install = () => {
      const a = document.createElement("div");
      a.style.cssText = "position:fixed;top:0;left:0;width:22px;height:26px;pointer-events:none;z-index:2147483647;opacity:0";
      a.innerHTML = '<svg width="22" height="26" viewBox="0 0 22 26" xmlns="http://www.w3.org/2000/svg" style="filter:drop-shadow(0 1px 3px rgba(0,0,0,.55))"><path d="M3 2.2 L3 20.4 L7.7 15.9 L10.7 22.9 L13.6 21.7 L10.6 14.8 L17.2 14.4 Z" fill="#ffffff" stroke="#111111" stroke-width="1.3" stroke-linejoin="round"/></svg>';
      const ring = document.createElement("div");
      ring.style.cssText = "position:fixed;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;pointer-events:none;z-index:2147483646;box-shadow:0 0 0 2px rgba(52,211,153,.9);background:rgba(52,211,153,.35);opacity:0";
      document.documentElement.append(ring, a);
      let x = -100, y = -100;
      addEventListener("mousemove", e => { x = e.clientX; y = e.clientY; a.style.opacity = "1"; a.style.transform = `translate(${x}px,${y}px)`; }, true);
      addEventListener("mousedown", () => { a.style.transform = `translate(${x}px,${y}px) scale(.85)`; ring.style.left = `${x}px`; ring.style.top = `${y}px`; ring.style.opacity = "1"; }, true);
      addEventListener("mouseup", () => { a.style.transform = `translate(${x}px,${y}px)`; setTimeout(() => { ring.style.opacity = "0"; }, 250); }, true);
    };
    if (document.documentElement) install(); else addEventListener("DOMContentLoaded", install, { once: true });
  };
  const GIF_VIEW = { home: { width: 1280, height: 800 }, phone: PHONE, sidebar: { width: 960, height: 860 } };
  for (const [surface, { open }] of surfaces) {
    const name = `nyc-${surface}`;
    const dir = join(out, `gif-${name}`);
    await fs.rm(dir, { recursive: true, force: true }); await fs.mkdir(dir, { recursive: true });
    const viewport = GIF_VIEW[surface];
    await shoot(`${name}-gif-end-dark`, viewport, "dark", async page => {
      const frames = []; let pos = { x: viewport.width / 2, y: viewport.height - 40 };
      const snap = async ms => { const file = `${String(frames.length).padStart(4, "0")}.png`; await page.screenshot({ path: join(dir, file), caret: "hide" }); frames.push({ file, ms }); };
      const glide = async (locator, steps = 10) => {
        await locator.scrollIntoViewIfNeeded();
        const b = await locator.boundingBox(); const to = { x: b.x + Math.min(b.width / 2, 40), y: b.y + b.height / 2 };
        for (let i = 1; i <= steps; i++) { await page.mouse.move(pos.x + (to.x - pos.x) * i / steps, pos.y + (to.y - pos.y) * i / steps); await snap(40); }
        pos = to; await snap(650);
      };
      const tap = async (hold = 900) => { await page.mouse.down(); await snap(120); await page.mouse.up(); await page.waitForTimeout(300); await snap(hold); };
      const scope = await open(page);
      if (surface !== "phone") await page.setViewportSize(viewport);
      await page.mouse.move(pos.x, pos.y); await snap(1200);
      // Read: the whole question, then down to its options.
      await glide(visible(scope.getByRole("button", { name: LONG_READ })));
      await tap(200);
      const card = cardText(page, LONG_TEXT);
      await card.waitFor({ timeout: 15_000 }); await page.waitForTimeout(400); await snap(2200);
      for (const f of [0.35, 0.7, 1]) { await toEnd(card, f); await page.waitForTimeout(150); await snap(f === 1 ? 2200 : 1200); }
      // Back to the row, then the recommended pick from the chips.
      await closeCard(page, surface); await page.waitForTimeout(300); await snap(600);
      await glide(visible(scope.getByRole("button", { name: LONG_PICK })));
      await tap(200);
      await visible(page.getByRole("button", { name: UNDO })).waitFor({ timeout: 4000 }); await snap(1600);
      await glide(visible(page.getByRole("button", { name: UNDO })), 8);
      await tap(200);
      await visible(scope.getByRole("button", { name: LONG_PICK })).waitFor({ timeout: 4000 }); await page.waitForTimeout(200); await snap(2200);
      await fs.writeFile(join(dir, "frames.json"), JSON.stringify(frames));
      page.keepPointer = true;
    }, { init: cursor, scale: 1 });
  }
}

/**
 * The new workspace view (`--only view-r`, Display enable_new_workspace_view, invariants 220-223) on view-v3's packed
 * workspace, light and dark: the tab at 1440x900, the side panel at 1440 and the phone at 390x844, each the whole Paseo
 * window. The setting goes on through set_display, as an agent's would. Shots: the default index and reader, every
 * section but Needs you folded, the agents tree (folded, open, a subagent read), a stack and All pull requests, cards
 * full width, the goal's overview, the keys (Enter moves into the reader, b picks B), a failing optional check before
 * and after Add to repairs, and the setting off (today's view and Settings → Display). Fails on sideways scroll.
 */
async function viewRShots({ shoot: shootAny, call, seeded }) {
  // Paseo 0.19 asks "Allow plugin in this app?" in a fresh browser; the developer has allowed Follow-up already.
  const shoot = (name, vp, theme, drive) => shootAny(name, vp, theme, drive, { init: () => { try { localStorage.setItem("@paseo:plugin-execution-approval-bypass", "true"); } catch { /* none */ } } });
  const spec = R_STATES[0];
  const ws = seeded.workspaces.find(w => w.key === spec.key);
  await writeCardFixtures(join(tmpdir(), "follow-up-shots-fixture", "app"));
  await call("follow.workspace-spec", { workspaceId: ws.workspaceId, action: "set", url: "https://docs.acme.dev/payments/checkout-retry-spec", title: "Checkout retry spec" });
  // The main agent's turn is still running: wait until its questions and tasks are recorded before the cards go in.
  for (let i = 0; i < 60; i++) { const w = (await call("follow.get", { workspaceId: ws.workspaceId }))?.workspace; if ((w?.questions ?? []).filter(q => !q.answer).length >= 3 && (w?.obligations ?? []).length >= 4) break; await new Promise(r => setTimeout(r, 1000)); }
  // The seed never pauses Follow-up: a hold here is a fixture fault (see R_STATES' earlier), not a state to shoot.
  { const held = (await call("follow.get", { workspaceId: ws.workspaceId }))?.workspace?.hold; if (held) throw new Error(`view-r seed is held: ${held}`); }
  const clock = JSON.parse(await fs.readFile(clockFile, "utf8")); const nowFake = Math.round(clock.fake + (Date.now() - clock.real) * clock.rate);
  for (const [id, title, hours, blocks] of [...R_CARDS()].sort((a, b) => b[2] - a[2])) {
    await setDaemonClock(nowFake - Math.round(hours * 3600_000));
    await call("follow.show", { agentId: ws.agentId, id, title, blocks });
  }
  await setDaemonClock(nowFake);
  const setView = on => actPlanned(call, ws.agentId, "set_display", { values: { enable_new_workspace_view: on } });
  await setView(true);
  const TAB = { width: 1440, height: 900 };
  const view = (page, place) => page.locator(`[data-testid="follow-up-view-${place}"]`).filter({ visible: true }).first();
  const index = page => page.locator('[data-testid="follow-up-index"]').filter({ visible: true }).first();
  const reader = page => page.locator('[data-testid="follow-up-reader"]').filter({ visible: true }).first();
  const sideways = async (page, name) => { if (await page.evaluate(() => document.documentElement.scrollWidth) > page.viewportSize().width) throw new Error(`${name} scrolls sideways`); };
  // Off whatever the last click hovered: a sidebar row's hover card names the host and its path.
  const rest = async page => { await page.mouse.move(Math.round(page.viewportSize().width / 2), 8); await page.waitForTimeout(500); };
  const openWs = async page => { await page.getByText(spec.title, { exact: true }).first().click({ timeout: 30000 }); await page.waitForTimeout(1500); };
  const openTab = async page => {
    await page.setViewportSize(TAB); await openWs(page);
    await page.getByRole("button", { name: "Follow-up", exact: true }).last().click();
    await view(page, "tab").waitFor({ timeout: 60_000 }); await page.waitForTimeout(2500);
  };
  const openPanel = async page => {
    await page.setViewportSize(TAB); await openWs(page);
    await page.keyboard.press("Control+k"); await page.keyboard.type("Follow-up: open in the side panel");
    await page.getByText("Follow-up: open in the side panel").first().waitFor(); await page.keyboard.press("Enter");
    await view(page, "panel").waitFor({ timeout: 60_000 }); await page.waitForTimeout(2500);
  };
  const openPhone = async page => {
    await openHome(page); await page.setViewportSize(PHONE); await (await homeRow(page, spec.title)).click();
    await view(page, "home").waitFor({ timeout: 60_000 }); await page.waitForTimeout(2000);
  };
  const pickRow = async (page, name) => { await index(page).getByRole("button", { name }).first().click(); await page.waitForTimeout(1500); };
  const fold = async (page, label) => {
    const head = index(page).getByRole("button", { name: new RegExp(`^${label}(,|$)`) }).first();
    if (await head.getAttribute("aria-expanded") !== "false") { await head.click(); await page.waitForTimeout(300); }
  };
  const into = (page, row) => index(page).getByRole("button", { name: row }).first().evaluate(el => el.scrollIntoView({ block: "center" }));
  for (const theme of ["light", "dark"]) {
    // 1. Default: the tab (Q1 open in two columns), the side panel and the phone (the index), the phone on Q1.
    await shoot(`r-default-tab-${theme}`, TAB, theme, async page => {
      await openTab(page); await reader(page).getByRole("radio", { name: /^A\. / }).first().waitFor({ timeout: 20_000 }); await rest(page); await sideways(page, "r-default-tab");
    });
    // 1 and 7: the side panel and the phone open on the index, Needs you first and the goal under it.
    await shoot(`r-default-panel-${theme}`, TAB, theme, async page => { await openPanel(page); await rest(page); await sideways(page, "r-default-panel"); });
    await shoot(`r-default-phone-${theme}`, PHONE, theme, async page => { await openPhone(page); await sideways(page, "r-default-phone"); });
    await shoot(`r-default-phone-q1-${theme}`, PHONE, theme, async page => {
      await openPhone(page); await pickRow(page, /^Q1 · /); await reader(page).getByRole("radio", { name: /^A\. / }).first().waitFor({ timeout: 20_000 }); await sideways(page, "r-default-phone-q1");
    });
    // 2. Every section but Needs you folded, from its header: each keeps its count and its state in words.
    await shoot(`r-folded-tab-${theme}`, TAB, theme, async page => {
      await openTab(page); for (const label of ["Agents", "Pull requests", "Spec and linked", "Tasks", "Cards"]) await fold(page, label); await rest(page);
    });
    await shoot(`r-folded-phone-${theme}`, PHONE, theme, async page => {
      await openPhone(page); for (const label of ["Agents", "Pull requests", "Spec and linked", "Tasks", "Cards"]) await fold(page, label);
    });
    // 3. The agents tree: the main agent's folded "3 subagents", opened (one nested a level deeper), a subagent read.
    const subsRow = /subagents? of Main agent$/;
    await shoot(`r-agents-folded-${theme}`, TAB, theme, async page => { await openTab(page); await into(page, subsRow); await rest(page); });
    await shoot(`r-agents-open-${theme}`, TAB, theme, async page => {
      await openTab(page); await pickRow(page, subsRow); await index(page).getByRole("button", { name: /^Index size check/ }).first().waitFor({ timeout: 20_000 });
      // The row only folds: the reader keeps the open question, never the main agent's chat (agents-as-a-tree).
      await reader(page).getByText(/^Q1 · /).first().waitFor({ timeout: 5_000 });
      // and the highlight stays on the row the reader shows.
      if (await index(page).getByRole("button", { name: /^Q1 · / }).first().getAttribute("aria-selected") !== "true") throw new Error("r-agents-open: the click moved the highlight off Q1");
      await rest(page);
    });
    await shoot(`r-agents-sub-${theme}`, TAB, theme, async page => {
      await openTab(page); await pickRow(page, subsRow); await pickRow(page, /^Scheduler load test/); await rest(page);
    });
    // 4. Pull requests: a stack in the reader (base to top), and All (every stack and the lone PR, merged folded).
    await shoot(`r-prs-stack-${theme}`, TAB, theme, async page => { await openTab(page); await pickRow(page, /^Stack Checkout retries/); await rest(page); });
    await shoot(`r-prs-all-${theme}`, TAB, theme, async page => {
      await openTab(page); await index(page).getByRole("button", { name: "All pull requests, in the reader" }).first().click(); await page.waitForTimeout(1500); await rest(page);
    });
    // 5. A card full width in the reader: the chart, and the renders.
    await shoot(`r-card-chart-${theme}`, TAB, theme, async page => { await openTab(page); await pickRow(page, /^Retries per hour/); await rest(page); await sideways(page, "r-card-chart"); });
    await shoot(`r-card-renders-${theme}`, TAB, theme, async page => { await openTab(page); await pickRow(page, /^Renders · #2143/); await rest(page); await sideways(page, "r-card-renders"); });
    // 6. The goal row's overview while asks still wait.
    await shoot(`r-overview-${theme}`, TAB, theme, async page => { await openTab(page); await pickRow(page, /^Goal: /); await rest(page); });
    // 8. Keys: Enter on the index moves focus to the reader's first option (its focus ring); b picks B.
    const keys = async page => {
      await openTab(page); await index(page).getByRole("button", { name: /^Q1 · / }).first().focus();
      await page.keyboard.press("Enter"); await page.waitForTimeout(600);
      const on = await page.evaluate(() => { const a = document.activeElement; return { role: a?.getAttribute("role"), label: a?.getAttribute("aria-label") ?? "", inReader: !!a?.closest('[data-testid="follow-up-reader"]') }; });
      if (!(on.inReader && on.role === "radio")) throw new Error(`r-keys: Enter left focus on ${JSON.stringify(on)}, not the reader's first option`);
      // The ring is the point of this shot: capture keeps the focus (it blurs by default), and it must be drawn.
      page.keepFocus = true;
      const ring = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
      if (ring === "none") throw new Error("r-keys: the focused option draws no ring");
    };
    await shoot(`r-keys-enter-${theme}`, TAB, theme, async page => { await keys(page); });
    await shoot(`r-keys-b-${theme}`, TAB, theme, async page => {
      await keys(page); await page.keyboard.press("b"); await page.waitForTimeout(600);
      if (await reader(page).getByRole("radio", { name: /^B\. / }).first().getAttribute("aria-checked") !== "true") throw new Error("r-keys: b didn't pick B");
    });
  }
  // 9. A PR with a failing optional check: Add to repairs beside it (both themes first), then after the click.
  const addBtn = page => reader(page).getByRole("button", { name: /^Add e2e \(visual\) to the repairs for #2160/ }).first();
  for (const theme of ["light", "dark"]) await shoot(`r-pr-optional-${theme}`, TAB, theme, async page => { await openTab(page); await pickRow(page, /^#2160 /); await addBtn(page).waitFor({ timeout: 20_000 }); await rest(page); });
  for (const theme of ["light", "dark"]) await shoot(`r-pr-optional-added-${theme}`, TAB, theme, async page => {
    await openTab(page); await pickRow(page, /^#2160 /);
    if (await addBtn(page).isVisible()) await addBtn(page).click();
    await reader(page).getByText("In repairs", { exact: true }).first().waitFor({ timeout: 30_000 });
    // The queued repair, once the engine has built it: the shot shows the queue, not the moment before.
    await reader(page).getByText(/added by the developer/).first().waitFor({ timeout: 60_000 }); await rest(page);
  });
  // 10. The setting off: today's view unchanged, and Settings → Display with the switch.
  await setView(false);
  for (const theme of ["light", "dark"]) {
    await shoot(`r-off-tab-${theme}`, TAB, theme, async page => {
      await openTab(page); if (await page.locator('[data-testid="follow-up-view-r"]').filter({ visible: true }).count()) throw new Error("r-off: the new view draws with the setting off"); await rest(page);
    });
    await shoot(`r-off-settings-${theme}`, TAB, theme, async page => {
      await page.setViewportSize(TAB); await openSettingsAt(page, "display", TAB);
      const r = page.getByText("New workspace view (beta)", { exact: true }).filter({ visible: true }).first(); await r.waitFor(); await r.evaluate(el => el.scrollIntoView({ block: "center" })); await rest(page);
    });
  }
}
