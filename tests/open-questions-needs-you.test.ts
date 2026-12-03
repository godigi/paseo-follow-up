// every-open-question-keeps-its-workspace-in-needs-you (AGENTS.md invariant 209). Open questions dropped out of Needs
// you, its count, Catch up and the Overseer digest while any root agent in the workspace was running (Home covered the
// workspace with that agent's row and never drew its questions), and an answer to an earlier question cleared the
// main agent's flag while its open brief still named four unanswered ones. Fictional data only.
import { tempDir, testStore } from "./support/store-temp-dir";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { activeNeeds, needsInLater, needsYou } from "../shared/attention";
import { rowLaterAsks } from "../shared/ask-later";
import { buildHome, flagAgentOf, homeCounts, nextAgent, nextNeeds, shownAsks, type HomeModel, type Workstream } from "../shared/home";
import { deckCards, groupIn, park, startSession, sync, type DeckCard } from "../shared/catch-up";
import { digestLine, workstreams } from "../shared/overseer";
import { pillState } from "../shared/headline";
import { rowMenu, flatItems } from "../shared/row-menu";
import { withPendingAnswers, withSettledBrief } from "../shared/optimistic-answers";
import { questionSchema, OTHER, type Question } from "../shared/questions";
import { developerAnswer } from "../server/questions";
import { dismissItem } from "../server/dismiss";
import { AgentActions, controlWorkspace, rowLaterWriter, type AgentActionDeps } from "../server/agent-actions";
import { Inbox, type AgentInfo, type Directory } from "../server/inbox";
import { Store } from "../server/store";
import { agentActor, DEVELOPER } from "../shared/actor";
import { newEntry, type InboxRow } from "../shared/inbox";
import type { State, Workspace } from "../shared/model";
import type { OutsideRun } from "../shared/outside-run";
import { dropLater, holdLater, pendingLater, settleLater, withPendingLater } from "../client/pending-later";
import { clock, pr, snapshot, workspace } from "./fixtures";

const at = (min: number) => new Date(clock + min * 60_000).toISOString();
const NOW = clock + 180 * 60_000;
const W = "acme-ops", MAIN = "main-agent", HELPER = "helper-agent", OTHER_ROOT = "other-agent";

const question = (id: string, patch: Record<string, unknown> = {}): Question => questionSchema.parse({
  id, title: `Decide ${id} for the rollout`, question: `Which way for ${id}?`, askedBy: MAIN, askedAt: at(Number(id.slice(1))),
  mode: "work-around", recommended: "A", options: [{ letter: "A", label: "Now" }, { letter: "B", label: "Later in the week" }], ...patch,
});
const answered = (id: string, state: string, when = 63, patch: Record<string, unknown> = {}) => question(id, {
  answer: { choice: "A", at: at(when), by: "developer", delivery: { state, to: MAIN, messageId: state === "copied" || state === "in-chat" ? null : `m-${id}`, at: at(when), reason: state === "failed" ? "The agent is gone." : null }, ...patch },
});
const FOUR = ["Q3", "Q4", "Q6", "Q7"];
/** The live case, frozen: four open questions, and an earlier one (Q5) answered and delivered after the flag first rose. */
const ops = (patch: Partial<Workspace> = {}): Workspace => workspace({ id: W, title: "acme ops", mainAgentId: MAIN, contributorAgentIds: [HELPER, OTHER_ROOT], prs: [],
  questions: [...FOUR.map(id => question(id)), answered("Q5", "sent")], updatedAt: at(120), ...patch });
const flag = (since: number, reason = "finished") => ({ reasons: [{ reason: reason as never, at: at(since), detail: "Asks for decisions", dedupeKey: reason }], since: at(since) });
const row = (agentId: string, patch: Partial<InboxRow> = {}): InboxRow => ({ agentId, workspaceId: W, title: agentId === MAIN ? "Main" : "Helper", workspaceTitle: "acme ops", multiRoot: true, status: "idle", delegatedFrom: null, resumesAt: null,
  lastActivityAt: at(100), needs: null, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null, ...patch });
