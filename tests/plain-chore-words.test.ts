// plain-words-are-drawn-never-stored (invariant 252): Follow-up's chore cards (the Done check, stuck and capped repairs,
// asks only a person can move, pauses, a gone chat) read in plain words wherever they are drawn, while the data keeps
// the words it always had, so a dismissal, a Later, the Overseer's digest and every lookup survive the change.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { batchView, doneCheckLine, finishLine, holdSuperseded } from "../shared/status";
import { dismissPrint, headerLine, liveLine, needKey, needsYou, plainHeaderLine, plainLive, workspaceSnoozed, type NeedItem } from "../shared/attention";
import { drawnHead, echoedItems, pillState, workspaceHeadline, type Headline } from "../shared/headline";
import { drawn, plainAgentCardLine, plainDoneLine, plainFinishLine, plainSending, plainText, plainViewLine, retryMove, sendToast } from "../shared/plain-words";
import { briefPane, buildHome, drawnRow, rowFlagHeadline } from "../shared/home";
import { dailyBrief } from "../shared/daily-brief";
import { listEntry, provisionalWorkspace, type ListWorkspace } from "../shared/list";
import { homeSearchDocs, homeSearchResults, indexDocs } from "../shared/search";
import { listEntries } from "../shared/list-entries";
import { needLook, needsEntries, sectionSummary } from "../shared/view-r";
import { activity } from "../shared/activity";
import { messageSender, senderLabel } from "../shared/message-sender";
import { rowMenu, flatItems } from "../shared/row-menu";
import { withPendingRemovals } from "../shared/optimistic-removals";
import { digestFile, pageRows, scoreCandidates, workstreams } from "../shared/overseer";
import { sendingOf } from "../shared/sending";
import { summary, type Workspace } from "../shared/model";
import { controlWorkspace } from "../server/agent-actions";
import { browserWorkspaceState } from "../server/pr-owner";
import { dismissItem, undoDismissItem } from "../server/dismiss";
import { DEVELOPER } from "../shared/actor";
import { followUpEvents } from "../server/inbox";
import { reduce, type Entry, type InboxRow } from "../shared/inbox";
import { clock } from "./fixtures";
import { ago, answered, base, batch, CHORES, conflictTask, finishTask, merged, QUOTE, refusal, type Chore } from "./support/chore-words";

type Base = {
  headlines: Record<string, [string, string | null, string] | null>; homeRows: Record<string, [string, string | null, string]>;
  events: [string, string, string][]; items: Record<string, [string, string, string][]>; digest: { hash: string; rows: Record<string, string> };
  snoozedInbox: Entry;
};
const was = JSON.parse(await readFile(join(import.meta.dirname, "fixtures/chore-words-base.json"), "utf8")) as Base;
const chores = Object.keys(CHORES) as Chore[];
const tracked = () => chores.map(name => ({ ...CHORES[name](), id: `ws-${name}`, title: name }));

/** The workspace's item of a kind, as drawn. */
const shown = (w: Workspace | ListWorkspace, kind: NeedItem["kind"]) => {
  const i = needsYou(w, clock).find(i => i.kind === kind);
  assert.ok(i, `a ${kind} item`);
  const d = drawn(i);
  return { title: d.title, detail: "detail" in d ? d.detail : undefined };
};
const head = (w: Workspace) => { const h = drawnHead(workspaceHeadline(needsYou(w, clock))!); return [h.label, h.word ?? null, h.line]; };
/** Every view a surface can hold: the stored workspace, the list copy and the view's first frame drawn from it. */
const views = (w: Workspace): [string, Workspace | ListWorkspace][] => { const list = listEntry(w) as ListWorkspace; return [["full", w], ["list", list], ["provisional", provisionalWorkspace(list)]]; };

// ---------- the data stays raw ----------

test("identity: every Needs-you key, Later key and dismiss print is the base's, byte for byte", () => {
  for (const name of chores) assert.deepEqual(needsYou(CHORES[name](), clock).map(i => [i.key, needKey(i), dismissPrint(i, CHORES[name]())]), was.items[name], name);
});

test("identity: headlines, Home rows and PR events keep the base's data", () => {
  for (const name of chores) {
    const h = workspaceHeadline(needsYou(CHORES[name](), clock));
    assert.deepEqual(h ? [h.label, h.word ?? null, h.line] : null, was.headlines[name], name);
  }
  const home = buildHome({ rows: [], tracked: tracked(), paseo: [], now: clock });
  assert.deepEqual(Object.fromEntries([...home.byKey.values()].map(s => [s.workspaceId, [s.group, s.word, s.line]])), was.homeRows);
  assert.deepEqual(followUpEvents({ version: 1, workspaces: tracked() }, true).map(e => { const x = e.event as { type: string; dedupeKey?: string; detail?: string }; return [x.type, x.dedupeKey, x.detail]; }), was.events);
});

test("identity: an item dismissed or put off before the upgrade stays so, and a real change brings it back", () => {
  for (const name of chores) {
    const stored = was.items[name]!;
    if (!stored.length) continue;
    const w = CHORES[name]();
    w.dismissed = stored.map(([key, , print]) => ({ key, print, title: "before the upgrade", at: ago(1000), by: "developer" }));
    assert.deepEqual(needsYou(w, clock), [], `${name} stays dismissed`);
    const later = CHORES[name]();
    later.snooze = { until: "next-event", at: ago(1000), keys: stored.map(([, key]) => key) };
    assert.equal(workspaceSnoozed(later, needsYou(later, clock), clock), true, `${name} stays in Later`);
  }
  // A pending finish is a `send` with no detail: its Later key is the whole old line.
  assert.deepEqual(was.items.finishQueued![0]![1], "send:completion-pending|Ready to finish · ask the main agent to check and declare Done");
  const again = CHORES.finishBlocked();
  again.dismissed = [{ key: "retry:completion-blocked", print: was.items.finishBlocked![0]![2], title: "x", at: ago(1000), by: "developer" }];
  again.batches[0]!.attempts = 2;
  assert.equal(needsYou(again, clock).length, 1, "the next attempt failing is news");
});

