// every-open-question-keeps-its-workspace-in-needs-you (AGENTS.md invariant 209) and the rules beside it, as the shared
// model and the worker's code decide them: one owner row for every ask, the open-brief guard, no snooze hiding an ask,
// what each Later moves, snoozes saved before this rule, and Remove naming the occurrence it saw. Fictional data only.
import { tempDir, testStore } from "./support/store-temp-dir";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { activeNeeds, allNeeds, dismissPrint, headline, laterNeeds, needKey, needsYou, seenOf, workspaceSnoozed } from "../shared/attention";
import { addedRow, flagAgentOf, homeCounts, nextAgent, nextNeeds, paneNeeds, rowFor } from "../shared/home";
import { cardHasLater, groupIn, park, startSession, sync } from "../shared/catch-up";
import { digestLine, workstreams } from "../shared/overseer";
import { pillState } from "../shared/headline";
import { rowMenu, flatItems } from "../shared/row-menu";
import { anyUnsettled, withPendingAnswers, withSettledBrief } from "../shared/optimistic-answers";
import { withPendingRemovals, settledRemovals } from "../shared/optimistic-removals";
import { outsideQuestions, withoutOwnerItems } from "../shared/outside-run";
import { isAnswerDelivery } from "../shared/message-sender";
import { isMoot, isStaleRemoval } from "../shared/errors";
import { answerMessage, OTHER } from "../shared/questions";
import { liveFlag, newEntry, reduce, type InboxRow } from "../shared/inbox";
import { rowViolations } from "../shared/status-invariants";
import { briefSchema } from "../shared/brief";
import { DEVELOPER } from "../shared/actor";
import type { Workspace } from "../shared/model";
import { dismissItem, dismissedNeeds, undoDismissItem } from "../server/dismiss";
import { AgentActions, controlWorkspace, type AgentActionDeps } from "../server/agent-actions";
import { Inbox, type AgentInfo, type Directory } from "../server/inbox";
import { undeliveredEntry } from "../server/message-queue";
import type { QueueItem } from "../shared/queue";
import { Store } from "../server/store";
import { pr, snapshot, workspace } from "./fixtures";
import { answered, askKeys, at, brief, cardKeys, deck, digest, flag, FOUR, group, HELPER, HOLD, home, keys, MAIN, mainFlagged, needsRows, NOW, one, ops, OTHER_ROOT, ownedOnce, owners, question, questionCards, ready, row, run, running, state, W } from "./support/open-asks";

const FOUR_KEYS = FOUR.map(id => `question:${id}`);
const menu = (s: Parameters<typeof rowMenu>[0]["s"], w: Workspace, extra: Partial<Parameters<typeof rowMenu>[0]> = {}) =>
  flatItems(rowMenu({ s, w, flagged: false, needs: needsYou(w, NOW).filter(i => !(s as { owns?: string[] }).owns || (s as { owns?: string[] }).owns!.includes(i.key)), ...extra }));

// ---------- 1. one selection, one owner row ----------

test("criterion 1: a flagged idle main with a running contributor owns every question, in either row order", () => {
  const w = ops();
  for (const rows of [[mainFlagged(), running()], [running(), mainFlagged()]]) {
    const m = home(rows, w);
    assert.deepEqual(owners(m), [`agent:${MAIN}`]);
    ownedOnce(m, FOUR_KEYS);
    assert.deepEqual(askKeys(m.byKey.get(`agent:${MAIN}`)!), FOUR_KEYS);
    assert.deepEqual(askKeys(group(m, "running")[0]!), [], "the contributor's Running row owns none");
    assert.equal(homeCounts(m).needs, 1, "the badge counts the workspace's one row");
    assert.deepEqual(questionCards(deck(rows, w)), keys(FOUR));
    assert.deepEqual(deck(rows, w).map(c => c.kind), ["question", "question", "question", "question"], "the brief that names them isn't a fifth card");
    assert.equal(nextNeeds(m, null)?.key, `agent:${MAIN}`);
    assert.equal(nextAgent(rows, needsRows(m), HELPER, NOW), MAIN);
    assert.match(digestLine(digest(rows, w)), /asks: Decision: Four decisions on the rollout .*agent=main-agent/);
    assert.equal(pillState({ row: rows.find(r => r.agentId === MAIN)!, items: activeNeeds(w, NOW), recent: null, now: NOW })?.mode, "flag");
  }
});