const brief = (ids: string[], patch: Record<string, unknown> = {}) => ({ kind: "decision" as const, source: "agent" as const, state: "open" as const, ask: "Four decisions on the rollout", questionIds: ids, at: at(120), ...patch });
const mainFlagged = (patch: Partial<InboxRow> = {}) => row(MAIN, { needs: flag(0), brief: brief([...FOUR].reverse()), ...patch });
const running = (agentId = HELPER) => row(agentId, { status: "running", turnStartedAt: at(150) });

const home = (rows: InboxRow[], w: Workspace, now = NOW) => buildHome({ rows, tracked: [w], paseo: [], now });
const group = (m: HomeModel, id: string) => m.groups.find(g => g.id === id)?.items ?? [];
const needsRows = (m: HomeModel) => group(m, "needs");
const askKeys = (s: Workstream) => (s.owns ?? []).filter(k => k.startsWith("question:") || k.startsWith("answer:")).sort();
const owners = (m: HomeModel) => needsRows(m).filter(s => askKeys(s).length).map(s => s.key);
const deck = (rows: InboxRow[], w: Workspace, now = NOW): DeckCard[] => deckCards({ model: home(rows, w, now), rows, items: () => needsYou(w, now) });
const digest = (rows: InboxRow[], w: Workspace) => workstreams({ rows, tracked: [w], paseo: [], now: NOW }).find(r => r.workspaceId === W)!;
const questionCards = (cards: DeckCard[]) => cards.filter(c => c.kind === "question").map(c => c.key);
const keys = (ids: string[]) => ids.map(id => `ws:${W}|${id}`);
const menuAnswers = (s: Workstream, w: Workspace, rows: InboxRow[]) => flatItems(rowMenu({ s, w, flagged: !!rows.find(r => r.agentId === flagAgentOf(s))?.needs,
  needs: needsYou(w, NOW).filter(i => !s.owns || s.owns.includes(i.key)) })).filter(i => i.action === "answer").map(i => i.arg);

test("the frozen four-question case: main flagged and idle, an earlier answer delivered since, a contributor running", () => {
  const w = ops();
  for (const rows of [[mainFlagged(), running()], [running(), mainFlagged()]]) {
    const m = home(rows, w);
    assert.deepEqual(owners(m), [`agent:${MAIN}`], "the main agent's own row owns the questions");
    const main = m.byKey.get(`agent:${MAIN}`)!;
    assert.deepEqual(askKeys(main), FOUR.map(id => `question:${id}`));
    assert.equal(main.group, "needs");
    assert.deepEqual(group(m, "running").map(s => s.key), [`agent:${HELPER}`], "the contributor's Running row stays as it is");
    assert.deepEqual(askKeys(group(m, "running")[0]!), []);
    assert.equal(homeCounts(m).needs, 1, "the badge counts the workspace's one row");
    assert.deepEqual(questionCards(deck(rows, w)), keys(FOUR));
    assert.deepEqual(deck(rows, w).map(c => c.kind), ["question", "question", "question", "question"], "the brief that names them isn't a fifth card");
    assert.equal(nextNeeds(m, null)?.key, `agent:${MAIN}`);
    assert.equal(nextAgent(rows, needsRows(m), HELPER, NOW), MAIN);
    const line = digest(rows, w);
    assert.equal(line.group, "needs");
    assert.match(digestLine(line), /asks: Decision: Four decisions on the rollout .*ws=acme-ops agent=main-agent/);
    assert.deepEqual(menuAnswers(main, w, rows), ["Q3", "Q4"], "the row menu answers the owned questions");
    assert.deepEqual(menuAnswers(m.byKey.get(`agent:${HELPER}`)!, w, rows), [], "another row's menu doesn't repeat them");
    assert.equal(pillState({ row: rows.find(r => r.agentId === MAIN)!, items: activeNeeds(w, NOW), recent: null, now: NOW })?.mode, "flag");
  }
});