test("identity: remove, the list copy, the first frame and Undo round-trip a pending finish and a stuck check", () => {
  for (const [name, said] of [["finishQueued", '"Not yet confirmed finished"'], ["finishBlocked", '"An agent couldn\'t confirm this is finished"'], ["person", '"#1: an agent says it can\'t fix this"'], ["pausedFailed", '"Follow-up is paused"']] as const) {
    const w = CHORES[name](); const item = needsYou(w, clock)[0]!;
    const optimistic = withPendingRemovals(listEntry(w) as ListWorkspace, { [`${w.id}/${item.key}`]: { at: clock } }, clock);
    assert.equal(needsYou(optimistic, clock).some(i => i.key === item.key), false, `${name} gone on the click`);
    assert.equal(optimistic.dismissed![0]!.title, item.title, "the record keeps the data's words");
    assert.equal(dismissItem(w, item.key, DEVELOPER, clock).name, said, "the toast says the words on screen");
    assert.equal(w.dismissed![0]!.title, item.title);
    for (const [view, v] of views(w)) assert.equal(needsYou(v, clock).some(i => i.key === item.key), false, `${name} gone in the ${view} view`);
    assert.equal(undoDismissItem(w, item.key, DEVELOPER).name, name === "pausedFailed" ? '"Follow-up is paused"' : said);
    for (const [view, v] of views(w)) assert.equal(needsYou(v, clock).some(i => i.key === item.key), true, `${name} back in the ${view} view`);
  }
});

test("identity: an inbox entry flagged and put off before the upgrade keeps its sequence and its Later", () => {
  // The entry is the base's own (fixture): flagged by its PR event, then put off until the next event.
  const stored = was.snoozedInbox;
  assert.deepEqual([stored.seq, stored.snooze?.until, stored.needs?.reasons.map(r => r.reason)], [2, "next-event", ["pr_merged"]], "the fixture is really snoozed");
  const events = followUpEvents({ version: 1, workspaces: [CHORES.finishQueued()] }, true);
  assert.ok(events.length, "the head still has the PR event to repeat");
  const after = events.reduce((x, e) => reduce(x, { ...e.event, quiet: false } as never, ago(1000)), stored);
  assert.deepEqual([after.seq, after.snooze, after.needs, after.notified], [stored.seq, stored.snooze, stored.needs, stored.notified], "nothing new is flagged, counted or woken");
});

// ---------- the exact words, per state ----------

test("Done check, never sent: not yet confirmed, and an agent can check it", () => {
  const w = CHORES.finishQueued();
  assert.deepEqual(shown(w, "send"), { title: "Not yet confirmed finished", detail: "An agent can check and confirm it" });
  assert.deepEqual(head(w), ["Not yet confirmed finished", "Not yet confirmed finished", "An agent can check and confirm it"]);
  assert.equal(drawn(needsYou(w, clock)[0]!).key, "send:completion-pending");
  assert.equal(plainViewLine(batchView(w, clock)!), "Not yet confirmed finished");
  const busy = drawn(needsYou(base({ prs: [merged()], runtimeBusy: true, batches: [batch(finishTask, "pending")] }), clock)[0]!) as { blocker: string };
  assert.equal(busy.blocker, "Waits until every agent in the workspace is done, so the check sees finished work", "the real blocker, as it is");
  const held = drawn(needsYou(base({ prs: [merged()], hold: "Waiting", batches: [batch(finishTask, "pending")] }), clock).find(i => i.kind === "send")!) as { blocker: string };
  assert.equal(held.blocker, "Resume follow-up first");
});

test("Done check, going out: sending, then sent and waiting for confirmation", () => {
  for (const [name, words] of [["finishSending", "Sending the check"], ["finishSent", "Check sent, waiting for confirmation"]] as const) {
    const w = CHORES[name]();
    assert.equal(batchView(w, clock)!.line, "Main agent is checking the work is finished", "the data's line is unchanged");
    assert.equal(plainViewLine(batchView(w, clock)!), words);
    assert.equal(plainHeaderLine(w, clock).text, words);
    assert.equal(plainLive(w, clock).text, words);
    assert.deepEqual(plainAgentCardLine(w, clock), { title: "The agent is on it", line: words });
    assert.equal(plainSending(sendingOf(w, clock)!, w, clock).line, words);
    const row = buildHome({ rows: [], tracked: [w], paseo: [], now: clock }).byKey.get("ws:workspace")!;
    assert.equal(drawnRow(row).line, words);
    assert.equal(row.line, "Main agent is checking the work is finished");
    assert.equal(plainFinishLine(w, clock), words);
  }
});

