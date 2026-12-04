// plain-words-are-drawn-never-stored on screen: the real Needs-you rows, Catch up's card words and More context under
// the native stand-in. Each state's exact words, buttons, accessibility names and hints, and what the click's toast says.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createElement as ce } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { testQueryClient } from "./support/query-client";
import { until } from "./support/until";
import { needsYou } from "../shared/attention";
import { clock } from "./fixtures";
import { CHORES, QUOTE, type Chore } from "./support/chore-words";
import type { Workspace } from "../shared/model";
const createElement = (type: unknown, props: unknown, ...kids: unknown[]) => ce(type as never, props as never, ...(kids as never[]));

register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: Record<string, any>; children: (Node | string)[] };
type Rendered = { root: Node & { findAll(f: (n: Node) => boolean): Node[] }; unmount(): void };
const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => Rendered; act: (f: () => Promise<void> | void) => Promise<void> };
const { rpc, rpcCalls } = await import("./support/native/plugin-client.mjs" as string) as { rpcCalls: { name: string; input: Record<string, unknown> }[]; rpc: { reply: (name: string, input: unknown) => unknown } };
const { toasts } = await import("./support/native/plugin-ui.mjs" as string) as { toasts: string[] };
const colors = new Proxy({}, { get: () => "#888888" });
const theme = new Proxy({ colors }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : colors) }) as never;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const clients: { clear(): void }[] = [];
const mounted: Rendered[] = [];
// A failed assertion leaves its tree mounted, with its timers: unmount whatever is left, so the file always ends.
test.afterEach(async () => { for (const r of mounted.splice(0)) await act(() => { try { r.unmount(); } catch { /* already gone */ } }); });
test.after(() => { for (const c of clients) c.clear(); });

async function render(element: unknown): Promise<Rendered> {
  const client = testQueryClient({ defaultOptions: { queries: { retry: false } } }); clients.push(client);
  let r!: Rendered;
  const orig = console.error; console.error = () => {};
  try { await act(() => { r = create(createElement(QueryClientProvider, { client }, element)); }); } finally { console.error = orig; }
  mounted.push(r);
  return r;
}
const textOf = (n: Node | string): string => typeof n === "string" ? n : n.children.map(textOf).join("");
/** Every line of text drawn, and every control's name and hint. */
function read(r: Rendered) {
  const text = r.root.findAll(n => n.type === "Text").map(textOf).filter(Boolean);
  const controls = r.root.findAll(n => typeof n.type === "string" && typeof n.props.onPress === "function" && !!n.props.accessibilityLabel);
  return { text, labels: controls.map(c => String(c.props.accessibilityLabel)), hints: controls.map(c => String(c.props.accessibilityHint ?? "")).filter(Boolean),
    press: async (label: string) => { const c = controls.find(c => c.props.accessibilityLabel === label); assert.ok(c, `a control named ${label}: ${controls.map(c => c.props.accessibilityLabel)}`); const before = toasts.length; await act(async () => { c.props.onPress(); await until(() => toasts.length > before, `a toast after ${label}`); }); } };
}
const BANNED = /main agent|declares? done|\bbatch|delta review/i;
const own = (lines: string[]) => lines.map(s => s.split("The agent's words:")[0]!.split(QUOTE).join("")).filter(s => BANNED.test(s));

