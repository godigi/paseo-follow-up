// off-means-fully-off (invariant 242): every switch that takes a Follow-up feature away takes all of it: nothing drawn,
// no background work, no model calls and no words to agents for that feature. Server paths are in about.test.ts
// (Summaries) and brief-timeline.test.ts (the chat's brief card); this file holds the client and the wiring.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFile } from "node:fs/promises";

register("./support/native/hooks.mjs", import.meta.url);

const { displayPreferences, DISPLAY_KEYS } = await import("../shared/display");
const { featuresOff, workspaceText } = await import("../shared/agent-text.mjs");
const { rowMenu } = await import("../shared/row-menu");
const display = await import("../client/display");
const { contributeChat } = await import("../client/chat");
const { withButtonVisibility } = await import("../client/button-visibility");

const src = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const values = (patch: Record<string, unknown> = {}) => displayPreferences.schema.parse(patch);

test("upgrades keep today's behaviour: every switch reads on when a saved document doesn't have it", () => {
  const v = values({});
  for (const key of ["enable_summaries", "enable_chat_cards", "enable_composer_pill", "enable_cards", "enable_chat_questions", "enable_brief_nudge"] as const) assert.equal(v[key], true, key);
  // Agents set each one through the existing settings action (set_display takes every Display key).
  for (const key of ["enable_summaries", "enable_chat_cards"]) assert.ok(DISPLAY_KEYS.includes(key), `set_display takes ${key}`);
});

test("Summaries off takes workspace_about from agents: never listed, refused on call, never named in their text", async () => {
  assert.deepEqual(featuresOff({ enable_summaries: false }), ["workspace_about"]);
  assert.deepEqual(featuresOff({ enable_summaries: true }), []);
  assert.deepEqual(featuresOff(null), [], "unknown is on");
  for (const contributor of [false, true]) assert.doesNotMatch(workspaceText({ contributor, workflow: null, clientEntry: "/x", bridge: "/y", off: ["workspace_about"] }), /workspace_about/);
  // The worker writes it into brief.json, which the hook and the stdio bridge read.
  assert.match(await src("index.server.ts"), /enable_summaries: values\.enable_summaries, pending:/);
  // The agent action refuses with the switch's words, not a stale sentence.
  assert.match(await src("server/agent-actions.ts"), /view\.status === "off"\) throw new Error\(featureOffError\("workspace_about"\)\)/);
});