test("Done check, answered without a declaration: not confirmed, with the agent's words only on evidence", () => {
  for (const [view, v] of views(CHORES.finishAnswered())) {
    assert.equal(plainDoneLine(v), `Not confirmed finished · The agent's words: ${QUOTE}`, view);
    assert.equal(doneCheckLine(v), `Done not declared · ${QUOTE}`, `${view}: data unchanged`);
    assert.equal(plainLive(v, clock).text, `Not confirmed finished · The agent's words: ${QUOTE}`, view);
  }
  assert.equal(plainDoneLine(CHORES.finishSettledOld()), "Not confirmed finished · Waiting on the copy review.", "no outcome marker: no label");
  assert.equal(plainDoneLine(CHORES.finishSettledSilent()), "Not confirmed finished");
  const trimmed = CHORES.finishAnswered(); trimmed.batches = [];
  assert.equal(plainDoneLine(trimmed), `Not confirmed finished · ${QUOTE}`, "the record isn't here: no claim about who said it");
  assert.equal(plainFinishLine(base({ prs: [merged()] }), clock), null);
  assert.equal(plainLive(base({ prs: [merged()] }), clock).text, "Not yet confirmed finished");
  assert.equal(liveLine(base({ prs: [merged()] }), clock).text, "Waiting for the main agent to declare Done");
  assert.equal(summary(base({ prs: [] }), clock).reason, "Not yet confirmed finished");
  // The flagged agent's row: its finish line, drawn plainly.
  const w = CHORES.finishAnswered();
  const flagged = { agentId: "main-agent", snooze: null, brief: null, needs: { since: ago(60_000), reasons: [{ reason: "finished", at: ago(60_000), detail: "", dedupeKey: "d" }] } } as unknown as InboxRow;
  const h = rowFlagHeadline(flagged, w, clock)!;
  assert.equal(h.line, `Done not declared · ${QUOTE}`);
  assert.equal(drawnHead(h).line, `Not confirmed finished · The agent's words: ${QUOTE}`);
  const pill = pillState({ row: flagged, items: [], recent: null, now: clock, doneLine: finishLine(w, clock), plainDoneLine: plainFinishLine(w, clock) }) as { headline: Headline };
  assert.equal(drawnHead(pill.headline).line, `Not confirmed finished · The agent's words: ${QUOTE}`);
});

test("Done check, stuck: uncertain delivery, the agent couldn't, or the check didn't go through", () => {
  const uncertain = CHORES.finishUncertain();
  assert.deepEqual(shown(uncertain, "retry"), { title: "Not confirmed finished: the request may not have arrived", detail: "Follow-up couldn't confirm the agent got it. Check the agent's chat, then retry." });
  assert.deepEqual(head(uncertain), ["Not confirmed finished", null, "Not confirmed finished: the request may not have arrived"]);
  assert.deepEqual(shown(CHORES.finishUncertainSpent(), "retry"), { title: "Not confirmed finished: the request may not have arrived", detail: "Delivery wasn't confirmed." });
  for (const [view, v] of views(CHORES.finishBlocked())) {
    assert.deepEqual(shown(v, "retry"), { title: "An agent couldn't confirm this is finished", detail: `The agent's words: ${QUOTE}` }, view);
  }
  for (const [view, v] of views(CHORES.finishRefused()))
    assert.deepEqual(shown(v, "retry"), { title: "Not confirmed finished: the check didn't go through", detail: "Follow-up couldn't record the agent's answer. Check the chat, then retry." }, view);
  // A later refused acknowledgment never relabels the answer already given.
  const later = base({ prs: [merged()], batches: [answered(finishTask, "blocked", "Needs the release tag first.", { acknowledgmentError: refusal(ago(1_000)) })] });
  for (const [view, v] of views(later)) assert.deepEqual(shown(v, "retry"), { title: "An agent couldn't confirm this is finished", detail: "The agent's words: Needs the release tag first." }, view);
  // An agent's own answer that happens to read like Follow-up's sentence is still quoted as written.
  for (const [view, v] of views(base({ prs: [merged()], batches: [answered(finishTask, "blocked", "The main agent declared Done.")] })))
    assert.equal(shown(v, "retry").detail, "The agent's words: The main agent declared Done.", view);
  // An older record without a settled time: no label and no claim.
  const old = base({ prs: [merged()], batches: [batch(finishTask, "blocked", { result: "Waiting on credentials." })] });
  for (const [view, v] of views(old)) assert.deepEqual(shown(v, "retry"), { title: "Not confirmed finished: the check didn't go through", detail: "Waiting on credentials." }, view);
  assert.equal(shown(base({ prs: [merged()], batches: [batch(finishTask, "blocked")] }), "retry").detail, "Check the chat.");
});

test("Done check buttons say what the click does", () => {
  const move = (w: Workspace) => retryMove(needsYou(w, clock).find(i => i.kind === "retry") as Extract<NeedItem, { kind: "retry" }>);
  assert.deepEqual(move(CHORES.finishUncertain()), { finish: true, title: "Queue another check", toast: "Queued for you to send" });
  assert.deepEqual(move(CHORES.finishBlocked()), { finish: true, title: "Queue another check", toast: "Queued for you to send" });
  assert.deepEqual(move(CHORES.finishBlockedSpent()), { finish: true, title: "Open chat", toast: null });
  assert.deepEqual(move(CHORES.repairBlocked()), { finish: false, title: "Retry", toast: "Queued again" });
  // What the click really does: a copy that waits for the developer, nothing sent.
  const w = CHORES.finishBlocked();
  controlWorkspace({ version: 1, workspaces: [w] }, { workspaceId: w.id, retryBatchId: "completion-blocked" }, clock);
  assert.deepEqual(needsYou(w, clock).map(i => [i.kind, drawn(i).title]), [["send", "Not yet confirmed finished"]]);
});

