import { testStore, tempDir } from "./support/store-temp-dir";
/**
 * The Done check (the "Ready to finish" ask) on finished work.
 * a-settled-done-check-is-not-asked-again: an agent that answered Ask to finish without declare_done (a reply, or
 * needs_you kind=done) had its unacknowledged check dropped from what was delivered, so the same check was queued at
 * once and Needs you asked again, as often as the developer pressed it.
 * a-done-check-never-demands-a-click: with every PR merged or closed and nothing open, "Ready to finish" sat in Needs you.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Engine, type Gateway, type Runtime } from "../server/engine";
import { Store } from "../server/store";
import { Inbox } from "../server/inbox";
import { isSentDoneCheck } from "../server/done-check";
import { envelopeText } from "../shared/queue";
import { turnEnded } from "../server/turn-events";
import { TurnTimeline } from "../server/turn-timeline";
import type { Daemon } from "../server/daemon";
import { controlWorkspace } from "../server/agent-actions";
import { needsYou, headerLine, liveLine } from "../shared/attention";
import { workspaceHeadline } from "../shared/headline";
import { buildHome, trackedGroup } from "../shared/home";
import { rowMenu } from "../shared/row-menu";
import { batchView, doneNotDeclared, finishCheck, FINISH_LINE, NOT_DECLARED } from "../shared/status";
import { completionCheck, type Obligation, type Workspace } from "../shared/model";
import { violations } from "../shared/status-invariants";
import { queueEngine } from "./support/queue";
import { clock, pr, snapshot, workspace } from "./fixtures";

const task = (patch: Partial<Obligation> = {}): Obligation => ({ id: "verify", title: "Verify the behavior", status: "done", afterPrs: [], evidence: "", enable_follow_up: true, revision: 0, ...patch });
const shipped = (patch: Partial<Workspace> = {}) => workspace({
  prs: [pr({ snapshot: snapshot({ state: "MERGED", mergeCommit: "merge-1" }) })], obligations: [task()], ...patch,
});

async function fixture(t: { after(fn: () => unknown): void }, w = shipped()) {
  const root = await tempDir(t, "follow-done-check-");
  const store = testStore(Store, root); await store.mutate(s => { s.workspaces.push(w); });
  let now = clock; let runtime: Runtime = { busy: false, reason: null, archived: false }; const sends: string[] = [];
  const github = { observe: async (prs: any[]) => new Map(prs.map(p => [p.key, { snapshot: { ...p.snapshot, observedAt: new Date(now).toISOString() }, error: null }])) };
  const gateway: Gateway = { prepareRecovery: async () => ({ agentId: "r", contextPath: "/r" }), observe: async () => runtime, send: async (_w, _b, text) => { sends.push(text); }, label: async () => {} };
  const engine = new Engine(store, github, gateway, () => now);
  await queueEngine(engine, gateway, root);
  const get = async () => (await store.snapshot()).workspaces[0]!;
  const checks = async () => (await get()).batches.filter(completionCheck);
  const queued = async () => (await checks()).filter(b => b.state === "pending");
  const ask = async () => { const [b] = await queued(); assert.ok(b, "a Done check is queued"); await engine.sendPending(w.id, b.id); return b.id; };
  const later = async (ms = 15_000) => { now += ms; await engine.tick(); };
  /** The agent's turn ends with this reply and no acknowledgment; Follow-up then settles the sent check. */
  const reply = async (text: string) => {
    await turnEnded(store, "main-agent", { kind: "completed" }, "turn", [
      { type: "user_message", text: sends.at(-1) },
      { type: "assistant_message", text },
    ], { interruption: null, guarded: false });
    await later(121_000); await later();
  };
  return { store, engine, sends, get, checks, queued, ask, later, reply, runtime: (r: Runtime) => { runtime = r; }, now: () => now };
}