test("Summaries off: no read asks the worker for one, no row, no Rewrite in the row menu, no sentence to a job", async () => {
  const about = await src("client/about.tsx");
  assert.match(about, /enabled: on,/, "useSummary's query never runs while off");
  assert.match(about, /if \(!on\) return null;/, "the Summary row draws nothing");
  assert.match(await src("client/panel.tsx"), /\{summariesOn && <CardRow[^\n]*<SummaryRow/);
  const menu = (summaries?: boolean) => rowMenu({ s: { title: "acme", agentId: "a1", workspaceId: "w1" } as never, flagged: false, w: { id: "w1", mainAgentId: "a1", enable_tracking: true, prs: [] }, summaries })
    .flatMap(section => section.items.map(i => i.key));
  assert.ok(menu().includes("rewrite_summary"), "absent is on");
  assert.ok(!menu(false).includes("rewrite_summary"));
  // The background pass, Compass's index and Rename's inputs read nothing while off.
  const server = await src("index.server.ts");
  assert.match(server, /if \(!await summariesOn\(\)\) throw new Error\("off"\);\n\s+const rows = \(await inbox\.list\(\)\)/);
  assert.match(server, /summariesOn\(\)\.then\(on => on \? aboutStore\.read\(\)/);
  assert.match(server, /const summary = await summariesOn\(\) \?/);
  assert.match(server, /enabled: summariesOn,/);
});

type Transformer = { id: string; transform(input: { item: unknown }): unknown };
function fakeTimelineClient() {
  const transformers: Transformer[] = [];
  const client = { addTimelineTransformer: (t: Transformer) => { transformers.push(t); return () => {}; }, addTimelineRenderer: () => () => {} };
  return { client: client as never, transformers };
}

test("Cards in chats off: every chat row stays Paseo's own (tool calls, the created card, repairs and answers)", () => {
  const { client, transformers } = fakeTimelineClient();
  const stop = contributeChat(client);
  const tool = transformers.find(t => t.id === "follow-tool-calls")!;
  const prompts = transformers.find(t => t.id === "follow-batch-prompts")!;
  const declare = { type: "tool_call", callId: "c1", name: "mcp__paseo__follow_declare_done", status: "completed",
    detail: { input: { summary: "Shipped the acme fix" }, output: { output: { workspaceId: "w1", done: true } } } };
  const created = { type: "tool_call", callId: "c2", name: "mcp__paseo__create_agent", status: "completed", detail: { input: { title: "acme helper" }, output: { output: { agentId: "a9", title: "acme helper" } } } };
  const answer = { type: "user_message", text: "Follow-up answer Q1 (acme): A — Ship it" };
  try {
    display.publishDisplay(values({ enable_chat_cards: false }));
    // #465's moment cards (a card shown, a question asked) are Follow-up's too: off, Paseo's own row.
    const shown = { type: "tool_call", callId: "c3", name: "mcp__paseo__follow_show_card", status: "completed", detail: { input: { title: "Retry curve" }, output: { output: { cardId: "k1", title: "Retry curve" } } } };
    const asked = { type: "tool_call", callId: "c4", name: "mcp__paseo__follow_ask_question", status: "completed", detail: { input: { question: "Retry declines?" }, output: { output: { id: "Q2" } } } };
    for (const item of [declare, created, shown, asked]) assert.equal(tool.transform({ item }), undefined, "off: Paseo's row");
    assert.equal(prompts.transform({ item: answer }), undefined, "off: Paseo's plain message");
    assert.equal(display.chatCardsOn(), false);
    // On (and unknown) draws Follow-up's cards as before.
    display.publishDisplay(values({}));
    assert.equal(display.chatCardsOn(), true);
    assert.notEqual(prompts.transform({ item: answer }), undefined, "on: the answer card");
  } finally { stop(); display.publishDisplay(values({})); }
});

test("Cards in chats off: a brief card already in a chat draws nothing; the worker appends none", async () => {
  assert.match(await src("client/brief.tsx"), /useChatCardsOn\(\) \? <BriefCard \{\.\.\.props\} deps=\{deps\} \/> : null/);
  assert.match(await src("index.server.ts"), /enabled: async \(\) => \(await inboxSettings\(\)\)\.enable_chat_cards !== false,/);
});

test("Composer pill off: no pill is registered with Paseo, for any agent, until it's on again", () => {
  const registered: string[] = [];
  const host = { addHeaderButton: (input: { id: string }) => { registered.push(`header:${input.id}`); return { remove() {}, update() {} }; },
    addComposerPill: (input: { id: string }) => { registered.push(`pill:${input.id}`); return { remove() { registered.push(`removed:${input.id}`); }, update() {} }; } };
  display.publishDisplay(values({ enable_composer_pill: false }));
  const { client, dispose } = withButtonVisibility(host as never);
  try {
    const pill = { id: "follow-up", agentId: "a1", button: { title: "Decision", icon: "Bell", behavior: { kind: "action", onPress() {} } } };
    client.addComposerPill(pill as never);
    client.addComposerPill({ ...pill, agentId: "a2" } as never);
    assert.deepEqual(registered.filter(r => r.startsWith("pill:")), [], "off: nothing reaches Paseo");
    display.publishDisplay(values({}));
    assert.equal(registered.filter(r => r.startsWith("pill:")).length, 2, "on: both come back");
    display.publishDisplay(values({ enable_composer_pill: false }));
    assert.equal(registered.filter(r => r.startsWith("removed:")).length, 2, "off again: both removed");
  } finally { dispose(); display.publishDisplay(values({})); }
});

test("the new workspace view (beta) honours the same switches: no Summary read, no card while Agent cards is off", async () => {
  // 2.7 #489's index-and-reader view: it shows the goal, never the Summary, so it never asks the worker for one.
  for (const f of ["client/view-r.tsx", "client/view-r-header.tsx", "shared/view-r.ts"]) {
    const text = await src(f);
    assert.doesNotMatch(text, /workspaceAboutRpc|useSummary|SummaryLine|SummaryRow/, `${f} draws no Summary of its own`);
  }
  assert.match(await src("client/view-r.tsx"), /useCardsOn\(\)/, "its cards ask the Agent cards switch");
});
