import { testStore, rm } from "./support/store-temp-dir";
import test from "node:test";
import { queueEngine } from "./support/queue";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Runtime, type Gateway } from "../server/engine";
import { Store } from "../server/store";
import { updateObligation, waitNote } from "../server/obligations";
import { syncTaskQuestions } from "../server/questions";
import { controlWorkspace } from "../server/agent-actions";
import { messageText } from "../server/tasks";
import type { Obligation, Snapshot, Workspace } from "../shared/model";
import { liveLine, needsYou } from "../shared/attention";
import { taskSummary, taskViewRows, summaryParts } from "../shared/task-view";
import { taskStatus } from "../shared/task-status";
import { nowOf } from "../shared/now";
import { repairRows } from "../shared/task-rows";
import { violations, INVARIANTS } from "../shared/status-invariants";
import { WAIT_STALE_HOURS, WAIT_STALE_MS } from "../shared/waiting";
import { listEntry, type ListWorkspace } from "../shared/list";
import { HISTORY_KEPT } from "../shared/history";
import { clock, workspace, pr, snapshot } from "./fixtures";

// a-waiting-item-names-its-blocker. A waiting task didn't say who or what it waited on, or for how long. Work that
// really waited on the developer ("apply this data change before deploying") sat under Waiting and never reached Needs
// you, while a part that waited on a reviewer agent was filed in Needs you as waiting on a person, because Follow-up
// had no way to be told it was an agent.

const HOUR = 3_600_000;
const reviewerLive = { reviewer: { title: "Reviewer", state: "idle" as const } };
const base = (patch: Partial<Workspace> = {}) => workspace({ prs: [pr()], taskAgents: reviewerLive, ...patch });
const write = (w: Workspace, input: Record<string, unknown>, now = clock) =>
  updateObligation(w, { title: "Review the migration", status: "waiting", caller: "main-agent", now, ...input } as Parameters<typeof updateObligation>[1]);
const row = (w: Workspace, o: Obligation, now = clock) => taskViewRows(w, w.taskAgents, now).find(r => r.o.id === o.id)!;
const check = (w: Workspace, now = clock) => INVARIANTS.find(i => i.id === "a-waiting-item-names-its-blocker")!.check(w, now);

test("the stale bound for a wait on an agent or CI is 12 hours", () => {
  assert.equal(WAIT_STALE_HOURS, 12);
  assert.equal(WAIT_STALE_MS, 12 * HOUR);
});

test("a wait on the developer is a real ask in Needs you, never a waiting task", () => {
  const w = base();
  assert.throws(() => write(w, { waitingOn: { kind: "developer" } }), /ask/i, "it needs the words the developer reads");
  assert.equal(w.obligations.length, 0, "a refused write adds nothing");
  const o = write(w, { title: "Data change before the deploy", waitingOn: { kind: "developer" }, ask: "Apply the data change before deploying.", need: "action" });
  assert.equal(o.status, "blocked");
  assert.equal(o.ask, "Apply the data change before deploying.");
  assert.equal(o.waitingOn, undefined);
  assert.ok(needsYou(w, clock).some(i => i.kind === "decision" && i.obligationId === o.id), "in Needs you at once");
  syncTaskQuestions(w, clock);
  assert.ok(needsYou(w, clock).some(i => i.kind === "question"), "and as its card");
  assert.equal(row(w, o).kind, "needs-you");
  assert.equal(check(w), null);
});

