import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { controlAndSend, controlWorkspace } from "../server/agent-actions";
import { ConversationGone } from "../server/delivery";
import { Engine, repairItemId, type Gateway, type Runtime } from "../server/engine";
import { batchPrompt } from "../server/tasks";
import { MAX_HOLD_MS, Store } from "../server/store";
import { activeNeeds, dismissPrint, headerLine, liveLine, needKey, needsYou } from "../shared/attention";
import { activity, duration } from "../shared/activity";
import { deckCards } from "../shared/catch-up";
import { flagHeadline, workspaceHeadline } from "../shared/headline";
import { buildHome, homeCounts, trackedGroup } from "../shared/home";
import type { InboxRow } from "../shared/inbox";
import { completionCheck, DONE_CHECK_DECLARED, DONE_CHECK_TITLE, summary, type Batch, type State, type Workspace } from "../shared/model";
import type { NewQueueItem, QueueFile } from "../shared/queue";
import { digestLine, workstreams } from "../shared/overseer";
import { questionSchema } from "../shared/questions";
import { freshPriorities, withoutFinishReminder, type Priority } from "../shared/priorities";
import { rowMenu } from "../shared/row-menu";
import { CANCELLED_ON_REQUEST, CHAT_GONE, DONE_CHECK_NOT_ASKED, MAIN_GONE_REASON, OTHER_REQUEST, SAVE_WAIT, SETTLE_MS } from "../shared/send-decision";
import { askAgainWords, batchView } from "../shared/status";
import { violations } from "../shared/status-invariants";
import { clock, pr, snapshot, workspace } from "./fixtures";
import { queueEngine } from "./support/queue";
import { tempDir, testStore } from "./support/store-temp-dir";

