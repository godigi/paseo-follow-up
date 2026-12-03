// Later on the developer's questions is time-only (a-question-s-later-ends-only-by-time), over exactly the occurrences a
// row showed; a brief never brings a covered question back; Catch up counts an answer once it is accepted. The model
// and the worker's mutator; the screens are in tests/open-questions-review.test.ts. Fictional data only.
import test from "node:test";
import assert from "node:assert/strict";
import { activeNeeds, needsYou, occurrenceOf, occurrencesOf } from "../shared/attention";
import { briefBesideLater, rowBesideLater } from "../shared/ask-later";
import { briefSchema } from "../shared/brief";
import { buildHome, homeCounts, nextAgent, shownAsks, viewRow, type HomeModel, type Workstream } from "../shared/home";
import { deckCards, park, settle, startSession, statsOf, sync, type DeckCard, type Session, type Submission } from "../shared/catch-up";
import { pillState } from "../shared/headline";
import { needsYouBlock } from "../shared/needs-block";
import { laterChoices, rowMenu, flatItems } from "../shared/row-menu";
import { questionSchema, type Question } from "../shared/questions";
import { listEntry, type ListWorkspace } from "../shared/list";
import { emptyReviewerConfig, setReviewerConfig } from "../shared/reviewers";
import { agentActor, DEVELOPER } from "../shared/actor";
import { newer } from "../client/live-copies";
import { controlWorkspace, AgentActions, type AgentActionDeps } from "../server/agent-actions";
import type { InboxRow } from "../shared/inbox";
import type { State, Workspace } from "../shared/model";
import type { OutsideRun } from "../shared/outside-run";
import { clock, pr, snapshot, workspace } from "./fixtures";

const at = (min: number) => new Date(clock + min * 60_000).toISOString();
const NOW = clock + 180 * 60_000;
const W = "acme-ledger", MAIN = "main-agent", HELPER = "helper-agent";
const question = (id: string, patch: Record<string, unknown> = {}): Question => questionSchema.parse({
  id, title: `Decide ${id} for the ledger`, question: `Which way for ${id}?`, askedBy: MAIN, askedAt: at(Number(id.slice(1))),
  mode: "work-around", recommended: "A", options: [{ letter: "A", label: "Now" }, { letter: "B", label: "Next week" }], ...patch,
});
const ledger = (patch: Partial<Workspace> = {}): Workspace => workspace({ id: W, title: "acme ledger", mainAgentId: MAIN, contributorAgentIds: [HELPER], prs: [], questions: [question("Q1")], updatedAt: at(120), ...patch });
const row = (agentId: string, patch: Partial<InboxRow> = {}): InboxRow => ({ agentId, workspaceId: W, title: agentId === MAIN ? "Main" : "Helper", workspaceTitle: "acme ledger", multiRoot: true, status: "idle", delegatedFrom: null, resumesAt: null,
  lastActivityAt: at(100), needs: null, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null, ...patch });
const running = (agentId = HELPER) => row(agentId, { status: "running", turnStartedAt: at(150) });
const flag = (...reasons: string[]) => ({ reasons: reasons.map(reason => ({ reason: reason as never, at: at(5), detail: reason === "finished" ? "Asks for a decision" : "Run the migration?", dedupeKey: reason })), since: at(5) });
const linking = (ids: string[], patch: Record<string, unknown> = {}) => ({ kind: "decision" as const, source: "agent" as const, state: "open" as const, ask: "Two calls on the ledger", questionIds: ids, at: at(100), ...patch });

const state = (w: Workspace): State => ({ version: 1, workspaces: [w] } as State);
const control = (w: Workspace, input: Record<string, unknown>, now = NOW) => controlWorkspace(state(w), { workspaceId: w.id, ...input } as never, now);
const tokens = (w: Workspace, ids: string[], now = NOW) => occurrencesOf(needsYou(w, now).filter(i => "questionId" in i && ids.includes(i.questionId)));
const later = (w: Workspace, ids: string[], until: string, stamp = at(180), now = NOW) => control(w, { asks: { change: "later", owner: `ws:${w.id}`, keys: tokens(w, ids, now), until, at: stamp } }, now);
const active = (w: Workspace, now = NOW) => activeNeeds(w, now).map(i => i.key);
const home = (rows: InboxRow[], w: Workspace, now = NOW) => buildHome({ rows, tracked: [w], paseo: [], now });
const needs = (m: HomeModel) => m.groups.find(g => g.id === "needs")?.items ?? [];
const deck = (rows: InboxRow[], w: Workspace, now = NOW): DeckCard[] => deckCards({ model: home(rows, w, now), rows, items: () => needsYou(w, now) });
const clone = <T,>(v: T): T => structuredClone(v);

