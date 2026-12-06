import test from "node:test";
import assert from "node:assert/strict";
import { activeNeeds, isWorkspaceAsk, needKey, needsYou } from "../shared/attention";
import { advance, cardMoved, currentQuestionLinks, deckCards, displayedOutcome, park, settle, startSession, sync } from "../shared/catch-up";
import { buildHome, homeCounts } from "../shared/home";
import { newEntry, reduce, type InboxRow, type Reason } from "../shared/inbox";
import type { State, Workspace } from "../shared/model";
import { outsideRunSchema } from "../shared/outside-run";
import { questionSchema, type Question } from "../shared/questions";
import { openAskViolations } from "../shared/status-invariants";
import { Inbox, type AgentInfo, type Directory } from "../server/inbox";
import { testStore, tempDir } from "./support/store-temp-dir";
import { workspace } from "./fixtures";

const now = Date.parse("2026-01-01T10:00:00Z");
const at = (delta = 0) => new Date(now + delta).toISOString();
const question = (id = "Q1", patch: Partial<Question> = {}) => questionSchema.parse({
  id, title: "Keep both export formats?", question: "Keep CSV alongside JSON?", askedAt: at(-3), askedBy: "acme-main", mode: "work-around",
  options: [{ letter: "A", label: "Keep both" }, { letter: "B", label: "JSON only" }], ...patch,
});
const answer = (state: "queued" | "sending" | "sent" | "copied" | "in-chat" | "failed"): NonNullable<Question["answer"]> =>
  ({ at: at(), choice: "A", by: "developer", delivery: { state, to: "acme-main", messageId: "acme-message", at: at(), reason: "Chat unavailable" } });
const flag = (reason: Reason) => ({ reasons: [{ reason, at: at(-4), detail: "Inspect this result", dedupeKey: reason }], since: at(-4) });
const row = (agentId: string, patch: Partial<InboxRow> = {}): InboxRow => ({
  agentId, workspaceId: "acme-export", title: agentId, workspaceTitle: "Acme export", multiRoot: true, status: "idle",
  delegatedFrom: null, resumesAt: null, lastActivityAt: at(-5), needs: null, snooze: null, signedOffAt: null,
  undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null, ...patch,
});
const ws = (patch: Partial<Workspace> = {}) => workspace({
  id: "acme-export", title: "Acme export", mainAgentId: "acme-main", prs: [], questions: [question()], ...patch,
});
const inboxRows = (w: Workspace, entries: InboxRow[], hidden: string[] = []) => {
  const model = buildHome({ tracked: [w], rows: entries, paseo: [], now, hidden });
  const cards = deckCards({ model, rows: entries, main: () => w.mainAgentId, items: () => activeNeeds(w, now), workspace: () => w, now,
    answers: () => [{ id: "acme-unread" }] });
  assert.deepEqual(openAskViolations(model, cards, [w], hidden, now), []);
  return { cards, model };
};
const asks = (cards: ReturnType<typeof deckCards>) => cards.filter(c => c.item && isWorkspaceAsk(c.item)).map(c => [c.s.key, c.item?.key]);
const mainRunning = row("acme-main", { status: "running" });
const contributor = row("acme-reviewer", { needs: flag("permission") });
const snooze = { at: at(-1), until: "next-event" };

test("open questions own the workspace row while its main starts, works or is paused", () => {
  for (const main of [mainRunning, { ...mainRunning, status: "initializing" }, row("acme-main", { resumesAt: at(10) })]) {
    const { model, cards } = inboxRows(ws(), [main]);
    assert.deepEqual(asks(cards), [["ws:acme-export", "question:Q1"]]);
    assert.equal(model.byKey.get("agent:acme-main"), undefined);
    assert.equal(homeCounts(model).needs, 1);
  }
  const { model } = inboxRows(ws({ questions: [], prs: workspace().prs }), [mainRunning]);
  assert.equal(model.byKey.get("agent:acme-main")?.group, "running", "a merge alone keeps the existing grouping");
});

