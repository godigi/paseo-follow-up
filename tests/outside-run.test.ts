import { testStore, rm } from "./support/store-temp-dir";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOW_SOURCES, lowerLead, nowOf, workOf, workspaceNow, type AgentFacts } from "../shared/now";
import { compact } from "../server/mcp.mjs";
import { AgentActions } from "../server/agent-actions";
import { needsYou, allNeeds, dismissPrint } from "../shared/attention";
import { flagHeadline } from "../shared/headline";
import { briefCardAsk, briefCardShown } from "../shared/brief";
import { outsideQuestions, runWork, type OutsideRun } from "../shared/outside-run";
import { answerQuestionRpc, dismissRpc } from "../shared/contracts";
import { RPC_TOOLS } from "../server/agent-parity";
import { Engine, type Gateway, type Runtime } from "../server/engine";
import { Store } from "../server/store";
import { dismissItem } from "../server/dismiss";
import { DEVELOPER } from "../shared/actor";
import { clock, workspace } from "./fixtures";
import { testQueue } from "./support/queue";

// An outside run (docs/outside-runs.md): Progress's run on the agent line, its asks and stuck items in Needs you, its
// answers through Follow-up's queue in Progress's own words. Fictional data only.
const at = (minutesAgo: number) => new Date(clock - minutesAgo * 60_000).toISOString();
const ask = (patch: Partial<OutsideRun["asks"][number]> = {}): OutsideRun["asks"][number] => ({
  id: "Q1", title: "Coupon stacking", question: "Can two coupons stack?", options: [{ letter: "A", label: "No" }, { letter: "B", label: "Yes" }],
  recommend: "A", big: null, background: null, mode: "work-around", askedBy: "main-agent", askedAt: at(5), answeredThere: null, ...patch,
});
const run = (patch: Partial<OutsideRun> = {}): OutsideRun => ({
  plugin: "Progress", title: "Checkout coupons", now: "Ticket 03: Coupon field", done: 2, total: 6, stuck: [], asks: [], outputs: [], finished: null,
  agentId: "main-agent", startedAt: at(30), updatedAt: at(1), ...patch,
});
const main = (patch: Partial<AgentFacts> = {}): AgentFacts => ({ agentId: "main-agent", role: "main", status: "idle", lastActivityAt: at(13), ...patch });
const stated = { "main-agent": { now: "Old milestone", done: ["a"], next: ["b", "c"], at: at(60) } };

test("an-open-run-speaks-before-a-stated-milestone: run before stated while open, after it once finished", () => {
  assert.deepEqual([...NOW_SOURCES], ["follow-up", "run", "stated", "task", "pr", "title"]);
  const open = workspace({ milestones: stated, outsideRun: run() });
  assert.equal(workOf(open, main())?.source, "run");
  assert.equal(workOf(open, main())?.text, "Ticket 03: Coupon field · 2 of 6 done");
  const finished = workspace({ milestones: stated, outsideRun: run({ finished: { outcome: "all done", at: at(1) }, done: 4, total: 4 }) });
  assert.equal(workOf(finished, main())?.source, "stated", "a finished run gives way to what the agent stated");
  assert.equal(workOf({ ...finished, milestones: {} }, main())?.text, "Progress run finished · 4 of 4 done");
  assert.notEqual(workOf({ ...finished, milestones: {} }, main({ status: "running" }))?.source, "run", "a finished run says so only until the next turn");
  assert.equal(workOf(workspace({ outsideRun: null }), main())?.source, "pr");
});

test("the agent line's states: waiting on a Progress question, answered in Progress, stuck", () => {
  const waiting = nowOf(workspace({ outsideRun: run({ asks: [ask()] }) }), main(), clock);
  assert.equal(waiting.state.text, "Waiting on your answer to Progress Q1");
  assert.equal(waiting.needs, "Answer Progress Q1");
  const there = nowOf(workspace({ outsideRun: run({ asks: [ask({ answeredThere: { state: "queued" } })] }) }), main(), clock);
  assert.equal(there.state.text, "Q1 answered in Progress · goes at turn end");
  assert.equal(lowerLead(there.state.text), "Q1 answered in Progress · goes at turn end", "after \"Main agent · \" an id keeps its case");
  assert.equal(lowerLead("Idle 3m"), "idle 3m");
  assert.equal(there.needs, null);
  const stuck = nowOf(workspace({ outsideRun: run({ stuck: [{ id: "blocked:T04", text: "Gateway down", ticket: "Ticket 04: Payment retries", since: at(3) }] }) }), main(), clock);
  assert.equal(stuck.state.text, "Stuck · Ticket 04");
  assert.equal(nowOf(workspace({ outsideRun: run({ asks: [ask()] }) }), main({ status: "running", turnStartedAt: at(2) }), clock).state.kind, "working", "a running agent is working, whatever it asked");
});