test("an answer to another question never clears a flag whose open brief names unanswered ones", () => {
  for (const state of ["sending", "queued", "retrying", "sent"]) {
    const w = ops({ questions: [...FOUR.map(id => question(id)), answered("Q5", state)] });
    const flagged = mainFlagged({ snooze: { until: at(600), at: at(1) } });
    assert.equal(withSettledBrief(flagged, w), flagged, `${state}: flag and snooze both kept`);
  }
  // A linked question this copy doesn't have is not settled either.
  assert.deepEqual(withSettledBrief(mainFlagged(), ops({ questions: [answered("Q5", "sent")] })).needs, flag(0));
  // Unlinked and fully settled briefs behave as before.
  assert.equal(withSettledBrief(mainFlagged({ brief: brief([]) }), ops()).needs, null, "an unlinked brief: the answer on its way clears the flag");
  assert.equal(withSettledBrief(mainFlagged({ brief: brief(["Q5"]) }), ops()).brief?.state, "answered");
});

test("main idle with only another root agent running, and main running: the workspace is in Needs you", () => {
  const w = ops();
  for (const rows of [[running(OTHER_ROOT)], [running(MAIN)], [running(MAIN), running()], [running(), running(MAIN)]]) {
    const m = home(rows, w);
    assert.deepEqual(owners(m), [`ws:${W}`], "one added row owns the questions");
    const added = m.byKey.get(`ws:${W}`)!;
    assert.equal(added.purpose, "asks");
    assert.equal(flagAgentOf(added), null, "no agent permission, brief or sign-off");
    assert.deepEqual(added.owns, FOUR.map(id => `question:${id}`));
    assert.equal(added.word, "Question");
    assert.equal(homeCounts(m).needs, 1);
    assert.equal(group(m, "running").length, rows.length, "Running rows stay as they are");
    assert.deepEqual(deck(rows, w).map(c => c.key), keys(FOUR));
    assert.equal(nextNeeds(m, null)?.key, `ws:${W}`);
    assert.equal(nextAgent(rows, needsRows(m), HELPER, NOW), MAIN, "next opens the main agent, where the questions are");
    assert.equal(nextAgent(rows, needsRows(m), MAIN, NOW), null, "never the agent just handled");
    assert.equal(digest(rows, w).group, "needs");
    assert.match(digest(rows, w).ask!, /^Question: /);
    assert.deepEqual(menuAnswers(added, w, rows), ["Q3", "Q4"]);
    assert.ok(!flatItems(rowMenu({ s: added, w, flagged: false, needs: needsYou(w, NOW), workspaceLater: { snoozedUntil: null } })).some(i => i.action === "sign_off"));
  }
});

test("nobody running and no flag: the workspace's own row, as before", () => {
  const m = home([], ops());
  assert.deepEqual(owners(m), [`ws:${W}`]);
  assert.equal(m.byKey.get(`ws:${W}`)!.purpose, "workspace");
});

test("two flagged roots and one running: the main row owns the questions; the other flag keeps its own brief", () => {
  const w = ops();
  const other = row(OTHER_ROOT, { needs: flag(5), brief: brief([], { kind: "action", ask: "Rotate the sandbox key" }) });
  for (const rows of [[mainFlagged(), other, running()], [running(), other, mainFlagged()]]) {
    const m = home(rows, w);
    assert.deepEqual(owners(m), [`agent:${MAIN}`]);
    assert.equal(homeCounts(m).needs, 2, "the count stays a count of rows");
    assert.deepEqual(deck(rows, w).map(c => c.key).sort(), [...keys(FOUR), `agent:${OTHER_ROOT}|brief`].sort());
  }
});

test("a genuine contributor flag with the main idle: its row, plus one row for the questions", () => {
  const w = ops();
  const contributor = row(HELPER, { needs: flag(5), brief: brief([], { kind: "action", ask: "Rotate the sandbox key" }) });
  const m = home([contributor], w);
  assert.deepEqual(needsRows(m).map(s => s.key).sort(), [`agent:${HELPER}`, `ws:${W}`]);
  assert.deepEqual(owners(m), [`ws:${W}`]);
  assert.deepEqual(deck([contributor], w).map(c => c.key).sort(), [...keys(FOUR), `agent:${HELPER}|brief`].sort());
  assert.match(digestLine(digest([contributor], w)), /asks: Question: /, "the digest line is the row that owns the questions");
  // A contributor brief that links a question the added row deals is not a second card, nor a "Finished" one.
  const linking = row(HELPER, { needs: flag(5), brief: brief(["Q3"]) });
  assert.deepEqual(deck([linking], w).map(c => c.key), keys(FOUR));
});

