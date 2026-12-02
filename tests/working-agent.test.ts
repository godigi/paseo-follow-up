import { testStore, rm } from "./support/store-temp-dir";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Gateway, type Runtime } from "../server/engine";
import { Store } from "../server/store";
import { dismissItem, undoDismissItem } from "../server/dismiss";
import { controlWorkspace } from "../server/agent-actions";
import { permissionChanged, turnStarted } from "../server/turn-events";
import { activeNeeds, allNeeds, needsYou, workspaceSnoozed, type NeedItem } from "../shared/attention";
import { buildHome } from "../shared/home";
import { DEVELOPER } from "../shared/actor";
import { isMoot } from "../shared/errors";
import { emptyReviewerConfig, setReviewerConfig } from "../shared/reviewers";
import { PERMISSION_REASON } from "../shared/send-decision";
import { messageStrip, WAITS_ON_YOU } from "../shared/task-rows";
import { INVARIANTS, violations } from "../shared/status-invariants";
import type { Batch, Obligation, Workspace } from "../shared/model";
import type { Question } from "../shared/questions";
import { queueEngine } from "./support/queue";
import { clock, pr, snapshot, workspace } from "./fixtures";

/**
 * a-working-agents-actions-wait: while the main agent's turn runs, its workspace's Merge, Add reviewers and Send wait
 * for the turn to end (shared/working-gate.ts). Everything else shows, and nothing removes an item while it waits.
 */
const iso = (min = 0) => new Date(clock + min * 60_000).toISOString();

const question: Question = { id: "Q1", askedBy: "main-agent", askedAt: iso(-5), title: "Which rollout order", question: "Backend first or web first?", options: [], mode: "continue", big: false, answer: null, closed: null } as never;
const batch = (id: string, kind: "conflict" | "completion", state: Batch["state"]): Batch => ({
  id, messageId: "m", attempts: 1, result: "", recipientAgentId: null, contextPath: null, activityAt: null, acknowledgmentError: null, recoveryHandoffs: [],
  tasks: [{ key: `${kind}:example/app#9`, kind, target: kind === "completion" ? "workspace" : "example/app#9", title: `Task ${kind}`, fingerprint: "f" }],
  state, createdAt: iso(-10), sentAt: state === "pending" ? null : iso(-8), settledAt: null,
});
const decision: Obligation = { id: "o1", title: "Pick a region", status: "blocked", afterPrs: [], evidence: "", ask: "Which region?", enable_follow_up: false, revision: 0 };
const ready = pr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "READY_TO_MERGE" }) });
const unreviewed = pr({ key: "example/app#3", number: 3, snapshot: snapshot({ prWorkflow: "github", mergeStateStatus: "BLOCKED", reviewers: { author: "agent-author", requested: [], teams: [], reviewed: [], complete: true } }) });
const heldTask = (held: "capped" | "person", n: number) => ({ held, task: { key: `checks:example/app#${n}`, kind: "checks" as const, target: `example/app#${n}`, title: `Fix checks on #${n}`, fingerprint: "f" } });
const stuckRun = { plugin: "Progress", title: "Checkout coupons", now: "Ticket 03", done: 2, total: 6, asks: [], outputs: [], finished: null,
  agentId: "main-agent", startedAt: iso(-30), updatedAt: iso(-1), stuck: [{ id: "blocked:T04", text: "Needs your authorization for the gateway", ticket: "Ticket 04", since: iso(-3) }] };
/** One of every kind of Needs-you item a workspace can hold at once. */
const loaded = (patch: Partial<Workspace> = {}) => workspace({
  prs: [ready, unreviewed], obligations: [decision], questions: [question], hold: "Paused by you",
  batches: [batch("stuck", "conflict", "blocked"), batch("queued", "conflict", "pending"), batch("finish", "completion", "pending")],
  heldTasks: [heldTask("capped", 4), heldTask("person", 5)], outsideRun: stuckRun,
  prActions: [{ id: "a", kind: "request_reviewers", prs: ["example/app#6"], heads: {}, createdAt: iso(-3), state: "uncertain", result: "No confirmation" }],
  undelivered: [{ id: "u", agentTitle: "Reader", state: "failed", reason: "The conversation is gone" }],
  ...patch,
} as never);
const reviewers = (t: { after: (f: () => void) => void }) => { setReviewerConfig({ ...emptyReviewerConfig(), repos: { "example/app": [{ login: "reviewer", name: "Reviewer" }] } }); t.after(() => setReviewerConfig(emptyReviewerConfig())); };

const kinds = (items: readonly NeedItem[]) => [...new Set(items.map(i => i.kind))].sort();
const WAIT = ["merge", "reviewers", "send"];
const working = { runtimeBusy: true, mainBusy: "turn" as const };

