import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { controlAndSend, controlWorkspace } from "../server/agent-actions";
import { ConversationGone } from "../server/delivery";
import { Engine, repairItemId, type Gateway, type Runtime } from "../server/engine";
import { batchPrompt } from "../server/tasks";
import { Store } from "../server/store";
import { activeNeeds, dismissPrint, headerLine, liveLine, needKey, needsYou } from "../shared/attention";
import { activity } from "../shared/activity";
import { deckCards } from "../shared/catch-up";
import { flagHeadline, workspaceHeadline } from "../shared/headline";
import { buildHome, homeCounts, trackedGroup } from "../shared/home";
import type { InboxRow } from "../shared/inbox";
import { completionCheck, summary, type Batch, type State, type Workspace } from "../shared/model";
import type { NewQueueItem } from "../shared/queue";
import { digestLine, workstreams } from "../shared/overseer";
import { questionSchema } from "../shared/questions";
import { freshPriorities, withoutFinishReminder, type Priority } from "../shared/priorities";
import { rowMenu } from "../shared/row-menu";
import { CANCELLED_ON_REQUEST, CHAT_GONE, DONE_CHECK_NOT_ASKED, MAIN_GONE_REASON, OTHER_REQUEST, SETTLE_MS } from "../shared/send-decision";
import { askAgainWords, batchView } from "../shared/status";
import { violations } from "../shared/status-invariants";
import { clock, pr, snapshot, workspace } from "./fixtures";
import { queueEngine } from "./support/queue";
import { tempDir, testStore } from "./support/store-temp-dir";

/** Words no owner-facing finish-check string may use. */
const PLUMBING = /main agent|declare done|\bbatch\b/i;
const merged = () => snapshot({ state: "MERGED", mergeCommit: "merge-1" });

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function fixture(t: { after(fn: () => unknown): void }, o: { auto?: boolean } = {}) {
  const root = await tempDir(t, "follow-done-quiet-");
  let now = clock;
  const sends: string[] = [];
  const runtime: Runtime = { busy: false, reason: null, archived: false, mainBusy: null, mainLoaded: true, mainRecent: true };
  const hooks: { fresh?: () => Promise<void>; send?: () => void } = {};
  const gateway: Gateway = {
    prepareRecovery: async () => ({ agentId: "recovery", contextPath: "fixture" }),
    label: async () => {},
    observe: async (_w, fresh) => { if (fresh && hooks.fresh) await hooks.fresh(); return { ...runtime }; },
    send: async (_w, _b, text) => { hooks.send?.(); sends.push(text); },
  };
  const github = { observe: async (prs: Workspace["prs"]) => new Map(prs.map(p => [p.key, { snapshot: p.snapshot && { ...p.snapshot, observedAt: new Date(now).toISOString() }, error: null }])) };
  const boot = async () => {
    const store = testStore(Store, root);
    const engine = new Engine(store, github, gateway, () => now);
    const { queue } = await queueEngine(engine, gateway, root);
    queue.now = () => now;
    return { store, engine, queue };
  };
  const first = testStore(Store, root);
  await first.mutate(s => { s.workspaces.push(workspace({ enable_auto_sends: o.auto ?? true, prs: [pr({ snapshot: merged() })] })); });
  await first.flush();
  const live = await boot();
  const f = {
    ...live, sends, runtime, hooks, now: () => now,
    get: async () => (await f.store.snapshot()).workspaces[0]!,
    check: async () => (await f.get()).batches.find(b => b.state === "pending" && completionCheck(b)),
    change: async (fn: (w: Workspace) => void) => { await f.store.mutate(s => { fn(s.workspaces[0]!); }); },
    refresh: async (ms = 15_000) => { now += ms; await f.engine.tick(); },
    /** The developer's request: Send on the queued check (the send_repairs action). */
    ask: async () => { const b = await f.check(); assert.ok(b, "a Done check is queued"); await f.engine.sendPending("workspace", b.id); return b.id; },
    /** Ask again: the panel's button, the row menu and retry_batch. */
    again: async (id: string) => { const reply = await controlAndSend(f.store, f.engine, { workspaceId: "workspace", retryBatchId: id }, now); await f.engine.idle(); return reply; },
    needs: async () => needsYou(await f.get(), now),
    /** A restart: the store and the queue are read again from disk. */
    restart: async () => { await f.queue.flush(); await f.store.flush(); f.queue.stop(); await f.engine.stop(); Object.assign(f, await boot()); await f.engine.idle(); },
  };
  await f.engine.tick();
  return f;
}

const row = (patch: Record<string, unknown> = {}): InboxRow => ({ agentId: "main-agent", workspaceId: "workspace", workspaceTitle: "Migration rollout", title: "Rollout", status: "idle",
  needs: null, snooze: null, brief: null, lastActivityAt: new Date(clock).toISOString(), ...patch }) as unknown as InboxRow;
const flagged = (reason: string, detail = "", brief: Record<string, unknown> | null = null, patch: Record<string, unknown> = {}) => row({
  needs: { reasons: [{ reason, at: new Date(clock).toISOString(), detail, dedupeKey: `${reason}:1` }], since: new Date(clock).toISOString() },
  brief: brief && { state: "open", at: new Date(clock).toISOString(), source: "agent", ...brief }, ...patch });
const openQuestion = (id: string) => questionSchema.parse({ id, title: "Keep the old retry rule?", question: "Keep it?", options: [{ letter: "A", label: "Keep" }, { letter: "B", label: "Drop" }], askedBy: "main-agent", askedAt: new Date(clock).toISOString(), mode: "stop" });
const home = (w: Workspace, rows: InboxRow[] = [], now = clock, priorities: Priority[] = []) => buildHome({ rows, tracked: [w], paseo: [], now, priorities });
const homeRow = (w: Workspace, now = clock) => home(w, [], now).byKey.get("ws:workspace")!;
const menu = (w: Workspace, now: number) => rowMenu({ s: homeRow(w, now), flagged: false, snoozedUntil: null, w, needs: needsYou(w, now), branch: null, canAsk: false }).flatMap(g => g.items);