test("a permission plus a question, on the main agent or a contributor", () => {
  const w = ops({ questions: [question("Q3")] });
  const main = row(MAIN, { needs: flag(5, "permission") });
  assert.deepEqual(deck([main], w).map(c => c.key), [`agent:${MAIN}|permission`, ...keys(["Q3"])]);
  assert.equal(homeCounts(home([main], w)).needs, 1);
  const helper = row(HELPER, { needs: flag(5, "permission") });
  const cards = deck([helper], w);
  assert.deepEqual(cards.map(c => c.key).sort(), [`agent:${HELPER}|permission`, ...keys(["Q3"])]);
  assert.equal(cards.find(c => c.kind === "question")!.s.key, `ws:${W}`, "the question never rides the contributor's row");
});

test("a question card keeps its key when its owning row changes, and stays waiting for context", () => {
  const w = ops({ questions: [question("Q3")] });
  const before = deck([running()], w);
  const after = deck([mainFlagged({ brief: brief(["Q3"]) }), running()], w);
  assert.deepEqual(before.map(c => c.key), after.map(c => c.key));
  let s = startSession(before);
  s = park(s, "ctx-1");
  s = sync(s, after, () => false);
  assert.equal(groupIn(s, `ws:${W}|Q3`), `agent:${MAIN}`);
  assert.equal(s.parked[`agent:${MAIN}`], "ctx-1");
  assert.deepEqual(s.outcomes, {}, "not gone, not new");
});

test("a running workspace with only agent-side work reads Working; answering returns it there", () => {
  const ready = pr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "MERGEABLE_PENDING_CI", checksPending: false }) });
  const agentWork = ops({ questions: [], prs: [ready] });
  assert.equal(homeCounts(home([running()], agentWork)).needs, 0);
  const partial = ops({ questions: [question("Q3"), answered("Q4", "sent")] });
  assert.deepEqual(home([running()], partial).byKey.get(`ws:${W}`)!.owns, ["question:Q3"], "a partial answer leaves the rest");
  const all = ops({ questions: FOUR.map(id => answered(id, "sent")) });
  const m = home([running()], all);
  assert.equal(homeCounts(m).needs, 0, "all answered: the row goes");
  assert.equal(m.byKey.has(`ws:${W}`), false);
  assert.equal(group(m, "running").length, 1);
});

test("an unrelated queued answer; copied, in-chat, and both ways a send fails", () => {
  const queued = ops({ questions: [question("Q3"), answered("Q5", "queued")] });
  assert.deepEqual(owners(home([mainFlagged({ brief: brief(["Q3"]) }), running()], queued)), [`agent:${MAIN}`]);
  for (const state of ["copied", "in-chat"]) {
    const w = ops({ questions: [answered("Q3", state)] });
    const rows = [running()];
    assert.deepEqual(home(rows, w).byKey.get(`ws:${W}`)!.owns, ["answer:Q3"], state);
    assert.deepEqual(deck(rows, w).map(c => [c.key, c.kind]), [[`ws:${W}|answer:Q3`, "item"]]);
  }
  // Rejected before it was recorded: the optimistic overlay lets go and the question is open again.
  const open = ops({ questions: [question("Q3")] });
  const key = (w: string, q: string) => `${w}/${q}`;
  const sending = withPendingAnswers(open, { [key(W, "Q3")]: { choice: OTHER, words: "Tonight", at: NOW } }, key);
  assert.equal(homeCounts(home([running()], sending)).needs, 0);
  const rejected = withPendingAnswers(open, { [key(W, "Q3")]: { choice: OTHER, words: "Tonight", at: NOW, error: "offline" } }, key);
  assert.deepEqual(home([running()], rejected).byKey.get(`ws:${W}`)!.owns, ["question:Q3"]);
  // Recorded, then its delivery failed: an answer to retry, not a reopened question.
  const failed = ops({ questions: [answered("Q3", "failed")] });
  const m = home([mainFlagged({ brief: brief(["Q3"]) }), running()], failed);
  assert.deepEqual(m.byKey.get(`ws:${W}`)!.owns, ["answer:Q3"]);
  assert.equal(m.byKey.get(`ws:${W}`)!.word, "Blocked");
  assert.deepEqual(deck([running()], failed).map(c => c.key), [`ws:${W}|answer:Q3`]);
});