test("a queued Done check on finished work is a quiet Ready to finish row, never Needs you", async t => {
  const f = await fixture(t);
  await f.engine.tick();
  const w = await f.get();
  assert.equal((await f.queued()).length, 1);
  assert.deepEqual(needsYou(w, f.now()), [], "nothing here needs the developer");
  assert.equal(trackedGroup(w, f.now()), "quiet");
  const home = buildHome({ rows: [], tracked: [w], paseo: [{ id: w.id, name: w.title, project: null }], now: f.now() } as never);
  assert.equal(home.needs, 0);
  const row = home.byKey.get(`ws:${w.id}`)!;
  assert.equal(row.group, "quiet"); assert.equal(row.line, FINISH_LINE); assert.equal(row.icon, "ListChecks");
  assert.equal(finishCheck(w)?.state, "ready");
  assert.equal(headerLine(w, f.now()).text, "Ready to finish", "the workspace view's notice says the rest");
  assert.deepEqual(violations(w, f.now()), []);
  // The developer can still ask: from the row's menu and the workspace view's own notice.
  const items = rowMenu({ s: row, flagged: false, snoozedUntil: null, w, needs: [], branch: null, canAsk: false }).flatMap(s => s.items);
  assert.equal(items.find(i => i.action === "send_repairs")?.label, "Ask to finish");
  assert.equal(f.sends.length, 0, "the Done check never goes out on its own");
});

test("an agent that replies without declaring Done leaves Done not declared, and isn't asked again", async t => {
  const f = await fixture(t);
  await f.engine.tick();
  const id = await f.ask();
  assert.equal(f.sends.length, 1);
  await f.reply("Nothing needed from you.\n\nThe release notes still need the developer's wording.");
  for (let i = 0; i < 4; i++) await f.later(60_000);
  const w = await f.get();
  assert.deepEqual(await f.queued(), [], "the same Done check is not queued again");
  assert.equal(f.sends.length, 1);
  assert.deepEqual(needsYou(w, f.now()), []);
  assert.equal(trackedGroup(w, f.now()), "quiet");
  const view = doneNotDeclared(w);
  assert.equal(view?.batchId, id);
  assert.match(view!.reason, /release notes still need the developer's wording/);
  assert.ok(liveLine(w, f.now()).text.startsWith(`${NOT_DECLARED} · `));
  assert.equal(batchView(w, f.now()), null);
  assert.deepEqual(violations(w, f.now()), []);
});

test("only a plain reply to a sent Done-check batch leaves no inbox finish flag", async t => {
  const f = await fixture(t);
  await f.engine.tick();
  await f.ask();
  const prompt = f.sends[0]!;
  const agent = { id: "main-agent", workspaceId: (await f.get()).id, status: "idle" } as const;
  for (const [name, text, asks, flagged] of [
    ["Done check", prompt, false, false],
    ["Done check with a stated ask", prompt, true, true],
    ["unrecorded batch", "Follow-up batch unknown\n\n1. Verify the workspace is finished and declare Done", false, true],
    ["mixed envelope", envelopeText([prompt, "Follow-up answer Q1 (A): go ahead"]), false, true],
    ["ordinary prompt", "Continue the work", false, true],
  ] as const) {
    const root = await tempDir(t, "follow-done-inbox-");
    const entries = [
      { type: "user_message", text },
      { type: "assistant_message", text: "I checked the workspace." },
      { type: "user_message", text: '<hook_prompt hook_run_id="stop:fixture">Do routine bookkeeping silently.</hook_prompt>' },
      ...Array.from({ length: 25 }, () => ({ type: "assistant_message", text: "Bookkeeping complete." })),
    ].map((item, seqStart) => ({ item, seqStart, turnId: "check" }));
    const timeline = new TurnTimeline();
    const client = {
      fetchAgentTimeline: async (_id: string, o: { cursor?: { seq: number }; limit: number }) => {
        const end = o.cursor?.seq ?? entries.length;
        const start = Math.max(0, end - o.limit);
        return { entries: entries.slice(start, end), hasOlder: start > 0, startCursor: { epoch: "fixture", seq: start }, endCursor: { epoch: "fixture", seq: end - 1 } };
      },
    } as unknown as Daemon;
    const inbox = testStore(Inbox, root, {
      enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }),
      directory: {
        agents: async () => [],
        workspaces: async () => [],
        agent: async () => ({ ...agent, parentAgentId: null, title: "Main", archivedAt: null, updatedAt: null, lastUserMessageAt: null, requiresAttention: false, attentionReason: null }),
        tail: async () => [],
        turnItems: async (id, turnId) => timeline.ended(client, id, turnId),
        clearAttention: async () => {},
      },
      sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false },
      guard: async () => null,
      sentDoneCheck: async (agentId, id) => isSentDoneCheck(await f.get(), agentId, id),
      briefs: {
        call: async () => asks ? { at: clock, turnId: "check", call: { kind: "action", ask: "Verify the release notes." } } : null,
        pr: async () => null,
        sink: async () => {},
      },
      now: () => clock,
    });
    await inbox.turnEnded(agent, { kind: "completed" }, "check");
    const entry = (await inbox.store.snapshot()).entries[agent.id];
    assert.equal(entry?.needs?.reasons.some(r => r.reason === "finished") ?? false, flagged, name);
    assert.equal(entry?.brief?.source ?? null, asks ? "agent" : flagged ? "none" : null, name);
  }
});