test("copied, in-chat and failed answers surface while an agent runs, in-flight and sent answers do not", () => {
  for (const state of ["copied", "in-chat", "failed", "queued", "sending", "sent"] as const) {
    const { cards, model } = inboxRows(ws({ questions: [question("Q1", { answer: answer(state) })] }), [mainRunning]);
    if (["copied", "in-chat", "failed"].includes(state)) assert.deepEqual(asks(cards), [["ws:acme-export", "answer:Q1"]], state);
    else assert.equal(model.byKey.get("agent:acme-main")?.group, "running", state);
  }
});

test("both root orders deal each workspace ask and unread reply once, plus the contributor's permission", () => {
  const w = ws({ questions: [question(), question("Q2")] });
  for (const running of [true, false]) for (const reversed of [true, false]) {
    const main = running ? mainRunning : row("acme-main", { needs: flag("finished") });
    const owner = running ? "ws:acme-export" : "agent:acme-main";
    const linked = { ...contributor, brief: { state: "open", kind: "decision", source: "agent", ask: "Keep both?", questionIds: ["Q1"], at: at() } } as InboxRow;
    for (const related of [true, false]) {
      const other = related ? linked : { ...linked, brief: { ...linked.brief!, questionIds: [] } };
      const rows = reversed ? [other, main] : [main, other];
      const { cards, model } = inboxRows(w, rows);
      assert.deepEqual(asks(cards), [[owner, "question:Q1"], [owner, "question:Q2"]]);
      assert.equal(homeCounts(model).needs, 2);
      assert.deepEqual(cards.filter(c => c.kind === "answer").map(c => c.s.key), [owner]);
      assert.equal(cards.filter(c => c.kind === "permission").length, 1);
      assert.equal(cards.filter(c => c.kind === "brief").length, related ? 0 : 1);
    }
  }
});

test("both kinds of Later keep parked asks out of a contributor deck and preserve an active permission", () => {
  const w = ws({ hold: "Checking the exports" });
  const workspaceLater = { ...w, snooze: { ...snooze, keys: needsYou(w, now).map(needKey) } };
  const mainLater = row("acme-main", { needs: flag("finished"), snooze });
  const linked: InboxRow = { ...contributor, brief: { state: "open", kind: "decision", source: "agent", ask: "Keep both exports?", questionIds: ["Q1"], at: at() } };
  const unrelated: InboxRow = { ...contributor, agentId: "acme-unrelated", brief: { ...linked.brief!, ask: "Name the archive?", questionIds: [] } };
  for (const [tracked, rows] of [[w, [mainLater, linked, unrelated]], [workspaceLater, [mainRunning, linked, unrelated]]] as const) {
    for (const order of [[...rows], [...rows].reverse()]) {
      const { cards } = inboxRows(tracked, order);
      assert.deepEqual(asks(cards), []);
      assert.deepEqual(cards.filter(c => c.kind === "permission").map(c => c.s.agentId).sort(), ["acme-reviewer", "acme-unrelated"]);
      assert.deepEqual(cards.filter(c => c.kind === "brief").map(c => c.s.agentId), ["acme-unrelated"]);
      assert.equal(cards.filter(c => c.item?.kind === "hold").length, tracked === w ? 1 : 0);
    }
  }
  const newer = { ...workspaceLater, questions: [...w.questions, question("Q2")] };
  assert.equal(asks(inboxRows(newer, [mainRunning]).cards).length, 2, "a new need temporarily releases workspace Later");
  assert.deepEqual(asks(inboxRows(workspaceLater, [mainRunning]).cards), [], "workspace Later can resume after the new need goes");
});

test("a main-owned mixed brief follows workspace Later, even beside the main agent's active permission", () => {
  const w = ws();
  const parked = { ...w, snooze: { ...snooze, keys: needsYou(w, now).map(needKey) } };
  const main = row("acme-main", { needs: flag("permission"), brief: {
    state: "open", kind: "decision", source: "agent", ask: "Choose an export and an archive", questionIds: ["Q1", "D1"], at: at(-3),
  } });
  for (const order of [[main, contributor], [contributor, main]]) {
    const { cards } = inboxRows(parked, order);
    assert.deepEqual(cards.map(c => c.kind).sort(), ["answer", "permission", "permission"]);
    assert.deepEqual(asks(inboxRows(w, order).cards), [["agent:acme-main", "question:Q1"]]);
  }
});