test("an outside run's asks are the developer's asks too", () => {
  const run: OutsideRun = { plugin: "Progress", title: "Checkout coupons", now: "Ticket 03", done: 2, total: 6, stuck: [], outputs: [], finished: null, agentId: MAIN, startedAt: at(1), updatedAt: at(2),
    asks: [{ id: "Q1", title: "Coupon stacking", question: "Can two coupons stack?", options: [{ letter: "A", label: "No" }], recommend: "A", big: null, background: null, mode: "work-around", askedBy: MAIN, askedAt: at(3), answeredThere: null }] };
  const w = ops({ questions: [], outsideRun: run });
  const id = needsYou(w, NOW).find(i => i.kind === "question")!;
  const added = home([running(MAIN)], w).byKey.get(`ws:${W}`)!;
  assert.deepEqual(added.owns, [id.key]);
  assert.equal(deck([running(MAIN)], w)[0]!.key, `ws:${W}|${"questionId" in id ? id.questionId : ""}`);
});

test("a pending Done check keeps Messages and Send now; a dismissed repair stays dismissed; nothing else leaks", () => {
  const done = { id: "b-done", state: "pending", attempts: 0, createdAt: at(10), sentAt: null, settledAt: null, activityAt: null, result: null,
    tasks: [{ key: "completion:done", kind: "completion", target: W, title: "Declare Done", fingerprint: "f" }] };
  const withDone = ops({ questions: [question("Q3")], batches: [done as never], runtimeBusy: true });
  const before = needsYou(withDone, NOW);
  assert.ok(before.some(i => i.kind === "send" && i.finish), "the Done check's Send stays in the workspace's needs");
  const m = home([running(MAIN)], withDone);
  const mainRow = m.byKey.get(`agent:${MAIN}`)!;
  assert.ok(mainRow.owns!.includes("send:b-done"), "the main agent's row keeps its message");
  assert.deepEqual(m.byKey.get(`ws:${W}`)!.owns, ["question:Q3"]);
  assert.deepEqual(flatItems(rowMenu({ s: mainRow, w: withDone, flagged: false, needs: before.filter(i => mainRow.owns!.includes(i.key)) })).filter(i => i.action === "answer"), []);

  const repair = { ...done, id: "b-fix", tasks: [{ key: "checks:example/app#1", kind: "checks", target: "example/app#1", title: "Fix checks", fingerprint: "f1" }] };
  const dismissed = ops({ questions: [question("Q3")], prs: [pr()], batches: [repair as never] });
  dismissItem(dismissed, "send:b-fix", DEVELOPER, NOW);
  for (const rows of [[running(MAIN)], [mainFlagged({ brief: brief(["Q3"]) })], []]) {
    assert.ok(home(rows, dismissed).groups.every(g => g.items.every(s => !s.owns?.includes("send:b-fix"))), "dismissed stays dismissed");
  }

  // Add reviewers and Merge never ride the added row, a brief over the question or not.
  const mergeable = ops({ questions: [question("Q3")], prs: [pr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "MERGEABLE_PENDING_CI" }) })] });
  const helper = row(HELPER, { status: "running", turnStartedAt: at(150) });
  assert.deepEqual(deck([helper, running(MAIN)], mergeable).map(c => c.key), keys(["Q3"]));
  assert.deepEqual(home([running(MAIN)], mergeable).byKey.get(`ws:${W}`)!.badges, []);

  // A saved busy state can't keep a question hidden.
  const busy = ops({ questions: [question("Q3")], runtimeBusy: true, mainBusy: "turn", backgroundBusy: true });
  for (const rows of [[], [row(MAIN)], [running(MAIN)]]) assert.equal(homeCounts(home(rows, busy)).needs, 1);
});

// ---------- Later: only the developer's own puts a question off ----------

const state = (w: Workspace): State => ({ version: 1, workspaces: [w] } as State);
const one = () => ops({ questions: [question("Q3")] });
const withQ2 = (w: Workspace): Workspace => ({ ...w, questions: [...w.questions, question("Q4")] });

