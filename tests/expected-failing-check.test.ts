import { testStore, tempDir } from "./support/store-temp-dir";
import test, { type TestContext } from "node:test";
import { queueEngine } from "./support/queue";
import assert from "node:assert/strict";
import { Engine, type Runtime, type Gateway } from "../server/engine";
import { Store } from "../server/store";
import type { Batch, Snapshot, Workspace } from "../shared/model";
import { needsYou } from "../shared/attention";
import { activity } from "../shared/activity";
import { listEntry, type ListWorkspace } from "../shared/list";
import { HISTORY_KEPT } from "../shared/history";
import { INVARIANTS, violations } from "../shared/status-invariants";
import { repairRows } from "../shared/task-rows";
import { workspaceHeadline } from "../shared/headline";
import { controlWorkspace } from "../server/agent-actions";
import { clock, workspace, pr, snapshot } from "./fixtures";

// A check that fails on purpose (a redesign in progress, a review that blocks until a new design lands): the agent
// answered that only a person can move it, and every new push sent the same repair again, because a failing-checks
// condition is told by its head commit as well as its checks. Invariant a-failing-check-left-to-a-person-outlives-a-push.

const ID = "a-failing-check-left-to-a-person-outlives-a-push";
const KEY = "checks:example/app#1";
const SECOND = "checks:example/app#2";
const WHY = "design-review blocks on purpose until the new design lands; nothing for an agent to fix.";

type Named = { pr: string; check: string }[];
/** acknowledge_batch humanChecks: these checks of PR #`n`. */
const theirs = (n: number, ...checks: string[]): Named => checks.map(check => ({ pr: `example/app#${n}`, check }));
const PART = "checks:person:example/app#1";

/** The PR on one commit with these required checks failing; none failing reads as still running. */
const on = (head: string, ...failedChecks: string[]) => snapshot({ head, failedChecks, checksPending: !failedChecks.length, checksRunning: !failedChecks.length });