const outside = (askedAt: string, text = "Can two coupons stack?"): OutsideRun => ({ plugin: "Progress", title: "Checkout coupons", now: "Ticket 03", done: 2, total: 6, stuck: [], outputs: [], finished: null, agentId: MAIN, startedAt: at(1), updatedAt: at(2),
  asks: [{ id: "Q1", title: "Coupon stacking", question: text, options: [{ letter: "A", label: "No" }], recommend: "A", big: null, background: null, mode: "work-around", askedBy: MAIN, askedAt, answeredThere: null }] });
const outsideLedger = (askedAt: string, text?: string) => ledger({ questions: [], outsideRun: outside(askedAt, text) });

// ---------- occurrences ----------

test("an outside ask made again never inherits the earlier one's Later, whatever it says; the same ask keeps it", () => {
  const put = later(outsideLedger(at(3)), ["Progress Q1"], at(600));
  assert.deepEqual(active(put), []);
  assert.deepEqual(active({ ...put, outsideRun: outside(at(3)) }), [], "the owner's file read again");
  assert.deepEqual(active({ ...put, outsideRun: outside(at(90)) }), ["question:Progress Q1"], "asked again, in the same words");
  assert.deepEqual(active({ ...put, outsideRun: outside(at(3), "Can three coupons stack?") }), ["question:Progress Q1"], "another question under the same id and time");
});

test("a replacement that arrives before the click is processed isn't put off: only the occurrence shown is", () => {
  const shown = home([], outsideLedger(at(3))).byKey.get(`ws:${W}`)!;
  const replaced = outsideLedger(at(90));
  const after = control(replaced, { asks: { change: "later", owner: shown.key, keys: shown.askKeys!, until: at(600), at: at(180) } });
  assert.equal(after.askLater, undefined);
  assert.deepEqual(active(after), ["question:Progress Q1"]);
});

test("keys are never filled in or widened: nothing named, or another ask named, covers nothing else", () => {
  const two = () => ledger({ questions: [question("Q1"), question("Q2")] });
  assert.deepEqual(active(control(two(), { asks: { change: "later", owner: `ws:${W}`, keys: [], until: at(600), at: at(180) } })), ["question:Q1", "question:Q2"]);
  assert.deepEqual(active(control(two(), { asks: { change: "later", owner: `ws:${W}`, keys: ["question:Q1", "question:Q2"], until: at(600), at: at(180) } })), ["question:Q1", "question:Q2"], "a plain item key names no occurrence");
  assert.deepEqual(active(later(two(), ["Q2"], at(600))), ["question:Q1"]);
});

test("a question, its unsent or failed answer, and a new delivery attempt are each their own ask; the mark stays short", () => {
  const answered = (deliveryState: string, when: number) => ledger({ questions: [question("Q1", { question: "x".repeat(2000), answer: { choice: "A", at: at(60), by: "developer", delivery: { state: deliveryState, to: MAIN, messageId: "m-1", at: at(when), reason: null } } })] });
  const token = (w: Workspace) => occurrenceOf(needsYou(w, NOW)[0]!)!;
  const asked = token(ledger()), copied = token(answered("copied", 60)), failed = token(answered("failed", 70)), again = token(answered("failed", 90));
  assert.equal(new Set([asked, copied, failed, again]).size, 4);
  for (const t of [asked, copied, failed, again]) assert.ok(t.length <= 80, t);
  assert.equal(token(answered("failed", 70)), failed, "and it is the same wherever it is worked out");
  assert.equal(token(listEntry(answered("failed", 70)) as unknown as Workspace), failed, "from the list copy too");
  assert.equal(token(listEntry(outsideLedger(at(3))) as unknown as Workspace), token(outsideLedger(at(3))));
  // Covered while open: the failure that follows is a new thing to act on.
  const put = later(ledger(), ["Q1"], at(600));
  const then = { ...put, questions: answered("failed", 200).questions };
  assert.deepEqual(active(then), ["answer:Q1"]);
  // Covered while failed: the next attempt failing is news again.
  const covered = later(answered("failed", 70), ["Q1"], at(600));
  assert.deepEqual(active(covered), []);
  assert.deepEqual(active({ ...covered, questions: answered("failed", 90).questions }), ["answer:Q1"]);
});

