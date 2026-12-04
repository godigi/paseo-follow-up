import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { displayPreferences, DISPLAY_KEYS } from "../shared/display";
import { indexSections, keyIntent, needsCount, needsEntries, queuedWords, readerFor, rowSelect, sectionSummary, stackRows } from "../shared/view-r";
import { headline, needsYou } from "../shared/attention";
import { agentTree, childrenOf, descendants, type AgentInfo } from "../server/inbox";
import { tasksFor } from "../server/tasks";
import { controlAndSend, controlWorkspace } from "../server/agent-actions";
import { inboxRowSchema } from "../shared/inbox";
import type { State } from "../shared/model";
import { pr, snapshot, workspace } from "./fixtures";

/**
 * The new workspace view (Display enable_new_workspace_view, beta): an index and a reader, client/view-r.tsx.
 * Invariants 220 (new-view-is-opt-in), 221 (agents-as-a-tree), 222 (an-added-check-is-repaired) and 223
 * (keys-reach-the-reader) and 224 (one-needs-you-count).
 */

test("220 new-view-is-opt-in: off by default, unknown reads off, and set_display takes it", () => {
  assert.equal(displayPreferences.schema.parse({}).enable_new_workspace_view, false);
  assert.equal(displayPreferences.schema.parse({ enable_new_workspace_view: true }).enable_new_workspace_view, true);
  assert.ok(DISPLAY_KEYS.includes("enable_new_workspace_view"), "set_display takes enable_new_workspace_view (agent parity)");
});

test("220 new-view-is-opt-in: the new view costs no more to open than today's, and off draws today's", { timeout: 240_000 }, async () => {
  const { measure } = await import("./support/view-r-cost");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  for (const [width, place] of [[1440, "tab"], [440, "panel"]] as const) {
    const off = await measure(root, `view-r-test-off-${width}`, width, place, false, false);
    const on = await measure(root, `view-r-test-on-${width}`, width, place, false, true);
    for (const k of ["texts", "views", "rpcs"] as const) {
      assert.ok(on.opened[k] <= off.opened[k], `${place} ${width}: opening the new view draws ${on.opened[k]} ${k}, today's ${off.opened[k]}`);
      assert.ok(on.asked[k] <= off.asked[k], `${place} ${width}: a new question redraws ${on.asked[k]} ${k}, today's ${off.asked[k]}`);
    }
  }
});

const agent = (id: string, parent: string | null, patch: Partial<AgentInfo> = {}): AgentInfo => ({ id, workspaceId: "ws", parentAgentId: parent, title: id, status: "idle", archivedAt: null, updatedAt: "2026-12-01T10:00:00Z",
  lastUserMessageAt: null, requiresAttention: false, attentionReason: null, attentionTimestamp: null, createdAt: null, pendingPermissionIds: null, ...patch } as AgentInfo);

test("221 agents-as-a-tree: every live descendant by parentAgentId, nested to any depth, parents before children", () => {
  const agents = [agent("main", null), agent("a", "main"), agent("b", "main", { status: "running" }), agent("a1", "a"), agent("a1x", "a1"),
    agent("gone", "main", { archivedAt: "2026-12-01T00:00:00Z" }), agent("helper", "main", { background: true }), agent("other", null)];
  const tree = agentTree(agents, "main");
  assert.deepEqual(tree.map(n => [n.agentId, n.depth, n.parentAgentId]), [["a", 1, "main"], ["a1", 2, "a"], ["a1x", 3, "a1"], ["b", 1, "main"]]);
  assert.equal(descendants(childrenOf(agents), "main"), 4, "archived and background agents aren't subagents on screen");
  assert.equal(descendants(childrenOf(agents), "other"), 0);
  // A cycle in parent links never loops.
  assert.equal(descendants(childrenOf([agent("x", "y"), agent("y", "x")]), "x"), 1);
  assert.equal(agentTree(agents, "main", 2).length, 2, "capped");
  assert.equal(inboxRowSchema.shape.subagents.safeParse(4).success, true, "an inbox row carries its subagent count");
});

const failing = (patch = {}) => workspace({ prs: [pr({ snapshot: snapshot({ state: "OPEN", failedChecks: [], otherFailedChecks: ["lint (docs)"], ...patch }) })] });

