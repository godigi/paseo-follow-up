// a-returned-ask-is-open-again and a-card-s-later-moves-its-agent-s-flag-only (AGENTS.md invariant 209): Catch up's
// session, and one real Catch up screen kept open while its asks are refused, removed, brought back, asked again and
// moved to another row. Under the native stand-in, over the real client store. Fictional data only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { needsYou, occurrenceOf } from "../shared/attention";
import { park, settle, startSession, statsOf, sync, type DeckCard, type Session } from "../shared/catch-up";
import { dismissItem, undoDismissItem } from "../server/dismiss";
import { DEVELOPER } from "../shared/actor";
import type { Workspace } from "../shared/model";
import { record } from "./support/open-asks-outside";
import { at, brief, flag, HOLD, MAIN, NOW, one, ops, question, row, run, running, answered } from "./support/open-asks";

register("./support/native/hooks.mjs", import.meta.url);
const { act, agents, app, createElement, mount, native, quietly, reads, theme, until, W } = await import("./support/open-asks-screens");
const { CatchUp } = await import("../client/catch-up");
const { clearPendingAnswer, pendingAnswers, settlePendingAnswers } = await import("../client/pending-answers");
const { dropRemoval } = await import("../client/pending-removals");

// ---------- the session ----------

const ask = (key: string, mark = "m1") => ({ key, mark });
const onScreen = (s: Session) => s.order[s.pos];
const never = () => false;
const live = (...keys: string[]) => keys.map(k => ask(k));

test("criterion 3: a submitted card is settled by its key, whatever is on screen when the report comes", () => {
  let s = startSession(live("a|1", "a|2", "a|3"));
  s = settle(s, "skipped");
  s = settle(s, "done", "a|1", "m1");
  assert.deepEqual([onScreen(s), s.outcomes["a|1"], s.outcomes["a|2"]], ["a|2", "done", undefined]);
});

test("criterion 3: a card that comes back is open again and next; from the finished screen it is on screen", () => {
  let s = startSession(live("a|1", "a|2", "a|3"));
  s = settle(s, "done");
  s = sync(s, live("a|2", "a|3"), never);
  s = sync(s, live("a|1", "a|2", "a|3"), never);
  assert.equal(s.outcomes["a|1"], undefined, "refused: open again");
  assert.deepEqual(s.order, ["a|2", "a|1", "a|3"], "it is the very next card");
  assert.equal(onScreen(s), "a|2", "the card on screen stays");
  s = settle(settle(settle(s, "done"), "done"), "done");
  s = sync(s, [], never);
  assert.equal(s.pos, s.order.length);
  s = sync(s, live("a|3"), never);
  assert.equal(onScreen(s), "a|3");
  assert.equal(statsOf(s).done, 2);
});

test("criterion 3: an ask handled elsewhere that returns is open again; an ordinary card handled elsewhere stays gone", () => {
  let s = startSession([...live("a|1"), { key: "a|merge" }, ...live("a|2")]);
  s = sync(s, live("a|1"), never);
  assert.deepEqual([s.outcomes["a|merge"], s.outcomes["a|2"]], ["gone", "gone"]);
  s = sync(s, [...live("a|1", "a|2"), { key: "a|merge" }], never);
  assert.deepEqual([s.outcomes["a|merge"], s.outcomes["a|2"]], ["gone", undefined]);
});

test("criterion 3: a card showing another occurrence opens again, and a late report of the old one doesn't close it", () => {
  let s = startSession(live("a|1", "a|2"));
  s = settle(s, "done", "a|1", "m1");
  s = sync(s, live("a|1", "a|2"), never);
  assert.equal(s.outcomes["a|1"], "done", "still the occurrence acted on: the copy just hasn't moved yet");
  s = sync(s, [ask("a|1", "m2"), ask("a|2")], never);
  assert.equal(s.outcomes["a|1"], undefined);
  assert.equal(settle(s, "done", "a|1", "m1"), s, "the report is of an occurrence the card no longer shows");
});