test("a wait on an agent stays out of Needs you and names the agent on the task row, the status, the live line and the agent line", () => {
  const w = base();
  const o = write(w, { waitingOn: { kind: "agent", agentId: "reviewer", label: "the review agent" } });
  syncTaskQuestions(w, clock);
  assert.deepEqual(needsYou(w, clock).filter(i => i.kind === "decision" || i.kind === "question" || i.kind === "person"), []);
  assert.equal(row(w, o).meta, "Waiting on Reviewer", "the agent's Paseo title");
  assert.equal(taskStatus(o, w, w.taskAgents, clock).text, "Waiting on Reviewer");
  assert.equal(liveLine(w, clock).text, "Review the migration · waiting on Reviewer");
  const n = nowOf(w, { agentId: "main-agent", role: "main", status: "idle" }, clock);
  assert.equal(n.state.text, "Waiting on Reviewer");
  assert.equal(n.waitingOn, "Reviewer");
  assert.equal(n.needs, null);
  assert.equal(row({ ...w, taskAgents: {} }, o).meta, "Waiting on the review agent", "unknown to Paseo: the agent's own words");
  assert.equal(row({ ...w, taskAgents: { reviewer: { title: "Reviewer", state: "archived" } } }, o).meta, "Waiting on Reviewer (archived)");
  assert.equal(check(w), null);
});

test("a wait on CI or a date names it, and the date is when the task comes due", () => {
  const w = base();
  const ci = write(w, { title: "Smoke the preview", waitingOn: { kind: "ci" }, afterPrs: ["example/app#1"] });
  assert.equal(row(w, ci).meta, "Waiting on CI for #1");
  const build = write(w, { title: "Publish the image", waitingOn: { kind: "ci", label: "the nightly build" } });
  assert.equal(row(w, build).meta, "Waiting on CI · the nightly build");
  const date = write(w, { title: "Rotate the sample data", waitingOn: { kind: "date", until: "2026-01-09" } });
  assert.equal(row(w, date).meta, "Waiting until Jan 9");
  assert.equal(date.recheckAt, "2026-01-09T00:00:00.000Z");
  assert.equal(row(w, date, clock + 6 * 24 * HOUR).kind, "blocked", "a date still ahead is never stale");
  assert.equal(row(w, date, Date.parse("2026-01-10T00:00:00Z")).kind, "due");
  assert.equal(check(w), null);
});

test("waitingOn is checked: it goes with waiting, an agent is named, a date has its day; leaving waiting drops it", () => {
  const w = base();
  assert.throws(() => write(w, { status: "pending", waitingOn: { kind: "ci" } }), /status=waiting/);
  assert.throws(() => write(w, { waitingOn: { kind: "agent" } }), /agentId or label/);
  assert.throws(() => write(w, { waitingOn: { kind: "date" } }), /until/);
  assert.throws(() => write(w, { waitingOn: { kind: "date", until: "soon" } }), /until/);
  assert.throws(() => write(w, { waitingOn: { kind: "ci", agentId: "reviewer" } }), /agentId/);
  const o = write(w, { waitingOn: { kind: "agent", agentId: "reviewer" } });
  write(w, { id: o.id });
  assert.equal(o.waitingOn?.kind, "agent", "a waiting update that leaves it out keeps it");
  write(w, { id: o.id, status: "working" });
  assert.equal(o.waitingOn, undefined);
});

test("a waiting task that names nothing tells the agent to name it, once, in the reply", () => {
  const w = base();
  const o = write(w, {});
  assert.match(waitNote(o)!, /waitingOn/);
  assert.equal(waitNote(write(w, { title: "Check the alert copy", waitingOn: { kind: "ci" } })), undefined);
  assert.equal(waitNote(write(w, { title: "Read the staging alerts", afterPrs: ["example/app#1"] })), undefined, "its PRs name it");
});

test("no progress for 12 hours marks a wait on an agent or CI stale; real progress starts the count again", () => {
  const w = base();
  const o = write(w, { waitingOn: { kind: "agent", agentId: "reviewer" }, evidence: "Asked for a review." });
  assert.equal(row(w, o, clock + 11 * HOUR).kind, "blocked");
  assert.equal(row(w, o, clock + 12 * HOUR).kind, "stalled");
  assert.equal(row(w, o, clock + 13 * HOUR).meta, "Stale · waiting on Reviewer · no progress in 12h");
  assert.deepEqual(summaryParts(taskSummary(w, clock + 13 * HOUR)), { neutral: "1 open", stale: "1 stale" }, "stale, not due");
  assert.equal(liveLine(w, clock + 13 * HOUR).text, "Review the migration · stale, waiting on Reviewer");
  assert.equal(row({ ...w, taskAgents: { reviewer: { title: "Reviewer", state: "working" } } }, o, clock + 13 * HOUR).kind, "blocked", "the agent it waits on is at work");
  write(w, { id: o.id, evidence: "Asked for a review." }, clock + 10 * HOUR);
  assert.equal(row(w, o, clock + 12 * HOUR).kind, "stalled", "the same words again aren't progress");
  write(w, { id: o.id, evidence: "Review started: 2 of 5 files read." }, clock + 12 * HOUR);
  assert.equal(row(w, o, clock + 13 * HOUR).kind, "blocked");
  assert.equal(check(w, clock + 13 * HOUR), null);
});