test("stuck and capped repairs claim no more than Follow-up knows", () => {
  for (const [view, v] of views(CHORES.repairBlocked())) assert.deepEqual(shown(v, "retry"), { title: "The repairs didn't finish", detail: `The agent's words: ${QUOTE}` }, view);
  for (const [view, v] of views(CHORES.repairBlockedSilent())) assert.equal(shown(v, "retry").detail, "An agent reported a problem.", view);
  for (const [view, v] of views(CHORES.repairBlockedUnanswered())) assert.equal(shown(v, "retry").detail, "The repair is blocked. Check the chat.", view);
  for (const [view, v] of views(CHORES.repairRefused())) assert.equal(shown(v, "retry").detail, "Follow-up couldn't record the agent's answer. Check the chat, then retry.", view);
  assert.equal(shown(CHORES.repairUncertain(), "retry").detail, "Delivery wasn't confirmed.");
  assert.deepEqual(head(CHORES.repairBlocked()), ["Repairs stuck", null, "The repairs didn't finish"], "repairs keep their headline");
  assert.deepEqual(shown(CHORES.capped(), "capped"), { title: "Conflicts on #1 are still there after 2 messages", detail: "Still open after two messages. Check the chat, then retry." });
});

test("only a person can move it: the whole task, a part, a reviewer, and the held condition's own reason", () => {
  assert.deepEqual(shown(CHORES.person(), "person"), { title: "#1: an agent says it can't fix this", detail: `The agent's words: ${QUOTE}` });
  assert.deepEqual(head(CHORES.person()), ["Blocked", "Blocked", "An agent says it can't fix the conflicts on #1"]);
  assert.equal(shown(CHORES.personSilent(), "person").detail, "The agent gave no reason.");
  assert.equal(shown(CHORES.personTrimmed(), "person").detail, "No reason is available here.");
  assert.equal(shown(CHORES.personReturned(), "person").detail, "The agent's words: Only the owner can pick the winning side.", "the held fingerprint's answer, not the newest one");
  assert.deepEqual(shown(CHORES.reviewer(), "person"), { title: "#1 waits on its reviewer", detail: "The agent's words: Dana has to dismiss the review." });
  assert.deepEqual(head(CHORES.reviewer()), ["Waits on reviewer", "Reviewer", "The review feedback on #1"]);
  assert.deepEqual(shown(CHORES.obligationPerson(), "person"), { title: "Rotate the staging key: an agent says it can't fix this", detail: "The agent gave no reason." });
  assert.deepEqual(head(CHORES.obligationPerson()), ["Blocked", "Blocked", "Rotate the staging key: an agent says it can't fix this"]);
  assert.deepEqual(shown(CHORES.part(), "person"), { title: "Part of #1: an agent says it can't do this part", detail: `The agent's words: ${QUOTE}` });
  assert.deepEqual(head(CHORES.part()), ["Blocked", "Blocked", "An agent says it can't do part of the conflicts on #1"]);
  assert.deepEqual(shown(CHORES.reviewPart(), "person"), { title: "Part of #1 waits on its reviewer", detail: "The agent's words: One thread needs Dana's call." });
  for (const [view, v] of views(CHORES.person())) assert.equal(shown(v, "person").detail, `The agent's words: ${QUOTE}`, view);
});

test("automatic pauses read plainly, a hold of your own is untouched, and lifting still works", () => {
  assert.deepEqual(shown(CHORES.pausedFailed(), "hold"), { title: "Follow-up is paused", detail: "Paused: an agent stopped with an error. Check its chat before resuming." });
  assert.deepEqual(shown(CHORES.pausedStopped(), "hold"), { title: "Follow-up is paused", detail: "Paused: you stopped an agent. Resume when you're ready." });
  assert.equal(shown(CHORES.pausedOwn(), "hold").detail, "Waiting for the batch window to close");
  assert.equal(head(CHORES.pausedFailed())[2], "Paused: an agent stopped with an error. Check its chat before resuming.");
  for (const name of ["pausedFailed", "pausedStopped"] as const) assert.equal(holdSuperseded(CHORES[name](), { agentId: "main-agent", turnId: "t2" }), true, `${name} still lifts on a newer turn`);
});

