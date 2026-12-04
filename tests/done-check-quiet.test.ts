import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { controlAndSend } from "../server/agent-actions";
import { ConversationGone } from "../server/delivery";
import { Engine, repairItemId, type Gateway, type Runtime } from "../server/engine";
import { Store } from "../server/store";
import { activeNeeds, dismissPrint, headerLine, liveLine, needsYou } from "../shared/attention";
import { activity } from "../shared/activity";
import { deckCards } from "../shared/catch-up";
import { flagHeadline, workspaceHeadline } from "../shared/headline";
import { buildHome, homeCounts, trackedGroup } from "../shared/home";
import type { InboxRow } from "../shared/inbox";
import { completionCheck, summary, type Workspace } from "../shared/model";
import { digestLine, workstreams } from "../shared/overseer";
import { questionSchema } from "../shared/questions";
import { freshPriorities, withoutFinishReminder, type Priority } from "../shared/priorities";
import { rowMenu } from "../shared/row-menu";
import { CANCELLED_ON_REQUEST, DONE_CHECK_NOT_ASKED, SETTLE_MS } from "../shared/send-decision";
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
    again: async (id: string) => { await controlAndSend(f.store, f.engine, { workspaceId: "workspace", retryBatchId: id }, now); await f.engine.idle(); },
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
  // A refusal of a send nobody asked for says nothing either.
  for (const reason of [DONE_CHECK_NOT_ASKED, "Auto-send was turned off.", CANCELLED_ON_REQUEST]) {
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
  assert.equal((await f.get()).batches.find(b => b.id === id)?.refusal ?? null, null);
  f.runtime.busy = false; f.runtime.mainBusy = null;
  await f.refresh();
  assert.equal(f.sends.length, 1);
  const w = await f.get();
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
    await f.again(id);
    assert.equal(f.sends.length, 2);
    const w = await f.get();
    const next = w.batches.at(-1)!;
    assert.notEqual(next.id, id);
    assert.equal(next.attempts, 2);
    assert.equal(w.batches.filter(b => b.state === "pending").length, 0);
    assert.equal(askAgainWords(w, id), "Asked an agent to confirm");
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
  await f.again(id);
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

for (const auto of [true, false]) {
  test(`a check that turns into repairs between the click and delivery sends no repair for it (Auto ${auto ? "on" : "off"})`, async t => {
    const f = await fixture(t, { auto });
    f.runtime.busy = true; f.runtime.mainBusy = "turn";
    const id = await f.ask();
    const queueId = repairItemId("workspace", id);
    assert.equal(f.queue.get(queueId)?.ref.finish, "1");
    await f.change(w => { w.prs[0]!.snapshot = snapshot({ state: "OPEN", conflict: true }); });
    f.runtime.busy = false; f.runtime.mainBusy = null;
    // The queued request comes due before any engine pass has seen the agent free.
    await f.change(w => { const b = w.batches.find(b => b.id === id)!; b.tasks = [{ key: "conflict:example/app#1", kind: "conflict", target: "example/app#1", title: "Resolve merge conflicts on example/app#1", fingerprint: "conflict-1" }]; });
    await f.queue.retry(queueId);
    await f.engine.idle();
    assert.equal(f.sends.length, 0, "the request is dropped");
    assert.equal(f.queue.get(queueId)?.state, "cancelled");
    let repair = (await f.get()).batches.find(b => b.state === "pending")!;
    assert.equal(repair.refusal ?? null, null, "the repairs carry none of it");
    await f.refresh(); await f.refresh(SETTLE_MS + 1); await f.refresh();
    if (auto) {
      assert.equal(f.sends.length, 1, "the repairs follow the normal rule");
      repair = (await f.get()).batches.find(b => b.state === "sent")!;
      assert.equal(repair.automatic, true);
    } else {
      assert.equal(f.sends.length, 0);
      repair = (await f.get()).batches.find(b => b.state === "pending")!;
      assert.ok((await f.needs()).some(i => i.kind === "send" && !i.finish && i.batchId === repair.id && !i.blocker));
      await f.engine.sendPending("workspace", repair.id);
      assert.equal(f.sends.length, 1, "the developer's own Send of the repairs goes");
    }
  });

  test(`new repairs after a check queue and ${auto ? "send" : "show"} as before (Auto ${auto ? "on" : "off"})`, async t => {
    const f = await fixture(t, { auto });
    const id = (await f.check())!.id;
    await f.change(w => { w.prs[0]!.snapshot = snapshot({ state: "OPEN", conflict: true }); });
    await f.refresh(); await f.refresh(SETTLE_MS + 1); await f.refresh();
    const w = await f.get();
    assert.equal(w.batches.find(b => b.id === id)?.tasks[0]?.kind, "conflict");
    assert.equal(f.sends.length, auto ? 1 : 0);
    if (!auto) assert.ok((await f.needs()).some(i => i.kind === "send" && i.batchId === id && !i.finish));
  });
}

test("Ask again on repairs that replaced the check is refused, never sent", async t => {
  const f = await fixture(t, { auto: false });
  const id = (await f.check())!.id;
  await f.change(w => { w.prs[0]!.snapshot = snapshot({ state: "OPEN", conflict: true }); });
  await f.refresh();
  await assert.rejects(f.again(id), /cannot be retried/);
  assert.equal(f.sends.length, 0);
});

test("a check that turns into repairs between Ask again's write and its send is dropped", async t => {
  const f = await fixture(t, { auto: false });
  const id = (await f.check())!.id;
  await f.change(w => { w.batches.find(b => b.id === id)!.tasks = [{ key: "conflict:example/app#1", kind: "conflict", target: "example/app#1", title: "Resolve conflicts", fingerprint: "c" }]; });
  await f.engine.sendPending("workspace", id, "finish");
  assert.equal(f.sends.length, 0);
  assert.equal(f.queue.get(repairItemId("workspace", id)), null);
});

test("an explicit request replaces a queued automatic message for the same check", async t => {
  const f = await fixture(t);
  const id = (await f.check())!.id;
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  f.queue.enqueue({ id: repairItemId("workspace", id), kind: "repair", key: "workspace", ref: { workspaceId: "workspace", batchId: id, automatic: "1" }, messageId: (await f.check())!.messageId, text: "x", priority: "idle", state: "queued" });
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
  assert.equal(f.queue.get(repairItemId("workspace", id))?.ref.finish, "1");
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
  await f.change(w => { w.dismissed = [{ key: item.key, print: dismissPrint(item, w), title: item.title, at: new Date(clock).toISOString(), by: "developer" }]; });
  assert.deepEqual(await f.needs(), [], "Remove hides it");
  assert.deepEqual(violations(await f.get(), f.now()), []);
  // The same request refused again is news.
  const later = { ...await f.get(), batches: (await f.get()).batches.map(b => b.refusal ? { ...b, refusal: { ...b.refusal, at: new Date(clock + 60_000).toISOString() } } : b) };
  assert.equal(needsYou(later, f.now()).length, 1);
  await f.again(id);
  assert.equal(f.sends.length, 1);
  assert.deepEqual((await f.needs()).filter(i => i.kind === "send"), []);
});

test("cancelling a queued request is not a refusal", async t => {
  assert.ok((await readFile(new URL("../index.server.ts", import.meta.url), "utf8")).includes(`queue.cancel(itemId, "${CANCELLED_ON_REQUEST}")`), "the queue's Cancel stores the reason that is excused");
  const f = await fixture(t);
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  const id = await f.ask();
  await f.queue.cancel(repairItemId("workspace", id), CANCELLED_ON_REQUEST);
  assert.deepEqual((await f.needs()).filter(i => i.kind === "send"), []);
});

test("a queued repair that cleared down to a check never makes a card", async t => {
  const f = await fixture(t);
  const id = (await f.check())!.id;
  f.runtime.busy = true; f.runtime.mainBusy = "turn";
  f.queue.enqueue({ id: repairItemId("workspace", id), kind: "repair", key: "workspace", ref: { workspaceId: "workspace", batchId: id, automatic: "1" }, messageId: (await f.check())!.messageId, text: "x", priority: "idle", state: "queued" });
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
  const done = { ...w, completion: { summary: "Shipped", declaredAt: new Date(clock).toISOString() }, batches: w.batches.map(b => ({ ...b, refusal: { reason: "The workspace changed before it went out.", at: new Date(clock).toISOString() } })) };
  assert.deepEqual(needsYou(done, f.now()), []);
  assert.equal(summary(done, f.now()).status, "done");
});
