import { testStore, tempDir } from "./support/store-temp-dir";
import test from "node:test";
import { queueEngine } from "./support/queue";
import assert from "node:assert/strict";
import { Engine, type Runtime, type Gateway } from "../server/engine";
import { Store } from "../server/store";
import type { Snapshot, Workspace } from "../shared/model";
import { needsYou } from "../shared/attention";
import { INVARIANTS, violations } from "../shared/status-invariants";
import { repairRows } from "../shared/task-rows";
import { controlWorkspace } from "../server/agent-actions";
import { DEVELOPER } from "../shared/actor";
import { clock, workspace, pr, snapshot } from "./fixtures";

// A check that fails on purpose (a redesign in progress, a review that blocks until the new design lands): the agent
// answered it, and every new push made the same repair again, because a failing-checks condition was told by its head
// commit as well as its checks. Invariant a-failing-check-left-to-a-person-outlives-a-push.

const KEY = "checks:example/app#1";
const WHY = "design-review blocks on purpose until the new design lands; nothing for an agent to fix.";

/** The PR on one commit, with these required checks failing and passed; `pending`: some required check hasn't reported yet. */
const on = (head: string, failedChecks: string[], pending = false, passedChecks: string[] = []) => snapshot({ head, failedChecks, passedChecks, checksPending: pending, checksRunning: pending });
const SECOND = "checks:example/app#2";

async function fixture(t: any, first: Snapshot = on("head-1", ["design-review"]), second?: Snapshot) {
  const w: Workspace = workspace({ enable_auto_sends: true, prs: [pr({ snapshot: first }), ...(second ? [pr({ key: "example/app#2", number: 2, snapshot: second })] : [])] });
  const shown = new Map<string, Snapshot | null>(w.prs.map(p => [p.key, p.snapshot]));
  const root = await tempDir(t, "follow-expected-");
  const store = testStore(Store, root); await store.mutate(s => { s.workspaces.push(w); });
  let now = clock; const state: Runtime = { busy: false, reason: null, archived: false };
  const sends: string[] = [];
  const gateway: Gateway = { prepareRecovery: async () => ({ agentId: "recovery", contextPath: "/fixture/recovery.json" }), observe: async () => state,
    send: async (_w, _b, text) => { sends.push(text); }, label: async () => {}, arrived: async () => null,
    recoveryRuntime: async () => ({ busy: false, reason: null }) };
  const github = { observe: async (prs: any[]) => new Map(prs.map(p => { const s = shown.get(p.key); return [p.key, s ? { snapshot: { ...s, observedAt: new Date(now).toISOString() }, error: null } : { snapshot: null, error: "GitHub didn't answer" }]; })) };
  const engine = new Engine(store, github, gateway, () => now);
  await queueEngine(engine, gateway, root);
  const get = async () => (await store.snapshot()).workspaces[0]!;
  /** GitHub shows this now (the first PR, and the second when given); ticks past the settle, so anything due goes out. */
  const see = async (s: Snapshot | null, other?: Snapshot) => { shown.set("example/app#1", s); if (other) shown.set("example/app#2", other); now += 60_000; await engine.tick(); now += 61_000; await engine.tick(); };
  const sent = async () => (await get()).batches.find(b => b.state === "sent")!;
  const answer = async (outcome: "completed" | "blocked" = "blocked", humanOnly = true, result = WHY) => {
    await engine.acknowledge("main-agent", (await sent()).id, outcome, result, undefined, humanOnly); now += 1_000;
  };
  return { engine, store, sends, get, see, sent, answer, state, now: () => now };
}

/** The checks repair went out and the agent said only a person can move it. */
async function leftToPerson(t: any, first?: Snapshot) {
  const f = await fixture(t, first);
  await f.see(first ?? on("head-1", ["design-review"]));
  assert.equal(f.sends.length, 1, "the checks repair went out");
  await f.answer();
  await f.engine.tick();
  return f;
}

test("a failing check left to a person isn't sent again after a push, and stays in Needs you", async t => {
  const f = await leftToPerson(t);
  for (const head of ["head-2", "head-3", "head-4", "head-5"]) {
    await f.see(on(head, [], true)); // the new commit's checks are still running
    await f.see(on(head, ["design-review"]));
    const w = await f.get();
    assert.equal(f.sends.length, 1, `${head}: the same failing check isn't sent again`);
    assert.ok(!w.batches.some(b => b.state === "pending"), `${head}: nothing queued`);
    assert.deepEqual(w.heldTasks?.map(h => [h.task.key, h.held]), [[KEY, "person"]]);
    const item = needsYou(w, f.now()).find(i => i.kind === "person");
    assert.ok(item, `${head}: the developer still sees it`);
    assert.equal(item.title, "#1 waits on a person, not the agent");
    assert.equal(item.detail, WHY, "in the agent's words");
    assert.equal(item.pr?.number, 1);
    assert.equal(repairRows(w).open[0]?.text, "Needs you · waits on a person, not the agent");
    assert.deepEqual(violations(w, f.now()), []);
  }
});