test("criterion 1: with the main or a contributor running, a row added for the questions owns them", () => {
  const w = ops();
  for (const rows of [[running(OTHER_ROOT)], [running(MAIN)], [running(MAIN), running()], [running(), running(MAIN)]]) {
    const m = home(rows, w);
    assert.deepEqual(owners(m), [`ws:${W}`]);
    ownedOnce(m, FOUR_KEYS);
    const added = m.byKey.get(`ws:${W}`)!;
    assert.equal(added.purpose, "asks");
    assert.equal(flagAgentOf(added), null, "no agent permission, brief or sign-off");
    assert.deepEqual(added.owns, FOUR_KEYS);
    assert.equal(added.word, "Question");
    assert.equal(homeCounts(m).needs, 1);
    assert.equal(group(m, "running").length, rows.length, "Running rows stay as they are");
    assert.deepEqual(cardKeys(deck(rows, w)), keys(FOUR));
    assert.equal(nextNeeds(m, null)?.key, `ws:${W}`);
    assert.equal(nextAgent(rows, needsRows(m), HELPER, NOW), MAIN, "next opens the main agent, where the questions are");
    assert.equal(nextAgent(rows, needsRows(m), MAIN, NOW), null, "never the agent just handled");
    assert.equal(digest(rows, w).group, "needs");
    assert.match(digest(rows, w).ask!, /^Question: /);
    const items = menu(added, w);
    assert.deepEqual(items.filter(i => i.action === "answer").map(i => i.arg), ["Q3", "Q4"]);
    assert.ok(!items.some(i => ["sign_off", "later", "later_ws", "send_repairs"].includes(i.action)), "no sign-off, Later or repairs");
  }
});

test("criterion 1: nobody running and no flag keeps the workspace's own row", () => {
  const m = home([], ops());
  assert.deepEqual(owners(m), [`ws:${W}`]);
  assert.equal(m.byKey.get(`ws:${W}`)!.purpose, "workspace");
});

test("criterion 1 and 7: two flagged roots and one running count each ask once", () => {
  const w = ops();
  const other = row(OTHER_ROOT, { needs: flag(5), brief: brief([], { kind: "action", ask: "Rotate the sandbox key" }) });
  for (const rows of [[mainFlagged(), other, running()], [running(), other, mainFlagged()]]) {
    const m = home(rows, w);
    assert.deepEqual(owners(m), [`agent:${MAIN}`]);
    ownedOnce(m, FOUR_KEYS);
    assert.equal(homeCounts(m).needs, 2, "the count stays a count of rows");
    assert.deepEqual(cardKeys(deck(rows, w)).sort(), [...keys(FOUR), `agent:${OTHER_ROOT}|brief`].sort());
  }
});

test("criterion 1: a contributor's own flag keeps its row; the questions get one more", () => {
  const w = ops();
  const contributor = row(HELPER, { needs: flag(5), brief: brief([], { kind: "action", ask: "Rotate the sandbox key" }) });
  const m = home([contributor], w);
  assert.deepEqual(needsRows(m).map(s => s.key).sort(), [`agent:${HELPER}`, `ws:${W}`]);
  assert.deepEqual(owners(m), [`ws:${W}`]);
  assert.deepEqual(cardKeys(deck([contributor], w)).sort(), [...keys(FOUR), `agent:${HELPER}|brief`].sort());
  assert.match(digestLine(digest([contributor], w)), /asks: Question: /, "the digest line is the row that owns the questions");
  assert.deepEqual(cardKeys(deck([row(HELPER, { needs: flag(5), brief: brief(["Q3"]) })], w)), keys(FOUR), "a brief over a dealt question is no second card, nor a Finished one");
});

test("criterion 1: a permission stays on its own row, and the question never rides a contributor's", () => {
  const w = one();
  const main = row(MAIN, { needs: flag(5, "permission") });
  assert.deepEqual(cardKeys(deck([main], w)), [`agent:${MAIN}|permission`, ...keys(["Q3"])]);
  assert.equal(homeCounts(home([main], w)).needs, 1);
  const cards = deck([row(HELPER, { needs: flag(5, "permission") })], w);
  assert.deepEqual(cardKeys(cards).sort(), [`agent:${HELPER}|permission`, ...keys(["Q3"])]);
  assert.equal(cards.find(c => c.kind === "question")!.s.key, `ws:${W}`);
});

test("criterion 1: the added row never carries Merge, reviewers, repairs or a sign-off", () => {
  const done = { id: "b-fix", state: "pending", attempts: 0, createdAt: at(10), sentAt: null, settledAt: null, activityAt: null, result: null,
    tasks: [{ key: "checks:example/app#1", kind: "checks", target: "example/app#1", title: "Fix checks", fingerprint: "f1" }] };
  const w = one({ prs: [ready()], batches: [done as never] });
  assert.ok(needsYou(w, NOW).some(i => i.kind === "merge"), "the workspace has a Merge");
  const rows = [running(MAIN), running()];
  const added = home(rows, w).byKey.get(`ws:${W}`)!;
  assert.deepEqual(added.owns, ["question:Q3"]);
  assert.deepEqual(added.badges, []);
  assert.deepEqual(cardKeys(deck(rows, w)), keys(["Q3"]));
  assert.deepEqual(paneNeeds(needsYou(w, NOW), added).map(i => i.key), ["question:Q3"], "its pane shows what it owns");
  assert.equal(paneNeeds(needsYou(w, NOW), home(rows, w).byKey.get(`agent:${MAIN}`)!).length, needsYou(w, NOW).length, "an agent's pane still shows the workspace");
});