async function fixture(t: TestContext, first: Snapshot = on("head-1", "design-review"), second?: Snapshot) {
  const w: Workspace = workspace({ enable_auto_sends: true, prs: [pr({ snapshot: first }), ...(second ? [pr({ key: "example/app#2", number: 2, snapshot: second })] : [])] });
  const shown = new Map<string, Snapshot>(w.prs.map(p => [p.key, p.snapshot!]));
  const root = await tempDir(t, "follow-expected-");
  const store = testStore(Store, root); await store.mutate(s => { s.workspaces.push(w); });
  let now = clock; const state: Runtime = { busy: false, reason: null, archived: false };
  const sends: string[] = [];
  const gateway: Gateway = { prepareRecovery: async () => ({ agentId: "recovery", contextPath: "/fixture/recovery.json" }), observe: async () => state,
    send: async (_w, _b, text) => { sends.push(text); }, label: async () => {}, arrived: async () => null,
    recoveryRuntime: async () => ({ busy: false, reason: null }) };
  const github = { observe: async (prs: { key: string }[]) => new Map(prs.map(p => [p.key, { snapshot: { ...shown.get(p.key)!, observedAt: new Date(now).toISOString() }, error: null }])) };
  const engine = new Engine(store, github, gateway, () => now);
  await queueEngine(engine, gateway, root);
  const get = async () => (await store.snapshot()).workspaces[0]!;
  /** GitHub shows this now (the first PR, and the second when given); ticks past the settle, so anything due goes out. */
  const see = async (s: Snapshot, other?: Snapshot) => { shown.set("example/app#1", s); if (other) shown.set("example/app#2", other); now += 60_000; await engine.tick(); now += 61_000; await engine.tick(); };
  const sent = async () => (await get()).batches.find(b => b.state === "sent")!;
  /** acknowledge_batch; a human-only answer names every check the message listed unless told otherwise (null: none). */
  const answer = async (outcome: "completed" | "blocked" = "blocked", humanOnly = outcome === "blocked", result = WHY, humanChecks?: Named | null) => {
    const batch = await sent();
    const listed = batch.tasks.flatMap(t => (t.checks ?? []).map(check => ({ pr: t.target, check })));
    const named = humanChecks === undefined ? humanOnly ? listed : null : humanChecks;
    await engine.acknowledge("main-agent", batch.id, outcome, result, undefined, humanOnly, undefined, named ?? undefined); now += 1_000;
  };
  const handBack = async (key = KEY) => { await store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", retryTask: key }, now); }); };
  const person = async () => needsYou(await get(), now).flatMap(i => i.kind === "person" ? [i] : []);
  const held = async () => (await get()).heldTasks?.map(h => [h.task.key, h.held]) ?? [];
  return { engine, store, sends, get, see, sent, answer, handBack, person, held, state, shown, now: () => now };
}

/** The checks repair went out and the agent said only a person can move it. */
async function leftToPerson(t: TestContext, first?: Snapshot, humanChecks?: Named | null) {
  const f = await fixture(t, first);
  await f.see(first ?? on("head-1", "design-review"));
  assert.equal(f.sends.length, 1, "the checks repair went out");
  await f.answer("blocked", true, WHY, humanChecks);
  await f.engine.tick();
  return f;
}

test("a failing check left to a person isn't sent again after a push, and stays in Needs you", async t => {
  const f = await leftToPerson(t);
  for (const head of ["head-2", "head-3", "head-4", "head-5"]) {
    await f.see(on(head)); // the new commit's checks are still running
    await f.see(on(head, "design-review"));
    const w = await f.get();
    assert.equal(f.sends.length, 1, `${head}: the same failing check isn't sent again`);
    assert.ok(!w.batches.some(b => b.state === "pending"), `${head}: nothing queued`);
    assert.deepEqual(await f.held(), [[KEY, "person"]]);
    const [item] = await f.person();
    assert.ok(item, `${head}: the developer still sees it`);
    assert.equal(item.key, `person:${KEY}`);
    assert.equal(item.title, "#1 waits on a person, not the agent");
    assert.equal(item.detail, WHY, "in the agent's words");
    assert.equal(item.pr?.number, 1);
    assert.equal(repairRows(w).open[0]?.text, "Needs you · waits on a person, not the agent");
    assert.deepEqual(violations(w, f.now()), []);
  }
});

test("the answer shows its person item at once, and withdraws a repair queued for a commit pushed during the turn", async t => {
  const f = await fixture(t);
  await f.see(on("head-1", "design-review"));
  f.state.busy = true;
  await f.see(on("head-2", "design-review"));
  assert.ok((await f.get()).batches.some(b => b.state === "pending"), "the new commit's repair queued behind the open message");
  await f.answer();
  const w = await f.get();
  assert.ok(!w.batches.some(b => b.state === "pending"), "withdrawn by the answer itself");
  assert.deepEqual(await f.held(), [[KEY, "person"]]);
  assert.deepEqual(violations(w, f.now()), []);
  f.state.busy = false;
  await f.see(on("head-2", "design-review"));
  assert.equal(f.sends.length, 1);
});

test("some of the covered checks failing stays held; a check outside them sends the repair", async t => {
  const f = await leftToPerson(t, on("head-1", "design-review", "visual-diff"));
  await f.see(on("head-2", "visual-diff"));
  assert.equal(f.sends.length, 1, "a part of the covered set");
  assert.deepEqual(await f.held(), [[KEY, "person"]]);
  await f.see(on("head-3", "unit", "visual-diff"));
  assert.equal(f.sends.length, 2, "a check no answer covers");
  assert.match(f.sends[1]!, /Fix required checks on example\/app#1: unit$/);
  assert.deepEqual(await f.held(), [[PART, "person"]], "the covered one stays the developer's beside it");
});

// P1 of the first review: the message listed two checks and the agent fixed one of them.
const FIXED_ONE = "design-review fails on purpose. Fixed unit.";

test("an answer that names no check holds the commit it answered only", async t => {
  for (const later of ["unit", "design-review"]) {
    const f = await fixture(t, on("head-1", "design-review", "unit"));
    await f.see(on("head-1", "design-review", "unit"));
    await f.answer("blocked", true, FIXED_ONE, null);
    await f.see(on("head-1", "design-review", "unit"));
    assert.equal(f.sends.length, 1, "the commit answered stays with the developer");
    assert.deepEqual(await f.held(), [[KEY, "person"]]);
    await f.see(on("head-2", later));
    assert.equal(f.sends.length, 2, `${later}: nothing is read from the reply, so it goes out`);
    assert.deepEqual(violations(await f.get(), f.now()), []);
  }
});

test("only the checks the answer names stay held after a push; the others are repaired as usual", async t => {
  const f = await leftToPerson(t, on("head-1", "design-review", "unit"), theirs(1, "design-review"));
  await f.see(on("head-2", "design-review"));
  assert.equal(f.sends.length, 1, "the named check stays the developer's");
  await f.see(on("head-3", "unit"));
  assert.equal(f.sends.length, 2, "the check it said it fixed goes out when it fails again");
  assert.match(f.sends[1]!, /Fix required checks on example\/app#1: unit$/);
});

test("with an expected check and another failing, the other is queued and the expected one stays visible", async t => {
  const f = await leftToPerson(t);
  await f.see(on("head-2", "design-review", "unit"));
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1]!, /Fix required checks on example\/app#1: unit$/, "the repair doesn't ask for the expected one");
  const w = await f.get();
  assert.deepEqual(await f.held(), [[PART, "person"]]);
  const [item] = await f.person();
  assert.equal(item?.key, `person:${PART}`);
  assert.equal(item?.title, "Part of #1 waits on a person");
  assert.equal(item?.part, true);
  assert.equal(item?.detail, WHY);
  assert.equal(item?.pr?.number, 1);
  assert.equal(workspaceHeadline([item!])?.line, "Part of the failing checks on #1");
  assert.deepEqual(repairRows(w).open.map(r => [r.task.title.split(": ")[1], r.text]), [["unit", "Sent"], ["design-review", "Needs you · waits on a person, not the agent"]]);
  assert.deepEqual(violations(w, f.now()), []);
  await f.answer("completed", false, "Fixed unit.");
  await f.see(on("head-3", "design-review"));
  assert.equal(f.sends.length, 2);
  assert.deepEqual(await f.held(), [[KEY, "person"]], "alone again, it is the one person task");
});

test("an answer's own part words aren't repeated beside the checks it left to a person", async t => {
  const f = await fixture(t);
  await f.see(on("head-1", "design-review"));
  await f.engine.acknowledge("main-agent", (await f.sent()).id, "blocked", WHY, undefined, true, "design-review needs the new design.", theirs(1, "design-review"));
  await f.see(on("head-2", "design-review", "unit"));
  assert.deepEqual((await f.person()).map(i => i.key), [`person:${PART}`]);
});

test("handing back the expected check beside another sends both, though that set was already capped", async t => {
  const both = on("head-1", "design-review", "unit");
  const f = await fixture(t, both);
  const tried = async () => { await f.see(both); await f.answer("completed", false, "Tried."); };
  await tried(); await tried(); // the set of both goes out twice with no change
  await f.see(on("head-1", "design-review")); await f.answer(); // alone, the agent leaves it to a person
  await tried(); await tried(); // beside it, the other is repaired until its own cap
  await f.see(both);
  assert.deepEqual(await f.held(), [[KEY, "capped"], [PART, "person"]]);
  const sends = f.sends.length;
  await f.handBack(PART);
  await f.see(both);
  assert.equal(f.sends.length, sends + 1);
  assert.match(f.sends.at(-1)!, /Fix required checks on example\/app#1: design-review, unit$/);
  assert.deepEqual(await f.held(), []);
});

test("a single listed check isn't guessed to be a person's: unnamed, it goes out after a push", async t => {
  const f = await leftToPerson(t, on("head-1", "unit"), null);
  assert.deepEqual(await f.held(), [[KEY, "person"]]);
  await f.see(on("head-2", "unit"));
  assert.equal(f.sends.length, 2);
});

test("handing back one of two person items on a PR leaves the other with the developer", async t => {
  const f = await leftToPerson(t);
  const both = on("head-2", "design-review", "unit");
  await f.see(both); await f.answer("blocked", true, "unit needs a secret only a person can add.", null);
  await f.see(both);
  assert.deepEqual(await f.held(), [[KEY, "person"], [PART, "person"]]);
  assert.deepEqual(violations(await f.get(), f.now()), []);
  await f.handBack(KEY);
  await f.see(both);
  assert.equal(f.sends.length, 3);
  assert.match(f.sends[2]!, /Fix required checks on example\/app#1: unit$/);
  assert.deepEqual(await f.held(), [[PART, "person"]]);
});

test("humanChecks names only what the message listed, and goes with humanOnly", async t => {
  const f = await fixture(t);
  await f.see(on("head-1", "design-review"));
  const id = (await f.sent()).id;
  const ack = (humanOnly: boolean, named: Named) => f.engine.acknowledge("main-agent", id, "blocked", WHY, undefined, humanOnly, undefined, named);
  await assert.rejects(ack(false, theirs(1, "design-review")), /humanChecks goes with humanOnly=true/);
  await assert.rejects(ack(true, theirs(1, "lint")), /didn't list "lint" as failing on example\/app#1\. It listed example\/app#1: design-review\./);
  await assert.rejects(ack(true, theirs(2, "design-review")), /didn't list "design-review" as failing on example\/app#2/);
  assert.equal((await f.sent()).id, id, "a refused answer leaves the message out");
});

test("a check that passes and fails again stays held until it is handed back", async t => {
  const f = await leftToPerson(t);
  await f.see(snapshot({ head: "head-2" })); // everything passes: nothing to hold
  assert.deepEqual(await f.person(), []);
  await f.see(on("head-3", "design-review"));
  assert.equal(f.sends.length, 1, "no pass is tracked: the developer sees it and decides");
  assert.equal((await f.person())[0]?.detail, WHY);
});

test("Hand back to agent sends it on a later commit, and the next answer holds it again", async t => {
  const f = await leftToPerson(t);
  await f.see(on("head-2", "design-review"));
  await f.handBack();
  await f.see(on("head-2", "design-review"));
  assert.equal(f.sends.length, 2);
  await f.answer("completed", false, "Looked again.");
  await f.see(on("head-3", "design-review"));
  assert.equal(f.sends.length, 3, "the hold is gone for later commits too");
  await f.answer();
  await f.see(on("head-4", "design-review"));
  assert.equal(f.sends.length, 3);
});

test("Hand back to agent on the commit that was answered sends it again", async t => {
  const f = await leftToPerson(t);
  await f.handBack();
  await f.see(on("head-1", "design-review"));
  assert.equal(f.sends.length, 2);
});

test("two PRs in one answer: handing one back leaves the other with the developer", async t => {
  const f = await fixture(t, on("head-1", "design-review"), on("other-1", "design-review"));
  await f.see(on("head-1", "design-review"));
  assert.equal((await f.sent()).tasks.length, 2);
  await f.answer();
  await f.engine.tick();
  await f.handBack();
  await f.see(on("head-1", "design-review"));
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1]!, /example\/app#1/);
  assert.doesNotMatch(f.sends[1]!, /example\/app#2/);
  assert.deepEqual(await f.held(), [[SECOND, "person"]]);
  const w = await f.get();
  assert.ok(activity(w).some(a => a.text === "1 repair waits on a person, not the agent"), "Activity counts what still waits");
  await f.answer("completed", false, "Done.");
  await f.see(on("head-2", "design-review"), on("other-2", "design-review"));
  assert.deepEqual(await f.held(), [[SECOND, "person"]], "the other stays held on its new commit");
  assert.deepEqual(violations(await f.get(), f.now()), []);
});

test("checks left to a person in separate answers stay held together, with the latest reason about what fails", async t => {
  const f = await leftToPerson(t);
  await f.see(on("head-2", "licence"));
  assert.equal(f.sends.length, 2);
  await f.answer("blocked", true, "licence needs access only a person can grant.");
  await f.see(on("head-3", "design-review", "licence"));
  assert.equal(f.sends.length, 2);
  assert.equal((await f.person())[0]?.detail, "licence needs access only a person can grant.");
  await f.see(on("head-4", "design-review"));
  assert.equal((await f.person())[0]?.detail, WHY);
});

for (const [outcome, humanOnly] of [["completed", false], ["blocked", false]] as const) {
  test(`a ${outcome} answer without humanOnly holds nothing: a new commit's failure goes out`, async t => {
    const f = await fixture(t);
    await f.see(on("head-1", "design-review"));
    await f.answer(outcome, humanOnly);
    await f.see(on("head-2", "design-review"));
    assert.equal(f.sends.length, 2);
  });
}

test("an unrelated PR's cap never hides the person item, and Retry on the cap releases nothing", async t => {
  const f = await fixture(t, on("head-1", "design-review"), snapshot({ head: "other-1" }));
  await f.see(on("head-1", "design-review"));
  await f.answer();
  const broken = on("other-1", "unit");
  for (const _ of [1, 2]) { await f.see(on("head-2", "design-review"), broken); await f.answer("completed", false, "Tried."); }
  await f.see(on("head-2", "design-review"), broken);
  assert.equal(f.sends.length, 3);
  const items = needsYou(await f.get(), f.now()).filter(i => i.kind === "person" || i.kind === "capped").map(i => i.key);
  assert.deepEqual(items.sort(), [`capped:${SECOND}`, `person:${KEY}`]);
  await f.handBack(SECOND);
  await f.see(on("head-3", "design-review"), broken);
  assert.equal(f.sends.length, 4);
  assert.doesNotMatch(f.sends[3]!, /example\/app#1/);
  assert.deepEqual(await f.held(), [[KEY, "person"]]);
});

test("a cap on the other checks of the same PR never hides the person item", async t => {
  const f = await leftToPerson(t);
  const both = on("head-2", "design-review", "unit");
  await f.see(both); await f.answer("completed", false, "Tried.");
  await f.see(both); await f.answer("completed", false, "Tried again.");
  await f.see(both);
  assert.deepEqual(await f.held(), [[KEY, "capped"], [PART, "person"]]);
  await f.see(on("head-2", "design-review"));
  assert.deepEqual(await f.held(), [[KEY, "person"]]);
  assert.equal((await f.person())[0]?.detail, WHY);
  assert.equal(f.sends.length, 3);
});

test("an answer on the second send of a commit reads as the person's, not as capped", async t => {
  const f = await fixture(t);
  await f.see(on("head-1", "design-review")); await f.answer("completed", false, "Tried.");
  await f.see(on("head-1", "design-review")); await f.answer();
  await f.see(on("head-1", "design-review"));
  assert.deepEqual(await f.held(), [[KEY, "person"]]);
});

/** As a release before checks were listed saved it. */
const legacy = (f: Awaited<ReturnType<typeof fixture>>) => f.store.mutate(s => { for (const b of s.workspaces[0]!.batches) { delete b.humanChecks; for (const x of b.tasks) delete x.checks; } });

test("a record saved before checks were listed holds its own commit only, as it did", async t => {
  const f = await leftToPerson(t);
  await legacy(f);
  await f.see(on("head-1", "design-review"));
  assert.equal(f.sends.length, 1);
  assert.deepEqual(await f.held(), [[KEY, "person"]]);
  assert.equal((await f.person())[0]?.detail, WHY);
  await f.see(on("head-2", "design-review"));
  assert.equal(f.sends.length, 2);
});

test("a legacy record can be handed back", async t => {
  const f = await leftToPerson(t);
  await legacy(f);
  await f.engine.tick();
  await f.handBack();
  await f.see(on("head-1", "design-review"));
  assert.equal(f.sends.length, 2);
});

test("handing back a record without names releases that commit's condition only", async t => {
  const f = await leftToPerson(t);
  await legacy(f);
  await f.see(on("head-2", "design-review"));
  await f.answer();
  await legacy(f);
  await f.engine.tick();
  await f.handBack();
  await f.see(on("head-1", "design-review"));
  assert.equal(f.sends.length, 2, "the older commit's answer still stands");
  assert.deepEqual(await f.held(), [[KEY, "person"]]);
  await f.see(on("head-2", "design-review"));
  assert.equal(f.sends.length, 3, "the one handed back goes out");
});

test("the agent's reason stays on the item once its answer has aged out of the list copy", async t => {
  const f = await leftToPerson(t);
  await f.store.mutate(s => {
    const w = s.workspaces[0]!;
    const old = w.batches.find(b => b.humanOnly)!;
    for (let i = 0; i <= HISTORY_KEPT; i++) w.batches.push({ ...JSON.parse(JSON.stringify(old)) as Batch, id: `later-${i}`, messageId: `later-${i}`, humanOnly: undefined, result: "Fine.", settledAt: new Date(f.now() + i).toISOString(), tasks: [{ key: "conflict:example/app#1", kind: "conflict", target: "example/app#1", title: "Resolve merge conflicts on example/app#1", fingerprint: `old-${i}` }] });
  });
  await f.see(on("head-2", "design-review"));
  const list = listEntry(await f.get()) as ListWorkspace;
  assert.ok(!list.batches.some(b => b.humanOnly), "the answer itself isn't in the list copy");
  assert.equal(needsYou(list, f.now()).flatMap(i => i.kind === "person" ? [i.detail] : [])[0], WHY);
});

const at = (min: number) => new Date(clock + min * 60_000).toISOString();
const checksTask = (n: number, head: string) => ({ key: `checks:example/app#${n}`, kind: "checks" as const, target: `example/app#${n}`, title: `Fix required checks on example/app#${n}: design-review`, fingerprint: head, checks: ["design-review"] });
const record = (id: string, tasks: Batch["tasks"], patch: Partial<Batch>): Batch => ({ id, messageId: id, attempts: 1, result: WHY, recipientAgentId: "main-agent", contextPath: null, activityAt: null, acknowledgmentError: null, recoveryHandoffs: [], tasks, state: "completed", createdAt: at(0), sentAt: at(1), settledAt: at(5), ...patch });
const check = INVARIANTS.find(i => i.id === ID)!;

test("the invariant reads history once, however many repairs are queued", () => {
  /** How many times one check reads a settled batch's tasks, with `n` queued repairs over `n` answers. */
  const reads = (n: number) => {
    let count = 0;
    const numbers = Array.from({ length: n }, (_, i) => i + 1);
    const answers = numbers.map(i => {
      const b = record(`left-${i}`, [], { humanOnly: true, humanChecks: { [`checks:example/app#${i}`]: ["design-review"] } });
      const tasks = [checksTask(i, "first")];
      Object.defineProperty(b, "tasks", { enumerable: true, get: () => { count++; return tasks; } });
      return b;
    });
    const queued = record("queued", numbers.map(i => ({ ...checksTask(i, "second"), checks: ["unit"] })), { state: "pending", sentAt: null, settledAt: null });
    assert.equal(check.check(workspace({ batches: [...answers, queued] }), clock), null);
    return count;
  };
  assert.equal(reads(40), 2 * reads(20));
});
