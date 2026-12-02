import { testStore, rm } from "./support/store-temp-dir";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inbox, type AgentInfo, type Directory } from "../server/inbox";
import { needsYou, activeNeeds, allNeeds, type NeedItem } from "../shared/attention";
import { buildHome } from "../shared/home";
import { liveFlag, newEntry, reduce, type InboxEvent, type InboxRow } from "../shared/inbox";
import { pillState } from "../shared/headline";
import { messageStrip, WAITS_ON_YOU, WAITS_UNTIL_DONE } from "../shared/task-rows";
import { turnRunning } from "../shared/working-gate";
import { emptyReviewerConfig, setReviewerConfig } from "../shared/reviewers";
import { INVARIANTS, rowViolations, violations } from "../shared/status-invariants";
import type { Batch, Obligation, Workspace } from "../shared/model";
import type { Question } from "../shared/questions";
import { Store } from "../server/store";
import { permissionChanged, turnStarted } from "../server/turn-events";
import { Engine, type Gateway, type Runtime } from "../server/engine";
import { briefSchema } from "../shared/brief";
import { queueEngine } from "./support/queue";
import { PERMISSION_REASON } from "../shared/send-decision";
import { clock, pr, snapshot, workspace } from "./fixtures";

/**
 * a-working-agent-asks-only-what-it-cant-move: an agent part-way through a review showed in Needs you. The turn that
 * started it came from another agent, so the stored flags stayed (PR facts, an earlier turn's "review this PR"), and the
 * workspace's own items (Merge, Add reviewers, Send) never looked at whether the main agent was working.
 */
const iso = (min = 0) => new Date(clock + min * 60_000).toISOString();

const brief = (kind: "decision" | "action" | "review" | "reviewers" | "unknown" | "done", patch: { questionIds?: string[]; source?: "agent" | "none"; at?: string } = {}) =>
  ({ kind, source: patch.source ?? "agent", state: "open" as const, ask: `An earlier ${kind} ask`, questionIds: patch.questionIds ?? [], at: patch.at ?? iso(-30) });

const events: Record<string, InboxEvent> = {
  ci: { type: "ci", dedupeKey: "example/app#1:h:checks", detail: "#1 lint" },
  review: { type: "review", dedupeKey: "example/app#1:threads:1", detail: "1 review thread to fix on #1" },
  reviewers: { type: "reviewers", dedupeKey: "example/app#1:reviewers", detail: "#1", prKey: "example/app#1", url: null, names: [] },
  pr_merged: { type: "pr_closed", dedupeKey: "example/app#2:MERGED", detail: "#2 merged", prKey: "example/app#2", merged: true },
  finished: { type: "turn_end", outcome: "completed", detail: "Ready for review." },
  permission: { type: "permission", requestId: "r1", detail: "Run the migration" },
  error: { type: "turn_end", outcome: "failed", detail: "The turn failed" },
};
const needsOf = (...names: string[]) => names.reduce((e, n, i) => reduce(e, events[n], iso(-30 + i)), newEntry("main-agent")).needs;

test("a running agent's stored flags stay out of Needs you, and come back when the turn ends", () => {
  const needs = needsOf("finished", "ci", "review", "reviewers", "pr_merged");
  for (const card of [brief("review"), brief("reviewers"), brief("done"), brief("unknown", { source: "none" })]) {
    const kind = card.kind;
    for (const status of ["running", "initializing"]) {
      const live = liveFlag(status, needs, card, iso(-1));
      assert.deepEqual([live.needs, live.brief], [null, null], `${status} · ${kind}`);
      // Without a known turn start a finish can't be told from this turn's end, so it stays; the PR facts still wait.
      assert.deepEqual(liveFlag(status, needs, card, null).needs?.reasons.map(r => r.reason), ["finished"], `${status} · ${kind} · no start`);
    }
    const idle = liveFlag("idle", needs, card, null);
    assert.deepEqual(idle.needs?.reasons.map(r => r.reason), needs!.reasons.map(r => r.reason), `${kind}: everything is back`);
    assert.equal(idle.brief, card);
  }
});