test("criterion 1: every kind of ask, whatever its agents are doing", () => {
  const running_ = [running(MAIN)];
  for (const w of [
    one({ runtimeBusy: true, mainBusy: "turn", backgroundBusy: true }),
    ops({ questions: [answered("Q3", "copied")] }), ops({ questions: [answered("Q3", "in-chat")] }), ops({ questions: [answered("Q3", "failed")] }),
    ops({ questions: [], outsideRun: run() }),
  ]) {
    const asks = needsYou(w, NOW).filter(i => i.kind === "question" || i.kind === "answer").map(i => i.key);
    assert.equal(asks.length, 1);
    for (const rows of [[], [row(MAIN)], running_, [running(), mainFlagged({ brief: brief([]) })]]) {
      ownedOnce(home(rows, w), asks);
      assert.equal(deck(rows, w).filter(c => c.kind === "question" || c.item?.kind === "answer").length, 1);
    }
  }
  // Rejected before it was recorded: the optimistic overlay lets go and the question is open again.
  const key = (w: string, q: string) => `${w}/${q}`;
  const sending = withPendingAnswers(one(), { [key(W, "Q3")]: { choice: OTHER, words: "Tonight", at: NOW } }, key);
  assert.equal(homeCounts(home(running_, sending)).needs, 0, "a sent answer leaves at once");
  const rejected = withPendingAnswers(one(), { [key(W, "Q3")]: { choice: OTHER, words: "Tonight", at: NOW, error: "offline" } }, key);
  assert.deepEqual(home(running_, rejected).byKey.get(`ws:${W}`)!.owns, ["question:Q3"]);
  // Partly and wholly answered.
  assert.deepEqual(home([running()], ops({ questions: [question("Q3"), answered("Q4", "sent")] })).byKey.get(`ws:${W}`)!.owns, ["question:Q3"]);
  const all = home([running()], ops({ questions: FOUR.map(id => answered(id, "sent")) }));
  assert.equal(homeCounts(all).needs, 0, "all answered: the row goes");
  assert.equal(all.byKey.has(`ws:${W}`), false);
});

test("criterion 1 and 3: a question's card keeps its key when its owning row changes, and stays waiting for context", () => {
  const w = one();
  const before = deck([running()], w);
  const after = deck([mainFlagged({ brief: brief(["Q3"]) }), running()], w);
  assert.deepEqual(cardKeys(before), cardKeys(after));
  const s = sync(park(startSession(before), "ctx-1"), after, () => false);
  assert.equal(groupIn(s, before[0]!.key), `agent:${MAIN}`);
  assert.equal(s.parked[`agent:${MAIN}`], "ctx-1");
  assert.deepEqual(s.outcomes, {}, "not gone, not new");
});

// ---------- 2. an unrelated answer keeps an open ask ----------

test("criterion 2: a queued, sending, retrying or delivered answer to something else keeps the flag and its Later", () => {
  for (const delivery of ["sending", "queued", "retrying", "sent"]) {
    const w = ops({ questions: [...FOUR.map(id => question(id)), answered("Q5", delivery)] });
    const flagged = mainFlagged({ snooze: { until: at(600), at: at(1) } });
    assert.equal(withSettledBrief(flagged, w), flagged, delivery);
  }
  assert.deepEqual(withSettledBrief(mainFlagged(), ops({ questions: [answered("Q5", "sent")] })).needs, flag(0), "a linked question this copy lacks isn't settled either");
  assert.equal(withSettledBrief(mainFlagged({ brief: brief([]) }), ops()).needs, null, "an unlinked brief: the answer on its way clears the flag, as before");
  assert.equal(withSettledBrief(mainFlagged({ brief: brief(["Q5"]) }), ops()).brief?.state, "answered");
});

test("criterion 2: a delivered answer is told from the developer's own words", () => {
  const q = answered("Q5", "sent");
  const text = answerMessage(q, "A");
  assert.equal(isAnswerDelivery(text), true);
  assert.equal(isAnswerDelivery(`<paseo-system kind="user-message">\n${text}\n</paseo-system>`), true);
  assert.equal(isAnswerDelivery("Please stop and look at the logs"), false);
  assert.equal(isAnswerDelivery(`Look first.\n\n${text}`), false, "words typed ahead of an inserted answer are the developer's message");
  assert.equal(isAnswerDelivery(`${text}\n\n---\n\nFrom the developer via Overseer: ship it`), false);
  const keeping = reduce({ ...newEntry(MAIN), needs: flag(0), snooze: { until: at(600), at: at(1) } }, { type: "message", from: "tom", keepsAsk: true }, at(10));
  assert.deepEqual([keeping.needs, keeping.snooze, keeping.lastTomMessageAt], [flag(0), { until: at(600), at: at(1) }, at(10)]);
  assert.equal(reduce({ ...newEntry(MAIN), needs: flag(0) }, { type: "message", from: "tom" }, at(10)).needs, null);
});