test("only the clock ends a question's Later: new needs, a reviewer setting added and removed, and a merged PR change nothing", t => {
  t.after(() => setReviewerConfig(emptyReviewerConfig()));
  const unreviewed = pr({ snapshot: snapshot({ checksPending: true, reviewers: { author: "agent-author", requested: [], teams: [], reviewed: [], complete: true } }) });
  const put = later(ledger({ prs: [unreviewed] }), ["Q1"], at(600));
  assert.deepEqual(active(put), []);
  setReviewerConfig({ ...emptyReviewerConfig(), repos: { "example/app": [{ login: "ravi", name: "Ravi" }] } });
  assert.deepEqual(active(clone(put)), ["reviewers:example/app#1"], "the new need shows; the question stays in Later");
  setReviewerConfig(emptyReviewerConfig());
  assert.deepEqual(active(clone(put)), []);
  assert.deepEqual(active({ ...put, hold: "Paused after 3 failed sends", prs: [] }), ["hold"]);
  assert.deepEqual(active({ ...put, prs: [pr({ snapshot: snapshot({ state: "MERGED" }) })] }), [], "its PR merging");
  // Its time comes: it is back, and no later change of setting hides it again.
  const due = clock + 700 * 60_000;
  assert.deepEqual(active(clone(put), due), ["question:Q1"]);
  setReviewerConfig({ ...emptyReviewerConfig(), repos: { "example/app": [{ login: "ravi", name: "Ravi" }] } });
  setReviewerConfig(emptyReviewerConfig());
  assert.deepEqual(active(clone(put), due), ["question:Q1"]);
});

// ---------- moves ----------

test("Undo gives each ask its own earlier deadline, leaves a newer move alone, and a repeated request changes nothing", () => {
  let w = ledger({ questions: [question("Q1"), question("Q2"), question("Q3")] });
  w = later(w, ["Q1"], at(600), at(171));
  w = later(w, ["Q2"], at(900), at(172));
  const deadlines = (x: Workspace) => Object.fromEntries((x.askLater ?? []).map(r => [r.key.split("@")[0]!.slice("question:".length), r.until]));
  const retime = { asks: { change: "later" as const, owner: `ws:${W}`, keys: tokens(w, ["Q1", "Q2", "Q3"]), until: at(300), at: at(180) } };
  w = control(w, retime);
  w = control(w, retime);
  assert.deepEqual(deadlines(w), { Q1: at(300), Q2: at(300), Q3: at(300) });
  // Q2 is moved again since: Undo of the earlier click leaves it.
  w = later(w, ["Q2"], at(1200), at(181));
  // The earlier request arriving again after that newer one doesn't take it back.
  w = control(w, retime);
  assert.equal(deadlines(w).Q2, at(1200));
  const undo = { asks: { change: "undo" as const, owner: `ws:${W}`, at: at(180) } };
  w = control(w, undo);
  assert.deepEqual(deadlines(w), { Q1: at(600), Q2: at(1200) }, "Q1 back to its own time, Q3 to none, Q2 as moved since");
  w = control(w, undo);
  assert.deepEqual(deadlines(w), { Q1: at(600), Q2: at(1200) });
});

test("a retried workspace Later keeps what the click first replaced, so its Undo still gets there", () => {
  let w = ledger({ questions: [], hold: "Paused after 3 failed sends" });
  const click = { snooze: { until: at(600), at: at(180) }, snoozeKeys: ["hold"] };
  w = control(w, click); w = control(w, click);
  assert.equal(w.snooze!.was, null);
  w = control(w, { undoSnooze: at(180) });
  assert.equal(w.snooze, null);
});