/** Every string Follow-up itself writes about the finish check, on every surface that draws it. */
function finishStrings(w: Workspace, now: number): string[] {
  const items = needsYou(w, now).filter(i => i.kind === "send" && i.finish);
  const head = items.length ? workspaceHeadline(items) : null;
  const s = homeRow(w, now);
  const view = batchView(w, now);
  const ids = w.batches.filter(completionCheck).map(b => b.id);
  return [
    ...items.flatMap(i => [i.title, "detail" in i ? i.detail ?? "" : "", i.kind === "send" ? i.blocker ?? "" : ""]),
    head?.label ?? "", head?.line ?? "", s.word ?? "", s.line,
    // A runtime reason (a gone chat, an unreadable agent) is the runtime's line, not the check's.
    ...(w.runtimeReason ? [] : [liveLine(w, now).text, headerLine(w, now).text]),
    view?.kind === "finish" && view.phase === "sent" ? view.line : "",
    ...activity(w).filter(a => ids.some(id => a.key.endsWith(id))).flatMap(a => [a.text, a.detail ?? ""]),
    ...ids.map(id => askAgainWords(w, id) ?? ""),
    ...menu(w, now).filter(m => m.action === "retry_batch" || m.action === "send_repairs").map(m => m.label),
  ];
}
const plain = (w: Workspace, now: number) => { for (const text of finishStrings(w, now)) assert.doesNotMatch(text, PLUMBING, text); };

/** No Needs-you item, pill, count or notification comes from a check nobody asked for. */
function quiet(w: Workspace, now: number): void {
  assert.deepEqual(needsYou(w, now), []);
  assert.deepEqual(activeNeeds(w, now), []);
  assert.equal(trackedGroup(w, now), "quiet");
  const model = home(w, [], now);
  assert.equal(homeCounts(model).needs, 0);
  assert.equal(homeCounts(model).sending, 0);
  assert.equal(homeCounts(model).archivable, 0, "nothing is ready to archive without a declaration");
  assert.deepEqual(deckCards({ model, rows: [], items: () => needsYou(w, now) }), []);
  assert.equal(homeRow(w, now).line, "Not yet confirmed finished");
  assert.equal(liveLine(w, now).text, "Not yet confirmed finished");
  assert.equal(headerLine(w, now).text, "Not yet confirmed finished");
  assert.equal(batchView(w, now), null);
  assert.ok(!menu(w, now).some(m => ["send_repairs", "retry_batch"].includes(m.action)), "no new row-menu entry asks for it");
  assert.deepEqual(violations(w, now), []);
}

test("a never-requested Done check asks the developer nothing and is never sent", async t => {
  const f = await fixture(t);
  assert.ok(await f.check());
  quiet(await f.get(), f.now());
  for (let i = 0; i < 3; i++) await f.refresh(SETTLE_MS + 1);
  assert.equal(f.sends.length, 0);
  quiet(await f.get(), f.now());
  plain(await f.get(), f.now());
});

test("no state of a never-requested check yields a finish item", async t => {
  const f = await fixture(t);
  const w = await f.get();
  const patches: Partial<Workspace>[] = [{ enable_auto_sends: false }, { sendWait: "stale" }, { dormant: true }, { runtimeBusy: true }, { backgroundBusy: true },
    { goneAgent: { agentId: "main-agent", at: new Date(clock).toISOString(), reason: "gone" } }, { hold: "Held by the developer" }];
  for (const patch of patches) {
    const items = needsYou({ ...w, ...patch }, f.now());
    assert.ok(!items.some(i => i.kind === "send"), JSON.stringify(patch));
  }
  // A stored reason says nothing on its own, whatever it reads: only a recorded request makes a card.
  for (const reason of [DONE_CHECK_NOT_ASKED, "Auto-send was turned off.", "Held by the developer", MAIN_GONE_REASON, CANCELLED_ON_REQUEST]) {
    const refused = { ...w, batches: w.batches.map(b => ({ ...b, refusal: { reason, at: new Date(clock).toISOString() } })) };
    assert.deepEqual(needsYou(refused, f.now()), [], reason);
  }
});

test("removing the finish item leaves other flags, permissions and questions alone", async t => {
  const f = await fixture(t);
  const w = await f.get();
  const finished = flagged("finished", "");
  const helper = flagged("finished", "", null, { agentId: "helper-agent", title: "Helper" });
  const both = home(w, [finished, helper], f.now());
  assert.deepEqual(both.groups.find(g => g.id === "needs")?.items.map(s => s.key).sort(), ["agent:helper-agent", "agent:main-agent"]);
  assert.equal(flagHeadline(finished, f.now())?.key, "finished", "an independent Finished flag still notifies");

  const permission = flagged("permission", "Bash", { kind: "action", ask: "Arrange an independent review of the delta" });
  const asked = home(w, [permission], f.now()).byKey.get("agent:main-agent")!;
  assert.equal(asked.group, "needs");
  assert.equal(asked.word, "Permission");

  // An open question reads the same with and without the pending check beside it, over a running or a snoozed row too:
  // only the check's own contribution is gone.
  const withQuestion = { ...w, questions: [openQuestion("Q1")] };
  const without = { ...withQuestion, batches: [] };
  const running = row({ status: "running", agentId: "helper-agent" });
  const snoozed = flagged("finished", "", null, { agentId: "helper-agent", snooze: { until: new Date(clock + 3_600_000).toISOString(), at: new Date(clock).toISOString() } });
  for (const rows of [[], [running], [snoozed], [flagged("finished")], [row({ status: "running" })]]) {
    const places = (x: Workspace) => home(x, rows, f.now()).groups.map(g => [g.id, g.items.map(s => `${s.key}:${s.word}:${s.line}`)]);
    assert.deepEqual(places(withQuestion), places(without));
  }
  assert.equal(home(withQuestion, [], f.now()).groups.find(g => g.id === "needs")?.items[0]?.word, "Question");
  assert.deepEqual(needsYou(withQuestion, f.now()).map(i => i.kind), ["question"]);
});