test("an acknowledged Done check without a declaration reads Done not declared with the agent's result", async t => {
  const f = await fixture(t);
  await f.engine.tick();
  const id = await f.ask();
  f.runtime({ busy: true, reason: null, archived: false });
  await f.engine.acknowledge("main-agent", id, "completed", "Checked: a manual step is still open");
  await f.later();
  assert.equal(doneNotDeclared(await f.get()), null, "not while the agent is still on its turn: declare_done may follow");
  f.runtime({ busy: false, reason: null, archived: false });
  await f.later(); await f.later(60_000);
  assert.deepEqual(await f.queued(), []);
  assert.equal(doneNotDeclared(await f.get())?.reason, "Checked: a manual step is still open");
  // A reply captured on an earlier turn never replaces what the agent acknowledged.
  await f.store.mutate(s => { s.workspaces[0]!.batches.find(completionCheck)!.reply = "Checked what I could."; });
  await f.later();
  assert.equal(doneNotDeclared(await f.get())?.reason, "Checked: a manual step is still open");
});

test("an upgraded completed acknowledgment keeps its reason and can be asked again", async t => {
  const f = await fixture(t);
  await f.engine.tick();
  const id = await f.ask();
  await f.engine.acknowledge("main-agent", id, "completed", "An earlier release saved this reason.");
  await f.store.mutate(s => { delete s.workspaces[0]!.batches.find(completionCheck)!.undeclared; });
  await f.later();
  assert.equal(doneNotDeclared(await f.get())?.reason, "An earlier release saved this reason.");
  await f.engine.sendPending("workspace", id);
  assert.equal(f.sends.length, 2);
});

test("an unrelated turn before the acknowledgment timeout cannot overwrite the Done-check reply", async t => {
  const f = await fixture(t);
  await f.engine.tick();
  const id = await f.ask();
  for (const [prompt, text] of [[f.sends[0], "The deployment still needs a check."], ["Continue the other task", "The other task is finished."]]) {
    await turnEnded(f.store, "main-agent", { kind: "completed" }, null, [
      { type: "user_message", text: prompt },
      { type: "assistant_message", text },
    ], { interruption: null, guarded: false });
  }
  assert.equal((await f.checks()).find(b => b.id === id)?.reply, "The deployment still needs a check.");
  await f.later(121_000);
  assert.equal(doneNotDeclared(await f.get())?.reason, "The deployment still needs a check.");
});

test("acknowledging and then declaring Done is Done, and a Done taken back never reads as not declared", async t => {
  const f = await fixture(t);
  await f.engine.tick();
  const id = await f.ask();
  await f.engine.acknowledge("main-agent", id, "completed", "All checked");
  await f.engine.declareDone("main-agent", "Shipped");
  await f.later();
  assert.ok((await f.get()).completion); assert.equal(doneNotDeclared(await f.get()), null);
  await f.store.mutate(s => { s.workspaces[0]!.completion = null; });
  await f.later();
  assert.equal(doneNotDeclared(await f.get()), null, "it was declared: a new turn taking Done back is not a missed Done");
});

test("a loop left by an earlier release settles into Done not declared at the first refresh", async t => {
  const f = await fixture(t);
  await f.engine.tick(); await f.ask(); await f.reply("Not yet.");
  // As an earlier release saved it: no mark on the settled check, and the same check queued again.
  await f.store.mutate(s => {
    const w = s.workspaces[0]!; const done = w.batches.find(completionCheck)!;
    delete done.undeclared; delete done.reply; w.doneUndeclared = null;
    w.batches.push({ ...done, id: "again", messageId: "again", state: "pending", unacknowledged: false, sentAt: null, settledAt: null, result: "" });
  });
  await f.later();
  assert.deepEqual(await f.queued(), []);
  assert.equal(doneNotDeclared(await f.get())?.reason, "The turn ended without declaring Done.");
});

test("a change in what was finished queues a new Done check", async t => {
  const f = await fixture(t);
  await f.engine.tick(); await f.ask(); await f.reply("Not yet.");
  assert.ok(doneNotDeclared(await f.get()));
  await f.store.mutate(s => { s.workspaces[0]!.obligations.push(task({ id: "second", title: "Verify the retry" })); });
  await f.later();
  assert.equal((await f.queued()).length, 1);
  assert.equal(doneNotDeclared(await f.get()), null);
  assert.equal(finishCheck(await f.get())?.state, "ready");
});