test("a legacy snooze and an agent's snooze hide no question; an agent-row snooze governs only its row", () => {
  const legacy = { ...one(), snooze: { until: at(600), at: at(1), keys: needsYou(one(), NOW).map(i => `${i.key}|${"detail" in i ? i.detail : i.title}`) } };
  assert.equal(homeCounts(home([], legacy)).needs, 1, "no actor evidence: it doesn't hide questions");
  assert.throws(() => controlWorkspace(state(one()), { workspaceId: W, snooze: { until: at(600) } }, NOW, null, agentActor("orchestrator")), /only their own Later/);
  const mixed = ops({ questions: [question("Q3")], hold: "Paused after 3 failed sends" });
  const agent = controlWorkspace(state(mixed), { workspaceId: W, snooze: { until: at(600) } }, NOW, null, agentActor("orchestrator"));
  assert.equal(agent.snooze?.by, "agent:orchestrator");
  assert.equal(agent.askLater, undefined);
  assert.deepEqual(activeNeeds(agent, NOW).map(i => i.key), ["question:Q3"], "the hold is put off, the question isn't");
  const m = home([], agent);
  assert.deepEqual(m.byKey.get(`ws:${W}`)!.owns, ["question:Q3"]);
  assert.deepEqual(m.byKey.get(`ws:${W}:later`)!.owns, ["hold"]);
  const snoozedHelper = row(HELPER, { needs: flag(5), snooze: { until: at(600), at: at(6) } });
  const later = home([snoozedHelper], one());
  assert.equal(later.byKey.get(`agent:${HELPER}`)!.group, "later", "a snoozed contributor stays in Later");
  assert.deepEqual(owners(later), [`ws:${W}`], "the question stays in Needs you");
  const snoozedMain = row(MAIN, { needs: flag(5), snooze: { until: at(600), at: at(6) } });
  assert.deepEqual(owners(home([snoozedMain], one())), [`ws:${W}`], "a main row an agent snoozed hides no question");
});

test("the developer's Later from a workspace row, either form: a covered question stays in Later, a new one shows", () => {
  for (const rows of [[running()], []]) {
    const w = one();
    const shown = home(rows, w).byKey.get(`ws:${W}`)!;
    const later = controlWorkspace(state(w), { workspaceId: W, snooze: { until: at(600) }, snoozeKeys: shown.owns }, NOW);
    assert.deepEqual(later.askLater!.map(r => [r.key.split("|")[0], r.by, r.until]), [["question:Q3", "developer", at(600)]], "the actor and the covered need");
    const m = home(rows, later);
    assert.equal(homeCounts(m).needs, 0);
    assert.deepEqual(activeNeeds(later, NOW), []);
    const covered = group(m, "later")[0]!;
    assert.deepEqual(covered.owns, ["question:Q3"]);
    assert.equal(covered.wakeAt, at(600));
    const next = home(rows, withQ2(later));
    assert.deepEqual(next.byKey.get(`ws:${W}`)!.owns, ["question:Q4"], "only the new one is in Needs you");
    assert.deepEqual(group(next, "later").map(s => s.owns), [["question:Q3"]]);
    assert.deepEqual(deck(rows, withQ2(later)).map(c => c.key), keys(["Q4"]));
    // Bring back now on the Later row.
    const back = controlWorkspace(state(structuredClone(withQ2(later))), { workspaceId: W, snooze: null, snoozeKeys: group(next, "later")[0]!.owns }, NOW);
    assert.deepEqual(home(rows, back).byKey.get(`ws:${W}`)!.owns, ["question:Q3", "question:Q4"]);
    // Its time passes.
    assert.equal(homeCounts(home(rows, later, clock + 700 * 60_000)).needs, 1);
    // An agent can't bring back, or re-time, what the developer put off.
    const agent = controlWorkspace(state(structuredClone(later)), { workspaceId: W, snooze: null }, NOW, null, agentActor("orchestrator"));
    assert.deepEqual(agent.askLater, later.askLater);
  }
});

test("next event: the developer's Later ends when a new need turns up", () => {
  const later = controlWorkspace(state(one()), { workspaceId: W, snooze: { until: "next-event" } }, NOW);
  assert.equal(homeCounts(home([], later)).needs, 0);
  assert.equal(needsInLater(later, needsYou(later, NOW), NOW).size, 1);
  assert.deepEqual(home([], withQ2(later)).byKey.get(`ws:${W}`)!.owns, ["question:Q3", "question:Q4"]);
});

