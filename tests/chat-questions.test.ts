import { followChatItem } from "../shared/moments";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextRequests } from "../server/context-requests";
import { ANSWER_LINES, askingLine, capturedChatAnswer, clampsAnswer, landedOnScreen, noteQuestionNext, plainQuestion, questionSource, unreadAnswer } from "../shared/your-questions";
import { stepOf } from "../shared/turn";
import { TOOL_PRESENTATION, followTimelineItem, createMomentLedger, type TimelineToolCall } from "../shared/chat";
import * as mcp from "../server/mcp.mjs";
import { rm, trackPersistence } from "./support/store-temp-dir";
process.env.FOLLOW_UP_HOOK_IMPORT = "1";
const text = await import("../shared/agent-text.mjs");

// your-question-always-gets-its-answer (invariant 124), the developer's chat questions: the agent records a question
// the developer asked it in chat with note_question, the row reads Asking, and the answer lands as for any question
// (context_reply, else turn-end capture anchored on the developer's message). 2026-11-28, the developer: "I want most
// of the questions there to appear naturally."

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), "chat-questions-"));
  let now = Date.parse("2026-11-28T10:00:00.000Z");
  const store = trackPersistence(directory, new ContextRequests(directory, () => now));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { store, tick: (ms: number) => { now += ms; } };
}
const dev = (t: string) => ({ type: "user_message", text: t });
const said = (t: string) => ({ type: "assistant_message", text: t });
const noted = { type: "tool_call", name: "mcp__paseo__follow_note_question", status: "completed" };
const ASKED = "How do you think we should handle hotfixes? How do the other repos do it?";

test("note_question records the developer's question at once: via chat, owed by the caller, delivered, Asking", async t => {
  const { store } = await fixture(t);
  const { request, already } = await store.note({ workspaceId: "w1", agentId: "a1", question: `  ${ASKED}  ` });
  assert.equal(already, false);
  assert.equal(request.via, "chat");
  assert.equal(request.by, "developer", "the developer asked it; the agent only wrote it down");
  assert.equal(request.askedOf, "a1");
  assert.equal(request.cardKey, null);
  assert.equal(request.ask, ASKED);
  assert.equal(request.state, "asking");
  assert.ok(request.deliveredAt, "it is already in the agent's chat: the next turn end settles it");
  assert.equal(questionSource(request), "asked in chat");
});

test("one row per message: a second call in the same turn returns the first and may sharpen its words", async t => {
  const { store } = await fixture(t);
  const a = await store.note({ workspaceId: "w1", agentId: "a1", question: "How should we handle hotfixes" });
  const b = await store.note({ workspaceId: "w1", agentId: "a1", question: ASKED });
  assert.equal(b.already, true);
  assert.equal(b.request.id, a.request.id);
  assert.equal(b.request.ask, ASKED);
  assert.equal((await store.list()).length, 1);
});

test("no doubles with /ask or the field: a question already delivered to the agent is returned, not copied", async t => {
  const { store } = await fixture(t);
  const asked = (await store.ask({ workspaceId: "w1", agentId: "a1", cardKey: null, card: "", target: "agent", ask: "Why 30 s?", via: "slash" }, "developer", "a1")).request;
  await store.delivered(asked.id, "2026-11-28T10:00:00.000Z");
  const r = await store.note({ workspaceId: "w1", agentId: "a1", question: "Why 30 s?" });
  assert.equal(r.already, true);
  assert.equal(r.request.id, asked.id);
  assert.equal((await store.list()).length, 1);
  // A question still queued (not in this chat yet) is a different message: the chat question gets its own row.
  const queued = (await store.ask({ workspaceId: "w1", agentId: "a2", cardKey: null, card: "", target: "agent", ask: "Later?", via: "field" }, "developer", "a2")).request;
  const other = await store.note({ workspaceId: "w1", agentId: "a2", question: "Now?" });
  assert.notEqual(other.request.id, queued.id);
});

test("turn-end capture of a chat question: the agent's last message after the developer's message", async t => {
  const { store, tick } = await fixture(t);
  const { request } = await store.note({ workspaceId: "w1", agentId: "a1", question: ASKED });
  tick(1000);
  await store.turnEnded("a1", [dev("Earlier"), said("Old reply"), dev(`${ASKED} What do you think?`), noted, said("Looking."), said("**Cut** a hotfix branch from the deployed tag.")]);
  const r = (await store.get(request.id))!;
  assert.equal(r.state, "chat");
  assert.equal(r.answer, "Cut a hotfix branch from the deployed tag.");
  assert.ok(unreadAnswer(r));
});