test("anything that asks more than the PR flags do stays: a permission, a decision, an action, a question, an unsent answer", () => {
  const permission = liveFlag("running", needsOf("finished", "ci", "permission"), brief("review"), iso(-1));
  assert.deepEqual(permission.needs?.reasons.map(r => r.reason), ["permission"]);
  // A review card that also holds a decision to pick asks more than a review: it stays.
  for (const card of [brief("decision"), brief("action"), brief("review", { questionIds: ["Q1"] }), { ...brief("review"), decides: true }]) {
    const live = liveFlag("running", needsOf("finished", "ci"), card, iso(-1));
    assert.deepEqual(live.needs?.reasons.map(r => r.reason), ["finished"], card.kind);
    assert.equal(live.brief, card, card.kind);
  }
  // An ask with no finish of its own (finish flags off) never loses the flag that carries it into Needs you.
  const carried = liveFlag("running", needsOf("ci"), brief("decision"), iso(-1));
  assert.ok(carried.needs && carried.brief, "the decision stays");
});

test("a turn that just ended is news even while Paseo still reads running", () => {
  // The finish and its brief are newer than the turn's start: that turn is over, Paseo hasn't caught up.
  const card = brief("review", { at: iso(-30) });
  const live = liveFlag("running", needsOf("finished"), card, iso(-45));
  assert.deepEqual(live.needs?.reasons.map(r => r.reason), ["finished"]);
  assert.equal(live.brief, card);
});

test("a background job left running after the turn is not a turn: its asks are already back", () => {
  const needs = needsOf("ci", "review");
  assert.deepEqual(liveFlag("running", needs, null, iso(-1), true).needs, needs);
  assert.equal(liveFlag("running", needs, null, iso(-1), true, false, true).needs, null, "background work during a turn changes nothing");
});

// ---------- the workspace's own items ----------

const question: Question = { id: "Q1", askedBy: "main-agent", askedAt: iso(-5), title: "Which rollout order", question: "Backend first or web first?", options: [], mode: "continue", big: false, answer: null, closed: null } as never;
const batch = (id: string, kind: "conflict" | "completion", state: Batch["state"], patch: Partial<Batch> = {}): Batch => ({
  id, messageId: "m", attempts: 1, result: "", recipientAgentId: null, contextPath: null, activityAt: null, acknowledgmentError: null, recoveryHandoffs: [],
  tasks: [{ key: `${kind}:example/app#9`, kind, target: kind === "completion" ? "workspace" : "example/app#9", title: `Task ${kind}`, fingerprint: "f" }],
  state, createdAt: iso(-10), sentAt: state === "pending" ? null : iso(-8), settledAt: null, ...patch,
});
const decision: Obligation = { id: "o1", title: "Pick a region", status: "blocked", afterPrs: [], evidence: "", ask: "Which region?", enable_follow_up: false, revision: 0 };
const ready = pr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "READY_TO_MERGE" }) });
const unreviewed = pr({ key: "example/app#3", number: 3, snapshot: snapshot({ prWorkflow: "github", mergeStateStatus: "BLOCKED", reviewers: { author: "agent-author", requested: [], teams: [], reviewed: [], complete: true } }) });
const heldTask = (held: "capped" | "person", n: number) => ({ held, task: { key: `checks:example/app#${n}`, kind: "checks" as const, target: `example/app#${n}`, title: `Fix checks on #${n}`, fingerprint: "f" } });
/** One of every kind of Needs-you item a workspace can hold at once. */
const loaded = (patch: Partial<Workspace> = {}) => workspace({
  prs: [ready, unreviewed], obligations: [decision], questions: [question], hold: "Paused by you",
  batches: [batch("stuck", "conflict", "blocked"), batch("queued", "conflict", "pending"), batch("finish", "completion", "pending")],
  heldTasks: [heldTask("capped", 4), heldTask("person", 5)],
  prActions: [{ id: "a", kind: "request_reviewers", prs: ["example/app#6"], heads: {}, createdAt: iso(-3), state: "uncertain", result: "No confirmation" }],
  undelivered: [{ id: "u", agentTitle: "Reader", state: "failed", reason: "The conversation is gone" }],
  ...patch,
} as never);

const kinds = (items: readonly NeedItem[]) => [...new Set(items.map(i => i.kind))].sort();
/** What waits for the main agent's turn to end; every other kind stays. */
const WAITS = ["merge", "reviewers", "send"];