async function worker(t: TestContext, dir?: string) {
  const root = dir ?? await tempDir(t, "asks-later-");
  const store = testStore(Store, root);
  if (!dir) await store.mutate(s => { s.workspaces = [one()]; });
  const agents: AgentInfo[] = [MAIN, HELPER].map(id => ({ id, workspaceId: W, parentAgentId: null, title: id, status: "idle", archivedAt: null, updatedAt: at(1), lastUserMessageAt: null, requiresAttention: false, attentionReason: null }));
  const directory: Directory = { async agents() { return agents; }, async workspaces() { return [{ id: W, name: "acme ops" }]; }, async agent(id) { return agents.find(a => a.id === id) ?? null; }, async tail() { return []; }, async clearAttention() {} };
  const inbox = testStore(Inbox, root, { enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }), directory, sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false }, guard: async () => null, graceMs: 5, now: () => NOW, rowLater: rowLaterWriter(store, () => NOW) });
  if (!dir) await inbox.store.mutate(s => { s.importedAt = at(0); s.lastSeen = at(1); s.primedAt = at(0); s.notifiedAt = at(0); s.entries[MAIN] = { ...newEntry(MAIN), needs: flag(5) }; });
  const read = async () => { const rows = (await inbox.list()).rows; const w = (await store.snapshot()).workspaces[0]!; return { rows, w, model: home(rows, w) }; };
  /** What the developer's click on the main agent's row sends along: the questions and answers it shows. */
  const shows = async () => shownAsks((await read()).model.byKey.get(`agent:${MAIN}`)!);
  const move = async (action: "snooze" | "unsnooze", until?: string, actor = DEVELOPER) => inbox.act({ action, agentIds: [MAIN], ...(until ? { until } : {}), askKeys: await shows() }, actor);
  const agentTools = new AgentActions({ store, inbox, prActions: {} as never, engine: {} as never, reviewersFor: () => [], now: () => NOW } as unknown as AgentActionDeps);
  return { root, store, inbox, read, shows, move, agentTools, restart: async () => { await inbox.store.flush(); await store.flush(); return worker(t, root); } };
}

test("the developer's Later on the main agent's row covers the questions it shows, through sign-off, restart and new ones", async t => {
  const f = await worker(t);
  assert.deepEqual(owners((await f.read()).model), [`agent:${MAIN}`]);
  await f.move("snooze", at(600));
  let { w, model } = await f.read();
  assert.deepEqual(w.askLater!.map(r => [r.key.split("|")[0], r.by, r.until, r.row]), [["question:Q3", "developer", at(600), MAIN]]);
  assert.equal(homeCounts(model).needs, 0);
  assert.deepEqual(model.byKey.get(`agent:${MAIN}`)!.owns, ["question:Q3"], "the main row in Later shows it");
  assert.equal(group(model, "later").length, 1, "once");
  // A new question while the row is snoozed shows in a row of its own.
  await f.store.mutate(s => { s.workspaces[0]!.questions.push(question("Q4")); });
  ({ model } = await f.read());
  assert.deepEqual(model.byKey.get(`ws:${W}`)!.owns, ["question:Q4"]);
  // Re-timing the Later row moves only what it covers.
  await f.move("snooze", at(900));
  ({ w, model } = await f.read());
  assert.deepEqual(w.askLater!.map(r => [r.key.split("|")[0], r.until]), [["question:Q3", at(900)]]);
  await f.inbox.act({ action: "undo", agentIds: [MAIN] }, DEVELOPER);
  assert.deepEqual((await f.read()).w.askLater!.map(r => r.until), [at(600)], "Undo puts the earlier time back");
  // Refresh changes nothing here; a restart keeps it.
  const g = await f.restart();
  ({ w, model } = await g.read());
  assert.equal(w.askLater!.length, 1);
  assert.deepEqual(model.byKey.get(`ws:${W}`)!.owns, ["question:Q4"]);
  // Sign-off ends the row's flag; the covered question stays in Later, the new one in Needs you.
  await g.inbox.act({ action: "sign_off", agentIds: [MAIN] }, DEVELOPER);
  ({ model } = await g.read());
  assert.deepEqual(model.byKey.get(`ws:${W}`)!.owns, ["question:Q4"]);
  assert.deepEqual(model.byKey.get(`ws:${W}:later`)!.owns, ["question:Q3"]);
});

