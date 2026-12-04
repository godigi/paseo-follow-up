// an-outside-answer-names-the-ask-it-saw and a-remove-names-what-it-saw (AGENTS.md invariant 209) through the real
// worker: contribute() from index.server.ts in a temp PASEO_HOME, its real handlers, contracts, stores and agent tools.
// Only the owner's run file is faked (PaseoGateway.outsideRun), and the daemon hangs. Old request shapes are declined
// with a reload line, and an agent's confirmed plan acts on what its dry run saw. Server code is imported after
// hangingHost() (it reads PASEO_HOME). Fictional data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeServer, hanging, hangingHost, type Registered } from "./support/hanging-host";
import { seed } from "./support/seed";
import { FIXTURE } from "./support/sample-input";
import { OLD_INPUTS } from "./fixtures/contracts-2.6.0";
import type { OutsideRun } from "../shared/outside-run";
import type { Workspace } from "../shared/model";

const CALLER = "caller-agent";

test("old request shapes and agent plans through a real worker", { timeout: 120_000 }, async t => {
  const host = await hangingHost();
  t.after(() => host.close());
  await seed(host.directory);
  const { stateSchema } = await import("../shared/model");
  const { A, askToken, B, OLD_ANSWER_SCREEN, OLD_REMOVE_SCREEN, QID, runAt, STALE_ANSWER } = await import("./support/open-asks-outside");
  const asked = (askedAt: string): OutsideRun => { const r = runAt(askedAt); return { ...r, agentId: FIXTURE.agentId, asks: r.asks.map(a => ({ ...a, askedBy: FIXTURE.agentId })) }; };
  const file = join(host.directory, "state.json");
  const state = stateSchema.parse(JSON.parse(await readFile(file, "utf8")));
  const now = Date.now(), iso = (ms: number) => new Date(now + ms).toISOString();
  const first = state.workspaces[0]!;
  first.outsideRun = asked(A);
  first.questions.push({ ...first.questions[0]!, id: "Q2", askedAt: iso(-3_600_000), answer: { choice: "A", at: iso(-1_800_000), by: "developer", delivery: { state: "failed", to: FIXTURE.agentId, messageId: "m-Q2", at: iso(-1_800_000), reason: "The agent is gone." } } });
  await writeFile(file, JSON.stringify(stateSchema.parse(state)), { mode: 0o600 });

  const source = { current: asked(A) };
  const { PaseoGateway } = await import("../server/daemon");
  const { Engine } = await import("../server/engine");
  PaseoGateway.prototype.outsideRun = async () => source.current;
  type Inner = { store: { snapshot(): Promise<{ workspaces: Workspace[] }>; mutateWorkspace(id: string, f: (w: Workspace) => void): Promise<unknown> }; applyOutside(w: Workspace): Promise<void> };
  let engine!: Inner;
  const attach = Engine.prototype.attachQueue;
  Engine.prototype.attachQueue = function (this: InstanceType<typeof Engine>, queue) { engine = this as unknown as Inner; attach.call(this, queue); };

  const { default: contribute } = await import("../index.server");
  const { server, handlers } = fakeServer();
  const stop = contribute(server as never) as unknown as () => Promise<void>;
  t.after(() => stop());
  const caller = { id: CALLER, workspaceId: "caller-workspace", labels: {}, archivedAt: null, title: "Helper" };
  /** Paseo, hanging, except that it knows the calling agent. */
  const paseo = new Proxy({}, { get: (_t, k) => k === "agents" ? { ref: () => ({ refresh: async () => ({ agent: caller }) }) } : k === "then" ? undefined : (hanging() as Record<string | symbol, unknown>)[k] });
  const call = async <T>(name: string, input: unknown) => { const h = handlers.get(name) as Registered | undefined; if (!h) throw new Error(`Unknown RPC method: ${name}`); return await h.run(await h.input.parseAsync(input), { paseo }) as T; };
  const workspaceId = FIXTURE.workspaceId;
  const get = async () => (await call<{ workspace: Workspace }>("follow.get", { workspaceId })).workspace;
  type Item = { id: string; kind: string };
  const queued = async () => (await call<{ items: Item[] }>("follow.queue-list", {})).items;
  const written = async () => { const w = await get(); return JSON.stringify({ answers: w.outsideAnswers ?? null, dismissed: w.dismissed ?? null, questions: w.questions.map(q => [q.id, q.closed, q.answer?.delivery.messageId]), queue: (await queued()).map(i => i.id) }); };
  const declined = async (work: () => Promise<unknown>, line: RegExp) => { const before = await written(); await assert.rejects(work(), line); assert.equal(await written(), before, "nothing was written, queued or sent"); };
  /** The owner's file changed and the worker read it. */
  const owner = async (askedAt: string) => { source.current = asked(askedAt); await engine.applyOutside((await engine.store.snapshot()).workspaces.find(w => w.id === workspaceId)!); };
  const tool = <T = { planId: string; change: Record<string, unknown> }>(name: string, args: Record<string, unknown>) => call<T>("follow.agent-act", { agentId: CALLER, tool: name, args });
  const confirm = (name: string, planId: string) => tool(name, { confirm: true, planId });
  await get();
  /** The first ask, open, with nothing answered or removed: each case stands on its own. */
  const fresh = async () => { await engine.store.mutateWorkspace(workspaceId, w => { w.outsideAnswers = undefined; w.dismissed = undefined; }); await owner(A); };

  await t.test("2.6.0's answer-question with an outside id is declined, every action", async () => {
    await fresh();
    for (const action of ["send", "copy", "chat", "resend"]) {
      const old = OLD_INPUTS["follow.answer-question"].parse({ workspaceId, questionId: QID, choice: "A", action });
      await declined(() => call("follow.answer-question", old), OLD_ANSWER_SCREEN);
    }
  });

  await t.test("2.6.0's Remove of an outside ask or a delivery failure is declined", async () => {
    await fresh();
    await declined(() => call("follow.dismiss", OLD_INPUTS["follow.dismiss"].parse({ workspaceId, key: `question:${QID}` })), OLD_REMOVE_SCREEN);
    await declined(() => call("follow.dismiss", OLD_INPUTS["follow.dismiss"].parse({ workspaceId, key: "answer:Q2" })), OLD_REMOVE_SCREEN);
    await declined(() => call("follow.dismiss-question", OLD_INPUTS["follow.dismiss-question"].parse({ workspaceId, questionId: QID })), OLD_REMOVE_SCREEN);
  });

  await t.test("answer_question: a plan made on one ask never answers the next", async () => {
    await fresh();
    const plan = await tool("answer_question", { workspaceId, questionId: QID, choice: "B" });
    await owner(B);
    await declined(() => confirm("answer_question", plan.planId), STALE_ANSWER);
  });

  await t.test("a dry run on something that isn't there is refused, and makes no plan", async () => {
    await fresh();
    await assert.rejects(tool("answer_question", { workspaceId, questionId: "Progress Q2", choice: "A" }), /Progress Q2 isn't open/);
    await assert.rejects(tool("dismiss_question", { workspaceId, questionId: "Progress Q2" }), /isn't in Needs you/);
    for (const key of ["question:Progress Q2", "answer:Q9", "message:msg:none"])
      await assert.rejects(tool("dismiss_item", { workspaceId, key }), /isn't in Needs you/);
  });

  for (const [name, args] of [["dismiss_question", { questionId: QID }], ["dismiss_item", { key: `question:${QID}` }]] as const) {
    await t.test(`${name}: a plan made on one ask never removes the next`, async () => {
      await fresh();
      const plan = await tool(name, { workspaceId, ...args });
      await owner(B);
      await declined(() => confirm(name, plan.planId), /changed since you saw it, so nothing was removed/);
    });
  }

  await t.test("dismiss_item: a plan made on one failure or message never removes the next", async () => {
    await engine.store.mutateWorkspace(workspaceId, w => { w.undelivered = [{ id: "msg:1", agentId: FIXTURE.agentId, agentTitle: null, state: "failed", reason: "The agent is gone.", since: iso(-60_000), at: iso(-60_000) }]; });
    const message = await tool("dismiss_item", { workspaceId, key: "message:msg:1" });
    await engine.store.mutateWorkspace(workspaceId, w => { w.undelivered![0]!.at = iso(-1_000); });
    await declined(() => confirm("dismiss_item", message.planId), /changed since you saw it, so nothing was removed/);
    const failure = await tool("dismiss_item", { workspaceId, key: "answer:Q2" });
    await engine.store.mutateWorkspace(workspaceId, w => { w.questions.find(q => q.id === "Q2")!.answer!.delivery.at = iso(-1_000); });
    await declined(() => confirm("dismiss_item", failure.planId), /changed since you saw it, so nothing was removed/);
  });

  await t.test("after a reload the declined actions go through: follow.answer-outside, and Remove naming what it saw", async () => {
    await fresh();
    await call("follow.answer-outside", { workspaceId, questionId: QID, action: "copy", choice: "A", ask: askToken(A) });
    assert.deepEqual((await get()).outsideAnswers?.map(a => [a.askedAt, a.answer.delivery.state]), [[A, "copied"]]);
  });

  await t.test("answer_question on a copied answer names that record, and its dry run shows the record's pick", async () => {
    await fresh();
    await call("follow.answer-outside", { workspaceId, questionId: QID, action: "copy", choice: "A", ask: askToken(A) });
    const plan = await tool("answer_question", { workspaceId, questionId: QID, choice: "B" });
    assert.equal(plan.change.choice, "A");
    await confirm("answer_question", plan.planId);
    assert.deepEqual((await get()).outsideAnswers?.map(a => [a.answer.choice, a.answer.delivery.messageId !== null]), [["A", true]]);
  });

  await t.test("Undo still works on an item that is out of Needs you", async () => {
    await fresh();
    const remove = await tool("dismiss_item", { workspaceId, key: `question:${QID}` });
    await confirm("dismiss_item", remove.planId);
    assert.equal((await get()).dismissed?.some(d => d.key === `question:${QID}`), true);
    const undo = await tool("dismiss_item", { workspaceId, key: `question:${QID}`, undo: true });
    await confirm("dismiss_item", undo.planId);
    assert.equal((await get()).dismissed?.some(d => d.key === `question:${QID}`) ?? false, false);
  });

  await t.test("queue_action still retries a queued message that has no Needs-you row", async () => {
    await call("follow.answer-question", { workspaceId, questionId: FIXTURE.questionId, choice: "A", action: "send" });
    const item = (await queued()).find(i => i.id.includes(`:${FIXTURE.questionId}`));
    assert.ok(item, "Follow-up's own question answers as before, and queues");
    assert.equal((await get()).undelivered?.some(m => m.id === item.id) ?? false, false);
    const plan = await tool("queue_action", { itemId: item.id, action: "retry" });
    await confirm("queue_action", plan.planId);
  });
});