async function realInbox(t: TestContext, w: Workspace, prompt: () => string) {
  const root = await tempDir(t, "asks-inbox-");
  const agents: AgentInfo[] = [MAIN, HELPER].map(id => ({ id, workspaceId: W, parentAgentId: null, title: id, status: "idle", archivedAt: null, updatedAt: at(1), lastUserMessageAt: null, requiresAttention: false, attentionReason: null }));
  const directory: Directory = { async agents() { return agents; }, async workspaces() { return [{ id: W, name: "acme ops" }]; }, async agent(id) { return agents.find(a => a.id === id) ?? null; },
    async tail() { return [{ type: "user_message", text: prompt(), messageId: "m-turn" }]; }, async clearAttention() {} };
  const inbox = testStore(Inbox, root, { enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }), directory, sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false }, guard: async () => null, graceMs: 5, now: () => NOW,
    // The worker's own rule (index.server.ts openAsk).
    briefs: { sink: async () => {}, call: async () => null, pr: async () => null, openAsk: async b => anyUnsettled(b.questionIds, w.questions) } });
  const open = briefSchema.parse({ id: "brief:t1", turnId: "t1", state: "open", at: at(120), seq: 1, flagged: true, kind: "decision", source: "agent", ask: "Decide the rollout", questionIds: ["Q3", "Q4"], workspaceId: W, did: null, decisions: [], moves: [], facts: [] });
  await inbox.store.mutate(s => { s.importedAt = at(0); s.lastSeen = at(1); s.primedAt = at(0); s.notifiedAt = at(0); s.entries[MAIN] = { ...newEntry(MAIN), needs: flag(5), snooze: { until: at(900), at: at(6) }, brief: open }; });
  const entry = async () => (await inbox.store.snapshot()).entries[MAIN]!;
  return { inbox, entry };
}

test("criterion 2: the turn a delivered answer starts keeps the flag, its Later and the open card", async t => {
  const w = ops({ questions: [question("Q3"), question("Q4"), answered("Q5", "sent")] });
  let prompt = answerMessage(w.questions[2]!, "A");
  const f = await realInbox(t, w, () => prompt);
  await f.inbox.turnStarted({ id: MAIN, workspaceId: W, parentAgentId: null }, "t2");
  let e = await f.entry();
  assert.deepEqual([!!e.needs, e.snooze?.until, e.brief?.state], [true, at(900), "open"]);
  // Part of what it asks: still open.
  w.questions[0] = answered("Q3", "sent"); prompt = answerMessage(w.questions[0]!, "A");
  await f.inbox.turnStarted({ id: MAIN, workspaceId: W, parentAgentId: null }, "t3");
  assert.equal((await f.entry()).brief?.state, "open");
  // The last of them: the answer clears the flag, as any message of the developer's does.
  w.questions[1] = answered("Q4", "sent"); prompt = answerMessage(w.questions[1]!, "A");
  await f.inbox.turnStarted({ id: MAIN, workspaceId: W, parentAgentId: null }, "t4");
  e = await f.entry();
  assert.deepEqual([e.needs, e.snooze], [null, null]);
});

test("criterion 2: the developer's own message still answers the card", async t => {
  const f = await realInbox(t, ops(), () => "Do the first one");
  await f.inbox.turnStarted({ id: MAIN, workspaceId: W, parentAgentId: null }, "t2");
  const e = await f.entry();
  assert.deepEqual([e.needs, e.snooze, e.brief?.state], [null, null, "answered"]);
});

// ---------- 5. what each Later moves ----------

test("criterion 5: a workspace Later moves everything but the asks; an ask-only one moves nothing", () => {
  const mixed = one({ hold: HOLD });
  {
    const after = controlWorkspace(state(structuredClone(mixed)), { workspaceId: W, snooze: { until: at(600) } }, NOW);
    assert.deepEqual(activeNeeds(after, NOW).map(i => i.key), ["question:Q3"]);
    assert.deepEqual(laterNeeds(after, needsYou(after, NOW), NOW).map(i => i.key), ["hold"]);
    const m = home([], after);
    ownedOnce(m, ["question:Q3"]);
    const rest = m.byKey.get(`ws:${W}:later`)!;
    assert.deepEqual([rest.group, rest.purpose, rest.owns, rest.wakeAt], ["later", "rest", ["hold"], at(600)]);
    assert.equal(flagAgentOf(rest), null);
    assert.equal(rowFor(m, `ws:${W}:later`), rest);
    assert.equal(headline(after, NOW).some(p => /1 needs you/.test(p.text)), true, "the header counts what counts");
    // Once nothing asks beside it, the workspace's row holds it, and a selection follows.
    const alone = home([], { ...after, questions: [], snooze: after.snooze });
    assert.equal(rowFor(alone, `ws:${W}:later`)?.key, `ws:${W}`);
  }
  const asksOnly = controlWorkspace(state(one()), { workspaceId: W, snooze: { until: at(600) } }, NOW);
  assert.equal(asksOnly.snooze ?? null, null, "nothing moved, so nothing is set");
  assert.throws(() => controlWorkspace(state(ops({ questions: [] })), { workspaceId: W, snooze: { until: at(600) } }, NOW), /Nothing needs you/);
});