test("Needs you lists Progress Q1 and stuck items; an ask answered in Progress counts nowhere", () => {
  const w = workspace({ prs: [], outsideRun: run({ asks: [ask(), ask({ id: "Q2", title: "Rounding", answeredThere: { state: "held" } })], stuck: [{ id: "manual:S01", text: "CI is down", ticket: null, since: at(2) }] }) });
  const items = needsYou(w, clock);
  assert.deepEqual(items.map(i => i.key), ["question:Progress Q1", "stuck:manual:S01"]);
  assert.equal(items[0]!.title, "Progress Q1 · Coupon stacking");
  assert.equal(items[1]!.kind === "stuck" && items[1].detail, "From Progress · CI is down");
  assert.deepEqual(needsYou(workspace({ prs: [], outsideRun: run({ asks: [ask()], finished: { outcome: "done", at: at(1) } }) }), clock), [], "a finished run asks nothing");
});

test("Remove on a Progress question hides it in Follow-up only, keyed by when it was asked", () => {
  const w = workspace({ prs: [], outsideRun: run({ asks: [ask()] }) });
  const item = allNeeds(w, clock)[0]!;
  assert.equal(dismissPrint(item, w), `Progress Q1|${at(5)}`);
  dismissItem(w, "question:Progress Q1", DEVELOPER, clock, item.kind === "question" ? item.occurrence : undefined);
  assert.deepEqual(needsYou(w, clock), []);
  const reasked = { ...w, outsideRun: run({ asks: [ask({ askedAt: at(1) })] }) };
  assert.equal(needsYou(reasked, clock).length, 1, "a re-ask (new askedAt) comes back");
});

test("the answer RPC, answer_question and dismiss take \"Progress Q1\"", () => {
  assert.ok(answerQuestionRpc.input.safeParse({ workspaceId: "workspace", questionId: "Progress Q1", choice: "A", action: "send" }).success);
  assert.ok(!answerQuestionRpc.input.safeParse({ workspaceId: "workspace", questionId: "Other Q1", choice: "A", action: "send" }).success);
  const tool = RPC_TOOLS.find(t => t.name === "answer_question")!;
  assert.ok(tool.input.safeParse({ workspaceId: "workspace", questionId: "Progress Q1", choice: "A" }).success);
  assert.ok(dismissRpc.input.safeParse({ workspaceId: "workspace", key: "question:Progress Q1" }).success);
});

/** What a screen showing this ask sends: its id and when it was asked (at(5), the fixture's). */
const asked = (id = "Q1") => `Progress ${id}|${at(5)}`;

async function setup(t: { after(fn: () => unknown): void }, current: () => OutsideRun | null | undefined) {
  const root = await mkdtemp(join(tmpdir(), "follow-outside-"));
  const store = testStore(Store, root);
  await store.mutate(s => { s.workspaces.push(workspace({ prs: [] })); });
  const runtime: Runtime = { busy: false, reason: null, archived: false };
  const gateway: Gateway = { observe: async () => runtime, send: async () => undefined, label: async () => undefined, prepareRecovery: async () => ({ agentId: "r", contextPath: "/r.json" }), outsideRun: async () => current() };
  const q = await testQueue(root);
  t.after(async () => { q.queue.stop(); await q.queue.writer.flush().catch(() => undefined); await store.flush().catch(() => undefined); await rm(root, { recursive: true, force: true }); });
  const engine = new Engine(store, { observe: async () => new Map() } as never, gateway, q.queue.now);
  engine.attachQueue(q.queue);
  const w = async () => (await store.snapshot()).workspaces[0]!;
  return { store, engine, q, w };
}