test("while the main agent works, only Merge, Add reviewers and Send wait", () => {
  setReviewerConfig({ ...emptyReviewerConfig(), repos: { "example/app": [{ login: "reviewer", name: "Reviewer" }] } });
  try {
    const idle = loaded();
    const all = kinds(needsYou(idle, clock));
    for (const kind of ["merge", "reviewers", "send", "retry", "capped", "question", "decision", "person", "hold", "check", "message"]) assert.ok(all.includes(kind as never), `the fixture asks for ${kind}: ${all}`);
    for (const patch of [{ runtimeBusy: true, mainBusy: "turn" as const }, { runtimeBusy: true, mainBusy: "compacting" as const }, { runtimeBusy: true }]) {
      const w = loaded(patch);
      const shown = kinds(needsYou(w, clock));
      assert.deepEqual(shown, all.filter(k => !WAITS.includes(k)), JSON.stringify(patch));
      assert.deepEqual(kinds(activeNeeds(w, clock)), shown, "every count follows");
      assert.deepEqual(kinds(allNeeds(w, clock)).filter(k => WAITS.includes(k)), WAITS, "nothing is lost: Dismiss and the record still read it");
    }
    // Another agent's work, a background job, a permission wait or a Session Guard pause isn't the main agent's turn.
    for (const patch of [{ runtimeBusy: true, backgroundBusy: true, mainBusy: null }, { backgroundBusy: true, mainBusy: "jobs" as const }, { mainBusy: "permission" as const }, { runtimeBusy: false, mainBusy: "guard" as const }])
      assert.deepEqual(kinds(needsYou(loaded(patch), clock)), all, JSON.stringify(patch));
  } finally { setReviewerConfig(emptyReviewerConfig()); }
});

test("a Send that waits for the working agent isn't promised in Needs you", () => {
  const w = workspace({ prs: [pr()], batches: [batch("queued", "conflict", "pending")] });
  assert.equal(messageStrip(w, clock)!.reason, WAITS_ON_YOU);
  const busy = { ...w, runtimeBusy: true, mainBusy: "turn" as const };
  assert.deepEqual(needsYou(busy, clock), []);
  const strip = messageStrip(busy, clock)!;
  assert.doesNotMatch(strip.reason, /Needs\s+you/);
  assert.deepEqual([strip.reason, strip.sendNow], [WAITS_UNTIL_DONE, true], "with Needs you holding no Send, the strip keeps it");
  // Idle again, the Send is Needs you's alone; where the server would refuse it, the strip never offers it.
  assert.equal(messageStrip(w, clock)!.sendNow, false);
  assert.equal(messageStrip({ ...busy, hold: "Paused by you" }, clock)!.sendNow, false);
});

// ---------- Home and the pill ----------

const row = (patch: Partial<InboxRow> = {}): InboxRow => ({ agentId: "main-agent", workspaceId: "workspace", title: "Main", workspaceTitle: "Migration rollout", multiRoot: false, status: "running", delegatedFrom: null, resumesAt: null,
  lastActivityAt: iso(), needs: null, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null, turnStartedAt: iso(-1), ...patch } as InboxRow);
const home = (rows: InboxRow[], w: Workspace) => [...buildHome({ rows, tracked: [w], paseo: [], now: clock }).byKey.values()].find(s => s.workspaceId === w.id)!;

test("Home: a working agent is Running with only the agent's own work to move, and in Needs you with a question", () => {
  const w = workspace({ prs: [ready], runtimeBusy: true, mainBusy: "turn" });
  assert.equal(home([row()], w).group, "running");
  // The workspace record can trail the agent by one refresh: the row's own status already says it is working.
  assert.equal(home([row()], { ...w, runtimeBusy: false, mainBusy: null }).group, "running");
  assert.ok(!home([row({ needs: needsOf("permission") })], { ...w, runtimeBusy: false, mainBusy: null }).badges.some(b => b.text === "Merge ready"), "no Merge ready badge on a working agent");
  const asking = home([row()], { ...w, questions: [question] });
  assert.deepEqual([asking.group, asking.word], ["needs", "Question"]);
  assert.equal(home([row()], { ...w, obligations: [decision] }).group, "needs");
  assert.equal(home([row({ snooze: { until: "next-event", at: iso(-2) } })], { ...w, questions: [question] }).group, "running", "the developer's Later stands");
  assert.equal(home([row({ status: "idle", turnStartedAt: null })], { ...w, runtimeBusy: false, mainBusy: null, questions: [] }).group, "needs", "the turn ended: Merge is back");
  assert.equal(home([row({ backgroundWork: 1, needs: needsOf("review") })], { ...w, runtimeBusy: false, mainBusy: null }).group, "needs", "only a background job runs");
});