test("criterion 5: row menus name what Later moves, and offer none for asks alone", () => {
  const mixed = one({ hold: HOLD });
  const labels = (items: ReturnType<typeof flatItems>) => items.filter(i => i.action === "later" || i.action === "later_ws").filter(i => !i.arg).map(i => i.label);
  const flagged = home([mainFlagged()], mixed).byKey.get(`agent:${MAIN}`)!;
  assert.deepEqual(labels(menu(flagged, mixed, { flagged: true, mixed: true })), ["Snooze agent flag"]);
  assert.deepEqual(labels(menu(flagged, ops({ questions: [] }), { flagged: true })), ["Later"], "no ask: Later, as before");
  const own = home([], mixed).byKey.get(`ws:${W}`)!;
  assert.deepEqual(labels(menu(own, mixed, { mixed: true, workspaceLater: { snoozedUntil: null } })), ["Snooze other items"]);
  assert.deepEqual(labels(menu(home([], one()).byKey.get(`ws:${W}`)!, one(), { mixed: true, workspaceLater: null })), []);
  const added = home([running(MAIN)], mixed).byKey.get(`ws:${W}`)!;
  assert.ok(addedRow(added));
  assert.deepEqual(labels(menu(added, mixed, { mixed: true })), []);
});

test("criterion 5: Catch up's Later is on an agent's flag card only", () => {
  const w = one({ hold: HOLD });
  const rows = [row(MAIN, { needs: flag(5, "permission") })];
  const cards = deck(rows, w);
  assert.deepEqual(cards.map(c => [c.kind, cardHasLater(c)]), [["permission", true], ["item", true], ["question", false]]);
  assert.deepEqual(deck([], w).map(c => cardHasLater(c)), [false, false], "a workspace's own row has no flag to move");
  assert.deepEqual(deck([running(MAIN)], ops({ questions: [answered("Q3", "failed")] })).map(c => cardHasLater(c)), [false]);
  // The flag moves; the question's card stays, same key, now under the row added for it.
  const snoozed = deck([row(MAIN, { needs: flag(5, "permission"), snooze: { until: at(600), at: at(6) } })], w);
  assert.deepEqual(cardKeys(snoozed), keys(["Q3"]));
});

async function worker(t: TestContext, w: Workspace) {
  const root = await tempDir(t, "asks-tools-");
  const store = testStore(Store, root);
  await store.mutate(s => { s.workspaces = [w]; });
  const agents: AgentInfo[] = [MAIN, HELPER, OTHER_ROOT].map(id => ({ id, workspaceId: W, parentAgentId: null, title: id, status: "idle", archivedAt: null, updatedAt: at(1), lastUserMessageAt: null, requiresAttention: false, attentionReason: null }));
  const directory: Directory = { async agents() { return agents; }, async workspaces() { return [{ id: W, name: "acme ops" }]; }, async agent(id) { return agents.find(a => a.id === id) ?? null; }, async tail() { return []; }, async clearAttention() {} };
  const inbox = testStore(Inbox, root, { enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }), directory, sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false }, guard: async () => null, graceMs: 5, now: () => NOW });
  await inbox.store.mutate(s => { s.importedAt = at(0); s.lastSeen = at(1); s.primedAt = at(0); s.notifiedAt = at(0); s.entries[MAIN] = { ...newEntry(MAIN), needs: flag(5) }; s.entries[OTHER_ROOT] = { ...newEntry(OTHER_ROOT), needs: flag(6) }; });
  const calls: { name: string; input: unknown }[] = [];
  const rpc = { validate: async (_: string, input: unknown) => input, call: async (name: string, input: unknown) => { calls.push({ name, input }); return { name: "done" }; } };
  const tools = new AgentActions({ store, inbox, rpc, prActions: {} as never, engine: {} as never, reviewersFor: () => [], now: () => NOW } as unknown as AgentActionDeps);
  const run_ = <T>(tool: string, args: Record<string, unknown>) => tools.run("orchestrator", tool as never, args) as Promise<T>;
  return { store, inbox, run: run_, calls };
}
type Named = { count: number; titles: string[] };

test("criterion 5: an agent's workspace snooze previews what moves, and an ask-only one reports no move", async t => {
  const asksOnly = await worker(t, one());
  const nothing = await asksOnly.run<{ planId: string | null; moves: Named; stays: Named; next: string }>("snooze_workspace", { workspace: W, until: "1h" });
  assert.deepEqual([nothing.planId, nothing.moves.count, nothing.stays.count], [null, 0, 1]);
  assert.match(nothing.next, /Nothing would move/);
  const mixed = await worker(t, one({ hold: HOLD }));
  const plan = await mixed.run<{ planId: string; moves: Named; stays: Named }>("snooze_workspace", { workspace: W, until: "1h" });
  assert.deepEqual([plan.moves.titles, plan.stays.count], [["Follow-up is paused"], 1]);
  const done = await mixed.run<{ moved: Named; stays: Named }>("snooze_workspace", { confirm: true, planId: plan.planId });
  assert.deepEqual([done.moved.titles, done.stays.count], [["Follow-up is paused"], 1]);
  // Only asks left by the time it is confirmed: no move, and it says so.
  const raced = await worker(t, one({ hold: HOLD }));
  const second = await raced.run<{ planId: string }>("snooze_workspace", { workspace: W, until: "1h" });
  await raced.store.mutate(s => { s.workspaces[0]!.hold = null; });
  assert.equal((await raced.run<{ moved: Named }>("snooze_workspace", { confirm: true, planId: second.planId })).moved.count, 0);
});