test("criterion 3: Skip and More context stay navigation", () => {
  let s = startSession(live("a|1", "b|1"));
  s = settle(s, "skipped");
  s = sync(s, live("a|1", "b|1"), never);
  assert.deepEqual([s.outcomes["a|1"], onScreen(s)], ["skipped", "b|1"], "a skipped card isn't pulled back to the front");
  s = park(s, "ctx");
  s = sync(s, live("a|1", "b|1"), never);
  assert.equal(s.parked["b"], "ctx");
  assert.equal(s.outcomes["b|1"], undefined);
});

// ---------- one open deck ----------

const catchUp = (sources: unknown, compact = true) => createElement(CatchUp, { theme, compact, deps: { sources, briefDeps: {}, openHome: () => {}, openPanel: () => {} }, navigation: undefined, onExit: () => {} });
const outsideQ = "Progress Q1";

test("criterion 3: one open deck through a refused answer, Remove then Undo, an agent snooze that moves the owner, and an outside re-ask", { timeout: 60_000 }, async t => {
  agents();
  const start = ops({ questions: [question("Q3"), question("Q4")], outsideRun: run() });
  const flagged = row(MAIN, { needs: flag(5), brief: brief(["Q3", "Q4"]) });
  const a = app(start, [flagged, running()]);
  const answers: { accept(): void; refuse(): void }[] = [];
  native.rpc.reply = reads(a, name => name === "follow.answer-question" ? new Promise((resolve, reject) => answers.push({ accept: () => resolve({ question: { answer: { delivery: { state: "sent" } } } }), refuse: () => reject(new Error("Follow-up is restarting.")) }))
    : name === "follow.dismiss" ? { name: "removed" } : null);
  const ids = ["Q3", "Q4", outsideQ];
  t.after(() => { a.stop(); for (const id of ids) { clearPendingAnswer(W, id); dropRemoval(W, `question:${id}`); } });
  const deck = await mount(catchUp(a.sources), { hangs: true });
  try {
    const shows = (id: string) => deck.names(new RegExp(`^Remove ${id}: `)).length > 0;
    assert.ok(shows("Q3"));
    // A refused answer: the deck moved on, and the card is back as the next one, saying it wasn't sent.
    await deck.press(/^A\. Now/);
    await deck.press(/^Send to agent$/);
    await until(() => answers.length === 1, "the answer to be sent");
    assert.ok(shows("Q4"), "the deck moves on at the click");
    await quietly(() => act(async () => { answers[0]!.refuse(); }));
    await deck.settle();
    assert.ok(shows("Q4"), "the card on screen stays");
    await deck.press(/^Skip this question/);
    assert.ok(shows("Q3"), "the refused one is next");
    assert.match(deck.texts(), /Not sent/);
    // An agent snoozes the main flag: the question's owner changes, the card doesn't.
    await a.rows([{ ...flagged, snooze: { until: at(600), at: at(6) } }, running()]);
    await deck.settle();
    assert.ok(shows("Q3"));
    assert.doesNotMatch(deck.texts(), /Handled elsewhere/);
    // Remove, then Undo from anywhere: gone on the click, back as the next card.
    await deck.press(/^Remove Q3: /);
    await deck.press(/^Remove Q3$/);
    assert.ok(!shows("Q3"));
    const removed = structuredClone(a.now()); dismissItem(removed, "question:Q3", DEVELOPER, NOW);
    await a.server(removed);
    const here = shows("Q4") ? "Q4" : outsideQ;
    const back = structuredClone(a.now()); undoDismissItem(back, "question:Q3", DEVELOPER);
    dropRemoval(W, "question:Q3");
    await a.server(back);
    await deck.settle();
    assert.ok(shows(here), "the card on screen stays");
    await deck.press(/^Skip this question/);
    assert.ok(shows("Q3"), "the undone Remove's card is next");
    // The outside ask: removed here, then made again by its owner. It comes back to the same open deck.
    for (let i = 0; i < 6 && !shows(outsideQ); i++) await deck.press(/^Skip this question/);
    assert.ok(shows(outsideQ));
    await deck.press(/^Remove Progress Q1: /);
    await deck.press(/^Remove Progress Q1$/);
    assert.equal(native.rpcCalls.filter(c => c.name === "follow.dismiss").at(-1)!.input.seen, `Progress Q1|${at(3)}`, "the Remove names the ask it saw");
    const gone = structuredClone(a.now()); dismissItem(gone, `question:${outsideQ}`, DEVELOPER, NOW, `Progress Q1|${at(3)}`);
    await a.server(gone);
    assert.ok(!shows(outsideQ));
    await a.server({ ...a.now(), outsideRun: run({}, at(90)) });
    await deck.settle();
    for (let i = 0; i < 6 && !shows(outsideQ) && deck.names(/^Skip this question/).length; i++) await deck.press(/^Skip this question/);
    assert.ok(shows(outsideQ), "the new ask is reachable");
  } finally { await deck.unmount(); }
});

