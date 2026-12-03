import test from "node:test";
import assert from "node:assert/strict";
import { controlAndSend } from "../server/agent-actions";
import { Engine, repairItemId, type Gateway, type Runtime } from "../server/engine";
import { Store } from "../server/store";
import { liveLine, needsYou } from "../shared/attention";
import type { InboxRow } from "../shared/inbox";
import { buildHome } from "../shared/home";
import { completionCheck } from "../shared/model";
import { SETTLE_MS } from "../shared/send-decision";
import { rowMenu } from "../shared/row-menu";
import { violations } from "../shared/status-invariants";
import { clock, pr, snapshot, workspace } from "./fixtures";
import { queueEngine } from "./support/queue";
import { tempDir, testStore } from "./support/store-temp-dir";

async function fixture(t: { after(fn: () => unknown): void }, initial = snapshot({ state: "MERGED", mergeCommit: "merge-1" })) {
  const root = await tempDir(t, "follow-done-check-");
  const store = testStore(Store, root);
  const w = workspace({ enable_auto_sends: true, prs: [pr({ snapshot: initial })] });
  await store.mutate(s => { s.workspaces.push(w); });
  let now = clock;
  const sends: string[] = [];
  const runtime: Runtime = { busy: false, reason: null, archived: false, mainLoaded: true, mainRecent: true };
  let holdDelivery = false;
  const gateway: Gateway = {
    prepareRecovery: async () => ({ agentId: "recovery", contextPath: "fixture" }),
    label: async () => {},
    observe: async (_w, fresh) => fresh && holdDelivery ? { ...runtime, busy: true } : runtime,
    send: async (_w, _b, text) => { sends.push(text); },
  };
  const github = { observe: async (prs: typeof w.prs) => new Map(prs.map(p => [p.key, { snapshot: p.snapshot && { ...p.snapshot, observedAt: new Date(now).toISOString() }, error: null }])) };
  const engine = new Engine(store, github, gateway, () => now);
  const { queue } = await queueEngine(engine, gateway, root);
  queue.now = () => now;
  const get = async () => (await store.snapshot()).workspaces[0]!;
  const queued = async () => (await get()).batches.find(b => b.state === "pending" && completionCheck(b));
  const refresh = async (ms = 15_000) => { now += ms; await engine.tick(); };
  const send = async () => {
    const b = await queued();
    assert.ok(b, "a Done check is queued");
    await engine.sendPending(w.id, b.id);
    return b.id;
  };
  const retry = async (id: string) => { await controlAndSend(store, engine, { workspaceId: w.id, retryBatchId: id }, now); await engine.idle(); };
  // The main agent's turn ended, so the inbox flags its row finished with a brief that asks nothing.
  const finished = (w: Awaited<ReturnType<typeof get>>) => ({ agentId: w.mainAgentId, workspaceId: w.id, workspaceTitle: "Receipt footer", status: "idle",
    needs: { reasons: [{ reason: "finished" as const, at: new Date(now).toISOString(), detail: "", dedupeKey: `${w.mainAgentId}:finished` }], since: new Date(now).toISOString() },
    brief: { kind: "unknown", source: "none", state: "open", ask: "No ask stated", at: new Date(now).toISOString() } }) as unknown as InboxRow;
  const home = (w: Awaited<ReturnType<typeof get>>) => buildHome({ rows: [finished(w)], tracked: [w], paseo: [], now });
  const row = (w: Awaited<ReturnType<typeof get>>) => { const h = home(w); return h.byKey.get(`agent:${w.mainAgentId}`) ?? h.byKey.get(`ws:${w.id}`)!; };
  const menu = (w: Awaited<ReturnType<typeof get>>) => rowMenu({ s: row(w), flagged: false, snoozedUntil: null, w, needs: needsYou(w, now), branch: null, canAsk: false }).flatMap(group => group.items);
  await engine.tick();
  return { store, engine, queue, sends, get, queued, refresh, send, retry, row, menu, now: () => now, holdDelivery: (held: boolean) => { holdDelivery = held; } };
}