test("Later, re-time, Bring back and Undo each leave a copy strictly newer than any cached one, even on a tied or stepped-back clock", () => {
  const tied = Date.parse(at(180));
  let w = ledger({ updatedAt: at(180), hold: "Paused after 3 failed sends" });
  const moves: [string, Record<string, unknown>, number][] = [
    ["Later", { asks: { change: "later", owner: `ws:${W}`, keys: tokens(w, ["Q1"]), until: at(600), at: at(180) } }, tied],
    ["re-time", { asks: { change: "later", owner: `ws:${W}`, keys: tokens(w, ["Q1"]), until: at(900), at: at(181) } }, tied],
    ["Undo", { asks: { change: "undo", owner: `ws:${W}`, at: at(181) } }, tied],
    ["Bring back", { asks: { change: "back", owner: `ws:${W}`, keys: tokens(w, ["Q1"]) } }, tied - 60_000],
    ["workspace Later", { snooze: { until: at(600), at: at(182) }, snoozeKeys: ["hold"] }, tied - 60_000],
    ["workspace Undo", { undoSnooze: at(182) }, tied - 60_000],
  ];
  for (const [name, input, now] of moves) {
    const cached = clone(w);
    w = control(w, input, now);
    assert.ok(Date.parse(w.updatedAt) > Date.parse(cached.updatedAt), name);
    assert.equal(newer(cached, w), w, `${name}: the cached copy can't win`);
    assert.equal(newer(w, cached), w, `${name}: whichever order they are held`);
  }
});

// ---------- menus ----------

test("a row that shows an ask offers only times; a row that shows none keeps next event", () => {
  const choices = (s: Workstream, w: Workspace, flagged: boolean) => flatItems(rowMenu({ s, w, flagged, workspaceLater: flagged ? null : { snoozedUntil: null }, needs: needsYou(w, NOW).filter(i => !s.owns || s.owns.includes(i.key)) }))
    .filter(i => i.action === "later" || i.action === "later_ws").flatMap(i => i.children ?? []).map(i => i.arg);
  assert.ok(!laterChoices(new Date(NOW), undefined, true).some(([id]) => id === "next-event"));
  const w = ledger();
  const rows = [row(HELPER, { needs: flag("permission") }), row(MAIN, { status: "running" })];
  const m = home(rows, w);
  assert.ok(choices(m.byKey.get(`ws:${W}`)!, w, false).includes("tomorrow"));
  assert.ok(!choices(m.byKey.get(`ws:${W}`)!, w, false).includes("next-event"), "the row added for the question");
  assert.ok(choices(m.byKey.get(`agent:${HELPER}`)!, w, true).includes("next-event"), "a contributor's permission row owns no ask");
  assert.equal(shownAsks(m.byKey.get(`agent:${HELPER}`)!), undefined);
  const main = home([row(MAIN, { needs: flag("finished") })], w).byKey.get(`agent:${MAIN}`)!;
  assert.ok(!choices(main, w, true).includes("next-event"), "the main agent's row with the question");
});

test("the side panel's and tab's More acts on what the view shows: the fresh question, never the covered one", () => {
  const w = later(ledger({ questions: [question("Q1"), question("Q2")] }), ["Q1"], at(600));
  const view = viewRow(w, null, NOW);
  assert.deepEqual(view.askKeys, tokens(w, ["Q2"]));
  assert.deepEqual(view.backKeys, tokens(w, ["Q1"]), "Bring back now names what the view lists under Later");
  const flaggedMain = shownAsks(view)![MAIN]!;
  assert.deepEqual([flaggedMain.keys, flaggedMain.back], [tokens(w, ["Q2"]), tokens(w, ["Q1"])]);
});

// ---------- briefs ----------

const nothingOfQ1 = (rows: InboxRow[], w: Workspace) => {
  const m = home(rows, w);
  assert.ok(needs(m).every(s => !s.owns?.includes("question:Q1")), "no Needs-you row owns it");
  assert.ok(deck(rows, w).every(c => c.questionId !== "Q1" && c.kind !== "brief"), "Catch up deals neither it nor its brief");
  return m;
};