test("criterion 3: from the finished screen, a refused answer brings its card back", async t => {
  agents();
  const a = app(one(), [running(MAIN)]);
  let refuse!: () => void;
  native.rpc.reply = reads(a, name => name === "follow.answer-question" ? new Promise((_r, reject) => { refuse = () => reject(new Error("Follow-up is restarting.")); }) : null);
  t.after(() => { a.stop(); clearPendingAnswer(W, "Q3"); });
  const deck = await mount(catchUp(a.sources), { hangs: true });
  try {
    await deck.press(/^A\. Now/);
    await deck.press(/^Send to agent$/);
    assert.match(deck.texts(), /All caught up/);
    await quietly(() => act(async () => { refuse(); }));
    await deck.settle();
    assert.doesNotMatch(deck.texts(), /All caught up/);
    assert.match(deck.texts(), /Not sent/);
  } finally { await deck.unmount(); }
});

test("criterion 3: an answer card whose detail isn't read says loading or unavailable, never Sign off", async t => {
  agents();
  const failed = () => ops({ questions: [answered("Q3", "failed")] });
  for (const [reply, says] of [[() => new Promise(() => {}), /Loading/], [() => { throw new Error("Follow-up is restarting."); }, /Unavailable: Follow-up is restarting/]] as const) {
    const a = app(failed(), [row(MAIN, { needs: flag(5) })]);
    t.after(() => a.stop());
    native.rpc.reply = name => name === "follow.get" ? reply() : name === "follow.cards" ? { cards: [], removed: [] } : null;
    const deck = await mount(catchUp(a.sources), { hangs: true });
    try {
      await deck.settle();
      assert.match(deck.texts(), /Your Q3 answer: Failed/);
      // The failed read reaches the screen on a timer of the query client's, which a loaded machine may run late.
      await until(async () => { await deck.settle(); return says.test(deck.texts()); }, `the card to say ${says}`);
      assert.match(deck.texts(), says);
      assert.deepEqual(deck.names(/Sign off$/), []);
      assert.doesNotMatch(deck.texts(), /Nothing to decide/);
    } finally { await deck.unmount(); }
  }
});

test("criterion 3 and 4: a refused Remove on an unsent answer's card brings that card back next, and says what it saw", async t => {
  agents();
  const a = app(ops({ questions: [answered("Q3", "failed"), question("Q4")] }), [running(MAIN)]);
  let refuse!: () => void;
  native.rpc.reply = reads(a, name => name === "follow.dismiss" ? new Promise((_r, reject) => { refuse = () => reject(new Error("Follow-up is restarting.")); }) : null);
  t.after(() => { a.stop(); dropRemoval(W, "answer:Q3"); });
  const deck = await mount(catchUp(a.sources), { hangs: true });
  try {
    for (let i = 0; i < 3 && !deck.names(/^Remove Your Q3 answer/).length; i++) await deck.press(/^Skip this (?!workspace)/);
    native.rpcCalls.length = 0;
    await deck.press(/^Remove Your Q3 answer: Failed: /);
    await deck.press(/^Remove Your Q3 answer: Failed$/);
    assert.deepEqual(deck.names(/^Remove Your Q3 answer/), [], "gone on the click");
    const sent = native.rpcCalls.find(c => c.name === "follow.dismiss")!.input;
    assert.match(sent.seen, /^Q3\|v2\|failed\|/);
    await quietly(() => act(async () => { refuse(); }));
    await deck.settle();
    if (!deck.names(/^Remove Your Q3 answer/).length) await deck.press(/^Skip this (?!workspace)/);
    assert.ok(deck.names(/^Remove Your Q3 answer/).length, "back, and next");
  } finally { await deck.unmount(); }
});