test("the tick stores the run once and writes nothing while it is unchanged", async t => {
  let current: OutsideRun | null = run({ asks: [ask()] });
  const { engine, w } = await setup(t, () => current);
  await engine.tick();
  assert.equal((await w()).outsideRun?.title, "Checkout coupons");
  const writes = engine.outsideWrites;
  await engine.tick(); await engine.tick();
  assert.equal(engine.outsideWrites, writes, "the same run object: no write");
  current = null;
  await engine.tick();
  assert.equal((await w()).outsideRun, null);
});

test("Send queues Progress's own message to the agent that asked; the run dropping the ask settles it", async t => {
  let current: OutsideRun | null = run({ asks: [ask({ askedBy: "helper-agent" })] });
  const { engine, q, w } = await setup(t, () => current);
  await engine.tick();
  const { question } = await engine.answerOutside("workspace", "Progress Q1", { action: "send", choice: "B", words: "only on weekdays", ask: asked() });
  assert.equal(question.id, "Progress Q1");
  await engine.idle();
  assert.deepEqual(q.delivered.map(d => [d.text, d.to]), [["Q1 B\nonly on weekdays", "helper-agent"]]);
  assert.equal((await w()).outsideAnswers?.[0]?.answer.delivery.state, "sent");
  assert.deepEqual(needsYou(await w(), clock), [], "delivered: out of Needs you");
  current = run({ asks: [] });
  await engine.tick();
  assert.equal((await w()).outsideAnswers, undefined, "the agent recorded it: Follow-up's copy is done");
});

test("an answer given in Progress before the send goes out drops it: Answered in Progress", async t => {
  let current: OutsideRun | null = run({ asks: [ask()] });
  const { engine, q, w } = await setup(t, () => current);
  await engine.tick();
  q.queue.quietMs = 60_000; q.queue.capMs = 60_000;
  await engine.answerOutside("workspace", "Progress Q1", { action: "send", choice: "A", ask: asked() });
  current = run({ asks: [ask({ answeredThere: { state: "queued" } })] });
  await q.timers.fire(); await engine.idle();
  assert.deepEqual(q.delivered, [], "nothing sent twice");
  assert.equal(q.queue.list().recent[0]?.state, "cancelled");
  assert.equal(q.queue.list().recent[0]?.reason, "Answered in Progress");
  assert.equal((await w()).outsideAnswers?.[0]?.answer.delivery.state, "cancelled");
});

test("a delivered answer Progress still shows open comes back once per delivery", async t => {
  const current: OutsideRun | null = run({ asks: [ask()] });
  const { engine, q, w } = await setup(t, () => current);
  await engine.tick();
  await engine.answerOutside("workspace", "Progress Q1", { action: "send", choice: "A", ask: asked() });
  await engine.idle();
  q.timers.now += 1_000;
  engine.outsideTurnStarted("main-agent");
  await engine.outsideTurnEnded("main-agent");
  const back = needsYou(await w(), q.queue.now());
  assert.deepEqual(back.map(i => i.title), ["Your Progress Q1 answer was sent; Progress still shows it open"]);
  // Send again: a new delivery, which may come back once more; the old one never loops.
  await engine.answerOutside("workspace", "Progress Q1", { action: "resend", ask: asked(), delivery: back[0]!.kind === "answer" ? back[0]!.occurrence : undefined });
  await engine.idle();
  assert.equal(q.delivered.length, 2);
  assert.deepEqual(needsYou(await w(), q.queue.now()), []);
  await engine.outsideTurnEnded("main-agent");
  assert.deepEqual(needsYou(await w(), q.queue.now()), [], "a turn that started before the Send doesn't count");
});

test("a turn that started before the Send doesn't bring the answer back", async t => {
  const { engine, w } = await setup(t, () => run({ asks: [ask()] }));
  await engine.tick();
  engine.outsideTurnStarted("main-agent");
  await engine.answerOutside("workspace", "Progress Q1", { action: "send", choice: "A", ask: asked() });
  await engine.idle();
  await engine.outsideTurnEnded("main-agent");
  assert.deepEqual(needsYou(await w(), clock), []);
});