test("criterion 5: an agent's flag snooze says it moves the flag only", async t => {
  const f = await worker(t, one());
  const plan = await f.run<{ planId: string; rows: { moves?: string; stays?: Named }[] }>("snooze", { agentIds: [MAIN], until: "1h" });
  assert.deepEqual([plan.rows[0]!.moves, plan.rows[0]!.stays?.count], ["the agent's flag only", 1]);
  await f.run("snooze", { confirm: true, planId: plan.planId });
  const rows = (await f.inbox.list()).rows;
  const w = (await f.store.snapshot()).workspaces[0]!;
  const m = home(rows, w);
  assert.equal(m.byKey.get(`agent:${MAIN}`)!.group, "later");
  assert.deepEqual(owners(m), [`ws:${W}`], "the question stays in Needs you");
});

// ---------- 6. snoozes saved before this rule ----------

test("criterion 6: a stored row snooze, whoever set it and however it ends, no longer holds a question", () => {
  for (const until of [at(600), "next-event"]) for (const w of [one(), one({ hold: HOLD }), ops({ questions: [answered("Q3", "failed")] })]) {
    const stored = { ...w, snooze: { until, at: at(1), keys: needsYou(w, NOW).map(needKey) } };
    assert.equal(workspaceSnoozed(stored, needsYou(stored, NOW), NOW), false);
    assert.equal(homeCounts(home([], stored)).needs, 1, "the ask is back");
    assert.deepEqual(laterNeeds(stored, needsYou(stored, NOW), NOW).map(i => i.key), w.hold ? ["hold"] : [], "everything else stays put off");
  }
});

test("criterion 6: a new need ends a stored snooze for everything, judged over the whole list", () => {
  const w = one({ hold: HOLD });
  const stored = { ...w, snooze: { until: "next-event", at: at(1), keys: needsYou(w, NOW).map(needKey) } };
  assert.equal(activeNeeds(stored, NOW).length, 1);
  const asked = { ...stored, questions: [...stored.questions, question("Q4")] };
  assert.deepEqual(laterNeeds(asked, needsYou(asked, NOW), NOW), [], "a new question wakes the hold too");
  // Asks present when it was set don't wake it, and answering one doesn't either.
  const answeredSince = { ...stored, questions: [] };
  assert.equal(laterNeeds(answeredSince, needsYou(answeredSince, NOW), NOW).length, 1);
});

// ---------- 4. a stale Remove or Retry ----------

test("criterion 4: Remove of an outside ask names when it was asked; a re-ask shows and a stale Remove is declined", () => {
  const w = ops({ questions: [], outsideRun: run() });
  const [item] = needsYou(w, NOW);
  const seen = seenOf(item!)!;
  const again = ops({ questions: [], outsideRun: run({}, at(90)) });
  const refused = structuredClone(again);
  assert.throws(() => dismissItem(refused, item!.key, DEVELOPER, NOW, seen), (e: Error) => isStaleRemoval(e) && isMoot(e));
  assert.equal(refused.dismissed, undefined);
  dismissItem(w, item!.key, DEVELOPER, NOW, seen);
  assert.deepEqual(needsYou(w, NOW), [], "the exact one stays removed");
  assert.equal(needsYou({ ...w, outsideRun: run({}, at(90)) }, NOW).length, 1, "a later ask shows");
});

test("criterion 4: a removed failed answer stays removed; a new attempt shows, and a stale Remove is declined", () => {
  for (const base of [ops({ questions: [answered("Q3", "failed")] }),
    ops({ questions: [], outsideRun: run(), outsideAnswers: [{ questionId: "Progress Q1", askedAt: at(3), comeback: null, answer: answered("Q3", "failed").answer! }] })]) {
    const [item] = needsYou(base, NOW).filter(i => i.kind === "answer");
    const seen = seenOf(item!)!;
    const retried = structuredClone(base);
    const answer = (retried.outsideAnswers?.[0]?.answer ?? retried.questions[0]!.answer)!;
    answer.delivery = { ...answer.delivery, at: at(100) };
    assert.throws(() => dismissItem(structuredClone(retried), item!.key, DEVELOPER, NOW, seen), /changed since you saw it/);
    const removed = structuredClone(base);
    dismissItem(removed, item!.key, DEVELOPER, NOW, seen);
    assert.equal(needsYou(removed, NOW).some(i => i.key === item!.key), false);
    assert.equal(dismissedNeeds(removed, NOW).length, 1);
    const later = { ...retried, dismissed: removed.dismissed };
    assert.equal(needsYou(later, NOW).some(i => i.key === item!.key), true, "the new attempt shows");
    undoDismissItem(removed, item!.key, DEVELOPER);
    assert.equal(needsYou(removed, NOW).some(i => i.key === item!.key), true);
  }
});