test("a running agent, a live PR and a tracked waiting task keep their own place", async t => {
  const f = await fixture(t);
  const w = await f.get();
  assert.equal(trackedGroup({ ...w, runtimeBusy: true }, f.now()), "running");
  assert.equal(trackedGroup({ ...w, prs: [pr()] }, f.now()), "waiting");
  const waiting = { id: "o1", title: "Wait for the registry publish", status: "waiting", enable_follow_up: true, afterPrs: [], revision: 1, updatedAt: new Date(clock).toISOString() } as unknown as Workspace["obligations"][number];
  assert.equal(trackedGroup({ ...w, obligations: [waiting] }, f.now()), "waiting");
});

test("an upgrade: stored reminder text is dropped when read, an old brief and a real question stay", async t => {
  const f = await fixture(t);
  const stored = await f.get();
  const at = new Date(clock).toISOString();
  const priority = (reason: string): Priority => ({ workspaceId: "workspace", score: 80, reason, sources: [{ kind: "paseo", label: "Paseo" }], at, by: "ranker" });
  // What the ranker's own fallback stored: the row's word and line, clipped.
  const old = priority("Ready to finish: Ask the main agent to check and declare D…");
  assert.equal(freshPriorities([old], clock).byWorkspace.get("workspace")?.reason, "");
  const mixed = priority("Ready to finish · Dana asked twice, demo tomorrow");
  assert.equal(freshPriorities([mixed], clock).byWorkspace.get("workspace")?.reason, "Dana asked twice, demo tomorrow");
  assert.equal(withoutFinishReminder("Ready to finish · iOS release needs approval"), "iOS release needs approval", "what stays reads as written");
  for (const p of [old, mixed]) {
    const model = home(stored, [], clock, [p]);
    const s = model.byKey.get("ws:workspace")!;
    assert.doesNotMatch(`${s.priority?.reason ?? ""} ${s.line}`, PLUMBING);
    assert.doesNotMatch(`${s.priority?.reason ?? ""} ${s.line}`, /ready to finish/i);
    const digest = workstreams({ rows: [], tracked: [stored], paseo: [], priorities: [p], now: clock }).map(digestLine).join("\n");
    assert.doesNotMatch(digest, /ready to finish|declare d/i);
    assert.doesNotMatch(digest, /P80 {2,}·/);
  }
  const brief = flagged("finished", "", { kind: "action", ask: "Switch the main agent so it can declare Done" });
  const asked = { ...stored, questions: [openQuestion("Q1")] };
  const model = home(asked, [brief], clock, [mixed]);
  const s = model.byKey.get("agent:main-agent")!;
  assert.equal(s.group, "needs");
  assert.equal(s.line, "Switch the main agent so it can declare Done", "an agent's old brief is never cleared by code");
  assert.deepEqual(needsYou(asked, clock).map(i => i.kind), ["question"]);
});

test("only Follow-up's own reminder phrases are removed from a stored reason", () => {
  const cleaned = (reason: string) => withoutFinishReminder(reason);
  assert.equal(cleaned("Ready to finish"), "");
  assert.equal(cleaned("Ready to finish · ask the main agent to check and declare Done"), "");
  assert.equal(cleaned("Ready to fi…"), "");
  assert.equal(cleaned("Ask the main agent to check and decl..."), "");
  assert.equal(cleaned("Its work is in: ask the main agent to check and declare Done."), "");
  assert.equal(cleaned("Waiting for the main agent to declare Done"), "");
  assert.equal(cleaned("ACME-12 due today · Ready to finish"), "ACME-12 due today");
  assert.equal(cleaned("ACME-12 due today; ready to finish; Dana is waiting"), "ACME-12 due today; Dana is waiting");
  for (const kept of ["Almost ready to finish the migration", "Ready to finish the migration by Friday", "Finish the invoice export", "Dana: ask the main agent about pricing", "Waiting on review to finish", "Ready…"])
    assert.equal(cleaned(kept), kept);
});

// ---------- asking ----------

test("a requested check that only waits shows no card, and goes once the agent is free", async t => {
  const f = await fixture(t);
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  const id = await f.ask();
  for (let i = 0; i < 3; i++) await f.refresh(121_000);
  assert.equal(f.sends.length, 0);
  assert.deepEqual((await f.needs()).filter(i => i.kind === "send"), []);
  assert.equal((await f.get()).batches.find(b => b.id === id)?.ask, "queued");
  f.runtime.busy = false; f.runtime.mainBusy = null;
  await f.refresh();
  assert.equal(f.sends.length, 1);
  const w = await f.get();
  assert.equal(w.batches.find(b => b.id === id)?.ask, undefined, "cleared once it is out");
  assert.equal(batchView(w, f.now())?.line, "An agent is checking the work is finished");
  assert.equal(homeRow(w, f.now()).group, "sending");
  plain(w, f.now());
});