test("the pill: a working agent's workspace offers nothing the agent is still moving", () => {
  const w = workspace({ prs: [ready], runtimeBusy: true, mainBusy: "turn" });
  assert.equal(pillState({ row: row(), items: activeNeeds(w, clock), recent: null, now: clock }), null);
  const asking = pillState({ row: row(), items: activeNeeds({ ...w, questions: [question] }, clock), recent: null, now: clock });
  assert.ok(asking?.mode === "workspace" && asking.headline.key === "question");
});

// ---------- end to end: the inbox's rows ----------

const agent = (status: string): AgentInfo => ({ id: "main-agent", workspaceId: "workspace", parentAgentId: null, title: "Reviewer", status, archivedAt: null, updatedAt: iso(), lastUserMessageAt: status === "running" ? iso(-1) : iso(-60), requiresAttention: false, attentionReason: null });

test("the inbox row of an agent another agent set to work leaves Needs you, and returns when it stops", async () => {
  const dir = await mkdtemp(join(tmpdir(), "working-agent-"));
  let status = "running";
  const directory: Directory = { async agents() { return [agent(status)]; }, async workspaces() { return [{ id: "workspace", name: "Migration rollout" }]; }, async agent() { return agent(status); }, async tail() { return []; }, async clearAttention() {} };
  let now = clock;
  const box: Inbox = testStore(Inbox, dir, {
    enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: false }), directory,
    sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false },
    guard: async () => null, graceMs: 5, settleMs: 40, settleStepMs: 5, now: () => now,
    briefs: { async sink() {}, async call() { return null; }, async pr() { return null; }, async prs() { return []; } },
  });
  try {
    box.followed([workspace()]);
    await box.store.mutate(s => { s.importedAt = iso(-90); s.lastSeen = iso(-5); s.primedAt = iso(-90); s.notifiedAt = iso(-90); s.entries["main-agent"] = { ...newEntry("main-agent"), needs: needsOf("finished", "review") }; });
    const read = async () => { now += 10 * 60_000; await box.refreshDirectory(); return (await box.list()).rows.find(r => r.agentId === "main-agent")!; };
    const working = await read();
    assert.equal(working.needs, null, "not in Needs you while it works");
    assert.deepEqual(rowViolations(working, now), []);
    status = "idle";
    assert.deepEqual((await read()).needs?.reasons.map(r => r.reason), ["finished", "review"], "what is still true came back");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a main agent's turn start refreshes its workspace at once; another agent's doesn't", async () => {
  const dir = await mkdtemp(join(tmpdir(), "working-agent-store-"));
  const store = testStore(Store, dir);
  try {
    await store.mutate(s => { s.workspaces.push(workspace({ contributorAgentIds: ["helper"] })); });
    assert.equal((await turnStarted(store, { id: "main-agent", workspaceId: "workspace" }, "t1")).led, "workspace");
    assert.equal((await turnStarted(store, { id: "helper", workspaceId: "workspace" }, "t2")).led, null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// ---------- an open permission prompt isn't a turn at work ----------

test("a row waiting on its own permission prompt is not in a turn, and still never reads finished", () => {
  assert.equal(turnRunning({ status: "running" }), true);
  assert.equal(turnRunning({ status: "running", awaitingPermission: true }), false);
  assert.equal(turnRunning({ status: "running", backgroundWork: 1, midTurn: true, awaitingPermission: true }), false);
  const needs = needsOf("finished", "ci", "review", "permission");
  // Not in a turn: the stored PR facts show, but the newer turn still outlived a finish that asked nothing.
  for (const card of [null, brief("done")]) {
    const live = liveFlag("running", needs, card, iso(-1), false, false, false);
    assert.deepEqual(live.needs?.reasons.map(r => r.reason), ["ci", "review", "permission"]);
    assert.equal(live.brief, null);
  }
});

/** The inbox's row and Home's, for a running main agent with these stored flags and these prompts open in Paseo. */
async function rowWith(needs: InboxRow["needs"], own: string[], child: string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), "working-agent-permission-"));
  const agents: AgentInfo[] = [{ ...agent("running"), pendingPermissionIds: own },
    ...(child.length ? [{ ...agent("running"), id: "helper", parentAgentId: "main-agent", pendingPermissionIds: child }] : [])];
  const directory: Directory = { async agents() { return agents; }, async workspaces() { return [{ id: "workspace", name: "Migration rollout" }]; }, async agent(id) { return agents.find(a => a.id === id) ?? null; }, async tail() { return []; }, async clearAttention() {} };
  const box: Inbox = testStore(Inbox, dir, {
    enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: false }), directory,
    sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false },
    guard: async () => null, graceMs: 5, settleMs: 40, settleStepMs: 5, now: () => clock,
    briefs: { async sink() {}, async call() { return null; }, async pr() { return null; }, async prs() { return []; } },
  });
  try {
    box.followed([workspace()]);
    await box.store.mutate(s => { s.importedAt = iso(-90); s.lastSeen = iso(-5); s.primedAt = iso(-90); s.notifiedAt = iso(-90); s.entries["main-agent"] = { ...newEntry("main-agent"), needs }; });
    await box.refreshDirectory();
    return (await box.list()).rows.find(r => r.agentId === "main-agent")!;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test("an agent waiting on a permission prompt: Home and the workspace view offer the same Merge, and its PR flags stay", async () => {
  const r = await rowWith(needsOf("ci", "permission"), ["r1"]);
  assert.equal(r.status, "running", "Paseo still reads it running");
  assert.equal(r.awaitingPermission, true);
  assert.deepEqual(r.needs?.reasons.map(x => x.reason), ["ci", "permission"]);
  assert.deepEqual(rowViolations(r, clock), []);
  // The workspace record reads the wait, or trails it by a refresh and still reads the agent free.
  for (const patch of [{ runtimeBusy: false, mainBusy: "permission" as const }, { runtimeBusy: false, mainBusy: null }]) {
    const w = workspace({ prs: [ready], ...patch });
    assert.ok(needsYou(w, clock).some(i => i.kind === "merge"), "the workspace view lists Merge");
    const h = home([r], w);
    assert.equal(h.group, "needs");
    assert.ok(h.badges.some(b => b.text === "Merge ready"), `Home offers it too: ${h.badges.map(b => b.text)}`);
  }
});

test("a prompt not flagged yet, or a child agent's prompt, leaves the main agent's turn going", async () => {
  // Inside the grace period a plugin may answer it: nothing flashes into Needs you.
  const unflagged = await rowWith(needsOf("ci"), ["r1"]);
  assert.deepEqual([unflagged.awaitingPermission, unflagged.needs], [undefined, null]);
  // Answered, with Paseo's list a read behind: the flag is gone, so the turn is on again.
  const answered = await rowWith(needsOf("ci"), []);
  assert.deepEqual([answered.awaitingPermission, answered.needs], [undefined, null]);
  // A child's prompt flags its root, whose own turn goes on (the workspace record reads the main agent's prompts only).
  const child = await rowWith(needsOf("ci", "permission"), [], ["r1"]);
  assert.equal(child.awaitingPermission, undefined);
  assert.deepEqual(child.needs?.reasons.map(x => x.reason), ["permission"]);
  assert.ok(!home([child], workspace({ prs: [ready], runtimeBusy: true, mainBusy: "turn" })).badges.some(b => b.text === "Merge ready"));
});

// ---------- the invariant ----------

test("a-working-agent-asks-only-what-it-cant-move holds for rows and workspaces", () => {
  const w = loaded({ runtimeBusy: true, mainBusy: "turn", heldTasks: [] });
  assert.deepEqual(violations(w, clock), []);
  assert.ok(INVARIANTS.some(i => i.id === "a-working-agent-asks-only-what-it-cant-move"));
  // The raw stored flags, unfiltered, are what Home showed.
  const raw = { agentId: "main-agent", status: "running", leads: true, needs: needsOf("finished", "review"), snooze: null, brief: brief("review"), turnStartedAt: iso(-1) };
  assert.deepEqual(rowViolations(raw, clock).map(v => v.id), ["a-working-agent-asks-only-what-it-cant-move"]);
  assert.deepEqual(rowViolations({ ...raw, ...liveFlag(raw.status, raw.needs, raw.brief, raw.turnStartedAt) }, clock), []);
  assert.deepEqual(rowViolations({ ...raw, leads: false }, clock), [], "the gate is the main agent's alone");
});

// ---------- what is stuck stays ----------

/** The real engine over one workspace, with a runtime and a GitHub the test sets. */
async function engineFixture(t: any, w: Workspace) {
  const root = await mkdtemp(join(tmpdir(), "working-agent-engine-"));
  const store = testStore(Store, root); await store.mutate(s => { s.workspaces.push(w); });
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = clock; let runtime: Runtime = { busy: false, reason: null, archived: false };
  const sends: string[] = [];
  const gateway: Gateway = { prepareRecovery: async () => ({ agentId: "recovery", contextPath: "/fixture/recovery.json" }), observe: async () => runtime, send: async (_w, b) => { sends.push(b.messageId); }, label: async () => {}, arrived: async () => null };
  const github = { observe: async (prs: any[]) => new Map(prs.map(p => [p.key, { snapshot: { ...p.snapshot, observedAt: new Date(now).toISOString() }, error: null }])) };
  const engine = new Engine(store, github, gateway, () => now);
  await queueEngine(engine, gateway, root);
  const get = async () => (await store.snapshot()).workspaces[0];
  const advance = async (ms = 61_000) => { now += ms; await engine.tick(); };
  /** The main agent starts a turn of its own, and Follow-up observes it. */
  const working = async () => { runtime = { busy: true, reason: null, archived: false, mainBusy: "turn" }; await advance(1_000); return get(); };
  const batch = async (state: Batch["state"]) => (await get()).batches.find(b => b.state === state)!;
  return { engine, sends, get, advance, working, batch, now: () => now };
}
/** Home's row for the running main agent beside this workspace. */
const mainRow = (w: Workspace, now: number) => [...buildHome({ rows: [row()], tracked: [w], paseo: [], now }).byKey.values()].find(s => s.workspaceId === w.id)!;

test("a Done check the agent acknowledged blocked keeps Retry in Needs you while the main agent works", async t => {
  const f = await engineFixture(t, workspace({ prs: [pr({ snapshot: snapshot({ state: "MERGED", mergedAt: iso(-60) }) })] }));
  await f.advance(0);
  await f.engine.sendPending("workspace", (await f.batch("pending")).id);
  await f.engine.acknowledge("main-agent", (await f.batch("sent")).id, "blocked", "Only you can publish the release evidence.");
  const w = await f.working();
  assert.ok(needsYou(w, f.now()).some(i => i.kind === "retry"), `Retry stays: ${needsYou(w, f.now()).map(i => i.kind)}`);
  assert.equal(mainRow(w, f.now()).group, "needs");
  assert.deepEqual(violations(w, f.now()), []);
});

test("a capped repair stays in Needs you while the main agent works", async t => {
  const f = await engineFixture(t, workspace({ enable_auto_sends: true, prs: [pr({ snapshot: snapshot({ conflict: true }) })] }));
  await f.advance(0);
  for (let send = 0; send < 2; send++) {
    await f.advance(); await f.advance();
    await f.engine.acknowledge("main-agent", (await f.batch("sent")).id, "completed", "Rebased.");
  }
  await f.advance(); await f.advance();
  assert.equal(f.sends.length, 2, "it went out twice, unchanged");
  const w = await f.working();
  assert.ok(needsYou(w, f.now()).some(i => i.kind === "capped"), `capped stays: ${needsYou(w, f.now()).map(i => i.kind)}`);
  assert.equal(mainRow(w, f.now()).group, "needs");
});

test("an outside run's stuck item stays in Needs you while the main agent works", () => {
  const w = workspace({ prs: [], runtimeBusy: true, mainBusy: "turn", outsideRun: { plugin: "Progress", title: "Checkout coupons", now: "Ticket 03", done: 2, total: 6, asks: [], outputs: [], finished: null,
    agentId: "main-agent", startedAt: iso(-30), updatedAt: iso(-1), stuck: [{ id: "blocked:T04", text: "Needs your authorization for the gateway", ticket: "Ticket 04", since: iso(-3) }] } });
  assert.deepEqual(needsYou(w, clock).map(i => i.kind), ["stuck"]);
  assert.equal(mainRow(w, clock).group, "needs");
});

// ---------- the real inbox ----------

type Box = { box: Inbox; set: (id: string, patch: Partial<AgentInfo>) => void; row: (id?: string) => Promise<InboxRow | undefined> };
/** The real inbox over a followed workspace: its main agent and a contributor, both running unless set otherwise. */
async function inboxFixture(t: any, entries: Record<string, Partial<ReturnType<typeof newEntry>>>): Promise<Box> {
  const dir = await mkdtemp(join(tmpdir(), "working-agent-inbox-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agents: AgentInfo[] = [{ ...agent("running"), pendingPermissionIds: [] }, { ...agent("running"), id: "helper", title: "Helper", pendingPermissionIds: [] }];
  const directory: Directory = { async agents() { return agents; }, async workspaces() { return [{ id: "workspace", name: "Migration rollout" }]; }, async agent(id) { return agents.find(a => a.id === id) ?? null; }, async tail() { return []; }, async clearAttention() {} };
  let now = clock;
  const box: Inbox = testStore(Inbox, dir, {
    enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: false }), directory,
    sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false },
    guard: async () => null, graceMs: 5, settleMs: 40, settleStepMs: 5, now: () => now,
    briefs: { async sink() {}, async call() { return null; }, async pr() { return null; }, async prs() { return []; } },
  });
  box.followed([workspace({ contributorAgentIds: ["helper"] })]);
  await box.store.mutate(s => { s.importedAt = iso(-90); s.lastSeen = iso(-5); s.primedAt = iso(-90); s.notifiedAt = iso(-90); for (const [id, patch] of Object.entries(entries)) s.entries[id] = { ...newEntry(id), ...patch }; });
  const row = async (id = "main-agent") => { now += 10 * 60_000; await box.refreshDirectory(); return (await box.list()).rows.find(r => r.agentId === id); };
  return { box, set: (id, patch) => Object.assign(agents.find(a => a.id === id)!, patch), row };
}
const card = (kind: "decision" | "review", ask: string) => briefSchema.parse({ id: `brief:${kind}`, turnId: "t", source: "agent", kind, ask, at: iso(-30), sourceLine: null });
const reasonsOf = (r: { needs: InboxRow["needs"] } | null | undefined) => r?.needs?.reasons.map(x => x.reason) ?? [];
const stored = async (box: Inbox, id = "main-agent") => (await box.store.snapshot()).entries[id]!;