test("a timed-out Done check stays delivered until the completion condition changes", async t => {
  const f = await fixture(t);
  const id = await f.send();
  await f.refresh(121_000);
  await f.refresh();
  const w = await f.get();
  assert.equal(w.batches.find(b => b.id === id)?.unacknowledged, true);
  assert.equal(await f.queued(), undefined);
  assert.equal(liveLine(w, f.now()).text, "Done not declared");
  assert.equal(f.row(w).line, "Done not declared", "Home's finished row says it, not \"No ask stated\"");
  assert.equal(w.completion, null);
  await f.store.mutate(s => { s.workspaces[0]!.prs[0]!.snapshot!.head = "new-head"; });
  await f.refresh();
  assert.ok(await f.queued());
  assert.equal(f.sends.length, 1, "the changed check still waits for an explicit Send");
});

test("the acknowledged reason is shown and Ask again sends a separate check in one click", async t => {
  const f = await fixture(t);
  const id = await f.send();
  await f.engine.acknowledge("main-agent", id, "completed", "The release record still needs verification.");
  await f.refresh();
  const w = await f.get();
  assert.equal(w.completion, null, "acknowledging does not declare Done");
  assert.match(f.row(w).line, /^Done not declared · The release record/);
  const action = f.menu(w).find(item => item.label === "Ask to finish again");
  assert.equal(action?.arg, id);
  assert.deepEqual(violations(w, f.now()), []);
  const completed = w.batches.find(b => b.id === id)!;
  const contradictory = { ...w, batches: [...w.batches, { ...completed, id: "queued", state: "pending" as const }] };
  assert.ok(violations(contradictory, f.now()).some(v => v.id === "a-settled-done-check-is-not-queued-again"));
  await f.retry(action.arg!);
  assert.equal(f.sends.length, 2, "Ask again sends the new check, with no Ask to finish after it");
  const again = (await f.get()).batches.at(-1)!;
  assert.notEqual(again.id, id);
  assert.ok(completionCheck(again) && again.state !== "pending");
  assert.equal(again.attempts, 1, "an explicitly requested check has a fresh delivery retry count");
  assert.equal(again.automatic, undefined, "the developer's click, never an Auto-send");
});

test("Ask again is refused while a repair awaits acknowledgment", async t => {
  const f = await fixture(t);
  const id = await f.send();
  await f.engine.acknowledge("main-agent", id, "completed", "The release record still needs verification.");
  await f.refresh();
  await f.store.mutate(s => {
    const w = s.workspaces[0]!;
    const repair = { ...w.batches.find(b => b.id === id)!, id: "repair-1", messageId: "repair-message-1", state: "sent" as const, tasks: [{ ...w.batches[0]!.tasks[0]!, kind: "conflict" as const, key: "conflict:example" }] };
    delete repair.doneCheckOutcome;
    w.batches.push(repair);
  });
  await assert.rejects(f.retry(id), /already queued or with the main agent/);
  assert.equal(f.sends.length, 1);
  assert.equal(await f.queued(), undefined);
});

// Ask again (a completed check) sends at once, so only a blocked check's Retry is left queued here.
for (const outcome of ["blocked"] as const) {
  test(`a ${outcome} Done check cannot be auto-sent when a queued conflict clears`, async t => {
    const closed = snapshot({ state: "CLOSED" });
    const f = await fixture(t, closed);
    const id = await f.send();
    await f.engine.acknowledge("main-agent", id, outcome, "The deployment record is unavailable.");
    await f.refresh();
    await f.retry(id);

    f.holdDelivery(true);
    await f.store.mutate(s => { s.workspaces[0]!.prs[0]!.snapshot = { ...closed, state: "OPEN", conflict: true }; });
    await f.refresh();
    await f.refresh(SETTLE_MS + 1);
    const repair = (await f.get()).batches.find(b => b.state === "pending" && b.tasks.some(t => t.kind === "conflict"))!;
    assert.ok(repair);
    const queueId = repairItemId("workspace", repair.id);
    assert.equal(f.queue.get(queueId)?.ref.automatic, "1", "Auto-send queued the repair");
    assert.equal(f.queue.get(queueId)?.state, "queued", "the repair has not been delivered");
    assert.equal(f.sends.length, 1);

    await f.store.mutate(s => { s.workspaces[0]!.prs[0]!.snapshot = closed; });
    f.holdDelivery(false);
    await f.refresh(121_000);
    assert.equal(f.sends.length, 1, "the auto repair must not turn into a Done-check send");
    assert.equal(f.queue.get(queueId)?.state, "cancelled");
    const queued = await f.queued();
    assert.ok(queued, "the developer's request still waits for Ask to finish");
    assert.equal(needsYou(await f.get(), f.now()).find(i => i.kind === "send")?.batchId, queued.id);
  });
}