test("settled without a declaration reads Not confirmed finished, with the agent's reason or none", async t => {
  const f = await fixture(t);
  const id = await f.ask();
  await f.engine.acknowledge("main-agent", id, "completed", "The release record still needs verification.");
  await f.refresh();
  let w = await f.get();
  assert.equal(homeRow(w, f.now()).line, "Not confirmed finished · The release record still needs verification.");
  assert.equal(homeRow(w, f.now()).readyToArchive, false);
  assert.ok(menu(w, f.now()).some(m => m.label === "Ask to finish again" && m.arg === id));
  plain(w, f.now()); assert.deepEqual(violations(w, f.now()), []);
  await f.again(id);
  await f.refresh(121_000); await f.refresh();
  w = await f.get();
  assert.equal(homeRow(w, f.now()).line, "Not confirmed finished", "silence gives no reason");
  plain(w, f.now()); assert.deepEqual(violations(w, f.now()), []);
});

for (const state of ["blocked", "uncertain"] as const) {
  test(`Ask again on a ${state} check sends in one click`, async t => {
    const f = await fixture(t);
    const id = await f.ask();
    if (state === "blocked") await f.engine.acknowledge("main-agent", id, "blocked", "The deployment record is unavailable.");
    else await f.change(w => { const b = w.batches.find(b => b.id === id)!; b.state = "uncertain"; b.result = "Delivery wasn't confirmed."; });
    await f.refresh();
    const reply = await f.again(id);
    assert.equal(f.sends.length, 2);
    const w = await f.get();
    const next = w.batches.at(-1)!;
    assert.equal(reply.asked, next.id, "the reply names the check it sent");
    assert.notEqual(next.id, id);
    assert.equal(next.attempts, 2);
    assert.equal(w.batches.filter(b => b.state === "pending").length, 0);
    assert.equal(askAgainWords(w, reply.asked), "Asked an agent to confirm");
  });
}

test("Ask again sends the newer pending check instead of adding a copy", async t => {
  const f = await fixture(t);
  const id = await f.ask();
  await f.engine.acknowledge("main-agent", id, "blocked", "The deployment record is unavailable.");
  await f.change(w => { w.prs.push(pr({ key: "example/app#2", number: 2, snapshot: snapshot({ state: "MERGED", mergeCommit: "merge-2" }) })); });
  await f.refresh();
  const newer = (await f.check())!;
  const count = (await f.get()).batches.length;
  assert.equal((await f.again(id)).asked, newer.id);
  const w = await f.get();
  assert.equal(f.sends.length, 2);
  assert.equal(w.batches.length, count);
  assert.equal(w.batches.find(b => b.id === newer.id)?.state, "sent");
});

test("the three-attempt limit still holds", async t => {
  const f = await fixture(t);
  let id = await f.ask();
  for (let i = 0; i < 2; i++) {
    await f.engine.acknowledge("main-agent", id, "blocked", "Still unavailable.");
    await f.again(id);
    id = (await f.get()).batches.at(-1)!.id;
  }
  await f.engine.acknowledge("main-agent", id, "blocked", "Still unavailable.");
  await assert.rejects(f.again(id), /Three delivery attempts/);
  const item = (await f.needs()).find(i => i.kind === "retry");
  assert.ok(item?.kind === "retry" && item.exhausted);
});