test("capturedChatAnswer anchors on the developer's message before note_question, never Follow-up's own text", () => {
  const items = [dev("How do we ship hotfixes?"), noted, said("Answer one."), dev("Your question (ctx-1a2b3c4d) · answer with context_reply:\nOther"), said("Other answer.")];
  assert.equal(capturedChatAnswer(items), "Other answer.", "the last reply after the anchor");
  assert.equal(capturedChatAnswer([said("Before"), dev("Why?"), said("Because.")]), "Because.", "no tool call in the items: the last developer message anchors");
  assert.equal(capturedChatAnswer([dev("Why?")]), null);
  assert.equal(capturedChatAnswer(null), null);
});

test("chat capture keeps a Codex reply's whole final message, without Paseo's boundary between Codex messages", () => {
  const B = "\n\n---\n\n";
  const items = [dev("Which queue does the nightly export use?"), noted, said("Let me look at the export job."), { type: "tool_call", name: "shell", status: "completed" },
    said(`${B}The nightly export uses the low-priority queue, capped at 4 workers.`), said(`${B}Moving it needs only the queue name in jobs/export.ts.`)];
  assert.equal(capturedChatAnswer(items), "The nightly export uses the low-priority queue, capped at 4 workers.\n\nMoving it needs only the queue name in jobs/export.ts.");
});

test("a recorded chat question drops a leading 'Also,' or similar, never a word of the question itself", async t => {
  assert.equal(plainQuestion("Also, why does the cache expire after 90 minutes?"), "Why does the cache expire after 90 minutes?");
  assert.equal(plainQuestion("and also how do we roll it back?"), "How do we roll it back?");
  assert.equal(plainQuestion("By the way: is the staging copy still used?"), "Is the staging copy still used?");
  for (const kept of ["Also known as the blue build, is it still shipped?", "Andromeda or Vega: which name is free?", "Soon or later?", "Also"]) assert.equal(plainQuestion(kept), kept);
  const { store } = await fixture(t);
  assert.equal((await store.note({ workspaceId: "w1", agentId: "a1", question: "Also, which region serves the demo tenant?" })).request.ask, "Which region serves the demo tenant?");
});

test("a final message that covers more than the question: context_reply with just the answer wins over capture", async t => {
  const { store, tick } = await fixture(t);
  const { request } = await store.note({ workspaceId: "w1", agentId: "a1", question: "Why 30 s?" });
  await store.reply(request.id, "a1", "The gateway retries for 60 s on its side.");
  tick(1000);
  await store.turnEnded("a1", [dev("Fix the test, push, and why 30 s?"), noted, said("Pushed #12. Test fixed. And 30 s because the gateway retries for 60 s.")]);
  assert.equal((await store.get(request.id))!.answer, "The gateway retries for 60 s on its side.");
});

test("D3: an unread chat answer clears when the developer writes again in that chat, never in the turn it was asked", async t => {
  const { store, tick } = await fixture(t);
  const { request } = await store.note({ workspaceId: "w1", agentId: "a1", question: "Why 30 s?" });
  await store.reply(request.id, "a1", "Because the gateway retries.");
  tick(1000);
  await store.turnEnded("a1", [dev("Why 30 s?"), noted, said("Because the gateway retries.")]);
  assert.ok(unreadAnswer((await store.get(request.id))!), "the turn that asked it doesn't read it");
  tick(60_000);
  // A turn Follow-up started (a batch) is not the developer writing.
  await store.turnEnded("a1", [dev("Follow-up batch fb-123 · 1 task"), said("Done.")]);
  assert.ok(unreadAnswer((await store.get(request.id))!));
  tick(60_000);
  await store.turnEnded("a1", [dev("Ok, do that."), said("On it.")]);
  const r = (await store.get(request.id))!;
  assert.equal(unreadAnswer(r), false);
  assert.ok(r.readAt);
  // Only chat questions: a /ask answer still waits for Done.
});

test("an answer that lands while its agent's chat is on screen counts as read at once; one that landed before doesn't", () => {
  // 2026-11-28, Tom on #387: "an answer that lands while that agent's chat is on screen counts as read at once."
  // The client knows the focused chat (Paseo's focused composer) and saw the row asking before; no clocks.
  const r = { via: "chat" as const, state: "chat" as const, readAt: null };
  assert.equal(landedOnScreen("asking", r, true), true);
  assert.equal(landedOnScreen("asking", r, false), false, "not on screen: D3 holds (unread until the next message)");
  assert.equal(landedOnScreen(undefined, r, true), false, "first seen already answered: it landed while the chat was away");
  assert.equal(landedOnScreen("chat", r, true), false, "already answered when last seen");
  assert.equal(landedOnScreen("asking", { ...r, readAt: "2026-11-28T10:00:06.000Z" }, true), false, "already read");
  assert.equal(landedOnScreen("asking", { ...r, state: "asking" }, true), false);
  assert.equal(landedOnScreen("asking", { ...r, state: "withdrawn" }, true), false);
  // Only chat questions: a /ask or field answer was asked away from the chat and waits for Done.
  assert.equal(landedOnScreen("asking", { ...r, via: "field", state: "answered" }, true), false);
});