async function rows(name: Chore, compact = false, w: Workspace = CHORES[name]()) {
  const { NeedsYouList } = await import("../client/needs-you");
  const r = await render(createElement(NeedsYouList, { workspace: w, theme, compact, now: clock, actions: { openAgent: () => {}, openPr: () => {} } }));
  return { r, ...read(r), w };
}
const buttons = (labels: string[]) => [...new Set(labels.filter(l => !/^(Remove|Keep|Open #\d+|Pull request)/.test(l)))];

test("needs-you rows: each chore state's words and buttons", async () => {
  const expected: [Chore, string[], string[]][] = [
    ["finishQueued", ["Not yet confirmed finished", "An agent can check and confirm it"], ["Ask an agent to check"]],
    ["finishUncertain", ["Not confirmed finished: the request may not have arrived"], ["Queue another check", "Open chat"]],
    ["finishBlocked", ["An agent couldn't confirm this is finished", `The agent's words: ${QUOTE}`], ["Queue another check", "Open chat"]],
    ["finishBlockedSpent", ["An agent couldn't confirm this is finished"], ["Open chat"]],
    ["finishRefused", ["Not confirmed finished: the check didn't go through", "Follow-up couldn't record the agent's answer. Check the chat, then retry."], ["Queue another check", "Open chat"]],
    ["repairBlockedUnanswered", ["The repairs didn't finish", "The repair is blocked. Check the chat."], ["Queue the message again", "Open the agent"]],
    ["capped", ["Still open after two messages. Check the chat, then retry."], ["Retry: Conflicts on #1 are still there after 2 messages", "Open the agent"]],
    ["person", ["#1: an agent says it can't fix this", `The agent's words: ${QUOTE}`], ["Hand it back to the agent: #1: an agent says it can't fix this"]],
    ["pausedStopped", ["Follow-up is paused", "Paused: you stopped an agent. Resume follow-up when ready."], ["Resume follow-up"]],
  ];
  for (const compact of [false, true]) for (const [name, words, names] of expected) {
    const s = await rows(name, compact);
    for (const line of words) assert.ok(s.text.includes(line), `${name}: "${line}" in ${JSON.stringify(s.text)}`);
    for (const label of names) assert.ok(s.labels.includes(label), `${name}: a button "${label}" in ${JSON.stringify(buttons(s.labels))}`);
    assert.deepEqual(own([...s.text, ...s.labels, ...s.hints]), [], `${name} ${compact}`);
    if (name === "finishBlockedSpent") assert.equal(s.labels.includes("Queue another check"), false);
    await act(() => s.r.unmount());
  }
});

test("needs-you toasts: queueing a check says it waits for you; a send says the check's state; race errors read plainly", async () => {
  const prior = rpc.reply;
  try {
    const click = async (name: Chore, label: string, reply: (w: Workspace) => unknown) => {
      const w = CHORES[name]();
      rpc.reply = n => n === "follow.control" || n === "follow.send" ? reply(w) : prior(n, {});
      const s = await rows(name, false, w); toasts.length = 0; rpcCalls.length = 0;
      await s.press(label);
      await act(() => s.r.unmount());
      return toasts.slice();
    };
    assert.deepEqual(await click("finishBlocked", "Queue another check", w => w), ["Queued for you to send"]);
    assert.deepEqual(rpcCalls.map(c => [c.name, c.input.retryBatchId]), [["follow.control", "completion-blocked"]], "no new send");
    assert.deepEqual(await click("repairBlocked", "Queue the message again", w => w), ["Queued again"]);
    const sent = (state: string) => (w: Workspace) => ({ ...w, batches: w.batches.map(b => ({ ...b, state })) });
    assert.deepEqual(await click("finishQueued", "Ask an agent to check", sent("sending")), ["Sending the check"]);
    assert.deepEqual(await click("finishQueued", "Ask an agent to check", sent("sent")), ["Check sent, waiting for confirmation"]);
    assert.deepEqual(await click("finishQueued", "Ask an agent to check", w => ({ ...w, batches: [] })), ["Send requested"]);
    assert.deepEqual(await click("finishQueued", "Ask an agent to check", () => Promise.reject(new Error("Request failed: Resolve the outstanding batch before sending another requestType=x"))), ["Resolve the outstanding message before sending another"]);
    assert.deepEqual(await click("finishBlocked", "Queue another check", () => Promise.reject(new Error("This batch cannot be retried."))), ["This message cannot be retried."]);
  } finally { rpc.reply = prior; }
});

test("the Messages card and the question lines say the agent, and a Send now toast says what happened", async () => {
  const { MessagesCard } = await import("../client/messages");
  const prior = rpc.reply;
  try {
    for (const compact of [false, true]) {
      const r = await render(createElement(MessagesCard, { workspace: CHORES.repairQueued(), theme, compact, now: clock }));
      const s = read(r);
      assert.ok(s.text.some(t => t.startsWith("Next message to the agent · 1 repair · sends when the agent's turn ends, so it isn't interrupted")), JSON.stringify(s.text));
      assert.deepEqual(own([...s.text, ...s.labels, ...s.hints]), [], `messages ${compact}`);
      toasts.length = 0;
      rpc.reply = n => n === "follow.send" ? CHORES.repairSent() : prior(n, {});
      await s.press("Send 1 repair to the agent now");
      assert.deepEqual(toasts, ["Send requested"], "the reply no longer holds that record");
      await act(() => r.unmount());
    }
  } finally { rpc.reply = prior; }
});

test("Catch up's card says the same, and what it writes stays the data's", async () => {
  const { cardLabel, cardTitle, cardWord } = await import("../client/catch-up");
  const card = (name: Chore) => { const w = CHORES[name](); const item = needsYou(w, clock)[0]!; return { w, c: { key: "k", kind: "item", item, s: { key: "ws:workspace", word: "x", line: "y" } } as never }; };
  for (const [name, word, title] of [["finishBlocked", "Queue another check", "An agent couldn't confirm this is finished"], ["finishUncertainSpent", "Open chat", "Not confirmed finished: the request may not have arrived"],
    ["repairBlocked", "Retry", "The repairs didn't finish"], ["person", "Someone else", "#1: an agent says it can't fix this"], ["pausedFailed", "Paused", "Follow-up is paused"], ["finishQueued", "Send", "Not yet confirmed finished"]] as const) {
    const { w, c } = card(name);
    assert.deepEqual([cardWord(c), cardTitle(c, w)], [word, title], name);
  }
  const { w, c } = card("finishQueued");
  assert.equal(cardLabel(c, w), "Ready to finish · ask the main agent to check and declare Done", "a More context ask keeps the item's own words");
});

test("More context on a chore card asks the workspace's agent", async () => {
  const { MorePanel } = await import("../client/more-context");
  for (const compact of [false, true]) {
    const r = await render(createElement(MorePanel, { theme, compact, onClose: () => {}, onAsk: async () => {}, target: { kind: "workspace", workspaceId: "workspace" } }));
    const s = read(r);
    assert.ok(s.hints.some(h => h.startsWith("Asks this workspace's agent, which may wake it")), JSON.stringify(s.hints));
    assert.deepEqual(own([...s.text, ...s.labels, ...s.hints]), []);
    await act(() => r.unmount());
  }
});

test("the chat's brief card points at the chore in the words on screen", async () => {
  const { BriefCard } = await import("../client/brief");
  const { briefSchema } = await import("../shared/brief");
  const w = CHORES.finishQueued();
  const b = briefSchema.parse({ id: "brief:a1", source: "none", kind: "unknown", ask: "No ask stated", at: new Date(clock).toISOString(), workspaceId: w.id, questionIds: [], decisions: [], moves: [] });
  const prior = rpc.reply;
  rpc.reply = n => n === "follow.inbox-brief" ? { brief: b } : prior(n, {});
  try {
    const deps = { signOff() {}, openNext() {}, openAgent() {}, openPanel() {}, workspace: () => w, row: () => ({ needs: null }) };
    const r = await render(createElement(BriefCard, { item: { data: b }, theme, layout: { compact: false }, agentId: "main-agent", deps }));
    const s = read(r);
    assert.ok(s.text.some(t => t.includes("Needs you: Not yet confirmed finished")), JSON.stringify(s.text));
    assert.deepEqual(own([...s.text, ...s.labels, ...s.hints]), []);
    await act(() => r.unmount());
  } finally { rpc.reply = prior; }
});

test("the panel's When it's done line and the brief card's fallback", async () => {
  const panel = await readFile(join(import.meta.dirname, "../client/panel.tsx"), "utf8");
  assert.match(panel, /"When it's done", "It's confirmed finished once every PR and task settles\."/);
  assert.match(panel, /mainBrief\?\.ask \|\| "The agent asks"/);
});