test("an ask answered in Progress is refused here; one Progress no longer shows open too", async t => {
  const { engine } = await setup(t, () => run({ asks: [ask({ answeredThere: { state: "sent" } })] }));
  await engine.tick();
  await assert.rejects(engine.answerOutside("workspace", "Progress Q1", { action: "send", choice: "A", ask: asked() }), /answered in Progress/);
  await assert.rejects(engine.answerOutside("workspace", "Progress Q9", { action: "send", choice: "A", ask: asked("Q9") }), /Progress Q9 changed since you saw it/);
});

test("the outside questions are the open run's asks with Progress's own id kept", () => {
  const qs = outsideQuestions(workspace({ outsideRun: run({ asks: [ask()] }) }));
  assert.deepEqual(qs.map(q => [q.id, q.outside.ownId, q.askedBy]), [["Progress Q1", "Q1", "main-agent"]]);
  assert.equal(runWork(run({ finished: { outcome: "x", at: at(1) } }), false), "Progress run · 2 of 6 done", "Finished said once on a row that already says it");
});

test("the brief card and the finish flag count open Progress asks: never \"No ask stated\" beside one", () => {
  const w = workspace({ prs: [], outsideRun: run({ asks: [ask()] }) });
  const items = needsYou(w, clock);
  const now = new Date(clock).toISOString();
  const row = { needs: { since: now, reasons: [{ reason: "finished" as const, detail: "", at: now }] }, snooze: null, brief: null };
  const h = flagHeadline(row as Parameters<typeof flagHeadline>[0], clock, items);
  assert.equal(h?.key, "question");
  assert.equal(h?.line, "Progress Q1 · Coupon stacking", "one Progress ask still names whose it is");
  assert.equal(h?.label, "Question", "the line names the ask; the label doesn't repeat it");
  const brief = { state: "open" as const, kind: "done" as const, source: "none" as const, ask: "No ask stated" };
  assert.equal(briefCardShown(brief, row, items.length), false, "a brief without an ask doesn't draw beside the open ask");
  assert.equal(briefCardAsk(brief, row, items), "Waiting on your answer to Progress Q1");
  const there = workspace({ prs: [], outsideRun: run({ asks: [ask({ answeredThere: { state: "queued" } })] }) });
  assert.equal(briefCardShown(brief, row, needsYou(there, clock).length), true, "an ask answered in Progress counts nowhere");
});

test("agents read the run too: workspace_status, inbox_list and workspace_now carry it", async () => {
  const w = workspace({ id: "ws-run", mainAgentId: "main-agent", prs: [], outsideRun: run({ asks: [ask(), ask({ id: "Q2", answeredThere: { state: "held" } })], stuck: [{ id: "manual:S01", text: "CI is down", ticket: null, since: at(2) }] }) });
  const status = compact("workspace_status", {}, w) as { outsideRun: { openAsks: { id: string; answeredThere: string | null }[]; stuck: unknown[]; now: string } };
  assert.deepEqual(status.outsideRun.openAsks.map(a => [a.id, a.answeredThere]), [["Progress Q1", null], ["Progress Q2", "held"]]);
  assert.equal(status.outsideRun.stuck.length, 1);
  assert.equal(status.outsideRun.now, "Ticket 03: Coupon field");
  const row = { agentId: "main-agent", title: "Coupons", workspaceTitle: "Coupons", workspaceId: "ws-run", status: "idle", needs: null, snooze: null, enable_finish_flags: true };
  const actions = new AgentActions({ store: { snapshot: async () => ({ version: 1, workspaces: [w] }) }, inbox: { list: async () => ({ enabled: true, rows: [row] }), noteAction: async () => undefined }, now: () => clock } as never);
  const listed = await actions.run("helper-1", "inbox_list", {}) as { rows: { outsideRun?: { work: string; openAsks: string[]; stuck: number } }[] };
  assert.deepEqual(listed.rows[0].outsideRun, { plugin: "Progress", work: "Ticket 03: Coupon field · 2 of 6 done", openAsks: ["Progress Q1"], stuck: 1 });
  const now = workspaceNow(w, [{ ...row, lastActivityAt: at(13) } as never], clock);
  assert.equal(now[0]?.work?.source, "run");
});