test("signing off a working agent's ask leaves the flags it couldn't show, and they come back when the turn ends", async t => {
  const f = await inboxFixture(t, { "main-agent": { needs: needsOf("finished", "pr_merged"), brief: card("decision", "Pick the rollout order") } });
  const shown = (await f.row())!;
  assert.deepEqual(reasonsOf(shown), ["finished"], "the decision shows; the merge waits");
  await f.box.act({ action: "sign_off", agentIds: ["main-agent"], seqs: { "main-agent": shown.seq } });
  assert.deepEqual(reasonsOf(await stored(f.box)), ["pr_merged"]);
  assert.equal((await stored(f.box)).brief?.state, "signed", "the card they saw is signed off");
  assert.equal((await f.row())?.needs, null, "nothing left to show while it works");
  f.set("main-agent", { status: "idle" });
  assert.deepEqual(reasonsOf(await f.row()), ["pr_merged"], "the merge they never saw comes back");
});

test("signing off keeps a card the row held back open, a Dismiss doesn't remember it, and Undo restores the row", async t => {
  const f = await inboxFixture(t, { "main-agent": { needs: needsOf("finished", "ci", "error"), brief: card("review", "Review #1") } });
  // The turn started after the old finish and before the failure, which is this run's own.
  f.set("main-agent", { lastUserMessageAt: iso(-29) });
  const shown = (await f.row())!;
  assert.deepEqual([reasonsOf(shown), shown.brief], [["error"], null]);
  for (const dismissed of [false, true]) {
    await f.box.act({ action: "sign_off", agentIds: ["main-agent"], ...(dismissed ? { dismissed } : {}) });
    const e = await stored(f.box);
    assert.deepEqual([reasonsOf(e), e.brief?.state, e.dismissedAsk ?? null], [["finished", "ci"], "open", null]);
    await f.box.act({ action: "undo", agentIds: ["main-agent"] });
    assert.deepEqual(reasonsOf(await stored(f.box)), ["finished", "ci", "error"]);
  }
});