const REFUSALS: [string, (w: Workspace) => void, RegExp][] = [
  ["a workspace hold", w => { w.hold = "Held by the developer"; }, /paused/i],
  ["a gone chat", w => { w.goneAgent = { agentId: "main-agent", at: new Date(clock).toISOString(), reason: "gone" }; }, /chat is gone/i],
  ["another message", w => { w.batches.push({ ...w.batches[0]!, id: "repair-1", messageId: "repair-message-1", state: "sent", tasks: [{ key: "conflict:x", kind: "conflict", target: "x", title: "Resolve conflicts", fingerprint: "f" }] }); }, /already queued or with the agent/i],
  ["not following", w => { w.enable_tracking = false; }, /Activate this workspace|isn't following/i],
];
for (const [name, change, words] of REFUSALS) {
  test(`Ask again refused by ${name} changes nothing, so the card and its button stay`, async t => {
    const f = await fixture(t);
    const id = await f.ask();
    await f.engine.acknowledge("main-agent", id, "blocked", "The deployment record is unavailable.");
    await f.change(change);
    const before = structuredClone(await f.get());
    await assert.rejects(f.again(id), words);
    await assert.rejects(f.again(id), (e: Error) => !PLUMBING.test(e.message));
    assert.deepEqual(await f.get(), before);
    if (name !== "not following") assert.ok((await f.needs()).some(i => i.kind === "retry" && i.batchId === id));
    assert.equal(f.sends.length, 1);
  });
}

const conflicted = () => snapshot({ state: "OPEN", conflict: true });
/** No message about anything but the Done check ever carried a repair, or the other way round. */
const doneText = (text: string) => /Verify the workspace is finished/.test(text);

for (const auto of [true, false]) {
  test(`new work replacing a requested check cancels it; the repairs are a new message (Auto ${auto ? "on" : "off"})`, async t => {
    const f = await fixture(t, { auto });
    f.runtime.busy = true; f.runtime.mainBusy = "turn";
    const id = await f.ask();
    const queueId = repairItemId("workspace", id);
    const messageId = (await f.get()).batches.find(b => b.id === id)!.messageId;
    await f.change(w => { w.prs[0]!.snapshot = conflicted(); });
    await f.refresh();
    let w = await f.get();
    assert.equal(w.batches.find(b => b.id === id)?.state, "cancelled");
    let repair = w.batches.find(b => b.state === "pending")!;
    assert.notEqual(repair.id, id);
    assert.notEqual(repair.messageId, messageId);
    assert.equal(repair.ask, undefined);
    assert.equal(repair.refusal ?? null, null, "the repairs carry none of the request");
    f.runtime.busy = false; f.runtime.mainBusy = null;
    await f.queue.retry(queueId).catch(() => undefined);
    await f.engine.idle();
    assert.equal(f.queue.get(queueId)?.state, "cancelled", "the request is dropped");
    await f.refresh(); await f.refresh(SETTLE_MS + 1); await f.refresh();
    w = await f.get();
    if (auto) {
      assert.equal(f.sends.length, 1, "the repairs follow the normal rule");
      assert.ok(!doneText(f.sends[0]!));
      repair = w.batches.find(b => b.state === "sent")!;
      assert.equal(repair.automatic, true);
    } else {
      assert.equal(f.sends.length, 0);
      repair = w.batches.find(b => b.state === "pending")!;
      assert.ok((await f.needs()).some(i => i.kind === "send" && !i.finish && i.batchId === repair.id && !i.blocker));
      await f.engine.sendPending("workspace", repair.id);
      assert.equal(f.sends.length, 1, "the developer's own Send of the repairs goes");
    }
    assert.deepEqual(violations(await f.get(), f.now()), []);
  });
}

// Ask again with Auto off, the work changing after the click's write and after each read the send makes of the record.
for (const reads of [0, 1, 2, 3]) {
  test(`Ask again never queues repairs, wherever the work changes during the click (after ${reads} reads)`, async t => {
    const f = await fixture(t, { auto: false });
    const id = await f.ask();
    await f.engine.acknowledge("main-agent", id, "blocked", "The deployment record is unavailable.");
    await f.refresh();
    const snapshotOf = f.store.snapshot.bind(f.store);
    let left = -1;
    const flip = () => f.store.mutate(s => { const w = s.workspaces[0]!; w.prs[0]!.snapshot = conflicted(); f.engine.settleTasks(w); });
    f.store.snapshot = async () => { const state = await snapshotOf(); if (left > 0 && !--left) await flip(); return state; };
    const store = { mutate: async <T,>(fn: (s: State) => T) => { const r = await f.store.mutate(fn); if (reads) left = reads; else await flip(); return r; } };
    const reply = await controlAndSend(store, f.engine, { workspaceId: "workspace", retryBatchId: id }, f.now()).catch(() => null);
    f.store.snapshot = snapshotOf;
    await f.engine.idle();
    await f.refresh(121_000); await f.refresh(121_000);
    const w = await f.get();
    assert.equal(f.sends.length, 1, "only the first request ever went");
    assert.ok(f.queue.list().items.every(i => doneText(i.text)), "no repair was queued");
    const repair = w.batches.find(b => b.state === "pending")!;
    assert.ok(!completionCheck(repair));
    assert.equal(f.queue.get(repairItemId("workspace", repair.id)), null);
    if (reply) assert.equal(askAgainWords(w, reply.asked), "The work changed, so nothing was asked");
    assert.deepEqual(violations(w, f.now()), []);
  });
}

for (const auto of [true, false]) {
  test(`a repair the developer sent never becomes a request for the check (Auto ${auto ? "on" : "off"})`, async t => {
    const f = await fixture(t, { auto });
    await f.change(w => { w.prs[0]!.snapshot = conflicted(); });
    // The main agent's own wait holds the message while the workspace otherwise reads quiet.
    f.runtime.mainBusy = "jobs";
    await f.refresh();
    const repair = (await f.get()).batches.find(b => b.state === "pending")!;
    await f.engine.sendPending("workspace", repair.id);
    await f.change(w => { w.prs[0]!.snapshot = merged(); });
    await f.refresh();
    const check = (await f.check())!;
    assert.notEqual(check.id, repair.id);
    f.runtime.mainBusy = null;
    await f.queue.retry(repairItemId("workspace", repair.id)).catch(() => undefined);
    await f.engine.idle();
    await f.refresh(121_000); await f.refresh(121_000);
    assert.equal(f.sends.length, 0);
    assert.equal(f.queue.get(repairItemId("workspace", repair.id))?.state, "cancelled");
    assert.equal((await f.check())!.ask, undefined);
    quiet(await f.get(), f.now());
  });
}

for (const auto of [true, false]) {
  test(`new repairs after a check queue and ${auto ? "send" : "show"} as before (Auto ${auto ? "on" : "off"})`, async t => {
    const f = await fixture(t, { auto });
    const id = (await f.check())!.id;
    await f.change(w => { w.prs[0]!.snapshot = snapshot({ state: "OPEN", conflict: true }); });
    await f.refresh(); await f.refresh(SETTLE_MS + 1); await f.refresh();
    const w = await f.get();
    assert.equal(w.batches.find(b => b.id === id)?.state, "cancelled", "the check's message is never reused");
    const repair = w.batches.find(b => b.tasks[0]?.kind === "conflict")!;
    assert.equal(f.sends.length, auto ? 1 : 0);
    if (!auto) assert.ok((await f.needs()).some(i => i.kind === "send" && i.batchId === repair.id && !i.finish));
  });
}

test("Ask again on repairs that replaced the check is refused, never sent", async t => {
  const f = await fixture(t, { auto: false });
  const id = (await f.check())!.id;
  await f.change(w => { w.prs[0]!.snapshot = conflicted(); });
  await f.refresh();
  await assert.rejects(f.again(id), /cannot be retried/);
  assert.equal(f.sends.length, 0);
});

/** A repair message as an older version queued it: no record of the request on the batch, only the message. */
async function oldMessage(f: Fixture, patch: Partial<NewQueueItem> = {}, automatic = false): Promise<NewQueueItem> {
  const w = await f.get();
  const b = w.batches.find(b => b.state === "pending")!;
  return { id: repairItemId("workspace", b.id), kind: "repair", key: "workspace", ref: { workspaceId: "workspace", batchId: b.id, ...(automatic ? { automatic: "1" } : {}) },
    messageId: b.messageId, text: batchPrompt(w, b), priority: "idle", state: "queued", nextAt: new Date(f.now()).toISOString(), ...patch };
}

test("an explicit request replaces a queued automatic message for the same check", async t => {
  const f = await fixture(t);
  const id = (await f.check())!.id;
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  f.queue.enqueue(await oldMessage(f, {}, true));
  await f.engine.idle();
  await f.ask();
  f.runtime.busy = false; f.runtime.mainBusy = null;
  await f.refresh(121_000); await f.refresh(121_000);
  assert.equal(f.sends.length, 1);
});

test("a queued request survives a restart and goes once", async t => {
  const f = await fixture(t);
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  const id = await f.ask();
  await f.restart();
  assert.equal((await f.check())!.ask, "queued");
  assert.deepEqual((await f.needs()).filter(i => i.kind === "send"), []);
  assert.equal(f.sends.length, 0);
  f.runtime.busy = false; f.runtime.mainBusy = null;
  await f.refresh(121_000); await f.refresh(121_000);
  assert.equal(f.sends.length, 1);
});

// ---------- refused for good ----------

async function refusedCard(f: Fixture) {
  const w = await f.get();
  const item = (await f.needs()).find(i => i.kind === "send");
  assert.ok(item?.kind === "send" && item.finish, "a refused request keeps a card");
  assert.equal(item.title, "Not yet confirmed finished: the request didn't go out");
  assert.equal(trackedGroup(w, f.now()), "needs");
  assert.equal(homeRow(w, f.now()).word, "Ask again");
  assert.equal(menu(w, f.now()).some(m => m.action === "retry_batch" && m.label === "Ask again" && m.arg === item.batchId), !item.blocker, "never an action the server would refuse");
  assert.ok(!menu(w, f.now()).some(m => m.action === "send_repairs"));
  assert.deepEqual(violations(w, f.now()), []);
  plain(w, f.now());
  return item;
}

test("a gone chat refuses the request for good: a card says so, and Ask again sends to a new agent", async t => {
  const f = await fixture(t);
  f.hooks.send = () => { throw new ConversationGone("main-agent", "no conversation"); };
  const id = await f.ask();
  await f.refresh();
  const item = await refusedCard(f);
  assert.equal(item.detail, "This agent's chat is gone, so Follow-up can't send to it. Start a new agent in this workspace.");
  assert.ok(item.blocker);
  const before = structuredClone((await f.get()).batches);
  await assert.rejects(f.again(id), /chat is gone/);
  assert.deepEqual((await f.get()).batches, before);
  f.hooks.send = undefined;
  await f.change(w => { w.mainAgentId = "next-agent"; w.goneAgent = null; w.runtimeReason = null; });
  assert.equal((await refusedCard(f)).blocker, null);
  await f.again(id);
  assert.equal(f.sends.length, 1);
  assert.deepEqual((await f.needs()).filter(i => i.kind === "send"), []);
});

test("a request the queue refuses because the chat went meanwhile keeps a card", async t => {
  const f = await fixture(t);
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  await f.ask();
  f.runtime.busy = false; f.runtime.mainBusy = null; f.runtime.gone = "no conversation";
  await f.refresh(121_000); await f.refresh(121_000);
  assert.match((await refusedCard(f)).detail!, /chat is gone/);
  assert.equal(f.sends.length, 0);
});

test("the workspace changed before the request went out: the card says so until asked again, and a dismissal is for that refusal", async t => {
  const f = await fixture(t);
  f.hooks.fresh = async () => { f.hooks.fresh = undefined; await f.change(w => { w.enable_tracking = false; }); };
  const id = await f.ask();
  await f.change(w => { w.enable_tracking = true; });
  await f.refresh();
  const item = await refusedCard(f);
  assert.equal(item.detail, "The workspace changed before it went out.");
  await f.change(w => {
    w.dismissed = [{ key: item.key, print: dismissPrint(item, w), title: item.title, at: new Date(clock).toISOString(), by: "developer" }];
    w.snooze = { until: "next-event", at: new Date(clock).toISOString(), keys: [needKey(item), "hold|other"] };
  });
  assert.deepEqual(await f.needs(), [], "Remove hides it");
  assert.deepEqual(violations(await f.get(), f.now()), []);
  // A new request, stopped again, is seen: the old Remove and Later were for the earlier one.
  f.hooks.fresh = async () => { f.hooks.fresh = undefined; await f.change(w => { w.enable_tracking = false; }); };
  await f.engine.sendPending("workspace", id);
  await f.engine.idle();
  await f.change(w => { w.enable_tracking = true; });
  await refusedCard(f);
  assert.deepEqual((await f.get()).dismissed, []);
  assert.deepEqual((await f.get()).snooze?.keys, ["hold|other"]);
  assert.equal(activeNeeds(await f.get(), f.now()).length, 1);
  await f.again(id);
  assert.equal(f.sends.length, 1);
  assert.deepEqual((await f.needs()).filter(i => i.kind === "send"), []);
});

test("cancelling a queued request leaves its card, which says it was cancelled", async t => {
  assert.ok((await readFile(new URL("../index.server.ts", import.meta.url), "utf8")).includes(`queue.cancel(itemId, "${CANCELLED_ON_REQUEST}")`), "the queue's Cancel stores the reason the card words");
  const f = await fixture(t);
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  const id = await f.ask();
  await f.queue.cancel(repairItemId("workspace", id), CANCELLED_ON_REQUEST);
  assert.equal((await refusedCard(f)).detail, "It was cancelled before it went out.");
});

test("a queued repair that cleared down to a check never makes a card", async t => {
  const f = await fixture(t);
  const id = (await f.check())!.id;
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  f.queue.enqueue(await oldMessage(f, {}, true));
  await f.engine.idle();
  f.runtime.busy = false; f.runtime.mainBusy = null;
  await f.queue.retry(repairItemId("workspace", id));
  await f.engine.idle();
  assert.equal(f.queue.get(repairItemId("workspace", id))?.reason, DONE_CHECK_NOT_ASKED);
  quiet(await f.get(), f.now());
  assert.equal(f.sends.length, 0);
});

test("a Done workspace asks nothing about an old refusal", async t => {
  const f = await fixture(t);
  const w = await f.get();
  const done = { ...w, completion: { summary: "Shipped", declaredAt: new Date(clock).toISOString() }, batches: w.batches.map(b => ({ ...b, ask: "stopped" as const })) };
  assert.deepEqual(needsYou(done, f.now()), []);
  assert.equal(summary(done, f.now()).status, "done");
});

// ---------- the click's own write ----------

test("a pause between Ask again's write and its send keeps a card, and asking again after Resume sends once", async t => {
  const f = await fixture(t);
  const id = await f.ask();
  await f.engine.acknowledge("main-agent", id, "blocked", "The deployment record is unavailable.");
  await f.refresh();
  const store = { mutate: async <T,>(fn: (s: State) => T) => { const r = await f.store.mutate(fn); await f.change(w => { w.hold = "Held by the developer"; }); return r; } };
  await assert.rejects(controlAndSend(store, f.engine, { workspaceId: "workspace", retryBatchId: id }, f.now()), /paused/i);
  const items = await f.needs();
  assert.ok(items.some(i => i.kind === "hold"));
  assert.ok(items.some(i => i.kind === "send" && i.finish && !!i.blocker), "the request's card stays beside the hold");
  await f.change(w => { w.hold = null; });
  await f.refresh(121_000);
  const item = await refusedCard(f);
  assert.equal(item.blocker, null);
  await f.again(item.batchId);
  assert.equal(f.sends.length, 2);
  assert.deepEqual((await f.needs()).filter(i => i.kind === "send"), []);
});

for (const from of ["blocked", "settled", "newer"] as const) {
  test(`a restart between Ask again's write and its send keeps a card (${from})`, async t => {
    const f = await fixture(t);
    const id = await f.ask();
    await f.engine.acknowledge("main-agent", id, from === "settled" ? "completed" : "blocked", "The deployment record is unavailable.");
    if (from === "newer") await f.change(w => { w.prs.push(pr({ key: "example/app#2", number: 2, snapshot: snapshot({ state: "MERGED", mergeCommit: "merge-2" }) })); });
    await f.refresh();
    // The click's write lands and the worker stops before anything is queued.
    await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", retryBatchId: id }, f.now()); });
    await f.restart();
    const item = await refusedCard(f);
    assert.equal(item.detail, "It hasn't gone out.");
    assert.equal(f.sends.length, 1);
    await f.again(item.batchId);
    assert.equal(f.sends.length, 2);
  });
}

test("a request recorded as waiting whose message was lost keeps a card", async t => {
  const f = await fixture(t);
  await f.change(w => { w.batches.find(b => b.state === "pending")!.ask = "queued"; });
  await f.restart();
  await refusedCard(f);
  assert.equal(f.sends.length, 0);
});

test("a request that went out before the record caught up reads as sent after a restart", async t => {
  const f = await fixture(t);
  const id = await f.ask();
  assert.equal(f.sends.length, 1);
  await f.change(w => { const b = w.batches.find(b => b.id === id)!; b.state = "pending"; b.sentAt = null; b.ask = "queued"; });
  await f.restart();
  assert.equal((await f.get()).batches.find(b => b.id === id)?.state, "sent");
  assert.equal(f.sends.length, 1);
});

test("an automatic send never records a request", async t => {
  const f = await fixture(t);
  await f.change(w => { w.prs[0]!.snapshot = conflicted(); });
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  await f.refresh(); await f.refresh(SETTLE_MS + 1);
  const b = (await f.get()).batches.find(b => b.state === "pending")!;
  f.queue.enqueue(await oldMessage(f, {}, true));
  await f.change(w => { w.hold = "Held by the developer"; });
  await f.queue.retry(repairItemId("workspace", b.id));
  await f.engine.idle();
  assert.equal((await f.get()).batches.find(x => x.id === b.id)?.ask, undefined);
});

// ---------- upgrading from a version that stored no request ----------

test("upgrade: a request still waiting is the developer's, shows nothing and goes once", async t => {
  const f = await fixture(t);
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  await f.change(w => { w.batches.find(b => b.state === "pending")!.refusal = { reason: "waits until every agent in the workspace is done, so the check sees finished work", at: new Date(clock).toISOString() }; });
  f.queue.enqueue(await oldMessage(f));
  await f.restart();
  assert.equal((await f.check())!.ask, "queued");
  assert.deepEqual((await f.needs()).filter(i => i.kind === "send"), []);
  f.runtime.busy = false; f.runtime.mainBusy = null;
  await f.refresh(121_000); await f.refresh(121_000);
  assert.equal(f.sends.length, 1);
});

/** A request an older version failed on a gone chat: a pending batch, the workspace's goneAgent, a failed message. */
async function oldGoneChat(f: Fixture): Promise<string> {
  const id = (await f.check())!.id;
  const message = await oldMessage(f, { state: "failed", gone: "main-agent", reason: "The agent's conversation no longer exists.", nextAt: null });
  await f.change(w => { w.goneAgent = { agentId: "main-agent", at: new Date(clock).toISOString(), reason: "no conversation" }; w.runtimeReason = MAIN_GONE_REASON; });
  f.runtime.gone = "no conversation";
  f.queue.enqueue(message);
  return id;
}

test("upgrade: a request that failed on a gone chat keeps its card, and sends once a new agent is there", async t => {
  const f = await fixture(t);
  const id = await oldGoneChat(f);
  await f.restart();
  assert.equal((await refusedCard(f)).detail, CHAT_GONE);
  f.runtime.gone = null;
  await f.change(w => { w.mainAgentId = "next-agent"; w.goneAgent = null; w.runtimeReason = null; });
  await f.again(id);
  assert.equal(f.sends.length, 1);
});

test("upgrade: a Remove or Later made on the old card still applies, until a new request", async t => {
  const f = await fixture(t);
  const id = await oldGoneChat(f);
  const w = await f.get();
  const b = w.batches.find(b => b.id === id)!;
  // Exactly what the older version saved for its card.
  const print = `${id}|${b.tasks.map(t => `${t.key}:${t.fingerprint}`).sort().join(",")}`;
  const snoozeKey = `send:${id}|Ready to finish · ask the main agent to check and declare Done`;
  await f.change(w => { w.snooze = { until: "next-event", at: new Date(clock).toISOString(), keys: [snoozeKey] }; });
  await f.restart();
  assert.equal((await f.needs()).filter(i => i.kind === "send").length, 1);
  assert.deepEqual(activeNeeds(await f.get(), f.now()), [], "Later still holds");
  await f.change(w => { w.snooze = null; w.dismissed = [{ key: `send:${id}`, print, title: "Ready to finish · ask the main agent to check and declare Done", at: new Date(clock).toISOString(), by: "developer" }]; });
  await f.restart();
  assert.deepEqual(await f.needs(), [], "Remove still holds");
  assert.deepEqual(violations(await f.get(), f.now()), []);
  f.runtime.gone = null;
  await f.change(w => { w.mainAgentId = "next-agent"; w.goneAgent = null; w.runtimeReason = null; w.snooze = { until: "next-event", at: new Date(clock).toISOString(), keys: [snoozeKey] }; });
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  await f.engine.sendPending("workspace", id);
  await f.queue.cancel(repairItemId("workspace", id), CANCELLED_ON_REQUEST);
  await refusedCard(f);
  assert.equal(activeNeeds(await f.get(), f.now()).length, 1, "a new request is never hidden by them");
});

test("upgrade: an automatic repair that cleared down to a check stays hidden, whatever reason it left", async t => {
  for (const waiting of [false, true]) {
    const f = await fixture(t);
    await f.change(w => { w.batches.find(b => b.state === "pending")!.refusal = { reason: "Held by the developer", at: new Date(clock).toISOString() }; });
    if (waiting) f.queue.enqueue(await oldMessage(f, {}, true));
    await f.restart();
    await f.refresh(121_000);
    assert.equal(f.sends.length, 0);
    assert.equal((await f.check())!.ask, undefined);
    quiet(await f.get(), f.now());
  }
});

for (const state of ["queued", "failed"] as const) {
  test(`upgrade: a ${state} request for the check never delivers the repairs that took its batch`, async t => {
    const f = await fixture(t, { auto: false });
    const id = (await f.check())!.id;
    const message = await oldMessage(f, state === "failed" ? { state, gone: "main-agent", nextAt: null } : {});
    // The older version changed the pending batch in place, keeping its ids.
    await f.change(w => { w.prs[0]!.snapshot = conflicted(); w.batches.find(b => b.id === id)!.tasks = [{ key: "conflict:example/app#1", kind: "conflict", target: "example/app#1", title: "Resolve merge conflicts on example/app#1", fingerprint: "c" }]; });
    f.queue.enqueue(message);
    await f.restart();
    const item = f.queue.get(repairItemId("workspace", id))!;
    assert.equal(item.state, "cancelled");
    assert.equal(item.reason, OTHER_REQUEST);
    await f.refresh(121_000); await f.refresh(121_000);
    assert.equal(f.sends.length, 0);
    const repair = (await f.get()).batches.find(b => b.state === "pending")!;
    assert.equal(repair.refusal ?? null, null);
    assert.equal(repair.ask, undefined);
  });

  test(`upgrade: a ${state} repair send whose batch cleared down to a check asks nobody`, async t => {
    const f = await fixture(t);
    const id = (await f.check())!.id;
    const message = await oldMessage(f, { text: `Follow-up batch ${id}\n\n1. Resolve merge conflicts on example/app#1`, ...(state === "failed" ? { state, gone: "main-agent", nextAt: null } : {}) });
    f.queue.enqueue(message);
    await f.restart();
    await f.refresh(121_000); await f.refresh(121_000);
    assert.equal(f.sends.length, 0);
    assert.equal(f.queue.get(repairItemId("workspace", id))?.state, "cancelled");
    assert.equal((await f.check())!.ask, undefined);
    quiet(await f.get(), f.now());
  });
}

test("a message that no longer matches its batch is dropped when it comes due, even without the start-up pass", async t => {
  const f = await fixture(t);
  const id = (await f.check())!.id;
  f.queue.enqueue(await oldMessage(f, { text: `Follow-up batch ${id}\n\n1. Resolve merge conflicts on example/app#1` }));
  await f.engine.idle();
  assert.equal(f.sends.length, 0);
  assert.equal(f.queue.get(repairItemId("workspace", id))?.reason, OTHER_REQUEST);
  quiet(await f.get(), f.now());
});

test("only a completed check may carry the mark of one asked about again", async t => {
  const f = await fixture(t);
  const id = await f.ask();
  const w = await f.get();
  const moved: Workspace = { ...w, batches: w.batches.map((b): Batch => b.id === id ? { ...b, movedOn: { at: new Date(clock).toISOString(), why: "retried", reason: "Asked again." } } : b) };
  assert.ok(violations(moved, f.now()).some(v => v.id === "a-changed-review-updates-never-cancels"));
});