test("a gone chat keeps its recovery step; waits and refusals say agent and message", () => {
  const gone = CHORES.gone();
  assert.equal(plainHeaderLine(gone, clock).text, "This agent's chat is gone, so Follow-up can't send to it. Start a new agent in this workspace to continue.");
  assert.match(headerLine(gone, clock).text, /^The main agent's conversation no longer exists/);
  assert.equal(plainViewLine(batchView(CHORES.repairQueued(), clock)!), "1 repair queued · sends when the agent's turn ends, so it isn't interrupted");
  assert.equal(plainViewLine(batchView(CHORES.repairSent(), clock)!), "The agent is working on 1 repair");
  const behind = drawn(needsYou(CHORES.repairQueuedBehind(), clock).find(i => i.kind === "send")!) as { blocker: string };
  assert.equal(behind.blocker, "Another message is still open");
  const refused = (f: () => unknown) => { try { f(); } catch (e) { return plainText((e as Error).message); } return null; };
  const spent = CHORES.finishUncertainSpent();
  assert.equal(refused(() => controlWorkspace({ version: 1, workspaces: [spent] }, { workspaceId: spent.id, retryBatchId: "completion-uncertain" }, clock)), "Three delivery attempts were made. Resolve this message with the agent.");
  const queued = CHORES.finishAnswered(); queued.batches.push(batch({ ...finishTask }, "pending", { id: "other" }));
  assert.equal(refused(() => controlWorkspace({ version: 1, workspaces: [queued] }, { workspaceId: queued.id, retryBatchId: "completion-completed" }, clock)), "A message is already queued or with the agent.");
  for (const [raw, words] of [
    ["Resolve the outstanding batch before sending another", "Resolve the outstanding message before sending another"],
    ["This batch has changed or resolved; refresh the queue", "This message has changed or resolved; refresh the queue"],
    ["This batch cannot be retried.", "This message cannot be retried."],
    ["Main agent is unavailable or moved to another workspace", "The agent is unavailable or moved to another workspace"],
    ["Main agent needs recovery", "The agent needs recovery"],
    ["Main agent is waiting for a permission or answer", "The agent is waiting for a permission or answer"],
    ["Smart Session is compacting the main agent", "Smart Session is compacting the agent"],
    ["didn't send: sends when Session Guard resumes the main agent · tries again shortly", "didn't send: sends when Session Guard resumes the agent · tries again shortly"],
    ["Sends once the main agent's permission prompt is answered", "Sends once the agent's permission prompt is answered"],
    ["the main agent's conversation is gone", "the agent's chat is gone"],
  ]) assert.equal(plainText(raw!), words);
  assert.equal(plainText("Ask the main agent about the batch job"), "Ask the main agent about the batch job", "unrecognised text passes through");
});

test("send toasts: the check's real state, and a missing record is never called sent", () => {
  const of = (state: string, kind: "finish" | "repair" = "finish") => sendToast({ state, result: "", tasks: [{ kind: kind === "finish" ? "completion" : "conflict" }] } as never);
  assert.deepEqual(of("sending"), { text: "Sending the check", variant: "info" });
  assert.deepEqual(of("sent"), { text: "Check sent, waiting for confirmation", variant: "success" });
  assert.deepEqual(of("completed"), { text: "Check sent", variant: "success" });
  assert.deepEqual(of("pending"), { text: "Queued. It goes out when the agent is free.", variant: "info" });
  assert.deepEqual(of("uncertain"), { text: "Delivery wasn't confirmed. Check the agent before retrying.", variant: "warning" });
  assert.deepEqual(of("sent", "repair"), { text: "Sent to the agent", variant: "success" });
  assert.deepEqual(sendToast({ state: "sent", result: "", tasks: [{ kind: "conflict" }] } as never, "Migration rollout"), { text: "Sent to Migration rollout", variant: "success" });
  assert.deepEqual(sendToast(undefined), { text: "Send requested", variant: "info" });
});

test("row menu, activity, view headers, briefs and the chat label", () => {
  const menu = (w: Workspace) => flatItems(rowMenu({ s: { key: "ws:workspace", agentId: "main-agent", workspaceId: "workspace", title: "Migration rollout", agent: null }, flagged: false, w, needs: needsYou(w, clock), branch: null, canAsk: false }))
    .filter(i => ["retry_batch", "send_repairs"].includes(i.action)).map(i => i.label);
  assert.deepEqual(menu(CHORES.finishQueued()), ["Ask an agent to check"]);
  assert.deepEqual(menu(CHORES.finishBlocked()), ["Queue another check"]);
  assert.deepEqual(menu(CHORES.finishBlockedSpent()), []);
  assert.deepEqual(menu(CHORES.repairBlocked()), ["Retry"]);
  assert.deepEqual(menu(CHORES.finishAnswered()), ["Ask again"]);

  const rows = (w: Workspace) => activity(w).map(a => [a.text, a.detail]);
  assert.deepEqual(rows(CHORES.finishSent()).find(r => r[0]!.startsWith("Sent")), ["Sent 1 task to the agent", "Check the workspace is finished and confirm it"]);
  assert.deepEqual(rows(CHORES.finishSettledSilent())[0], ["The check ended without an answer", "The turn ended without an acknowledgment."]);
  assert.deepEqual(rows(CHORES.finishAnswered())[0], ["The agent finished 1 task", QUOTE], "an agent's words, as written");
  assert.deepEqual(rows(base({ batches: [answered(finishTask, "completed", "The main agent declared Done.", { doneCheckOutcome: "declared" })], completion: { summary: "Shipped", declaredAt: ago(1000) } })).slice(0, 2),
    [["Confirmed finished", null], ["The agent finished 1 task", "Confirmed finished."]]);
  assert.deepEqual(rows(CHORES.repairRefused()).find(r => r[0] === "1 repair didn't finish"), undefined, "an unsettled refusal has no finished row");

  const w = CHORES.finishQueued();
  const entry = needsEntries(needsYou(w, clock), { permissions: 0, brief: null })[0]!;
  assert.deepEqual([needLook(entry).word, needLook(entry).state], ["Not yet confirmed finished", "not yet confirmed finished"]);
  assert.equal(sectionSummary("needs", w, clock, { rows: [], needs: needsYou(w, clock), cards: [], links: 0, permissions: 0, brief: null }).state, "not yet confirmed finished");

  const home = buildHome({ rows: [], tracked: [w], paseo: [], now: clock });
  const pane = briefPane({ model: home, rows: [], tracked: [w], now: clock });
  assert.equal(pane.headline, "Start with Migration rollout. It's not yet confirmed finished: an agent can check.");
  const today = dailyBrief({ model: home, pane, nobody: [], meetings: null, now: clock, timeZone: "UTC" }).today[0]!;
  assert.deepEqual([today.why, today.tool], ["Not yet confirmed finished · An agent can check and confirm it", "declare_done"], "plain words, the same lookup");
  const docs = homeSearchDocs({ model: home, paseo: [], tracked: [w] })[0]!;
  assert.ok(docs.fields.some(f => f.text === "An agent can check and confirm it"), "search reads what the row shows");

  assert.equal(senderLabel(messageSender("Follow-up batch b-7\n- Fix CI on acme/app#12")), "Follow-up message");
});

test("the GitHub page's line reads the row's drawn words", () => {
  const idle = { status: "idle", pendingPermissions: [] };
  assert.equal(browserWorkspaceState(CHORES.finishQueued(), idle, clock).state, "Needs you · Not yet confirmed finished");
  assert.equal(browserWorkspaceState(CHORES.person(), idle, clock).state, "Needs you · Blocked");
  assert.equal(browserWorkspaceState(CHORES.gone(), idle, clock).state.includes("main agent"), false);
});

test("visual duplicate suppression compares the drawn words on both sides", () => {
  const w = CHORES.finishBlocked(); const items = needsYou(w, clock);
  const echoed = echoedItems(items.map(drawn), drawnHead(workspaceHeadline(items)!), null);
  assert.deepEqual([...echoed], ["retry:completion-blocked"]);
});

// ---------- the Overseer ----------

const hook = async () => { process.env.FOLLOW_UP_HOOK_IMPORT = "1";
  // @ts-expect-error plain JS hook, generated into hook-source.ts
  return import("../server/agent-hook.mjs") as Promise<{ overseerDigest: (file: unknown, seen: unknown, now?: number) => { text: string } }>; };

test("Overseer: raw hashes and routing are the base's; the digest and inbox read plain words", async () => {
  const { overseerDigest } = await hook();
  const rows = workstreams({ rows: [], tracked: tracked(), paseo: [], now: clock });
  const file = digestFile("overseer", rows, clock);
  assert.equal(file.hash, was.digest.hash);
  assert.deepEqual(Object.fromEntries(file.rows.map(r => [r.id, r.hash])), was.digest.rows);
  const line = (id: string) => file.rows.find(r => r.id === id)!.line;
  assert.match(line("ws-finishQueued"), /asks: Not yet confirmed finished: An agent can check and confirm it/);
  assert.match(line("ws-finishSent"), /Check sent, waiting for confirmation/);
  assert.match(line("ws-repairSent"), /The agent is working on 1 repair/);
  assert.match(line("ws-person"), /asks: Blocked: An agent says it can't fix the conflicts/);
  // Nothing changed for the Overseer: a hook that saw the base digest reports no change.
  const seen = { agentId: "overseer", rows: was.digest.rows };
  assert.match(overseerDigest(file, seen, clock).text, /No other changes since your last turn\./);
  // A real change still shows.
  const moved = digestFile("overseer", workstreams({ rows: [], tracked: tracked().map(w => w.id === "ws-finishSent" ? { ...w, batches: CHORES.finishAnswered().batches, doneCheckResult: CHORES.finishAnswered().doneCheckResult } : w), paseo: [], now: clock }), clock);
  assert.match(overseerDigest(moved, seen, clock).text, /Changed since your last turn \(1\):\n- \[\w+\] finishSent · Not confirmed finished · /);
  // Routing still scores the data's words.
  assert.equal(rows.find(r => r.workspaceId === "ws-finishQueued")!.ask, "Ready to finish: Ask the main agent to check and declare Done");
  assert.deepEqual(scoreCandidates("declare", rows, clock).map(c => c.workspaceId).includes("ws-finishQueued"), true);
  // The workstreams tool's page reads like the digest.
  const page = pageRows(rows, { size: 100 }).rows as { workspaceId: string; ask?: string | null; plain?: unknown }[];
  assert.equal(page.find(r => r.workspaceId === "ws-finishQueued")!.ask, "Not yet confirmed finished: An agent can check and confirm it");
  assert.equal(page.some(r => "plain" in r), false);
});

// ---------- quoted, unproven and the developer's own words ----------

const finishedRow = (): InboxRow => ({ agentId: "main-agent", workspaceId: "workspace", title: "Main", workspaceTitle: "Migration rollout", multiRoot: false, status: "idle", delegatedFrom: null, resumesAt: null,
  lastActivityAt: ago(60_000), needs: { reasons: [{ reason: "finished", at: ago(60_000), detail: "Finished", dedupeKey: "finished" }], since: ago(60_000) }, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null });
const settledCheck = (reason: string, patch: Partial<Workspace["batches"][number]> = {}) => base({ batches: [answered(finishTask, "completed", reason, patch)], doneCheckResult: { batchId: "completion-completed", reason } });

test("a reason on a Home row keeps the PR number the row's chip also names", () => {
  const said = "Do not deploy #1";
  for (const [w, line] of [[settledCheck(said, { doneCheckOutcome: "acknowledged" }), `Not confirmed finished · The agent's words: ${said}`], [settledCheck(said), `Not confirmed finished · ${said}`]] as const) {
    const row = buildHome({ rows: [finishedRow()], tracked: [w], paseo: [], now: clock }).byKey.get("agent:main-agent")!;
    assert.match(row.pr!.label, /^#1\b/, "the row's chip names the PR");
    assert.equal(drawnRow(row).line, line);
    assert.equal(row.line, "Done not declared · Do not deploy", "the data's line is the base's");
  }
});

test("a result reads Confirmed finished only where the record shows a declaration", () => {
  const SAID = "The main agent declared Done.";
  const details = (w: Workspace) => activity(w).filter(a => a.key.startsWith("done:") || a.key.startsWith("stopped:")).map(a => a.detail);
  assert.deepEqual(details(base({ batches: [answered(conflictTask, "completed", SAID)] })), [SAID], "an ordinary repair's answer");
  const legacy = settledCheck(SAID);
  assert.equal(plainDoneLine(legacy), `Not confirmed finished · ${SAID}`, "an older record: as stored, nobody's quotation");
  assert.equal(plainDoneLine({ ...legacy, batches: [] }), `Not confirmed finished · ${SAID}`, "a paged-out record");
  assert.deepEqual(details(legacy), [SAID]);
  const quoted = settledCheck(SAID, { doneCheckOutcome: "acknowledged" });
  assert.equal(plainDoneLine(quoted), `Not confirmed finished · The agent's words: ${SAID}`);
  assert.deepEqual(details(quoted), [SAID]);
  assert.equal(shown(base({ prs: [merged()], batches: [batch(finishTask, "uncertain", { result: SAID })] }), "retry").detail, SAID, "a stuck check was never declared");
  const OLD = "The main agent verified completion directly before this check was sent.";
  assert.deepEqual(details(base({ batches: [answered(conflictTask, "completed", OLD)] })), [OLD]);
  assert.equal(plainDoneLine(settledCheck(OLD)), `Not confirmed finished · ${OLD}`);
  // The evidence: a check cancelled before it went out, because Done was declared.
  const unsent = (result: string) => sendToast(batch(finishTask, "cancelled", { result, sentAt: null }));
  assert.deepEqual(unsent(SAID), { text: "Confirmed finished.", variant: "error" });
  assert.deepEqual(unsent(OLD), { text: "An agent confirmed it before this check was sent.", variant: "error" });
  assert.deepEqual(sendToast(answered(conflictTask, "blocked", "Another batch is still open")), { text: "Another batch is still open", variant: "error" }, "an answer in a send's reply is the agent's");
});

test("a pause of the developer's own is drawn as written, wherever it is drawn or refused", () => {
  const own = "For the manual, quote: Another batch is still open";
  const w = base({ hold: own });
  for (const [view, v] of views(w)) assert.equal(shown(v, "hold").detail, own, view);
  assert.equal(drawnHead(workspaceHeadline(needsYou(w, clock))!).line, own);
  assert.equal(drawnRow(buildHome({ rows: [], tracked: [w], paseo: [], now: clock }).byKey.get("ws:workspace")!).line, own);
  const asked = settledCheck("x"); asked.hold = own;
  assert.throws(() => controlWorkspace({ version: 1, workspaces: [asked] }, { workspaceId: asked.id, retryBatchId: "completion-completed" }, clock), (e: Error) => plainText(e.message) === own);
  for (const quoting of [own, "The README says Resolve this batch with the main agent.", "Note: You stopped the main agent. Resume follow-up when ready."]) assert.equal(plainText(quoting), quoting);
  // Follow-up's own composed lines still read plainly.
  assert.equal(plainText("Delivery was interrupted. Check the assigned agent before retrying this batch."), "Delivery was interrupted. Check the assigned agent before retrying this message.");
  assert.equal(shown(CHORES.pausedStopped(), "hold").detail, "Paused: you stopped an agent. Resume when you're ready.");
  const older = base({ hold: "You stopped the main agent. Resume follow-up when ready." });
  assert.equal(shown(older, "hold").detail, "Paused: you stopped an agent. Resume when you're ready.", "an older release's stop pause kept no record of the turn");
});

test("a message that didn't go out reads its reason plainly and keeps the rest", () => {
  const message = (state: "queued" | "failed", reason: string) => base({ undelivered: [{ id: "m1", state, reason, agentTitle: "Docs", at: ago(60_000) }] as never });
  assert.equal(shown(message("queued", "Main agent needs recovery"), "message").detail, "The agent needs recovery. Follow-up keeps retrying; Retry tries now, Cancel drops it.");
  assert.equal(shown(message("failed", "Main agent needs recovery"), "message").detail, "The agent needs recovery Check the agent's chat, then Retry.");
});

test("Undo's toast rewords only a title Follow-up wrote", () => {
  const w = base({ dismissed: [{ key: "decision:gone", print: "p", title: "Waiting for the main agent to declare Done", at: ago(1000), by: "developer" }] });
  assert.equal(undoDismissItem(w, "decision:gone", DEVELOPER).name, '"Waiting for the main agent to declare Done"');
  const mine = base({ dismissed: [{ key: "retry:gone", print: "p", title: "The Done check didn't go through", at: ago(1000), by: "developer" }] });
  assert.equal(undoDismissItem(mine, "retry:gone", DEVELOPER).name, '"Not confirmed finished: the check didn\'t go through"');
});

test("a message still going out is never called sent or in the agent's hands", () => {
  const sending = base({ batches: [batch(conflictTask, "sending")] });
  assert.equal(plainViewLine(batchView(sending, clock)!), "Sending 1 repair to the agent");
  assert.deepEqual(plainAgentCardLine(sending, clock), { title: "Sending to the agent", line: "Sending 1 repair to the agent" });
  assert.equal(plainLive(sending, clock).text, "Sending 1 repair to the agent");
  assert.equal(drawnRow(buildHome({ rows: [], tracked: [sending], paseo: [], now: clock }).byKey.get("ws:workspace")!).line, "Sending 1 repair to the agent");
  assert.deepEqual(plainAgentCardLine(CHORES.finishSending(), clock), { title: "Sending to the agent", line: "Sending the check" });
  assert.deepEqual(sendToast(sending.batches[0]), { text: "Sending to the agent", variant: "info" });
  assert.deepEqual(sendToast(sending.batches[0], "Migration rollout"), { text: "Sending to Migration rollout", variant: "info" });
});

test("search highlights the words a chore row draws, without repeating them under a label", () => {
  const w = CHORES.finishQueued();
  const model = buildHome({ rows: [], tracked: [w], paseo: [], now: clock });
  const results = homeSearchResults(indexDocs(homeSearchDocs({ model, paseo: [], tracked: [w] })), "can check and confirm", { now: clock });
  const entries = listEntries({ model, closed: new Set(), openProjects: new Set(), pages: {}, results, touch: false } as never);
  const hit = entries.flatMap(e => e.type === "result" ? [e.hit] : [])[0]!;
  assert.ok(hit.lineRanges?.length, "highlighted in the row's own line");
  assert.equal(hit.via, null, "no second excerpt of the same line");
});

// ---------- the sweep ----------

const BANNED = /main agent|declares? done|\bbatch|delta review/i;
/** Follow-up's own words: quoted text aside (an agent's after the label or shown unlabelled, and a hold of the developer's own). */
const own = (s: string) => s.split("The agent's words:")[0]!.split(QUOTE).join("").split("Waiting for the batch window to close").join("");

function drawnTexts(w: Workspace | ListWorkspace): [string, string][] {
  const out: [string, string][] = [];
  const add = (where: string, ...texts: (string | null | undefined)[]) => { for (const t of texts) if (t) out.push([where, t]); };
  const items = needsYou(w, clock);
  for (const i of items) {
    const d = drawn(i) as NeedItem & { detail?: string; blocker?: string | null };
    add(`item ${i.kind}`, d.title, d.detail, d.blocker);
    const h = drawnHead(workspaceHeadline([i])!); add(`headline ${i.kind}`, h.label, h.word, h.line);
  }
  if (items.length) { const h = drawnHead(workspaceHeadline(items)!); add("headline", h.label, h.word, h.line); }
  for (const e of needsEntries(items, { permissions: 0, brief: null })) { const l = needLook(e); add("reader", l.word, l.state); }
  add("live", plainLive(w, clock).text); add("header", plainHeaderLine(w, clock).text);
  const view = batchView(w, clock); if (view) add("batch line", plainViewLine(view));
  const card = plainAgentCardLine(w, clock); if (card) add("agent card", card.title, card.line);
  add("done line", plainDoneLine(w), plainFinishLine(w, clock));
  const sending = sendingOf(w, clock); if (sending) { const s = plainSending(sending, w, clock); add("sending", s.line, s.why); }
  for (const a of activity(w)) add("activity", a.text, a.detail);
  const home = buildHome({ rows: [], tracked: [w as Workspace], paseo: [], now: clock });
  for (const s of home.byKey.values()) { const d = drawnRow(s); add("home", d.word, d.line, d.lead?.text); }
  add("brief", briefPane({ model: home, rows: [], tracked: [w as Workspace], now: clock }).headline);
  for (const r of digestFile("overseer", workstreams({ rows: [], tracked: [w as Workspace], paseo: [], now: clock }), clock).rows) add("digest", r.line);
  for (const i of flatItems(rowMenu({ s: { key: "ws:workspace", agentId: "main-agent", workspaceId: "workspace", title: "t", agent: null }, flagged: false, w: w as never, needs: items, branch: null, canAsk: false }))) if (i.action !== "make_main") add("menu", i.label);
  return out;
}

test("sweep: across the chore states and their agent states, Follow-up's own words never use the old terms", () => {
  const stored = ["Delivery was interrupted. Check the assigned agent before retrying this batch.", "Resolve this batch with the main agent."];
  const agents: Partial<Workspace>[] = [{}, { runtimeBusy: true, mainBusy: "turn" }, { backgroundBusy: true, mainBusy: "jobs" }, { mainBusy: "permission", runtimeReason: "Main agent is waiting for a permission or answer" },
    { mainBusy: "guard", runtimeReason: "Waiting for Session Guard to resume this workspace" }, { mainBusy: "compacting", runtimeBusy: true, runtimeReason: "Smart Session is compacting the main agent" },
    { runtimeReason: "Main agent needs recovery" }, { runtimeReason: "Main agent is unavailable or moved to another workspace" }, { sendWait: "stale" }, { enable_auto_sends: false }, { hold: "The main agent's turn failed. Check it before resuming follow-up.", interruption: { turnId: "t", at: ago(1), kind: "failed" } },
    { completion: { summary: "Shipped", declaredAt: ago(1000) } }];
  const failures = new Set<string>();
  let n = 0;
  for (const name of chores) for (const patch of agents) {
    const w = { ...CHORES[name](), ...patch };
    for (const [view, v] of views(w)) for (const [where, text] of drawnTexts(v)) { n++; if (BANNED.test(own(text))) failures.add(`${name} ${view} ${where}: ${text}`); }
  }
  // Legacy strings older releases stored on a check or a repair.
  for (const result of stored) for (const make of [finishTask]) {
    const w = base({ prs: [merged()], batches: [batch(make, "uncertain", { result })] });
    for (const [where, text] of drawnTexts(w)) if (BANNED.test(own(text))) failures.add(`legacy ${where}: ${text}`);
  }
  assert.ok(n > 5_000, `the sweep read ${n} strings`);
  assert.deepEqual([...failures].slice(0, 20), []);
});