test("222 an-added-check-is-repaired: a failing optional check joins the repairs only once the developer adds it", () => {
  const w = failing();
  assert.equal(tasksFor(w).filter(t => t.kind === "checks").length, 0, "an optional check alone isn't a repair");
  const state = { version: 1, workspaces: [w] } as State;
  const after = controlWorkspace(state, { workspaceId: w.id, repairCheck: { prKey: w.prs[0]!.key, check: "lint (docs)" } }, Date.now());
  assert.deepEqual(after.prs[0]!.repairChecks, ["lint (docs)"]);
  const task = tasksFor(after).find(t => t.kind === "checks");
  assert.ok(task, "Add to repairs puts it in the next message");
  assert.match(task.title, /lint \(docs\)/);
  // A required check is repaired already, and a check that passed can't be added.
  assert.throws(() => controlWorkspace({ version: 1, workspaces: [failing({ failedChecks: ["unit"] })] } as State, { workspaceId: "workspace", repairCheck: { prKey: w.prs[0]!.key, check: "unit" } }, Date.now()), /required check/);
  assert.throws(() => controlWorkspace({ version: 1, workspaces: [failing()] } as State, { workspaceId: "workspace", repairCheck: { prKey: w.prs[0]!.key, check: "build" } }, Date.now()), /isn't failing/);
});

test("222: an added check reaches the queued message in the click's own write, not on a tick the governor may hold", async () => {
  const state = { version: 1, workspaces: [failing()] } as State;
  let inWrite = false; const settled: string[] = [];
  const store = { mutate: async <T>(fn: (s: State) => T) => { inWrite = true; try { return fn(state); } finally { inWrite = false; } } };
  const engine = { sendPending: async () => state.workspaces[0]!, settleTasks: (w: { id: string; prs: { repairChecks?: string[] }[] }) => { assert.ok(inWrite, "inside the store write"); assert.deepEqual(w.prs[0]!.repairChecks, ["lint (docs)"]); settled.push(w.id); } };
  await controlAndSend(store, engine as never, { workspaceId: "workspace", repairCheck: { prKey: state.workspaces[0]!.prs[0]!.key, check: "lint (docs)" } });
  assert.deepEqual(settled, ["workspace"]);
});

test("222: a required-checks repair reads exactly as before when nothing was added", () => {
  const w = workspace({ prs: [pr({ snapshot: snapshot({ state: "OPEN", failedChecks: ["unit"], otherFailedChecks: ["lint (docs)"] }) })] });
  assert.equal(tasksFor(w).find(t => t.kind === "checks")?.title, "Fix required checks on example/app#1: unit");
});

test("223 keys-reach-the-reader: the index walks, Enter and → enter the reader, a-e pick, ⌘↵ sends, Esc and ← go back", () => {
  const k = (key: string, patch = {}) => keyIntent({ key, meta: false, ctrl: false, alt: false, shift: false, typing: false, inReader: false, narrowOpen: false, question: true, ...patch });
  assert.deepEqual(k("j"), { kind: "step", by: 1 });
  assert.deepEqual(k("ArrowUp"), { kind: "step", by: -1 });
  assert.deepEqual(k("Enter"), { kind: "enter" });
  assert.deepEqual(k("ArrowRight"), { kind: "enter" });
  assert.deepEqual(k("b"), { kind: "option", letter: "B" });
  assert.deepEqual(k("c", { inReader: true }), { kind: "option", letter: "C" });
  assert.equal(k("b", { question: false }), null, "no question, no pick");
  assert.deepEqual(k("Enter", { meta: true, inReader: true }), { kind: "send" });
  assert.deepEqual(k("Escape", { inReader: true }), { kind: "back" });
  assert.deepEqual(k("ArrowLeft", { inReader: true }), { kind: "back" });
  assert.equal(k("j", { inReader: true }), null, "inside the reader j is the reader's");
  assert.equal(k("j", { typing: true }), null, "never while typing");
  assert.equal(k("k", { ctrl: true }), null, "a modified key stays Paseo's");
});

test("indexSections: the goal is first on wide surfaces and under Needs you on the side panel and phone", () => {
  assert.deepEqual(indexSections(true).slice(0, 2), ["goal", "needs"]);
  assert.deepEqual(indexSections(false).slice(0, 2), ["needs", "goal"]);
});

test("stackRows: a row per stack of two or more PRs and one per lone PR, the ones to fix first", () => {
  const s = (patch = {}) => snapshot({ state: "OPEN", ...patch });
  const prs = [pr({ key: "example/app#1", number: 1, stack: "Retries", snapshot: s({ state: "MERGED" }) }), pr({ key: "example/app#2", number: 2, stack: "Retries", parent: "example/app#1", snapshot: s({ failedChecks: ["unit"] }) }),
    pr({ key: "example/app#3", number: 3, stack: "Lone", snapshot: s() })];
  const rows = stackRows(prs);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.kind, "stack");
  assert.equal(rows[0]!.kind === "stack" && rows[0]!.words, "2 PRs · 1 to fix");
  assert.equal(rows[1]!.kind, "lone");
});