test("Sign off all and its Undo keep and restore what a working agent's row held back", async t => {
  const f = await inboxFixture(t, { "main-agent": { needs: needsOf("finished", "ci"), brief: card("decision", "Pick one") }, helper: { needs: needsOf("ci") } });
  await f.row();
  await f.box.act({ action: "sign_off", agentIds: ["main-agent", "helper"] });
  assert.deepEqual([reasonsOf(await stored(f.box)), reasonsOf(await stored(f.box, "helper"))], [["ci"], []]);
  await f.box.act({ action: "batch_undo" });
  assert.deepEqual([reasonsOf(await stored(f.box)), reasonsOf(await stored(f.box, "helper"))], [["finished", "ci"], ["ci"]]);
});

test("an idle agent's sign-off clears everything, as before", async t => {
  const f = await inboxFixture(t, { "main-agent": { needs: needsOf("finished", "ci", "pr_merged") } });
  f.set("main-agent", { status: "idle" });
  await f.row();
  await f.box.act({ action: "sign_off", agentIds: ["main-agent"] });
  assert.equal((await stored(f.box)).needs, null);
});

// ---------- only the main agent's row ----------

test("a running contributor's row is never gated", async t => {
  const f = await inboxFixture(t, { helper: { needs: needsOf("ci", "pr_merged") }, "main-agent": { needs: needsOf("ci") } });
  const helper = (await f.row("helper"))!;
  assert.deepEqual([reasonsOf(helper), helper.leads], [["ci", "pr_merged"], undefined]);
  assert.deepEqual(rowViolations(helper, clock), []);
  assert.equal((await f.row())!.needs, null, "the main agent's own PR flag waits");
});