for (const compact of [true, false]) {
  test(`criterion 5: Catch up's Later on ${compact ? "a phone" : "desktop"}: none on a question, the agent's flag only elsewhere, and the question stays`, async t => {
    agents();
    const moves: { name: string; args: unknown[] }[] = [];
    const flagged = row(MAIN, { needs: flag(5, "permission") });
    const a = app(one({ hold: HOLD }), [flagged], moves);
    t.after(() => a.stop());
    native.rpc.reply = reads(a);
    const deck = await mount(catchUp(a.sources, compact), { hangs: true });
    try {
      // The permission card is a card of the agent's flag.
      assert.deepEqual(deck.names(/^Snooze agent flag( \(L\))?$/), [compact ? "Snooze agent flag" : "Snooze agent flag (L)"]);
      await deck.press(/^Skip this (?!workspace)/); await deck.press(/^Skip this (?!workspace)/);
      assert.match(deck.texts(), /Decide Q3 for the rollout/);
      assert.deepEqual(deck.names(/^Snooze agent flag/), [], "a question's card offers none");
      assert.equal(deck.names(/^No Later: questions stay/, true).length, 1, "and says why");
      await deck.press(/^Back/); await deck.press(/^Back/);
      native.rpcCalls.length = 0;
      await deck.press(/^Snooze agent flag/);
      await deck.press(/^Tomorrow/);
      assert.deepEqual(moves.filter(m => m.name === "snooze").map(m => m.args[0]), [[MAIN]], "the flag alone");
      assert.equal(native.rpcCalls.some(c => c.name === "follow.control"), false);
      await a.rows([{ ...flagged, snooze: { until: at(600), at: at(6) } }]);
      await deck.settle();
      assert.match(deck.texts(), /Decide Q3 for the rollout/, "the question's card is still there");
    } finally { await deck.unmount(); }
  });
}

test("criterion 3: a card's mark is the occurrence it shows", () => {
  const w: Workspace = ops({ questions: [answered("Q3", "failed")] });
  const [item] = needsYou(w, NOW);
  const card: Pick<DeckCard, "mark"> = { mark: occurrenceOf(item!)! };
  assert.match(card.mark!, /^Q3\|v2\|failed\|/);
});

// ---------- a submitted ask card is over only while something still carries it ----------

const kinds = (...keys: string[]) => keys.map(key => ({ key, mark: "m1", kind: "question" as const }));
type Carry = (card: { key: string }) => boolean;
const synced = (s: Session, live: ReturnType<typeof kinds>, carrying: Carry, settledId: (id: string) => boolean = never) => (sync as (...a: unknown[]) => Session)(s, live, settledId, carrying);
const acted = (s: Session, key: string, how: "store" | "reply") => (settle as (...a: unknown[]) => Session)(s, "done", key, "m1", how);

test("criterion 3: a card the click's store carries stays done only while it does; an accepted one waits for a change", () => {
  const live = kinds("a|1", "a|2");
  let s = acted(startSession(live), "a|1", "store");
  s = synced(s, live, () => true);
  assert.equal(s.outcomes["a|1"], "done", "still on its way");
  s = synced(s, live, () => false);
  assert.deepEqual([s.outcomes["a|1"], s.order, onScreen(s)], [undefined, ["a|2", "a|1"], "a|2"], "refused: open again, and next");
  let r = acted(startSession(live), "a|1", "reply");
  r = synced(r, live, () => false);
  assert.equal(r.outcomes["a|1"], "done", "the worker accepted it: the copy just hasn't moved");
  r = synced(r, [{ ...live[0]!, mark: "m2" }, live[1]!], () => false);
  assert.equal(r.outcomes["a|1"], undefined);
});