test("seen: the developer's chat on screen reads a chat answer; agents and other questions are refused", async t => {
  const { store, tick } = await fixture(t);
  const { request } = await store.note({ workspaceId: "w1", agentId: "a1", question: "Why 30 s?" });
  await assert.rejects(store.seen(request.id), /still asking/);
  await store.reply(request.id, "a1", "Because the gateway retries.");
  tick(1000);
  const r = await store.seen(request.id);
  assert.equal(unreadAnswer(r), false);
  const field = (await store.ask({ workspaceId: "w1", agentId: "a1", ask: "And the backoff?", via: "field", target: "agent", cardKey: null } as never, "developer", "a1")).request;
  await store.reply(field.id, "a1", "None.");
  await assert.rejects(store.seen(field.id), /asked in a chat/);
});

test("a chat answer on the card clamps to 3 lines behind Read all; other answers show whole", () => {
  assert.equal(ANSWER_LINES, 3);
  assert.equal(clampsAnswer({ via: "chat", answer: "Because the gateway retries." }), true);
  assert.equal(clampsAnswer({ via: "chat", answer: null }), false);
  assert.equal(clampsAnswer({ via: "field", answer: "Because." }), false);
});

test("the asking line and the answered line read 'in chat', same order in both states", () => {
  const now = Date.parse("2026-11-28T10:00:30.000Z");
  const r = { via: "chat" as const, askedAt: "2026-11-28T10:00:00.000Z", deliveredAt: "2026-11-28T10:00:00.000Z" };
  assert.equal(askingLine(r, now, false), "Asking · in chat · just now");
  assert.equal(askingLine({ ...r, via: "field" }, now, true), "Asking · sent just now · the agent is mid-turn");
  assert.equal(askingLine({ ...r, via: "field", deliveredAt: null }, now, false), "Asking · queued just now");
});

test("the chat shows the question as one card, kept in Your questions (invariant 195)", () => {
  assert.equal(TOOL_PRESENTATION.note_question, "moment");
  const call = (status: TimelineToolCall["status"], error: unknown = null): TimelineToolCall => ({ type: "tool_call", callId: "c1", name: "mcp__paseo__follow_note_question", status, error,
    detail: { type: "unknown", input: { question: ASKED }, output: { content: [{ type: "text", text: JSON.stringify({ requestId: "ctx-1a2b3c4d" }) }] } } });
  const item = followChatItem(call("completed"), createMomentLedger())!;
  assert.equal(item.kind, "moment");
  assert.deepEqual(item.data, { kind: "chat-question", requestId: "ctx-1a2b3c4d", question: ASKED });
  // A refusal (an untracked workspace) stays Paseo's own failed tool call, with its reason, like every moment's.
  assert.equal(followChatItem(call("failed", "Follow-up doesn't track this workspace"), createMomentLedger()), undefined);
});

test("main agents and contributors list note_question; untracked and recovery agents don't; the line is in both texts", () => {
  const names = (...a: boolean[]) => mcp.toolList(...a).map(t => t[0]);
  assert.ok(names(false, false, true, false, true).includes("note_question"), "main");
  assert.ok(names(false, true, true, false, true).includes("note_question"), "contributor");
  assert.ok(!names(false, false, true, true, true).includes("note_question"), "untracked root: no board");
  assert.ok(!names(true, false, false, false, false).includes("note_question"), "recovery");
  for (const contributor of [false, true]) assert.match(text.workspaceText({ contributor, workflow: undefined, native: true, clientEntry: "x", bridge: "y" }), /call follow_note_question first with their words/);
  const tool = mcp.tools.find(t => t[0] === "note_question")!;
  assert.match(tool[1], /reply says how to hand in the answer/);
  // The harness (2026-11-28): with the rule only in the tool text, 3/3 mixed turns kept a status report as the answer.
  // The reply says it where the agent acts: just the answer, through context_reply, before the turn ends.
  assert.match(noteQuestionNext("ctx-1a2b3c4d"), /call context_reply \{requestId: "ctx-1a2b3c4d", text\} with just the answer/);
});

test("the panel's Chat section reads a Follow-up tool as its chat row does, never the raw tool name", () => {
  const step = stepOf({ type: "tool_call", name: "mcp__paseo__follow_note_question", status: "completed", detail: { type: "unknown", input: { question: ASKED } } } as never);
  assert.equal(step.verb, "Added to Your questions");
  assert.equal(step.icon, "MessageSquareReply", "Your questions' own icon, not the agent's question to you");
  assert.equal(stepOf({ type: "tool_call", name: "mcp__paseo__follow_note_question", status: "running" } as never).verb, "Adding to Your questions…");
  assert.match(stepOf({ type: "tool_call", name: "paseo.follow_register_pr", status: "completed", detail: { type: "unknown", input: { repo: "example/app", number: 12 } } } as never).verb, /^Registered app #12/);
});