test("sectionSummary: a folded header keeps its count and its most urgent state in words", () => {
  const w = workspace({ prs: [pr({ snapshot: snapshot({ state: "OPEN", conflict: true }) })] });
  const ctx = { rows: [], needs: [], cards: [], links: 0, permissions: 0, brief: false };
  assert.deepEqual(sectionSummary("prs", w, 0, ctx), { count: 1, state: "1 to fix", tone: "danger" });
  assert.deepEqual(sectionSummary("needs", w, 0, { ...ctx, permissions: 1 }), { count: 1, state: "a tool waits for your OK", tone: "warning" });
  assert.equal(sectionSummary("agents", w, 0, { ...ctx, rows: [{ agentId: w.mainAgentId, status: "running", subagents: 8 }] }).state, "1 working · 8 subagents");
});

test("224 one-needs-you-count: the section header, its folded summary, the header's words and the overview say one number", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const w = workspace({ hold: "Paused while the release settles", prs: [pr({ snapshot: snapshot({ state: "OPEN", conflict: true }) })] });
  const items = needsYou(w, now);
  assert.ok(items.length >= 1, "the fixture has a Needs-you item");
  const extra = { permissions: 3, brief: true };
  const n = needsCount(items, extra);
  // One entry per index row: three tool asks are one row ("3 agents ask to run a tool").
  assert.equal(needsEntries(items, extra).length, n);
  assert.equal(n, items.length + 2);
  const ctx = { rows: [], cards: [], links: 0, needs: items, ...extra };
  assert.equal(sectionSummary("needs", w, now, ctx).count, n, "section header and folded header");
  const words = headline(w, now, n).filter(p => p.tone === "warning").map(p => p.text);
  assert.deepEqual(words, [`${n} need${n === 1 ? "s" : ""} you`], "the header's status");
  // Without a count, the header reads as before (today's view is unchanged).
  assert.deepEqual(headline(w, now).filter(p => p.tone === "warning").map(p => p.text), [`${items.length} need${items.length === 1 ? "s" : ""} you`]);
});

test("queuedWords: a PR's queued repairs read in a few plain words, never the instruction the agent gets", () => {
  assert.equal(queuedWords([]), null);
  assert.equal(queuedWords([{ kind: "restack", sent: false }]), "Restack queued");
  assert.equal(queuedWords([{ kind: "conflict", sent: false }, { kind: "checks", sent: false }]), "Conflict fix and checks fix queued");
  assert.equal(queuedWords([{ kind: "review", sent: true }]), "Review fix with the agent");
  assert.equal(queuedWords([{ kind: "restack", sent: true }, { kind: "conflict", sent: false }]), "Restack with the agent · conflict fix queued");
  assert.equal(queuedWords([{ kind: "checks", sent: false }, { kind: "checks", sent: false }]), "Checks fix queued");
});

test("221 agents-as-a-tree: a \"N subagents\" row only folds; the reader keeps what it shows (the agent row above opens the chat)", () => {
  type O = { kind: string; id?: string };
  const same = (a: O, b: O) => a.kind === b.kind && a.id === b.id;
  const overview: O = { kind: "overview" }, q1: O = { kind: "need", id: "Q1" }, subs: O = { kind: "subagents", id: "main" };
  assert.deepEqual(readerFor(subs, q1, same, overview), q1, "folding the subagents keeps the open question in the reader");
  assert.deepEqual(readerFor(subs, null, same, overview), overview, "nothing open: the overview, never the main agent's chat");
  assert.deepEqual(readerFor({ kind: "agent", id: "main" }, q1, same, overview), { kind: "agent", id: "main" }, "the agent row opens the chat");
  assert.deepEqual(readerFor(q1, { kind: "need", id: "Q1", extra: 1 } as O, same, overview), { kind: "need", id: "Q1", extra: 1 }, "the row's own open page is kept");
  assert.deepEqual(readerFor(null, q1, same, overview), q1);
});

test("221 agents-as-a-tree: a click on the \"N subagents\" row leaves the highlight where it was; j/k can step onto it", () => {
  assert.deepEqual(rowSelect("subagents", "press"), { fold: true, select: false, read: false }, "a click (or Enter on it) only folds");
  assert.deepEqual(rowSelect("subagents", "step"), { fold: false, select: true, read: false }, "j/k lands on it without changing the reader");
  for (const how of ["press", "step"] as const) assert.deepEqual(rowSelect("agent", how), { fold: false, select: true, read: true }, "every other row selects and reads");
});