test("criterion 3: a skipped card keeps its second pass, carried or not", () => {
  const live = kinds("a|1", "b|1");
  let s = settle(startSession(live), "skipped");
  s = synced(s, live, () => false);
  assert.deepEqual([s.outcomes["a|1"], onScreen(s), statsOf(s).skipped], ["skipped", "b|1", 1]);
});

test("criterion 3: a card returned in a workstream still waiting for context never becomes current, and comes back with it", () => {
  const all = kinds("a|1", "a|2", "b|1");
  let s = acted(startSession(all), "a|1", "store");
  s = park(s, "ctx");
  s = synced(s, all.slice(1), () => true);
  s = acted(s, "b|1", "store");
  s = synced(s, all.slice(1, 2), () => true);
  assert.equal(s.pos, s.order.length, "finished, with a|2 waiting");
  s = synced(s, all.slice(0, 2), () => false);
  assert.equal(s.pos, s.order.length, "the returned card waits with its workstream");
  assert.deepEqual([statsOf(s).waiting, statsOf(s).done], [2, 1]);
  s = synced(s, all.slice(0, 2), () => false, () => true);
  assert.equal(s.order[s.pos]?.startsWith("a|"), true);
  assert.deepEqual([statsOf(s).waiting, s.outcomes["a|1"], s.outcomes["a|2"]], [0, undefined, undefined]);
});

const anyAnswer = (name: string) => name.startsWith("follow.answer");
const asked = () => ops({ questions: [], outsideRun: run() });
const sendLabel = /^Send to agent$/;

for (const [what, start, id, option] of [["an outside", asked, outsideQ, /^A\. No/], ["Follow-up's own", () => one(), "Q3", /^A\. Now/]] as const) {
  for (const batched of [false, true]) {
    test(`criterion 3: ${what} answer refused ${batched ? "before anything renders" : "with nothing else changing"} brings its card back`, async t => {
      agents();
      const a = app(start(), [running(MAIN)]);
      let refuse: () => void = () => {};
      native.rpc.reply = reads(a, name => !anyAnswer(name) ? null : batched ? Promise.reject(new Error("Follow-up is restarting."))
        : new Promise((_r, reject) => { refuse = () => reject(new Error("Follow-up is restarting.")); }));
      const reset = () => settlePendingAnswers(Object.keys(pendingAnswers()));
      reset(); t.after(() => { a.stop(); reset(); });
      const deck = await mount(catchUp(a.sources), { hangs: true });
      try {
        await deck.press(option);
        // `batched`: the click, its store write and the refusal all land before React renders anything.
        if (batched) await deck.pressWhole(sendLabel); else await deck.press(sendLabel);
        if (!batched) { assert.match(deck.texts(), /All caught up/); await quietly(() => act(async () => { refuse(); })); }
        await deck.settle();
        assert.doesNotMatch(deck.texts(), /All caught up/, `${id} is still open`);
        assert.match(deck.texts(), /Not sent/);
        assert.deepEqual(deck.names(sendLabel), ["Send to agent"]);
      } finally { await deck.unmount(); }
    });
  }
}