test("the agent line and the live line name the same wait: a stale one first", () => {
  const w = base();
  write(w, { title: "Smoke the preview", waitingOn: { kind: "ci" } }, clock + 12 * HOUR);
  write(w, { title: "Review the migration", waitingOn: { kind: "agent", agentId: "reviewer" } }, clock);
  assert.match(liveLine(w, clock + 13 * HOUR).text, /stale, waiting on Reviewer/);
  assert.equal(nowOf(w, { agentId: "main-agent", role: "main", status: "idle" }, clock + 13 * HOUR).state.text, "Stale · waiting on Reviewer · no progress in 12h");
});

// ---------- a repair that waits on an agent ----------

const PR = "acme/app#12";
const thread = (id: string, at: string) => ({ id, updatedAt: at });
const review = (threads: { id: string; updatedAt: string }[], patch: Partial<Snapshot> = {}) => snapshot({ threads, ...patch });
const T1 = thread("t1", "2026-01-01T09:00:00Z");

async function fixture(t: any) {
  const w = workspace({ enable_auto_sends: true, prs: [pr({ key: PR, repo: "acme/app", number: 12, snapshot: review([T1]) })] });
  const root = await mkdtemp(join(tmpdir(), "follow-wait-"));
  const store = testStore(Store, root); await store.mutate(s => { s.workspaces.push(w); });
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = clock; const runtime: Runtime = { busy: false, reason: null, archived: false, backgroundBusy: false, mainBusy: null, taskAgents: reviewerLive };
  const observations = new Map<string, Snapshot>(w.prs.map(p => [p.key, p.snapshot!]));
  const sends: string[] = [];
  const gateway: Gateway = { prepareRecovery: async () => ({ agentId: "recovery", contextPath: "/fixture/recovery.json" }), observe: async () => ({ ...runtime }),
    send: async (_w, _b, text) => { sends.push(text); }, label: async () => {}, arrived: async () => null, recoveryRuntime: async () => ({ busy: false, reason: null }) };
  const github = { observe: async (prs: any[]) => new Map(prs.map(p => [p.key, { snapshot: { ...observations.get(p.key)!, observedAt: new Date(now).toISOString() }, error: null }])) };
  const engine = new Engine(store, github, gateway, () => now);
  await queueEngine(engine, gateway, root);
  const get = async () => (await store.snapshot()).workspaces[0]!;
  const step = async (ms = 61_000) => { now += ms; await engine.tick(); now += 61_000; await engine.tick(); };
  await step(0);
  const first = (await get()).batches.find(b => b.state === "sent")!;
  assert.ok(first, "the review went out");
  return { engine, store, sends, get, step, runtime, first, now: () => now, observe: (s: Snapshot) => observations.set(PR, s) };
}
const calm = (w: Workspace, now: number) => needsYou(w, now).filter(i => ["person", "retry", "capped"].includes(i.kind));