test("while a new commit's checks come in one by one, a part of the set left to a person stays held", async t => {
  const f = await leftToPerson(t, on("head-1", ["design-review", "visual-diff"]));
  await f.see(on("head-2", ["visual-diff"], true));
  await f.see(on("head-2", ["design-review", "visual-diff"]));
  assert.equal(f.sends.length, 1);
});

test("a check the answer didn't cover re-arms the repair", async t => {
  const f = await leftToPerson(t);
  await f.see(on("head-2", ["design-review", "unit"]));
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1]!, /Fix required checks on example\/app#1: design-review, unit/);
});

test("once the check passes, a later failure goes out again", async t => {
  const f = await leftToPerson(t);
  await f.see(on("head-2", [], false, ["design-review"]));
  assert.ok(!needsYou(await f.get(), f.now()).some(i => i.kind === "person"), "passing ends the item");
  await f.see(on("head-3", ["design-review"]));
  assert.equal(f.sends.length, 2);
});

test("a check that passed on its own is no longer left to a person; the others still are", async t => {
  const f = await leftToPerson(t, on("head-1", ["design-review", "visual-diff"]));
  await f.see(on("head-2", ["design-review"], false, ["visual-diff"]));
  assert.equal(f.sends.length, 1, "what still fails was answered");
  await f.see(on("head-3", ["design-review", "visual-diff"]));
  assert.equal(f.sends.length, 2, "visual-diff passed since, so its failure is new");
});

test("unknown is not passed: a running or unreadable commit releases nothing", async t => {
  const f = await leftToPerson(t);
  await f.see(on("head-2", [], true));
  await f.see(null);
  await f.see(on("head-2", ["design-review"]));
  assert.equal(f.sends.length, 1);
});

/** Two checks answered in two messages, because a commit's results come in one by one. */
async function leftOneByOne(t: any) {
  const f = await leftToPerson(t);
  await f.see(on("head-2", ["visual-diff"], true));
  assert.equal(f.sends.length, 2, "a check not answered yet goes out");
  await f.answer("blocked", true, "visual-diff waits for the new baseline.");
  return f;
}

test("checks left to a person in separate answers stay held when they fail together", async t => {
  const f = await leftOneByOne(t);
  await f.see(on("head-2", ["design-review", "visual-diff"]));
  assert.equal(f.sends.length, 2);
  await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", retryTask: KEY }, f.now()); });
  await f.see(on("head-2", ["design-review", "visual-diff"]));
  assert.equal(f.sends.length, 3, "Hand back gives the agent both");
});

test("the card gives the reason of the answer about what fails now", async t => {
  const f = await leftOneByOne(t);
  await f.see(on("head-3", ["design-review"], true));
  assert.equal(needsYou(await f.get(), f.now()).find(i => i.kind === "person")?.detail, WHY);
});

test("Hand back to agent re-arms it, on a later commit too", async t => {
  const f = await leftToPerson(t);
  await f.see(on("head-2", ["design-review"]));
  await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", retryTask: KEY }, f.now()); });
  await f.see(on("head-2", ["design-review"]));
  assert.equal(f.sends.length, 2);
  assert.ok(!needsYou(await f.get(), f.now()).some(i => i.kind === "person"));
});

test("an answer given after the agent pushed cancels the repair queued for the new commit", async t => {
  const f = await fixture(t);
  await f.see(on("head-1", ["design-review"]));
  f.state.busy = true; // the agent's turn on the message
  await f.see(on("head-2", ["design-review"]));
  assert.ok((await f.get()).batches.some(b => b.state === "pending"), "the new commit queued it behind the open message");
  await f.answer();
  f.state.busy = false;
  await f.see(on("head-2", ["design-review"]));
  assert.equal(f.sends.length, 1);
  assert.ok(!(await f.get()).batches.some(b => b.state === "pending"));
});

test("without humanOnly, a new commit's failure still goes out", async t => {
  const f = await fixture(t);
  await f.see(on("head-1", ["design-review"]));
  await f.answer("completed", false, "Pushed a fix.");
  await f.see(on("head-2", ["design-review"]));
  assert.equal(f.sends.length, 2);
});

