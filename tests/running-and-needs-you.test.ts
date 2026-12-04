// Invariant 240, running-and-needs-you-are-separate. 2026-12-03, the developer: "workspaces can also be running and
// also need me. Right now, it's either that or either this ... most of them need me for something really specific so
// they don't show as running." Home placed each row in one group, and a Needs-you row dropped the fact that its agents
// were still at work. Whether agents run and what a workspace needs are two facts, worked out once in buildHome
// (`runningIn`), and every surface that draws a Home row (Home, the sidebar view, phones) shows both from there.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buildHome, briefPane, homeCounts, runningIn, runningMark } from "../shared/home";
import type { InboxRow, Reason } from "../shared/inbox";
import type { Workspace } from "../shared/model";
import { pr, snapshot, workspace } from "./fixtures";

const NOW = Date.parse("2026-11-09T09:50:00.000Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const row = (agentId: string, patch: Partial<InboxRow> = {}): InboxRow => ({
  agentId, workspaceId: `w-${agentId}`, title: "Main", workspaceTitle: `Workspace ${agentId}`, multiRoot: false, status: "idle", delegatedFrom: null, resumesAt: null,
  lastActivityAt: at(5), needs: null, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null, ...patch,
});
const flagged = (agentId: string, reason: Reason, minutesAgo: number, patch: Partial<InboxRow> = {}) =>
  row(agentId, { needs: { reasons: [{ reason, at: at(minutesAgo), detail: `${reason} detail`, dedupeKey: reason }], since: at(minutesAgo) }, ...patch });
const ws = (id: string, patch: Partial<Workspace> = {}) => workspace({ id, title: `Tracked ${id}`, mainAgentId: `agent-${id}`, updatedAt: at(60), ...patch });
const mergeReady = () => [pr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "READY_TO_MERGE" }) })];

// A workspace whose main agent's ask is open while it and a second root agent run; a tracked workspace with a PR
// ready to merge while its agents work; one only running; one flagged and idle.
const fixture = () => buildHome({
  now: NOW,
  rows: [
    flagged("ask", "review", 4, { workspaceId: "w-busy", status: "running", multiRoot: true }),
    row("helper", { workspaceId: "w-busy", status: "running", multiRoot: true, title: "Helper" }),
    row("solo", { status: "running" }),
    flagged("idle", "permission", 2),
  ],
  tracked: [ws("merge", { prs: mergeReady(), runtimeBusy: true })],
  paseo: [],
});

test("a workspace with a running agent and an open ask is one Needs-you row that says how many run", () => {
  const model = fixture();
  const busy = model.groups.flatMap(g => g.items).filter(s => s.workspaceId === "w-busy");
  assert.equal(busy.length, 1, "one row per workspace: the second agent's Working row folds into the Needs-you row");
  assert.equal(busy[0]!.group, "needs", "it stays in the group of what it needs");
  assert.equal(busy[0]!.running, 2);
  assert.equal(runningMark(busy[0]!), "2 running");
  const merge = model.byKey.get("ws:merge")!;
  assert.equal(merge.group, "needs");
  assert.equal(merge.running, 1, "a busy tracked workspace counts at least one running agent");
  assert.equal(runningMark(merge), "1 running");
  const idle = model.byKey.get("agent:idle")!;
  assert.equal(idle.running, undefined);
  assert.equal(runningMark(idle), null, "an idle Needs-you row says nothing new");
  // A Working row says it by being there: no mark of its own.
  assert.equal(model.byKey.get("agent:solo")!.group, "running");
  assert.equal(runningMark(model.byKey.get("agent:solo")!), null);
});

test("a group counts its own rows; 'N running' counts every workspace with a running agent", () => {
  const model = fixture();
  const counts = homeCounts(model);
  assert.equal(counts.needs, 3);
  assert.equal(counts.running, 1);
  assert.equal(model.running, 3, "w-busy, ws:merge and solo");
  // With nothing in Needs you, the brief's headline counts running workspaces wherever they are (a snoozed one too).
  const calm = buildHome({ now: NOW, rows: [row("solo", { status: "running" }), flagged("snoozed", "review", 9, { status: "running", snooze: { until: at(-60), at: at(1) } })], tracked: [], paseo: [] });
  assert.equal(briefPane({ model: calm, rows: [], tracked: [], now: NOW }).headline, "Nothing needs you. 2 running.");
});

test("Needs you keeps its order: the running mark never moves a row", () => {
  const order = (running: boolean) => buildHome({
    now: NOW, paseo: [], tracked: [],
    rows: [flagged("a", "permission", 30, { status: running ? "running" : "idle" }), flagged("b", "permission", 10), flagged("c", "review", 60, { status: running ? "running" : "idle" })],
  }).groups.find(g => g.id === "needs")!.items.map(s => s.key);
  assert.deepEqual(order(true), order(false));
});

test("runningIn counts root agents per workspace, and a busy workspace counts at least one", () => {
  const m = runningIn([row("a", { workspaceId: "w1", status: "running" }), row("b", { workspaceId: "w1", status: "initializing" }), row("c", { workspaceId: "w1" }), row("d", { workspaceId: null, status: "running" })],
    [{ id: "w1", runtimeBusy: true }, { id: "w2", runtimeBusy: true }, { id: "w3", runtimeBusy: false }]);
  assert.deepEqual([...m].sort(), [["agent:d", 1], ["w1", 2], ["w2", 1]]);
});

test("every row layout draws the running mark with the Working rows' spinner (Home wide, the sidebar view, phones)", async () => {
  const src = await readFile(join(import.meta.dirname, "..", "client", "home-list.tsx"), "utf8");
  const start = src.indexOf("const Row = memo(function Row(");
  const body = src.slice(start, src.indexOf("\n}, (a, b) =>", start));
  assert.equal((body.match(/<RunningMark /g)?.length ?? 0) + (body.match(/<Marked /g)?.length ?? 0), 3, "touch, dense and wide rows each draw it");
  assert.match(src, /function Marked\([^]*?if \(!runningMark\(s\)\) return <>\{children\}<\/>/, "a row with nothing running draws no extra view");
  assert.match(body, /runningMark\(s\)/, "the row's spoken label says it too");
  const mark = src.slice(src.indexOf("function RunningMark("), src.indexOf("\n}", src.indexOf("function RunningMark(")));
  assert.match(mark, /<Spinner /, "the same running marker Working rows use");
  assert.doesNotMatch(mark, /useMinute|useState|setInterval/, "no clock: the mark never redraws its row on a tick");
});

test("the new workspace view's index says both: its Needs-you count and its agents working, from the same rule", async () => {
  const { sectionSummary } = await import("../shared/view-r");
  const w = ws("busy", { mainAgentId: "ask", contributorAgentIds: ["helper"], prs: mergeReady() });
  const rows = [flagged("ask", "review", 4, { workspaceId: "busy", status: "running" }), row("helper", { workspaceId: "busy", status: "initializing" })];
  const ctx = { rows, needs: [{ kind: "merge" }] as never, cards: [], links: 0, permissions: 0, brief: true };
  assert.match(sectionSummary("needs", w, NOW, ctx).state ?? "", /./, "Needs you has its own line");
  assert.equal(sectionSummary("needs", w, NOW, ctx).count, 2);
  assert.match(sectionSummary("agents", w, NOW, ctx).state ?? "", /^2 working/);
  // Home counts the same agents for the same workspace.
  assert.equal(runningIn(rows, [w]).get("busy"), 2);
});