test("an agent is never a person: a repair blocked on a reviewer agent waits outside Needs you, by name", async t => {
  const f = await fixture(t);
  await assert.rejects(f.engine.acknowledge("main-agent", f.first.id, "blocked", "The review agent must re-review.", undefined, true, undefined, "reviewer"), /isn't a person/);
  await assert.rejects(f.engine.acknowledge("main-agent", f.first.id, "in_progress", "On it.", undefined, undefined, undefined, "reviewer"), /waitingOn/);
  await f.engine.acknowledge("main-agent", f.first.id, "blocked", "The review agent must re-review.", undefined, undefined, undefined, "reviewer");
  await f.step(); await f.step(); await f.step();
  let w = await f.get();
  assert.deepEqual(calm(w, f.now()), []);
  assert.equal(f.sends.length, 1, "nothing is sent again while the same condition waits on that agent");
  assert.deepEqual(repairRows(w, 20, f.now()).open.map(r => [r.state, r.text]), [["agent", "Waiting on Reviewer"]]);
  assert.equal(liveLine(w, f.now()).text, "#12 review feedback · waiting on Reviewer");
  assert.deepEqual(violations(w, f.now()), []);
  assert.equal(repairRows(w, 20, f.now() + WAIT_STALE_MS).open[0]!.text, "Stale · waiting on Reviewer · no progress in 12h");
  assert.equal(liveLine(w, f.now() + WAIT_STALE_MS).text, "#12 review feedback · stale, waiting on Reviewer");
  // The condition changes (the reviewer answered): it goes to the agent again.
  f.observe(review([thread("t1", "2026-01-01T11:00:00Z")]));
  await f.step(10 * 60_000);
  assert.equal(f.sends.length, 2);
});

test("the list copy keeps the batch a held wait reads, however much settled after it", async t => {
  const f = await fixture(t);
  await f.engine.acknowledge("main-agent", f.first.id, "blocked", "The review agent must re-review.", undefined, undefined, undefined, "reviewer");
  await f.step();
  const w = await f.get();
  const later = Array.from({ length: HISTORY_KEPT + 5 }, (_, i) => ({ ...w.batches.find(b => b.id === f.first.id)!, id: `later-${i}`, agentOnly: undefined, waitingOnAgent: undefined, tasks: [], settledAt: new Date(f.now() + (i + 1) * 1000).toISOString() }));
  const listed = listEntry({ ...w, batches: [...w.batches, ...later] }) as ListWorkspace;
  assert.deepEqual(repairRows(listed as Workspace, 20, f.now()).open.map(r => r.text), ["Waiting on Reviewer"]);
});

test("a repair waiting on an agent goes back on Hand back, and when that agent is archived", async t => {
  for (const release of ["hand-back", "archived"] as const) {
    const f = await fixture(t);
    await f.engine.acknowledge("main-agent", f.first.id, "blocked", "The review agent must re-review.", undefined, undefined, undefined, "reviewer");
    await f.step();
    assert.equal(f.sends.length, 1);
    if (release === "hand-back") await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", retryTask: `review:${PR}` }, f.now()); });
    else f.runtime.taskAgents = { reviewer: { title: "Reviewer", state: "archived" } };
    await f.step(); await f.step();
    assert.equal(f.sends.length, 2, release);
  }
});

test("a part that waits on an agent is not a person item; the next message leaves it to that agent", async t => {
  const f = await fixture(t);
  await f.engine.acknowledge("main-agent", f.first.id, "in_progress", "Fixing thread 1.", undefined, undefined, "The naming thread is the review agent's call.", "reviewer");
  let w = await f.get();
  assert.deepEqual(calm(w, f.now()), []);
  assert.match(messageText(w, { tasks: f.first.tasks }), /Leave this part to Reviewer: "The naming thread is the review agent's call\."/);
  assert.doesNotMatch(messageText(w, { tasks: f.first.tasks }), /for a person/);
  // An in-progress answer that names no part carries it over, agent included.
  f.observe(review([T1, thread("t2", "2026-01-01T10:30:00Z")]));
  await f.step(40 * 60_000);
  const second = (await f.get()).batches.find(b => b.state === "sent")!;
  await f.engine.acknowledge("main-agent", second.id, "in_progress", "Still on it.");
  w = await f.get();
  assert.equal(w.batches.find(b => b.id === second.id)!.waitingOnAgent, "reviewer");
  assert.deepEqual(calm(w, f.now()), []);
});