test("a covered question alone: the brief that links it brings it back nowhere", async () => {
  const w = later(ledger(), ["Q1"], at(600));
  const rows = [row(MAIN, { needs: flag("finished"), brief: linking(["Q1"]) }), running()];
  const m = nothingOfQ1(rows, w);
  assert.equal(homeCounts(m).needs, 0);
  assert.equal(m.byKey.has(`agent:${MAIN}`), false);
  assert.deepEqual(m.groups.find(g => g.id === "later")!.items.map(s => [s.key, s.owns]), [[`ws:${W}:later`, ["question:Q1"]]]);
  const read = rowBesideLater(rows[0]!, w, NOW);
  assert.deepEqual([read.needs, read.brief], [null, null]);
  assert.equal(pillState({ row: read, items: activeNeeds(w, NOW), recent: null, now: NOW }), null, "no pill");
  assert.equal(nextAgent(rows, needs(m), HELPER, NOW), null);
  const full = briefSchema.parse({ id: "brief:t1", source: "agent", kind: "decision", ask: "Decide Q1", sourceLine: null, at: at(100), questionIds: ["Q1"], decisions: [{ id: "Q1", question: "Which way for Q1?" }] });
  assert.equal(briefBesideLater(full, w, NOW), null, "the pane and the panel draw no card");
  const tools = new AgentActions({ store: { snapshot: async () => state(w) }, inbox: { list: async () => ({ enabled: true, rows }) }, prActions: {}, engine: {}, now: () => NOW } as unknown as AgentActionDeps);
  const listed = await tools.run("orchestrator", "inbox_list", { flagged_only: true }) as { rows: unknown[] };
  assert.deepEqual(listed.rows, [], "nor does inbox_list");
  // Its time comes: the flag and its brief speak again.
  assert.equal(homeCounts(home(rows, w, clock + 700 * 60_000)).needs, 1);
});

test("a covered question beside an open one: only the open one is asked, in its own words", () => {
  const w = later(ledger({ questions: [question("Q1"), question("Q2")] }), ["Q1"], at(600));
  const rows = [row(MAIN, { needs: flag("finished"), brief: linking(["Q1", "Q2"]) })];
  const m = nothingOfQ1(rows, w);
  const main = m.byKey.get(`agent:${MAIN}`)!;
  assert.deepEqual([main.group, main.owns], ["needs", ["question:Q2"]]);
  assert.match(main.line, /Decide Q2 for the ledger/);
  assert.deepEqual(deck(rows, w).map(c => c.questionId), ["Q2"]);
  const read = rowBesideLater(rows[0]!, w, NOW);
  assert.deepEqual(read.brief?.questionIds, ["Q2"]);
  const full = briefSchema.parse({ id: "brief:t1", source: "agent", kind: "decision", ask: "Two calls on the ledger", sourceLine: null, at: at(100), questionIds: ["Q1", "Q2"], decisions: [{ id: "Q1", question: "Which way for Q1?" }, { id: "Q2", question: "Which way for Q2?" }] });
  const drawn = briefBesideLater(full, w, NOW)!;
  assert.deepEqual([drawn.questionIds, drawn.decisions.map(d => d.id)], [["Q2"], ["Q2"]]);
  const block = needsYouBlock(activeNeeds(w, NOW), drawn, w.questions);
  assert.deepEqual(block.cards.map(c => c.kind === "question" ? c.questionId : c.kind), ["Q2"]);
});

test("beside a covered question, a permission, a failure, another agent's decision and an unlinked brief all stay", () => {
  const w = later(ledger(), ["Q1"], at(600));
  const permission = [row(MAIN, { needs: flag("finished", "permission"), brief: linking(["Q1"]) })];
  let m = nothingOfQ1(permission, w);
  assert.equal(m.byKey.get(`agent:${MAIN}`)!.word, "Permission");
  assert.deepEqual(deck(permission, w).map(c => c.kind), ["permission"]);
  const failed = [row(MAIN, { needs: flag("error"), brief: linking(["Q1"]) })];
  m = nothingOfQ1(failed, w);
  assert.equal(m.byKey.get(`agent:${MAIN}`)!.word, "Error");
  const other = [row(HELPER, { needs: flag("finished"), brief: linking([], { kind: "action", ask: "Rotate the sandbox key" }) })];
  assert.deepEqual(deck(other, w).map(c => c.kind), ["brief"]);
  const unlinked = [row(MAIN, { needs: flag("finished"), brief: linking([]) })];
  assert.equal(homeCounts(home(unlinked, w)).needs, 1);
});