test("the typed link inventory includes actionable and dismissed asks but excludes settled history and other workspaces", () => {
  const linked = { at: at(-5), questionIds: ["Q1"] };
  for (const delivery of ["copied", "in-chat", "failed", "sent", "queued", "sending"] as const) {
    const w = ws({ questions: [question("Q1", { answer: answer(delivery) })] });
    assert.equal(currentQuestionLinks(w, now)(linked), ["copied", "in-chat", "failed"].includes(delivery), delivery);
  }
  const closed = { at: at(-1), reason: "Removed", by: "developer", dismissed: true };
  const origin = ws({ questions: [question("Q1", { closed })] });
  assert.equal(currentQuestionLinks(origin, now)(linked), true);
  assert.equal(currentQuestionLinks(origin, now)({ ...linked, at: at() }), false, "an older dismissal is history");
  const other = ws({ id: "acme-other", mainAgentId: "acme-other-main", questions: [question("Q1", { answer: answer("sent") })] });
  assert.equal(currentQuestionLinks(other, now)(linked), false, "Q1 is local to the brief's workspace");
  const rows = [
    row("acme-main", { needs: flag("finished"), brief: { ...linked, state: "open", kind: "decision", source: "agent", ask: "Export?" } }),
    row("acme-other-reviewer", { workspaceId: other.id, needs: flag("finished"), brief: { ...linked, questionIds: ["Q1", "Q9"], state: "open", kind: "decision", source: "agent", ask: "Archive?" } }),
  ];
  const workspaces = [origin, other];
  const get = (id: string) => workspaces.find(w => w.id === id);
  const model = buildHome({ tracked: workspaces, rows, paseo: [], now });
  const cards = deckCards({ model, rows, workspace: get, now, main: id => get(id)?.mainAgentId ?? null, items: id => activeNeeds(get(id)!, now) });
  assert.deepEqual(cards.filter(c => c.kind === "brief").map(c => c.s.agentId), ["acme-other-reviewer"]);
});

test("outside dismissal is occurrence-specific, an answer there is absent, and a comeback stays in Needs you", () => {
  const outsideRun = outsideRunSchema.parse({
    plugin: "Progress", title: "Acme exports", done: 0, total: 3, startedAt: at(-20), updatedAt: at(),
    asks: [
      { id: "Q1", title: "First", question: "Keep CSV?", askedAt: at(-5), askedBy: null },
      { id: "Q2", title: "Second", question: "Keep JSON?", askedAt: at(-4), askedBy: null, answeredThere: { state: "sent" } },
      { id: "Q3", title: "Third", question: "Keep XML?", askedAt: at(-3), askedBy: null },
    ],
  });
  const w = ws({ questions: [], outsideRun,
    dismissed: [{ key: "question:Progress Q1", print: `Progress Q1|${at(-5)}`, title: "Keep CSV?", by: "developer", at: at() }],
    outsideAnswers: [{ questionId: "Progress Q3", askedAt: at(-3), answer: answer("sent"), comeback: "acme-message" }],
  });
  assert.deepEqual(asks(inboxRows(w, [mainRunning]).cards), [["ws:acme-export", "answer:Progress Q3"]]);
  assert.equal(currentQuestionLinks(w, now)({ questionIds: ["Progress Q1"] }), true, "an outside dismissal cannot revive from a brief");
  assert.equal(currentQuestionLinks(w, now)({ questionIds: ["Progress Q2"] }), false, "answered in the owner UI");
  assert.equal(currentQuestionLinks(w, now)({ questionIds: ["Progress Q3"] }), true, "a comeback still belongs to the question");
  const returns = ws({ ...w, outsideRun: { ...outsideRun, asks: outsideRun.asks.map(q => q.id === "Q1" ? { ...q, askedAt: at(-1) } : q) } });
  assert.deepEqual(asks(inboxRows(returns, [mainRunning]).cards), [["ws:acme-export", "answer:Progress Q3"], ["ws:acme-export", "question:Progress Q1"]]);
  assert.deepEqual(asks(inboxRows(returns, [mainRunning], [w.id]).cards), []);
});