test("a record saved before checks were listed holds its own commit, as it did", async t => {
  const f = await leftToPerson(t);
  await f.store.mutate(s => { for (const b of s.workspaces[0]!.batches) for (const x of b.tasks) delete x.checks; });
  await f.see(on("head-1", ["design-review"]));
  assert.equal(f.sends.length, 1);
  await f.see(on("head-2", ["design-review"]));
  assert.equal(f.sends.length, 2);
});

test("the invariant catches a left check queued again", async t => {
  const f = await leftToPerson(t);
  const w = structuredClone(await f.get());
  const invariant = INVARIANTS.find(i => i.id === "a-failing-check-left-to-a-person-outlives-a-push")!;
  assert.ok(invariant, "the invariant exists");
  const answered = w.batches.find(b => b.humanOnly)!;
  const held = w.heldTasks![0]!.task;
  w.heldTasks = [];
  w.batches.push({ ...answered, id: "again", humanOnly: undefined, state: "pending", tasks: [{ ...held, fingerprint: "another-commit" }], createdAt: new Date(f.now()).toISOString(), sentAt: null, settledAt: null });
  assert.match(invariant.check(w, f.now()) ?? "", /queued again/);
});

// ── Review round 1 ──────────────────────────────────────────────────────────────────────────

test("a check is released as soon as it passes, while another required check is still running", async t => {
  const f = await leftToPerson(t);
  await f.see(on("head-2", [], true, ["design-review"]));
  assert.ok(!needsYou(await f.get(), f.now()).some(i => i.kind === "person"), "a passed check waits on nobody");
  await f.see(on("head-3", ["design-review"]));
  assert.equal(f.sends.length, 2);
});

test("a confirmed pass starts a fresh send count on the same commit", async t => {
  const f = await leftToPerson(t);
  const passed = on("head-1", [], false, ["design-review"]), failed = on("head-1", ["design-review"]);
  await f.see(passed); await f.see(failed);
  assert.equal(f.sends.length, 2);
  await f.answer();
  await f.see(passed); await f.see(failed);
  assert.equal(f.sends.length, 3, "the earlier sends were about failures that ended");
  assert.ok(!(await f.get()).heldTasks?.some(h => h.held === "capped"));
});

test("the cap still counts the attempts on the current failure, and a pass clears it", async t => {
  const f = await fixture(t);
  const failed = on("head-1", ["design-review"]);
  await f.see(failed); await f.answer("completed", false, "Tried."); await f.see(failed);
  await f.answer("completed", false, "Tried again."); await f.see(failed);
  assert.equal(f.sends.length, 2);
  assert.deepEqual((await f.get()).heldTasks?.map(h => h.held), ["capped"]);
  // Retry first: the count it recorded must not carry into the next failure as extra sends.
  await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", retryTask: KEY }, f.now()); });
  await f.see(failed); await f.answer("completed", false, "Once more.");
  await f.see(on("head-1", [], false, ["design-review"]));
  for (const _ of [1, 2, 3]) { await f.see(failed); if ((await f.get()).batches.some(b => b.state === "sent")) await f.answer("completed", false, "Tried."); }
  assert.equal(f.sends.length, 5, "3 before the pass, then NO_PROGRESS_CAP for the new failure");
});

test("a pass seen during the turn doesn't undo the answer given after it", async t => {
  const f = await fixture(t);
  await f.see(on("head-1", ["design-review"]));
  f.state.busy = true;
  await f.see(on("head-1", [], false, ["design-review"]));
  await f.see(on("head-2", ["design-review"]));
  await f.answer();
  f.state.busy = false;
  await f.see(on("head-3", ["design-review"]));
  assert.equal(f.sends.length, 1);
});

test("Hand back to agent on one PR leaves the other PR's check with the developer", async t => {
  const f = await fixture(t, on("a-1", ["design-review"]), on("b-1", ["design-review"]));
  await f.see(on("a-1", ["design-review"]));
  assert.equal(f.sends.length, 1, "one message for both");
  await f.answer();
  await f.engine.tick();
  await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", retryTask: KEY }, f.now()); });
  await f.see(on("a-2", ["design-review"]), on("b-2", ["design-review"]));
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1]!, /example\/app#1/);
  assert.doesNotMatch(f.sends[1]!, /example\/app#2/);
  assert.deepEqual((await f.get()).heldTasks?.map(h => [h.task.key, h.held]), [[SECOND, "person"]]);
  assert.deepEqual(violations(await f.get(), f.now()), []);
});