// ---------- Catch up ----------

const cards = (...keys: string[]) => keys.map(key => ({ key }));
const A = "ws:a|Q1@00000000000000aa", B = "ws:b|Q2@00000000000000bb", C = "ws:c|Q3@00000000000000cc";
const never = () => false;
const submissions = (map: Record<string, Submission>) => (k: string) => map[k] ?? null;
/** The card answered: it leaves Needs you at once, its submission in flight. */
const send = (s: Session, key: string, live: string[]) => sync(settle(s, "sending", key), cards(...live), never, submissions({ [key]: "sending" }));

test("an answer in flight isn't done: accepted it is, rejected the card comes back next, though the deck moved on", () => {
  let s = startSession(cards(A, B, C));
  s = send(s, A, [B, C]);
  assert.deepEqual([s.order[s.pos], s.outcomes[A], statsOf(s).sending, statsOf(s).done], [B, "sending", 1, 0]);
  s = send(s, B, [C]);
  assert.equal(s.order[s.pos], C);
  // A is accepted; B is refused while C is on screen.
  s = sync(s, cards(B, C), never, submissions({ [A]: "accepted", [B]: "rejected" }));
  assert.deepEqual([s.outcomes[A], s.outcomes[B]], ["done", undefined]);
  assert.equal(s.order[s.pos], C, "the card on screen stays");
  assert.equal(s.order[s.pos + 1], B, "the refused one is next");
  // Its Retry (the card's or the toast's) goes out and is accepted.
  s = settle(s, "done", C);
  assert.equal(s.order[s.pos], B);
  s = sync(s, cards(), never, submissions({ [B]: "sending" }));
  assert.equal(s.outcomes[B], "sending");
  s = sync(s, cards(), never, submissions({ [B]: "accepted" }));
  assert.equal(s.outcomes[B], "done");
});

test("a refusal after the deck finished brings the card back on screen; one answered elsewhere and refused does too", () => {
  let s = startSession(cards(A));
  s = send(s, A, []);
  assert.equal(s.pos, 1);
  s = sync(s, cards(A), never, submissions({ [A]: "rejected" }));
  assert.deepEqual([s.order[s.pos], s.outcomes[A]], [A, undefined]);
  // Answered from another surface while on another card: gone, then back.
  let e = startSession(cards(A, B));
  e = settle(e, "skipped", A);
  e = sync(e, cards(B), never);
  assert.equal(e.outcomes[A], "gone");
  e = sync(e, cards(A, B), never);
  assert.deepEqual([e.outcomes[A], e.order[e.pos], e.order[e.pos + 1]], [undefined, B, A]);
});

test("an ask made again is a new card; moving past a card whose answer is on its way doesn't skip it", () => {
  const first = deck([], outsideLedger(at(3))), again = deck([], outsideLedger(at(90)));
  assert.notEqual(first[0]!.key, again[0]!.key);
  let s = sync(settle(startSession(first), "done"), again, never);
  assert.equal(s.outcomes[again[0]!.key], undefined);
  assert.equal(s.order[s.pos], again[0]!.key);
  s = settle({ ...startSession(cards(A, B)), outcomes: { [A]: "sending" } }, "skipped", A);
  assert.equal(s.outcomes[A], "sending");
  assert.equal(park(s, "ctx", B).outcomes[A], "sending");
});

test("an agent's follow.control can't move the developer's Later", () => {
  const w = ledger();
  assert.throws(() => controlWorkspace(state(w), { workspaceId: W, asks: { change: "later", owner: `ws:${W}`, keys: tokens(w, ["Q1"]), until: at(600), at: at(180) } }, NOW, null, agentActor("orchestrator")), /Only the developer/);
  assert.equal(w.askLater, undefined);
  assert.ok(controlWorkspace(state(w), { workspaceId: W, asks: { change: "later", owner: `ws:${W}`, keys: tokens(w, ["Q1"]), until: at(600), at: at(180) } }, NOW, null, DEVELOPER).askLater);
});