/** Words no owner-facing finish-check string may use. */
const PLUMBING = /main agent|declare done|\bbatch\b/i;
const merged = () => snapshot({ state: "MERGED", mergeCommit: "merge-1" });

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function fixture(t: { after(fn: () => unknown): void }, o: { auto?: boolean; writeMs?: number } = {}) {
  const root = await tempDir(t, "follow-done-quiet-");
  let now = clock;
  const sends: string[] = [];
  const runtime: Runtime = { busy: false, reason: null, archived: false, mainBusy: null, mainLoaded: true, mainRecent: true };
  const hooks: { fresh?: () => Promise<void>; send?: () => void | Promise<void>; arrived?: () => boolean } = {};
  const gateway: Gateway = {
    prepareRecovery: async () => ({ agentId: "recovery", contextPath: "fixture" }),
    label: async () => {},
    observe: async (_w, fresh) => { if (fresh && hooks.fresh) await hooks.fresh(); return { ...runtime }; },
    send: async (_w, _b, text) => { await hooks.send?.(); sends.push(text); },
    arrived: async () => hooks.arrived?.() ?? null,
  };
  const github = { observe: async (prs: Workspace["prs"]) => new Map(prs.map(p => [p.key, { snapshot: p.snapshot && { ...p.snapshot, observedAt: new Date(now).toISOString() }, error: null }])) };
  const boot = async () => {
    const store = testStore(Store, root, o.writeMs ?? 0);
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
    ...live, root, sends, runtime, hooks, now: () => now,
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

// ---------- what is on disk when a message leaves ----------

/** The state's write delay for these: nothing reaches state.json unless something waits for it, so the order is fixed. */
const HELD = 3_600_000;
const REASON = "The deployment record is unavailable.";
type Disk = { state: string; queue: string };
/** state.json and queue.json exactly as they are on disk now. */
const onDisk = (root: string, state = "state.json"): Disk => ({ state: readFileSync(join(root, state), "utf8"), queue: readFileSync(join(root, "queue.json"), "utf8") });
const diskBatches = (disk: Disk) => (JSON.parse(disk.state) as State).workspaces[0]!.batches;
const diskQueue = (disk: Disk) => JSON.parse(disk.queue) as QueueFile;

/** A second, isolated worker started from those two files as index.server.ts starts one; `shown`: the chat has the message. */
async function startFrom(t: { after(fn: () => unknown): void }, disk: Disk, now: number, shown: boolean) {
  const root = await tempDir(t, "follow-done-disk-");
  await writeFile(join(root, "state.json"), disk.state);
  await writeFile(join(root, "queue.json"), disk.queue);
  const calls: string[] = [];
  const gateway: Gateway = {
    prepareRecovery: async () => ({ agentId: "recovery", contextPath: "fixture" }),
    label: async () => {},
    observe: async () => ({ busy: false, reason: null, archived: false, mainBusy: null, mainLoaded: true, mainRecent: true }),
    send: async (_w, b) => { calls.push(`send:${b.messageId}`); },
  };
  const github = { observe: async (prs: Workspace["prs"]) => new Map(prs.map(p => [p.key, { snapshot: p.snapshot && { ...p.snapshot, observedAt: new Date(now).toISOString() }, error: null }])) };
  const store = testStore(Store, root);
  const engine = new Engine(store, github, gateway, () => now);
  await engine.recover();
  const { queue } = await queueEngine(engine, gateway, root, { start: now, arrived: async (_agent, messageId) => { calls.push(`arrived:${messageId}`); return shown; } });
  await queue.idle();
  return { calls, engine, queue, get: async () => (await store.snapshot()).workspaces[0]! };
}

/** The restarted worker shows the check as sent, offers no second send, and takes the agent's answer for it. */
async function readsSent(r: Awaited<ReturnType<typeof startFrom>>, id: string, now: number) {
  const w = await r.get();
  assert.equal(w.batches.find(b => b.id === id)?.state, "sent");
  assert.deepEqual(needsYou(w, now).filter(i => i.kind === "retry" || i.kind === "send"), []);
  assert.deepEqual(violations(w, now), []);
  await r.engine.acknowledge("main-agent", id, "completed", "Confirmed.");
  assert.equal((await r.get()).batches.find(b => b.id === id)?.state, "completed");
}

type Askable = "blocked" | "unconfirmed" | "settled" | "stopped";
/** A Done check in each state Ask again is offered on, with that record on disk. */
async function askable(f: Fixture, from: Askable): Promise<string> {
  let id: string;
  if (from === "stopped") {
    f.runtime.busy = true; f.runtime.mainBusy = "turn";
    id = await f.ask();
    await f.queue.cancel(repairItemId("workspace", id), CANCELLED_ON_REQUEST);
    f.runtime.busy = false; f.runtime.mainBusy = null;
  } else if (from === "unconfirmed") {
    f.hooks.send = () => { f.hooks.send = undefined; throw new Error("socket closed"); };
    id = await f.ask();
    assert.equal((await f.get()).batches.find(b => b.id === id)?.state, "uncertain");
  } else {
    id = await f.ask();
    await f.engine.acknowledge("main-agent", id, from === "settled" ? "completed" : "blocked", REASON);
    await f.refresh();
  }
  await f.store.flush();
  return id;
}

for (const from of ["blocked", "unconfirmed", "settled", "stopped"] as const) {
  for (const shown of [true, false]) {
    test(`Ask again is on disk before its message leaves (${from}, ${shown ? "the chat has it" : "it never arrived"})`, async t => {
      const f = await fixture(t, { writeMs: HELD });
      const id = await askable(f, from);
      const before = f.sends.length;
      const copies: Disk[] = [];
      f.hooks.send = () => { copies.push(onDisk(f.root)); };
      await f.again(id);
      assert.equal(f.sends.length, before + 1);
      const disk = copies[0]!;
      const message = diskQueue(disk).items.find(i => i.state === "sending")!;
      const asked = message.ref.batchId!;
      assert.equal(asked === id, from === "stopped", "only a stopped request goes as it is");
      const held = diskBatches(disk).find(b => b.id === asked);
      assert.ok(held, "state.json holds the batch before its message leaves");
      assert.equal(held.messageId, message.messageId);
      assert.equal(held.state, "pending");
      assert.equal(held.ask, "queued", "and that it was asked for");

      const now = f.now() + 15_000;
      const restarted = await startFrom(t, disk, now, shown);
      assert.deepEqual(restarted.calls, shown ? [`arrived:${message.messageId}`] : [`arrived:${message.messageId}`, `send:${message.messageId}`],
        shown ? "delivered once in all: the restart only reads the chat" : "the one resend follows the check, under the same id");
      await readsSent(restarted, asked, now);
    });
  }
}

/** Every state.json write fails until the returned undo: a folder sits where the file goes. The file waits in state.kept. */
async function breakStateWrites(f: Fixture): Promise<() => Promise<void>> {
  f.store.log = () => {};
  await rename(join(f.root, "state.json"), join(f.root, "state.kept"));
  await mkdir(join(f.root, "state.json"));
  return async () => { await rmdir(join(f.root, "state.json")); await rename(join(f.root, "state.kept"), join(f.root, "state.json")); };
}

test("a state write that fails delivers nothing: the request waits and says why, and a restart still has the card", async t => {
  const f = await fixture(t, { writeMs: HELD });
  const id = await askable(f, "blocked");
  const mend = await breakStateWrites(f);
  await f.again(id);
  assert.equal(f.sends.length, 1, "only the first ask ever left");
  const check = (await f.check())!;
  const item = () => f.queue.get(repairItemId("workspace", check.id))!;
  assert.deepEqual([item().state, item().reason, item().attempts], ["queued", SAVE_WAIT, 1]);
  assert.deepEqual([check.ask, check.refusal?.reason], ["queued", SAVE_WAIT]);
  assert.deepEqual(violations(await f.get(), f.now()), []);
  // A tick that sees the agent free doesn't jump the ladder: it can't see the disk mend.
  await f.refresh(1_000);
  assert.equal(item().attempts, 1);
  await f.queue.writer.flush();
  const disk = onDisk(f.root, "state.kept");
  await mend();

  const restarted = await startFrom(t, disk, f.now() + 15_000, false);
  assert.deepEqual(restarted.calls, []);
  assert.ok(needsYou(await restarted.get(), f.now()).some(i => i.kind === "retry" && i.batchId === id), "the card it was asked from is still there");

  const copies: Disk[] = [];
  f.hooks.send = () => { copies.push(onDisk(f.root)); };
  await f.refresh(121_000);
  assert.equal(f.sends.length, 2);
  assert.ok(diskBatches(copies[0]!).some(b => b.id === check.id));
});

test("an unconfirmed Done check whose record can't be saved keeps its envelope for the next arrival check", async t => {
  const f = await fixture(t, { writeMs: HELD });
  let reads = 0;
  f.hooks.arrived = () => { reads++; return true; };
  f.hooks.send = () => { f.hooks.send = undefined; throw new Error("socket closed"); };
  const id = await f.ask();
  const item = () => f.queue.get(repairItemId("workspace", id))!;
  const envelope = structuredClone(item().envelope);
  const mend = await breakStateWrites(f);
  await f.queue.retry(repairItemId("workspace", id));
  await f.queue.idle();
  assert.deepEqual([reads, f.sends.length], [0, 0]);
  assert.deepEqual([item().state, item().reason], ["uncertain", SAVE_WAIT]);
  assert.deepEqual(item().envelope, envelope);
  await mend();
  await f.queue.retry(repairItemId("workspace", id));
  await f.queue.idle();
  assert.deepEqual([reads, f.sends.length], [1, 0]);
  assert.equal((await f.get()).batches.find(b => b.id === id)?.state, "sent");
});

test("a tick held on the daemon still publishes after a Done check saved the record", async t => {
  const f = await fixture(t, { writeMs: HELD });
  const id = await askable(f, "blocked");
  let published = 0;
  f.store.onChanged = async () => { published++; };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release!: () => void, reached!: () => void;
  const stuck = new Promise<void>(r => { release = r; });
  const saved = new Promise<void>(r => { reached = r; });
  // The daemon stops answering right after the save, so no later write arms the hold again.
  f.hooks.fresh = async () => { reached(); await stuck; };
  const tick = f.store.batch(async () => { await f.again(id); });
  await saved;
  assert.deepEqual([f.sends.length, published], [1, 0]);
  t.mock.timers.tick(MAX_HOLD_MS);
  await f.store.snapshot();
  assert.equal(published, 1);
  f.hooks.fresh = undefined;
  release(); await tick;
  t.mock.timers.reset();
});

test("a failed save retried during a held tick still lets it publish", async t => {
  const f = await fixture(t, { writeMs: HELD });
  await f.store.flush();
  let published = 0;
  f.store.onChanged = async () => { published++; };
  const mend = await breakStateWrites(f);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release!: () => void, tried!: () => void;
  const stuck = new Promise<void>(r => { release = r; });
  const failed = new Promise<void>(r => { tried = r; });
  const tick = f.store.batch(async () => {
    await f.store.mutate(s => { s.workspaces[0]!.title = "Held"; });
    await assert.rejects(f.store.persist());
    await mend(); tried(); await stuck;
  });
  await failed;
  const writes = f.store.writes;
  t.mock.timers.tick(1_000);
  while (f.store.writes === writes) await new Promise(r => setImmediate(r));
  t.mock.timers.tick(MAX_HOLD_MS);
  await f.store.snapshot();
  assert.equal(published, 1);
  release(); await tick;
  t.mock.timers.reset();
});

// ---------- a delivered receipt reaches the record at start ----------

/** A first Send whose receipt reached queue.json while state.json still shows the check `record`. */
async function receiptAhead(t: { after(fn: () => unknown): void }, record: "sending" | "pending") {
  const f = await fixture(t, { writeMs: HELD });
  await f.store.flush();
  let state = "";
  f.hooks.send = async () => { if (record === "sending") await f.store.flush(); state = onDisk(f.root).state; };
  const id = await f.ask();
  await f.queue.writer.flush();
  const disk: Disk = { state, queue: onDisk(f.root).queue };
  assert.equal(diskBatches(disk).find(b => b.id === id)?.state, record);
  const receipt = diskQueue(disk).recent.find(i => i.ref.batchId === id)!;
  assert.deepEqual([receipt.state, receipt.text], ["sent", ""]);
  return { f, id, disk, now: f.now() + 15_000 };
}
/** The same files as the older version wrote them: no recorded request, and a receipt that doesn't say what it asked. */
function asOlder(disk: Disk, patch: (receipt: QueueFile["recent"][number]) => void = () => {}): Disk {
  const state = JSON.parse(disk.state) as State, queue = diskQueue(disk);
  for (const b of state.workspaces[0]!.batches) delete b.ask;
  for (const i of queue.recent) { delete i.ref.asks; patch(i); }
  return { state: JSON.stringify(state), queue: JSON.stringify(queue) };
}

for (const record of ["sending", "pending"] as const) {
  for (const older of [false, true]) {
    test(`a sent receipt reaches a Done check the record shows ${record}${older ? ", as the older version wrote it" : ""}`, async t => {
      const { id, disk, now } = await receiptAhead(t, record);
      const restarted = await startFrom(t, older ? asOlder(disk) : disk, now, false);
      assert.deepEqual(restarted.calls, [], "nothing is read or sent: the receipt says it arrived");
      await readsSent(restarted, id, now);
    });
  }
}

test("a sent receipt for another message leaves the check as it was", async t => {
  const { id, disk, now } = await receiptAhead(t, "pending");
  const restarted = await startFrom(t, asOlder(disk, r => { r.messageId = "another-message"; }), now, false);
  assert.equal((await restarted.get()).batches.find(b => b.id === id)?.state, "pending");
});

for (const outcome of ["blocked", "completed"] as const) {
  test(`a sent receipt never rewrites a ${outcome} answer`, async t => {
    const { f, id, disk, now } = await receiptAhead(t, "pending");
    await f.engine.acknowledge("main-agent", id, outcome, REASON);
    await f.store.flush();
    const answered: Disk = { state: onDisk(f.root).state, queue: disk.queue };
    const kept = diskBatches(answered).find(b => b.id === id)!;
    const restarted = await startFrom(t, answered, now + 60_000, false);
    assert.deepEqual(restarted.calls, []);
    const b = (await restarted.get()).batches.find(b => b.id === id)!;
    assert.deepEqual([b.state, b.result, b.settledAt, b.sentAt], [outcome, REASON, kept.settledAt, kept.sentAt]);
  });
}

// ---------- a queued message says what it asks ----------

test("an ordinary task titled like the Done check is sent once, across a restart", async t => {
  const f = await fixture(t, { auto: false });
  await f.change(w => { w.obligations = [{ id: "after-deploy", title: `${DONE_CHECK_TITLE} after the deployment check`, status: "pending", afterPrs: [], evidence: "", enable_follow_up: true, revision: 0, trigger: { event: "now", delayDays: 0 } }]; });
  await f.refresh();
  const b = (await f.get()).batches.find(b => b.state === "pending")!;
  assert.deepEqual(b.tasks.map(x => x.kind), ["obligation"]);
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  await f.engine.sendPending("workspace", b.id);
  assert.equal(f.queue.get(repairItemId("workspace", b.id))?.ref.asks, "work");
  await f.restart();
  f.runtime.busy = false; f.runtime.mainBusy = null;
  await f.refresh(121_000); await f.refresh(121_000);
  assert.equal(f.sends.length, 1);
});

test("a queued Done check says so, and what a message says it asks outranks its words", async t => {
  const f = await fixture(t);
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  const id = await f.ask();
  assert.equal(f.queue.get(repairItemId("workspace", id))?.ref.asks, "done-check");
  const other = await fixture(t);
  const message = await oldMessage(other);
  other.queue.enqueue({ ...message, ref: { ...message.ref, asks: "work" } });
  await other.engine.idle();
  assert.equal(other.sends.length, 0);
  assert.equal(other.queue.get(message.id)?.reason, OTHER_REQUEST);
});

// ---------- a retried check keeps its history ----------

const DAY = 86_400_000;
const checkRows = (w: Workspace, id: string) => activity(w).filter(a => a.key.endsWith(`:${id}`));

for (const outcome of ["blocked", "completed"] as const) {
  test(`a Done check asked again keeps its ${outcome === "blocked" ? "blocked" : "unconfirmed"} outcome, date and reason, through a successful replacement`, async t => {
    const f = await fixture(t);
    const id = await f.ask();
    await f.refresh(60_000);
    await f.engine.acknowledge("main-agent", id, outcome, REASON);
    const answered = (await f.get()).batches.find(b => b.id === id)!;
    await f.refresh(2 * DAY);
    await f.again(id);
    const old = (await f.get()).batches.find(b => b.id === id)!;
    assert.equal(Date.parse(old.movedOn!.at) - Date.parse(answered.settledAt!), 2 * DAY);
    const rows = checkRows(await f.get(), id);
    assert.deepEqual(rows.map(r => [r.text, r.at, r.detail, r.took]), [
      ["Asked again", old.movedOn!.at, null, null],
      ["Not confirmed finished", answered.settledAt, REASON, duration(answered.sentAt, answered.settledAt)],
      ["Asked an agent to confirm it's finished", answered.sentAt, null, null],
    ]);
    assert.equal(new Set(rows.map(r => r.key)).size, rows.length);

    const next = (await f.get()).batches.find(b => b.id !== id && completionCheck(b) && b.state === "sent")!;
    await f.refresh(60_000);
    assert.deepEqual((await f.engine.declareDone("main-agent", "All work is finished.")).blockers, []);
    const done = await f.get();
    assert.deepEqual(done.batches.find(b => b.id === id), old, "the declaration answers the newer check only");
    assert.deepEqual(checkRows(done, id), rows);
    assert.deepEqual([done.batches.find(b => b.id === next.id)?.result, done.batches.find(b => b.id === next.id)?.doneCheckOutcome], [DONE_CHECK_DECLARED, "declared"]);
    assert.deepEqual(violations(done, f.now()), []);
  });
}

test("a result a later declaration replaced doesn't come back when the work reopens", async t => {
  const f = await fixture(t);
  const id = await f.ask();
  await f.engine.acknowledge("main-agent", id, "completed", REASON);
  await f.refresh();
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  await f.again(id);
  f.runtime.busy = false; f.runtime.mainBusy = null;
  assert.deepEqual((await f.engine.declareDone("main-agent", "All work is finished.")).blockers, []);
  await f.change(w => { w.completion = null; });
  await f.refresh();
  assert.equal((await f.get()).doneCheckResult ?? null, null);
});

// The released version let a later Done stamp a check already asked about again. Its outcome row stays its own.
test("a record the older version stamped on Done never claims the retried check confirmed, or says it in plumbing words", async t => {
  const f = await fixture(t);
  const id = await f.ask();
  await f.refresh(60_000);
  await f.engine.acknowledge("main-agent", id, "completed", REASON);
  await f.refresh(2 * DAY);
  await f.again(id);
  const w = await f.get();
  const old = w.batches.find(b => b.id === id)!;
  const stamped = (patch: Partial<Batch>) => ({ ...w, batches: w.batches.map(b => b.id === id ? { ...b, ...patch } : b) });
  // One that had settled: only its outcome was stamped.
  const settled = checkRows(stamped({ doneCheckOutcome: "declared" }), id);
  assert.deepEqual(settled.map(r => [r.text, r.at, r.detail]).slice(0, 2), [["Asked again", old.movedOn!.at, null], ["Not confirmed finished", old.settledAt, REASON]]);
  // A blocked one: its answer and date were replaced by the Done's. There is no outcome of its own left to show.
  const later = new Date(f.now() + DAY).toISOString();
  const replaced = stamped({ doneCheckOutcome: "declared", result: DONE_CHECK_DECLARED, settledAt: later });
  assert.deepEqual(checkRows(replaced, id).map(r => r.text), ["Asked again", "Asked an agent to confirm it's finished"]);
  for (const r of checkRows(replaced, id)) assert.doesNotMatch(`${r.text} ${r.detail ?? ""}`, PLUMBING);
  assert.deepEqual(violations(replaced, f.now() + 2 * DAY).filter(v => v.id === "a-retried-done-check-keeps-its-history"), []);
});