test("Bring back now, a flag that ends a next-event Later, and an agent's snooze", async t => {
  const f = await worker(t);
  await f.move("snooze", at(600));
  await f.move("unsnooze", undefined, agentActor("orchestrator"));
  assert.equal((await f.read()).w.askLater!.length, 1, "an agent can't bring back what the developer put off");
  await f.move("snooze", at(600));
  await f.move("unsnooze");
  assert.deepEqual((await f.read()).w.askLater, []);
  await f.move("snooze", "next-event");
  assert.equal(homeCounts((await f.read()).model).needs, 0);
  await f.inbox.apply([{ agentId: MAIN, event: { type: "turn_end", outcome: "completed", detail: "Finished" } }]);
  const woke = await f.read();
  assert.deepEqual(woke.w.askLater, []);
  assert.deepEqual(owners(woke.model), [`agent:${MAIN}`]);
  // An agent's snooze tool, through the real inbox: the row goes to Later, the question doesn't.
  const plan = await f.agentTools.run("orchestrator", "snooze", { agentIds: [MAIN], until: "1h" }) as { planId: string };
  await f.agentTools.run("orchestrator", "snooze", { confirm: true, planId: plan.planId });
  const after = await f.read();
  assert.deepEqual(after.w.askLater, []);
  assert.equal(after.model.byKey.get(`agent:${MAIN}`)!.group, "later");
  assert.deepEqual(owners(after.model), [`ws:${W}`]);
});

test("a flag that breaks a timed Later leaves the covered question in Later", async t => {
  const f = await worker(t);
  await f.move("snooze", at(600));
  await f.inbox.permissionRequested({ id: MAIN, workspaceId: W, parentAgentId: null }, { id: "p1", title: "Run the migration?" });
  const { model } = await f.read();
  assert.equal(model.byKey.get(`agent:${MAIN}`)!.group, "needs");
  assert.deepEqual(model.byKey.get(`ws:${W}:later`)!.owns, ["question:Q3"]);
});

test("the client's row Later takes the row's questions with it on the click, and a refusal lets go", () => {
  const w = one();
  holdLater(w, { agentId: MAIN, change: "later", until: at(600), at: at(180), keys: ["question:Q3"] }, NOW);
  const held = withPendingLater(w, pendingLater(), NOW);
  assert.equal(homeCounts(home([row(MAIN, { needs: flag(5), snooze: { until: at(600), at: at(180) } })], held)).needs, 0, "no row of its own flashes up");
  settleLater({ ...w, ...rowLaterAsks(w, { agentId: MAIN, change: "later", until: at(900), at: at(181), keys: ["question:Q3"] }, NOW)! } as Workspace);
  assert.equal(Object.keys(pendingLater()).length, 1, "unconfirmed: kept");
  dropLater(W, MAIN);
  assert.equal(withPendingLater(w, pendingLater(), NOW), w);
});

test("inbox_list(flagged_only) adds each workspace's questions beside the agent rows", async t => {
  const f = await worker(t);
  const listed = async () => (await f.agentTools.run("orchestrator", "inbox_list", { flagged_only: true }) as { rows: Record<string, unknown>[] }).rows;
  const rows = await listed();
  assert.deepEqual(rows.map(r => [r.agentId, r.flagged, r.entry ?? null]), [[MAIN, true, null], [null, false, "workspace_questions"]]);
  assert.deepEqual(rows[1]!.questions, ["Q3"]);
  assert.equal(rows[1]!.workspaceId, W);
  await f.inbox.act({ action: "sign_off", agentIds: [MAIN] }, DEVELOPER);
  assert.deepEqual((await listed()).map(r => r.entry), ["workspace_questions"], "without a flag the questions are still listed");
  await f.store.mutate(s => { controlWorkspace(s, { workspaceId: W, snooze: { until: at(600) } }, NOW); });
  assert.deepEqual(await listed(), [], "in the developer's Later");
});