test("while the main agent's turn runs, only Merge, Add reviewers and Send wait", t => {
  reviewers(t);
  const all = kinds(needsYou(loaded(), clock));
  for (const kind of [...WAIT, "retry", "capped", "stuck", "question", "decision", "person", "hold", "check", "message"]) assert.ok(all.includes(kind as never), `the fixture asks for ${kind}: ${all}`);
  // A record no refresh has read yet counts the workspace's busy as the main agent's turn.
  for (const patch of [working, { runtimeBusy: true }]) {
    const w = loaded(patch);
    assert.deepEqual(kinds(needsYou(w, clock)), all.filter(k => !WAIT.includes(k)), JSON.stringify(patch));
    assert.deepEqual(kinds(activeNeeds(w, clock)), kinds(needsYou(w, clock)), "every count follows");
    assert.deepEqual(kinds(allNeeds(w, clock)), all, "the record still lists them");
  }
  for (const patch of [{ runtimeBusy: true, backgroundBusy: true, mainBusy: null }, { backgroundBusy: true, mainBusy: "jobs" as const }, { mainBusy: "permission" as const }, { mainBusy: "guard" as const }, { runtimeBusy: true, mainBusy: "compacting" as const }])
    assert.deepEqual(kinds(needsYou(loaded(patch), clock)), all, `not a turn: ${JSON.stringify(patch)}`);
  assert.deepEqual(violations(loaded({ ...working, heldTasks: [] }), clock), []);
  assert.ok(INVARIANTS.some(i => i.id === "a-working-agents-actions-wait"));
});

test("Home: a workspace with only an approved PR leaves Needs you for the turn, and comes back", () => {
  const home = (w: Workspace) => [...buildHome({ rows: [], tracked: [w], paseo: [], now: clock }).byKey.values()].find(s => s.workspaceId === w.id)!;
  assert.equal(home(workspace({ prs: [ready], ...working })).group, "running");
  assert.equal(home(workspace({ prs: [ready], runtimeBusy: false, mainBusy: null })).group, "needs");
});

test("the strip keeps a Send that waits on the developer while the turn runs, and says why", () => {
  const w = workspace({ prs: [pr()], batches: [batch("queued", "conflict", "pending")] });
  assert.deepEqual([messageStrip(w, clock)!.reason, messageStrip(w, clock)!.sendNow], [WAITS_ON_YOU, false], "idle: Needs you carries it");
  const busy = messageStrip({ ...w, ...working }, clock)!;
  assert.doesNotMatch(busy.reason, /Needs\s+you/);
  assert.match(busy.reason, /Auto-send is off here/);
  assert.equal(busy.sendNow, true);
  assert.equal(messageStrip({ ...w, ...working, hold: "Paused by you" }, clock)!.sendNow, false, "where the server would refuse it, no Send");
  const paused = messageStrip({ ...w, ...working, enable_auto_sends: true, hold: "Paused by you" }, clock)!;
  assert.deepEqual([paused.reason, paused.sendNow], ["paused until you resume", false]);
});

// ---------- nothing removes an item while it waits ----------

test("Dismiss refuses an item that waits for the turn, and takes it once the turn ends", t => {
  reviewers(t);
  const w = loaded({ ...working, hold: null });
  const waiting = allNeeds(w, clock).filter(i => WAIT.includes(i.kind));
  assert.deepEqual(kinds(waiting), WAIT);
  for (const item of waiting) {
    assert.throws(() => dismissItem(w, item.key, DEVELOPER, clock), (e: Error) => /waits for the main agent's turn to end/.test(e.message) && !isMoot(e), item.key);
  }
  assert.deepEqual(w.dismissed ?? [], []);
  Object.assign(w, { runtimeBusy: false, mainBusy: null });
  dismissItem(w, waiting[0]!.key, DEVELOPER, clock);
  assert.equal(w.dismissed!.length, 1);
});

test("a Dismiss or Undo during a turn leaves a waiting item's own record as it was", () => {
  const w = workspace({ prs: [ready], obligations: [decision] });
  const merge = needsYou(w, clock).find(i => i.kind === "merge")!;
  dismissItem(w, merge.key, DEVELOPER, clock);
  Object.assign(w, working);
  const ask = needsYou(w, clock).find(i => i.kind === "decision")!;
  dismissItem(w, ask.key, DEVELOPER, clock);
  assert.deepEqual(w.dismissed!.map(d => d.key).sort(), [ask.key, merge.key].sort(), "the Merge dismissed before the turn is still dismissed");
  undoDismissItem(w, ask.key, DEVELOPER);
  Object.assign(w, { runtimeBusy: false, mainBusy: null });
  assert.deepEqual(kinds(needsYou(w, clock)), ["decision"]);
  // Undo of the Merge's dismissal during a turn: it returns when the turn ends.
  Object.assign(w, working);
  undoDismissItem(w, merge.key, DEVELOPER);
  Object.assign(w, { runtimeBusy: false, mainBusy: null });
  assert.deepEqual(kinds(needsYou(w, clock)), ["decision", "merge"]);
});

test("Later set during a turn never covers what waits: the item shows when the turn ends", () => {
  const state = { version: 1 as const, workspaces: [workspace({ prs: [ready], obligations: [decision], ...working })] };
  const w = controlWorkspace(state, { workspaceId: "workspace", snooze: { until: "next-event" } }, clock);
  assert.ok(workspaceSnoozed(w, needsYou(w, clock), clock));
  const idle = { ...w, runtimeBusy: false, mainBusy: null };
  assert.ok(!workspaceSnoozed(idle, needsYou(idle, clock), clock), "Merge is back, outside the Later");
  assert.ok(kinds(activeNeeds(idle, clock)).includes("merge"));
});

test("Later set before a turn still stands after it", () => {
  const state = { version: 1 as const, workspaces: [workspace({ prs: [ready], obligations: [decision] })] };
  const w = controlWorkspace(state, { workspaceId: "workspace", snooze: { until: "next-event" } }, clock);
  for (const patch of [working, { runtimeBusy: false, mainBusy: null }]) { const at = { ...w, ...patch }; assert.deepEqual(activeNeeds(at, clock), [], JSON.stringify(patch)); }
});

// ---------- what is stuck stays ----------

/** The real engine over one workspace, with a runtime the test sets. */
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
  const get = async () => (await store.snapshot()).workspaces[0]!;
  const advance = async (ms = 61_000) => { now += ms; await engine.tick(); };
  /** The main agent starts a turn of its own, and Follow-up observes it. */
  const turn = async () => { runtime = { busy: true, reason: null, archived: false, mainBusy: "turn" }; await advance(1_000); return get(); };
  const found = async (state: Batch["state"]) => (await get()).batches.find(b => b.state === state)!;
  return { engine, store, sends, get, advance, turn, found, now: () => now };
}