test("the inbox lists delegated roots separately, filters a same-workspace child, and keeps a missing-parent root", async t => {
  const info = (id: string, workspaceId: string, parentAgentId: string | null): AgentInfo => ({
    id, workspaceId, parentAgentId, title: id, status: "running", archivedAt: null, updatedAt: null,
    lastUserMessageAt: null, requiresAttention: false, attentionReason: null,
  });
  const agents = [info("acme-main", "acme-export", null), info("acme-child", "acme-export", "acme-main"),
    info("acme-delegated", "acme-audit", "acme-main"), info("acme-reviewer", "acme-export", "acme-gone")];
  const directory = { agents: async () => agents, workspaces: async () => [{ id: "acme-export", name: "Acme export" }, { id: "acme-audit", name: "Acme audit" }] } as Directory;
  const dir = await tempDir(t, "follow-open-roots-");
  const box = testStore(Inbox, dir, { directory, enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }), sources: {} as never, guard: async () => null });
  const { rows } = await box.list();
  assert.deepEqual(rows.map(r => [r.agentId, r.delegatedFrom, r.multiRoot]), [
    ["acme-main", null, true], ["acme-delegated", "acme-main", false], ["acme-reviewer", null, true],
  ]);
  assert.deepEqual(asks(inboxRows(ws(), rows).cards), [["ws:acme-export", "question:Q1"]]);
  assert.deepEqual(asks(inboxRows(ws({ id: "acme-audit", mainAgentId: "acme-delegated" }), rows).cards), [["ws:acme-audit", "question:Q1"]]);
});

test("a new question clears a persisted flag Later on the first eligible pass and stays cleared after the question is answered", async t => {
  const dir = await tempDir(t, "follow-open-wake-");
  let time = now;
  const options = { enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }), directory: {} as Directory, sources: {} as never, guard: async () => null, now: () => time };
  const box = testStore(Inbox, dir, options);
  const agentId = "acme-main";
  const follow = (w: Workspace): State => ({ version: 1, workspaces: [w] });
  const snapshot = async (target: Inbox) => (await target.store.snapshot()).entries[agentId]!;
  await box.store.mutate(s => {
    s.importedAt = s.primedAt = s.notifiedAt = at(-100);
    s.entries[agentId] = reduce(reduce(newEntry(agentId), { type: "turn_end", outcome: "completed", detail: "Export ready" }, at(-10)), { type: "snooze", until: "pr:example/app#1" }, at(-2));
  });
  await box.observeFollowUp(follow(ws({ questions: [question("Q1", { askedAt: at(-2) }), question("Q2", { answer: answer("copied") })] })));
  assert.equal((await snapshot(box)).snooze?.until, "pr:example/app#1", "equal timestamp and a newly actionable answer leave the park");
  await box.store.flush();
  const restarted = testStore(Inbox, dir, options);
  const newer = ws({ questions: [question(), question("Q2", { askedAt: at() })] });
  const parked = { ...newer, snooze: { ...snooze, keys: needsYou(newer, now).map(needKey) } };
  await restarted.observeFollowUp(follow(parked));
  assert.equal((await snapshot(restarted)).snooze, null, "workspace Later is independent");
  assert.deepEqual(asks(inboxRows(parked, [mainRunning]).cards), []);
  const cleared = await snapshot(restarted);
  await restarted.observeFollowUp(follow(ws()));
  assert.equal(await snapshot(restarted), cleared, "identical passes don't write");
  await restarted.store.flush();
  const reloaded = testStore(Inbox, dir, options);
  assert.equal((await snapshot(reloaded)).snooze, null);
  const future = ws({ questions: [question("Q3", { askedAt: at(100) })] });
  await reloaded.apply([{ agentId, event: { type: "snooze", until: "next-event" } }]);
  await reloaded.observeFollowUp(follow(future));
  assert.ok((await snapshot(reloaded)).snooze, "a future source clock isn't eligible yet");
  time += 100;
  await reloaded.observeFollowUp(follow(future));
  assert.equal((await snapshot(reloaded)).snooze, null);
  await reloaded.apply([{ agentId, event: { type: "snooze", until: at(1000) } }]);
  await reloaded.observeFollowUp(follow(future));
  assert.equal((await snapshot(reloaded)).snooze?.until, at(1000), "the same occurrence cannot wake a new Later");
});