test("criterion 4: an answer dismissal stored by 2.6.0 still covers what was removed, never what happened since", () => {
  const own = ops({ questions: [answered("Q3", "failed")] });
  const a = own.questions[0]!.answer!;
  const stored = (print: string, key: string) => [{ key, print, title: "Your answer: Failed", at: at(70), by: "developer" }];
  const old = stored(`Q3|failed|${a.at}|A|`, "answer:Q3");
  assert.equal(needsYou({ ...own, dismissed: old }, NOW).length, 0, "the removed failure stays removed");
  const retried = structuredClone(own);
  retried.questions[0]!.answer!.delivery.at = at(100);
  assert.equal(needsYou({ ...retried, dismissed: old }, NOW).length, 1, "a later attempt shows");
  // 2.6.0 read nothing for another plugin's question.
  const outside = ops({ questions: [], outsideRun: run(), outsideAnswers: [{ questionId: "Progress Q1", askedAt: at(3), comeback: null, answer: answered("Q3", "failed").answer! }] });
  const blank = stored("Progress Q1||||", "answer:Progress Q1");
  assert.equal(needsYou({ ...outside, dismissed: blank }, NOW).filter(i => i.kind === "answer").length, 0);
  const next = structuredClone(outside);
  next.outsideAnswers![0]!.answer.delivery.at = at(100);
  assert.equal(needsYou({ ...next, dismissed: blank }, NOW).filter(i => i.kind === "answer").length, 1);
});

test("criterion 4: a message that fails again is a new occurrence", () => {
  const item = { id: "msg-1", kind: "message", key: W, ref: { workspaceId: W, agentId: HELPER }, state: "failed", reason: "The agent is gone.", createdAt: at(1) } as unknown as QueueItem;
  const failed = undeliveredEntry(item, NOW, "Helper", null)!;
  assert.equal(undeliveredEntry(item, NOW + 60_000, "Helper", failed.since, 1, failed)!.at, failed.at, "while it stays failed, the same one");
  const queued = undeliveredEntry({ ...item, state: "queued" } as QueueItem, NOW + 90_000, "Helper", failed.since, 1, failed)!;
  const again = undeliveredEntry(item, NOW + 120_000, "Helper", failed.since, 1, queued)!;
  assert.notEqual(again.at, failed.at);
  const w = one({ questions: [], undelivered: [failed] });
  const [shown] = needsYou(w, NOW);
  const newer = { ...w, undelivered: [again] };
  assert.throws(() => dismissItem(structuredClone(newer), shown!.key, DEVELOPER, NOW, seenOf(shown!)), /changed since you saw it/);
  dismissItem(w, shown!.key, DEVELOPER, NOW, seenOf(shown!));
  assert.equal(needsYou(w, NOW).length, 0);
  assert.equal(needsYou({ ...newer, dismissed: w.dismissed }, NOW).length, 1);
  // An entry saved before the field keeps the dismissal 2.6.0 stored for it.
  const { at: _at, ...legacy } = failed;
  assert.equal(needsYou(one({ questions: [], undelivered: [legacy], dismissed: [{ key: "message:msg-1", print: "msg-1|failed", title: "x", at: at(5), by: "developer" }] }), NOW).length, 0);
});

test("criterion 4: the optimistic Remove hides the occurrence removed and never a later one", () => {
  const w = ops({ questions: [], outsideRun: run() });
  const [item] = needsYou(w, NOW);
  const pending = { [`${W}/${item!.key}`]: { at: NOW, confirmed: true, seen: seenOf(item!) } };
  assert.deepEqual(needsYou(withPendingRemovals(w, pending, NOW), NOW), []);
  const again = ops({ questions: [], outsideRun: run({}, at(90)) });
  assert.equal(needsYou(withPendingRemovals(again, pending, NOW), NOW).length, 1);
  assert.deepEqual(settledRemovals(again, pending, NOW), [`${W}/${item!.key}`], "nothing of it is left to hide");
});

test("criterion 4: Follow-up's own question still closes unanswered on Remove, with Undo and no time to come back", () => {
  const w = one();
  assert.equal(seenOf(needsYou(w, NOW)[0]!), undefined);
  dismissItem(w, "question:Q3", DEVELOPER, NOW);
  assert.deepEqual([w.questions[0]!.answer, w.questions[0]!.closed?.dismissed], [null, true]);
  assert.deepEqual(needsYou(w, NOW + 400 * 86_400_000).filter(i => i.kind === "question"), []);
  undoDismissItem(w, "question:Q3", DEVELOPER);
  assert.deepEqual(needsYou(w, NOW).map(i => i.key), ["question:Q3"]);
});

test("criterion 4: an agent's Remove or Retry plan is confirmed against the occurrence its dry run saw", async t => {
  const f = await worker(t, ops({ questions: [], outsideRun: run() }));
  const item = needsYou((await f.store.snapshot()).workspaces[0]!, NOW)[0]!;
  const plan = await f.run<{ planId: string }>("dismiss_item", { workspaceId: W, key: item.key });
  await f.run("dismiss_item", { confirm: true, planId: plan.planId });
  assert.deepEqual(f.calls.at(-1), { name: "follow.dismiss", input: { workspaceId: W, key: item.key, seen: seenOf(item) } });
  const alias = await f.run<{ planId: string }>("dismiss_question", { workspaceId: W, questionId: "Progress Q1" });
  await f.run("dismiss_question", { confirm: true, planId: alias.planId });
  assert.deepEqual(f.calls.at(-1), { name: "follow.dismiss-question", input: { workspaceId: W, questionId: "Progress Q1", seen: seenOf(item) } });
  const native = await worker(t, one());
  const own = await native.run<{ planId: string }>("dismiss_item", { workspaceId: W, key: "question:Q3" });
  await native.run("dismiss_item", { confirm: true, planId: own.planId });
  assert.deepEqual(native.calls.at(-1)!.input, { workspaceId: W, key: "question:Q3" });
});