test("criterion 3: an accepted Copy, then Send on the answer's card, naming the record", async t => {
  agents();
  const a = app(asked(), [running(MAIN)]);
  native.rpc.reply = reads(a, name => anyAnswer(name) ? { question: { answer: { delivery: { state: "copied" } } } } : null);
  const reset = () => settlePendingAnswers(Object.keys(pendingAnswers()));
  reset(); t.after(() => { a.stop(); reset(); });
  const deck = await mount(catchUp(a.sources));
  try {
    await deck.press(/^A\. No/);
    await deck.press(/^Copy your Progress Q1 answer instead/);
    assert.match(deck.texts(), /All caught up/);
    assert.match(deck.texts(), /1 done/);
    await a.server({ ...a.now(), outsideAnswers: [record(at(3), "copied", at(5))] });
    await deck.settle();
    assert.match(deck.texts(), /Your Progress Q1 answer isn't sent yet/);
    native.rpcCalls.length = 0;
    await deck.press(/^Send your Progress Q1 answer to /);
    const sent = native.rpcCalls.find(c => anyAnswer(c.name))!;
    assert.deepEqual([sent.name, sent.input.action, sent.input.ask], ["follow.answer-outside", "send", `Progress Q1|${at(3)}`]);
    assert.equal(sent.input.delivery, occurrenceOf(needsYou(a.now(), NOW)[0]!));
    assert.match(deck.texts(), /All caught up/);
    assert.match(deck.texts(), /2 done/);
  } finally { await deck.unmount(); }
});

test("criterion 3: a changed failure on the same ask brings its accepted card back", async t => {
  agents();
  const failedAt = (when: number) => ops({ questions: [], outsideRun: run(), outsideAnswers: [record(at(3), "failed", at(when))] });
  const a = app(failedAt(5), [running(MAIN)]);
  native.rpc.reply = reads(a, name => anyAnswer(name) ? { question: { answer: { delivery: { state: "sent" } } } } : null);
  const reset = () => settlePendingAnswers(Object.keys(pendingAnswers()));
  reset(); t.after(() => { a.stop(); reset(); });
  const deck = await mount(catchUp(a.sources));
  try {
    const retry = /^Send your Progress Q1 answer again$/;
    await deck.press(retry);
    assert.match(deck.texts(), /All caught up/);
    await a.server(failedAt(70));
    await deck.settle();
    assert.doesNotMatch(deck.texts(), /All caught up/);
    assert.equal(deck.names(retry).length, 1, "failed again: the card is back");
  } finally { await deck.unmount(); }
});

test("criterion 3: a re-ask brings back the card that was answered", async t => {
  agents();
  const a = app(asked(), [running(MAIN)]);
  native.rpc.reply = reads(a, name => anyAnswer(name) ? { question: { answer: { delivery: { state: "sent" } } } } : null);
  const reset = () => settlePendingAnswers(Object.keys(pendingAnswers()));
  reset(); t.after(() => { a.stop(); reset(); });
  const deck = await mount(catchUp(a.sources));
  try {
    await deck.press(/^A\. No/);
    await deck.press(sendLabel);
    assert.match(deck.texts(), /All caught up/);
    assert.match(deck.texts(), /1 done/);
    await a.server(ops({ questions: [], outsideRun: run({}, at(90)) }));
    await deck.settle();
    assert.doesNotMatch(deck.texts(), /All caught up/);
    assert.deepEqual(deck.names(/^A\. No/), ["A. No. Recommended"]);
  } finally { await deck.unmount(); }
});

test("criterion 3: the earlier ask's late success doesn't close the newer ask's card", async t => {
  agents();
  const a = app(asked(), [running(MAIN)]);
  let accept!: () => void;
  native.rpc.reply = reads(a, name => anyAnswer(name) ? new Promise(resolve => { accept = () => resolve({ question: { answer: { delivery: { state: "sent" } } } }); }) : null);
  const reset = () => settlePendingAnswers(Object.keys(pendingAnswers()));
  reset(); t.after(() => { a.stop(); reset(); });
  const deck = await mount(catchUp(a.sources), { hangs: true });
  try {
    await deck.press(/^A\. No/);
    await deck.press(sendLabel);
    await a.server(ops({ questions: [], outsideRun: run({}, at(90)) }));
    await deck.settle();
    assert.doesNotMatch(deck.texts(), /All caught up/);
    await quietly(() => act(async () => { accept(); }));
    await deck.settle();
    assert.doesNotMatch(deck.texts(), /All caught up|Handled elsewhere|Not sent/);
    await deck.press(/^A\. No/);
    assert.deepEqual(deck.names(sendLabel), ["Send to agent"]);
  } finally { await deck.unmount(); }
});