test("blocked Retry still releases the send when a newer Done check is queued", async t => {
  const f = await fixture(t);
  const id = await f.send();
  await f.engine.acknowledge("main-agent", id, "blocked", "The deployment record is unavailable.");
  await f.store.mutate(s => {
    s.workspaces[0]!.prs.push(pr({ key: "example/app#2", number: 2, snapshot: snapshot({ state: "MERGED", mergeCommit: "merge-2" }) }));
  });
  await f.refresh();
  const newer = await f.queued();
  assert.ok(newer);
  await f.retry(id);
  await f.engine.sendPending("workspace", newer.id);
  assert.equal(f.sends.length, 2);
});

test("an acknowledgment using declaration wording still shows the reason", async t => {
  const f = await fixture(t);
  const id = await f.send();
  const words = "The main agent declared Done.";
  await f.engine.acknowledge("main-agent", id, "completed", words);
  await f.refresh();
  const w = await f.get();
  assert.equal(w.completion, null);
  assert.equal(liveLine(w, f.now()).text, `Done not declared · ${words}`);
  assert.ok(f.menu(w).some(item => item.label === "Ask to finish again"));
});

test("a legacy acknowledgment without a send timestamp has no reason or Ask again action", async t => {
  const f = await fixture(t);
  const id = await f.send();
  await f.engine.acknowledge("main-agent", id, "completed", "A reason saved by an earlier version.");
  await f.store.mutate(s => {
    const b = s.workspaces[0]!.batches.find(b => b.id === id)!;
    b.sentAt = null;
    if ("doneCheckOutcome" in b) delete b.doneCheckOutcome;
  });
  await f.refresh();
  const w = await f.get();
  assert.doesNotMatch(liveLine(w, f.now()).text, /Done not declared|A reason saved/);
  assert.ok(!f.menu(w).some(item => item.label === "Ask to finish again"));
  await assert.rejects(f.retry(id), /cannot be retried/);
});

test("a fresh acknowledgment is recorded even when it arrives before the send receipt", async t => {
  const f = await fixture(t);
  const id = await f.send();
  await f.store.mutate(s => {
    const b = s.workspaces[0]!.batches.find(b => b.id === id)!;
    b.state = "sending";
    b.sentAt = null;
  });
  await f.engine.acknowledge("main-agent", id, "completed", "The rollout needs more time.");
  await f.refresh();
  assert.match(liveLine(await f.get(), f.now()).text, /^Done not declared · The rollout/);
  await f.retry(id);
  assert.equal(f.sends.length, 2, "Ask again sends at once");
});

test("recording an explicit declaration retires the check even after the workspace reopens", async t => {
  const f = await fixture(t);
  const id = await f.send();
  await f.engine.acknowledge("main-agent", id, "completed", "Checked.");
  await f.refresh();
  await f.engine.declareDone("main-agent", "All work is finished.");
  assert.ok((await f.get()).completion);
  await f.store.mutate(s => { s.workspaces[0]!.completion = null; });
  await f.refresh();
  assert.doesNotMatch(liveLine(await f.get(), f.now()).text, /Done not declared/);
});