// ---------- 7. surfaces that differ ----------

test("criterion 7: a snoozed main flag whose brief names the only question still asks, on Home, the pill and the digest", () => {
  const w = one();
  const snoozed = row(MAIN, { needs: flag(5), snooze: { until: at(600), at: at(6) }, brief: brief(["Q3"], { ask: "Decide Q3" }) });
  const m = home([snoozed], w);
  assert.deepEqual(owners(m), [`ws:${W}`]);
  assert.equal(m.byKey.get(`agent:${MAIN}`)!.group, "later");
  const pill = pillState({ row: snoozed, items: activeNeeds(w, NOW), recent: null, now: NOW });
  assert.deepEqual([pill?.mode, pill && pill.mode !== "undo" ? pill.headline.label : null], ["workspace", "Question Q3"]);
  assert.deepEqual(cardKeys(deck([snoozed], w)), keys(["Q3"]));
  assert.equal(digest([snoozed], w).group, "needs");
});

test("criterion 7: outside asks keep the owning plugin's pill and never leave Home", () => {
  const w = ops({ questions: [], outsideRun: run({ ownerOn: true } as never) });
  const items = activeNeeds(w, NOW);
  assert.equal(items.length, 1);
  assert.equal(homeCounts(home([running(MAIN)], w)).needs, 1, "Home asks");
  assert.deepEqual(withoutOwnerItems(items, w), [], "the pill leaves it to the owner's pill");
});

test("criterion 7: the digest picks the row that owns the asks", () => {
  const w = ops();
  const other = row(OTHER_ROOT, { needs: flag(5, "permission") });
  const lines = workstreams({ rows: [other, running(MAIN)], tracked: [w], paseo: [], now: NOW }).filter(r => r.workspaceId === W);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!.ask!, /^Question: Q3/, "not the contributor's permission");
});

test("criterion 7: inbox_list names each ask once, with flagged_only, quiet-row paging and two flagged roots", async t => {
  const f = await worker(t, ops({ questions: [question("Q3"), answered("Q4", "failed")] }));
  type Listed = { rows: { agentId: string | null; entry?: string; asks?: string[]; flagged?: boolean }[] };
  const asked = (l: Listed) => l.rows.flatMap(r => r.asks ?? []).sort();
  for (const args of [{ flagged_only: true }, {}, { offset: 1, limit: 1 }, { flagged_only: true, offset: 5, limit: 1 }]) {
    const listed = await f.run<Listed>("inbox_list", args);
    assert.deepEqual(asked(listed), ["answer:Q4", "question:Q3"], JSON.stringify(args));
    assert.deepEqual(listed.rows.filter(r => r.entry).map(r => [r.agentId, r.flagged]), [[null, false]]);
  }
  assert.equal((await f.run<Listed>("inbox_list", { flagged_only: true })).rows.filter(r => r.agentId).length, 2, "both flagged roots");
  await f.inbox.act({ action: "sign_off", agentIds: [MAIN, OTHER_ROOT] }, DEVELOPER);
  assert.deepEqual(asked(await f.run<Listed>("inbox_list", { flagged_only: true })), ["answer:Q4", "question:Q3"], "reachable with no flag at all");
});

for (const reason of ["error", "paused"] as const) {
  test(`criterion 2: an ${reason}-only flag and its snooze stand under an unrelated delivered answer, as the open ask`, () => {
    const snooze = { until: at(600), at: at(1) };
    const open = briefSchema.parse({ id: "brief:t", turnId: "t", source: "agent", kind: "decision", ask: "Four decisions on the rollout", sourceLine: null, at: at(0), questionIds: FOUR, decisions: [] });
    const kept = reduce({ ...newEntry(MAIN), needs: flag(0, reason), snooze, brief: open }, { type: "message", from: "tom", keepsAsk: true }, at(10));
    assert.deepEqual(kept.needs?.reasons.map(r => [r.reason, r.detail, r.at]), [["finished", "Four decisions on the rollout", at(0)]]);
    assert.deepEqual(kept.snooze, snooze);
    const running = { agentId: MAIN, status: "running", turnStartedAt: at(10), needs: kept.needs, snooze: kept.snooze, brief: kept.brief };
    assert.deepEqual(rowViolations(running as never, Date.parse(at(11))), []);
    assert.ok(liveFlag("running", kept.needs, kept.brief, at(10)).needs, "it still asks while the agent works");
    // The questions are answered: the developer's next message clears both.
    const done = reduce(kept, { type: "message", from: "tom" }, at(20));
    assert.deepEqual([done.needs, done.snooze], [null, null]);
  });
}