test("automatic wake applies only to its observed generation, even for an identical retime and after sign-off/reflag", async t => {
  const dir = await tempDir(t, "follow-open-retime-");
  const box = testStore(Inbox, dir, { enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }), directory: {} as Directory, sources: {} as never, guard: async () => null, now: () => now });
  const agentId = "acme-main";
  const parked = reduce(reduce(newEntry(agentId), { type: "turn_end", outcome: "completed", detail: "Export ready" }, at(-10)), { type: "snooze", until: "next-event" }, at(-5));
  const apply = box.apply.bind(box);
  for (const reflag of [false, true]) {
    await box.store.mutate(s => { s.importedAt = s.primedAt = s.notifiedAt = at(-100); s.entries[agentId] = parked; });
    box.apply = async events => {
      if (reflag) await apply([{ agentId, event: { type: "sign_off" } }, { agentId, event: { type: "turn_end", outcome: "completed", detail: "New flag" } }]);
      await apply([{ agentId, event: { type: "snooze", until: "next-event" } }]);
      const before = (await box.store.snapshot()).entries[agentId];
      await apply(events);
      assert.equal((await box.store.snapshot()).entries[agentId], before);
    };
    await box.observeFollowUp({ version: 1, workspaces: [ws()] });
    assert.ok((await box.store.snapshot()).entries[agentId]?.snooze);
  }
});

test("one continuously open deck reopens returned cards, keeps explicit Skip and pins completion to its initiator", () => {
  const a = { key: "ws:acme-export|Q1", occurrence: at(-3) };
  const b = { key: "agent:acme-reviewer|permission" };
  const c = { key: "ws:acme-export|Q2" };
  const never = () => false;
  let s = startSession([a]);
  s = settle(s, "done");
  assert.equal(displayedOutcome(s, a.key, true), undefined, "a refused answer still in the live deck isn't confirmed done");
  s = sync(s, [], never);
  s = sync(s, [a], never);
  assert.equal(s.order[s.pos], a.key, "return takes the end screen back to its sole card");
  s = sync(s, [b, c], never);
  assert.equal(s.order[s.pos], a.key, "the current gone card stays on screen");
  assert.equal(displayedOutcome(s, a.key, false), "gone");
  s = { ...s, ...advance(s, s.pos) };
  assert.equal(s.outcomes[a.key], "gone", "Next did not Skip");
  const current = s.order[s.pos];
  s = sync(s, [a, b], never);
  assert.equal(s.order[s.pos], current);
  s = settle(s, "done", a.key);
  assert.equal(s.order[s.pos], current, "a late completion cannot advance a different card");
  s = sync(s, [b], never);
  s = sync(s, [a, b, c], never);
  assert.equal(s.outcomes[a.key], undefined);
  assert.equal(s.order[s.pos + 1], a.key);
  s = settle({ ...s, pos: s.order.indexOf(a.key) }, "skipped");
  s = sync(s, [b, c], never);
  s = sync(s, [a, b, c], never);
  assert.equal(s.outcomes[a.key], "skipped", "the same occurrence keeps explicit Skip");
  s = sync(s, [{ ...a, occurrence: at(-1) }, b, c], never);
  assert.equal(s.outcomes[a.key], undefined, "a re-ask in one update removes the old outcome");
  s = park(s, "acme-context", a.key);
  s = sync(s, [b], never);
  s = sync(s, [a, b, c], never);
  assert.equal(s.parked["ws:acme-export"], "acme-context");
  s = sync(s, [a, b, c], () => true);
  assert.equal(s.parked["ws:acme-export"], undefined);
  const sibling = { ...startSession([a, c]), pos: 1 };
  assert.equal(park(sibling, "acme-context", a.key).pos, 1, "late More context doesn't advance a sibling card");
});

test("row-key round trip moves the same item but never a permission with the same suffix", () => {
  const w = ws();
  const gone = inboxRows(w, [mainRunning]).cards.find(c => c.kind === "question")!;
  const live = inboxRows(w, [row("acme-main", { needs: flag("finished") })]).cards;
  assert.ok(cardMoved(gone, live));
  assert.equal(cardMoved({ ...gone, kind: "permission", item: undefined }, live), false);
  let s = startSession([gone]);
  s = sync(s, live, () => false);
  s = sync(s, [gone], () => false);
  assert.equal(s.order[s.pos], gone.key);
  assert.equal(s.outcomes[gone.key], undefined);
});