const unknowns: [string, Snapshot | null][] = [["a commit with no check results yet", on("head-2", [], true)], ["a read GitHub didn't answer", null]];
for (const [what, seen] of unknowns) {
  test(`the person item and Hand back to agent stay through ${what}`, async t => {
    const f = await leftToPerson(t);
    await f.see(seen);
    const w = await f.get();
    const item = needsYou(w, f.now()).find(i => i.kind === "person");
    assert.ok(item, "still the developer's");
    assert.equal(item.detail, WHY);
    assert.deepEqual(w.heldTasks?.map(h => [h.task.key, h.held]), [[KEY, "person"]]);
    assert.deepEqual(violations(w, f.now()), []);
    await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", retryTask: KEY }, f.now()); });
    await f.see(seen);
    assert.ok(!needsYou(await f.get(), f.now()).some(i => i.kind === "person"), "handed back, it stays handed back");
    await f.see(on("head-2", ["design-review"]));
    assert.equal(f.sends.length, 2);
  });
}

test("an item the developer removed stays removed while the next commit's result is unknown", async t => {
  const f = await leftToPerson(t);
  const { dismissItem } = await import("../server/dismiss");
  await f.store.mutate(s => { dismissItem(s.workspaces[0]!, `person:${KEY}`, DEVELOPER, f.now()); });
  await f.see(on("head-2", [], true));
  assert.ok(!needsYou(await f.get(), f.now()).some(i => i.kind === "person"));
});

test("an answer given while the next commit has no results shows its person item at once", async t => {
  const f = await fixture(t);
  await f.see(on("head-1", ["design-review"]));
  f.state.busy = true;
  await f.see(on("head-2", [], true));
  await f.answer();
  f.state.busy = false;
  await f.see(on("head-2", [], true));
  assert.ok(needsYou(await f.get(), f.now()).some(i => i.kind === "person"));
});

test("a check whose result is still out stays the developer's while another check's failure goes to the agent", async t => {
  const f = await leftToPerson(t);
  await f.see(on("head-2", ["unit"], true));
  assert.equal(f.sends.length, 2);
  const w = await f.get();
  assert.ok(needsYou(w, f.now()).some(i => i.kind === "person"));
  assert.deepEqual(violations(w, f.now()), []);
});

test("the item kept for an unknown result is never the same condition as a repair queued beside it", async t => {
  const f = await leftOneByOne(t); // design-review and visual-diff, each left to a person
  await f.see(on("head-3", ["visual-diff"], true));
  await f.see(on("head-3", [], true, ["visual-diff"])); // visual-diff passes; design-review still out
  f.state.busy = true; // the main agent is at work, so the repair stays queued
  await f.see(on("head-3", ["visual-diff"], true)); // and visual-diff fails again on that commit
  const w = await f.get();
  assert.ok(w.batches.some(b => b.state === "pending"), "the new failure is queued");
  assert.ok(needsYou(w, f.now()).some(i => i.kind === "person"));
  assert.deepEqual(violations(w, f.now()), []);
});

test("the item leaves once every check has reported and none left to a person fails", async t => {
  const f = await leftToPerson(t);
  await f.see(on("head-2", [])); // skipped on this commit: reported, not passed
  assert.ok(!needsYou(await f.get(), f.now()).some(i => i.kind === "person"));
  await f.see(on("head-3", ["design-review"]));
  assert.equal(f.sends.length, 1, "it never passed, so it is still theirs");
  assert.ok(needsYou(await f.get(), f.now()).some(i => i.kind === "person"));
});

test("a merged PR ends the item, read or not", async t => {
  const f = await leftToPerson(t);
  await f.see({ ...on("head-2", [], true), state: "MERGED" });
  await f.see(null);
  assert.ok(!needsYou(await f.get(), f.now()).some(i => i.kind === "person"));
});

test("a pass is a required check that succeeded on this commit, never a skip, a failure or another commit's", async () => {
  const { parsePr } = await import("../server/github");
  const run = (name: string, conclusion: string | null, status = "COMPLETED") => ({ name, conclusion, status });
  const node = (nodes: unknown[], oid = "head-1") => ({ title: "t", url: "https://github.com/example/app/pull/1", state: "OPEN", isDraft: false, mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "head-1", reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
    commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes } } } }] } });
  const nodes = [run("unit", "SUCCESS"), { context: "lint", state: "SUCCESS" }, run("design-review", "SKIPPED"), run("e2e", "SUCCESS"), run("e2e", "FAILURE"),
    run("build", "SUCCESS"), run("build", null, "IN_PROGRESS"), run("matrix", "SUCCESS"), run("matrix", "SKIPPED"), run("optional", "SUCCESS")];
  const required = ["unit", "lint", "design-review", "e2e", "build", "matrix"];
  assert.deepEqual(parsePr(node(nodes), "main", new Date(clock).toISOString(), required).passedChecks, ["lint", "matrix", "unit"]);
  assert.deepEqual(parsePr(node(nodes, "older"), "main", new Date(clock).toISOString(), required).passedChecks, []);
});