test("a running contributor never takes the idle main agent's open item out of Home", () => {
  const w = workspace({ questions: [question], contributorAgentIds: ["helper"] });
  for (const needs of [null, needsOf("pr_merged")]) {
    const rows = [row({ agentId: "helper", title: "Helper", needs })];
    const shown = [...buildHome({ rows, tracked: [w], paseo: [], now: clock }).byKey.values()];
    assert.ok(shown.some(s => s.key === "ws:workspace" && s.group === "needs" && s.word === "Question"), `the question stays: ${shown.map(s => `${s.key} ${s.group} ${s.word}`)}`);
    assert.ok(shown.some(s => s.key === "agent:helper"), "beside the contributor's own row");
  }
  // With nothing open, the contributor's row still stands for the workspace.
  const quiet = [...buildHome({ rows: [row({ agentId: "helper" })], tracked: [workspace({ prs: [], contributorAgentIds: ["helper"] })], paseo: [], now: clock }).byKey.values()];
  assert.deepEqual(quiet.map(s => s.key), ["agent:helper"]);
});

// ---------- an open prompt holds nothing back ----------

test("Home: a row on its permission prompt isn't held back by a record that still reads the turn", () => {
  const w = workspace({ prs: [ready], runtimeBusy: true, mainBusy: "turn" });
  const r = row({ needs: needsOf("permission"), awaitingPermission: true });
  assert.ok(home([r], w).badges.some(b => b.text === "Merge ready"));
});

test("a main agent's permission prompt reads on its record at once; another agent's doesn't", async t => {
  const dir = await mkdtemp(join(tmpdir(), "working-agent-prompt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = testStore(Store, dir);
  await store.mutate(s => { s.workspaces.push(workspace({ prs: [ready], contributorAgentIds: ["helper"], runtimeBusy: true, mainBusy: "turn" })); });
  const get = async () => (await store.snapshot()).workspaces[0]!;
  assert.equal(await permissionChanged(store, { id: "helper" }, true), null);
  assert.ok(!needsYou(await get(), clock).some(i => i.kind === "merge"));
  assert.equal(await permissionChanged(store, { id: "main-agent" }, true), "workspace");
  assert.deepEqual([(await get()).mainBusy, (await get()).runtimeBusy, (await get()).runtimeReason], ["permission", false, PERMISSION_REASON]);
  assert.ok(needsYou(await get(), clock).some(i => i.kind === "merge"), "the workspace view offers Merge");
  assert.deepEqual(violations(await get(), clock), []);
  assert.equal(await permissionChanged(store, { id: "main-agent" }, false), "workspace", "answered: the workspace to observe again");
});