test("new work hides Done not declared, and the same finished work shows it again", async t => {
  const f = await fixture(t);
  await f.engine.tick(); await f.ask(); await f.reply("Not yet.");
  await f.store.mutate(s => { s.workspaces[0]!.obligations[0]!.status = "pending"; });
  await f.later();
  assert.equal(doneNotDeclared(await f.get()), null);
  await f.store.mutate(s => { s.workspaces[0]!.obligations[0]!.status = "done"; });
  await f.later();
  assert.ok(doneNotDeclared(await f.get()));
  assert.deepEqual(await f.queued(), []);
});

test("Ask again sends the same Done check once more, only on the developer's click, at most three times", async t => {
  const f = await fixture(t);
  await f.engine.tick(); await f.ask(); await f.reply("Not yet.");
  for (let n = 2; n <= 3; n++) {
    const before = doneNotDeclared(await f.get())!;
    assert.equal(before.exhausted, false);
    await f.engine.sendPending("workspace", before.batchId);
    assert.equal(f.sends.length, n);
    await f.reply(`Still not, ${n}.`);
    assert.deepEqual(await f.queued(), []);
  }
  const last = doneNotDeclared(await f.get())!;
  assert.equal(last.exhausted, true); assert.equal(last.reason, "Still not, 3.");
  await assert.rejects(f.engine.sendPending("workspace", last.batchId), /asked three times/i);
  assert.equal(f.sends.length, 3);
  assert.deepEqual(violations(await f.get(), f.now()), []);
});

test("Retry on a blocked Done check survives refresh even with an older delivered check for the same work", async t => {
  const f = await fixture(t);
  await f.engine.tick();
  const older = await f.ask();
  await f.reply("The checks need another look.");
  await f.engine.sendPending("workspace", older);
  const id = (await f.checks()).findLast(b => b.state === "sent")!.id;
  // An earlier release could leave both attempts counted as delivered.
  await f.store.mutate(s => { delete s.workspaces[0]!.batches.find(b => b.id === older)!.askedAgain; });
  await f.engine.acknowledge("main-agent", id, "blocked", "No access to the production logs");
  await f.later();
  const stuck = needsYou(await f.get(), f.now()).find(i => i.kind === "retry");
  assert.equal(stuck?.title, NOT_DECLARED);
  assert.equal(stuck?.detail, "No access to the production logs");
  const head = workspaceHeadline(needsYou(await f.get(), f.now()))!;
  assert.deepEqual([head.word, head.line], [NOT_DECLARED, "No access to the production logs"], "never called a repair");
  await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", retryBatchId: id }, f.now()); });
  await f.later();
  assert.equal((await f.queued()).length, 1, "the retried check wasn't cancelled as already delivered");
});

test("Retry on a blocked Done check can be sent at once, as Ask again", async t => {
  const f = await fixture(t);
  await f.engine.tick();
  const id = await f.ask();
  await f.engine.acknowledge("main-agent", id, "blocked", "No access");
  await f.engine.sendPending("workspace", id);
  assert.equal(f.sends.length, 2);
  assert.deepEqual(needsYou(await f.get(), f.now()), []);
});

test("a held workspace offers Resume instead of Ask again on a blocked Done check", async t => {
  const f = await fixture(t);
  await f.engine.tick();
  const id = await f.ask();
  await f.engine.acknowledge("main-agent", id, "blocked", "No access");
  await f.store.mutate(s => { s.workspaces[0]!.hold = "Paused by the developer"; });
  const w = await f.get();
  const needs = needsYou(w, f.now());
  const home = buildHome({ rows: [], tracked: [w], paseo: [{ id: w.id, name: w.title, project: null }], now: f.now() } as never);
  const menu = rowMenu({ s: home.byKey.get(`ws:${w.id}`)!, flagged: false, snoozedUntil: null, w, needs, branch: null, canAsk: false }).flatMap(s => s.items);
  assert.ok(needs.some(i => i.kind === "retry"), "the blocked check remains visible");
  assert.ok(menu.some(i => i.action === "clear_hold"));
  assert.ok(!menu.some(i => i.action === "send_repairs" || i.action === "retry_batch"));
  await assert.rejects(f.engine.sendPending(w.id, id), /Paused by the developer/);
});