test("a Done check the agent acknowledged blocked keeps Retry in Needs you during a turn", async t => {
  const f = await engineFixture(t, workspace({ prs: [pr({ snapshot: snapshot({ state: "MERGED", mergedAt: iso(-60) }) })] }));
  await f.advance(0);
  await f.engine.sendPending("workspace", (await f.found("pending")).id);
  await f.engine.acknowledge("main-agent", (await f.found("sent")).id, "blocked", "Only you can publish the release evidence.");
  const w = await f.turn();
  assert.ok(needsYou(w, f.now()).some(i => i.kind === "retry"), `Retry stays: ${needsYou(w, f.now()).map(i => i.kind)}`);
  assert.deepEqual(violations(w, f.now()), []);
});

test("a capped repair stays in Needs you during a turn", async t => {
  const f = await engineFixture(t, workspace({ enable_auto_sends: true, prs: [pr({ snapshot: snapshot({ conflict: true }) })] }));
  await f.advance(0);
  for (let send = 0; send < 2; send++) {
    await f.advance(); await f.advance();
    await f.engine.acknowledge("main-agent", (await f.found("sent")).id, "completed", "Rebased.");
  }
  await f.advance(); await f.advance();
  assert.equal(f.sends.length, 2, "it went out twice, unchanged");
  const w = await f.turn();
  assert.ok(needsYou(w, f.now()).some(i => i.kind === "capped"), `capped stays: ${needsYou(w, f.now()).map(i => i.kind)}`);
});

// ---------- the turn's start, and a permission prompt, which isn't a turn ----------

test("a main agent's turn start names its workspace to observe at once; another agent's doesn't", async t => {
  const dir = await mkdtemp(join(tmpdir(), "working-agent-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = testStore(Store, dir);
  await store.mutate(s => { s.workspaces.push(workspace({ contributorAgentIds: ["helper"] })); });
  assert.equal((await turnStarted(store, { id: "main-agent", workspaceId: "workspace" }, "t1")).led, "workspace");
  assert.equal((await turnStarted(store, { id: "helper", workspaceId: "workspace" }, "t2")).led, null);
});

test("a main agent's permission prompt reads on its record at once; another agent's doesn't", async t => {
  const dir = await mkdtemp(join(tmpdir(), "working-agent-prompt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = testStore(Store, dir);
  await store.mutate(s => { s.workspaces.push(workspace({ prs: [ready], contributorAgentIds: ["helper"], ...working })); });
  const get = async () => (await store.snapshot()).workspaces[0]!;
  assert.equal(await permissionChanged(store, { id: "helper" }, true), null);
  assert.ok(!needsYou(await get(), clock).some(i => i.kind === "merge"));
  assert.equal(await permissionChanged(store, { id: "main-agent" }, true), "workspace");
  const w = await get();
  assert.deepEqual([w.mainBusy, w.runtimeBusy, w.runtimeReason], ["permission", false, PERMISSION_REASON]);
  assert.ok(needsYou(w, clock).some(i => i.kind === "merge"), "a prompt isn't a turn");
  assert.deepEqual(violations(w, clock), []);
  assert.equal(await permissionChanged(store, { id: "main-agent" }, false), "workspace", "answered: the workspace to observe again");
});
