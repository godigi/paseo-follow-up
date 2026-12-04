// an-answer-in-progress-is-never-lost (AGENTS.md invariant 205). 2026-12-02, the developer: "when I'm writing an
// answer, or choosing one, and the question disappears from chat for some reason and then comes back, or from the
// view, it doesn't save the answer". Root cause: QuestionBody kept its pick and words under a memory key but reset
// them to the server's copy in a mount effect, so every remount wiped them; its note field was plain component state;
// and the chat's card kept picks and words in its own stores keyed by the brief, so the two surfaces never showed the
// same draft. These render the real QuestionBody and BriefCard under the native stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement as ce, Profiler } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { testQueryClient } from "./support/query-client";
import { questionSchema, OTHER, type Question } from "../shared/questions";
import { briefSchema } from "../shared/brief";
import { clock, workspace } from "./fixtures";
const createElement = (type: unknown, props: unknown, ...kids: unknown[]) => ce(type as never, props as never, ...(kids as never[]));

register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: Record<string, any> };
type Rendered = { root: { findAll(f: (n: Node) => boolean): Node[] }; unmount(): void };
const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => Rendered; act: (f: () => Promise<void> | void) => Promise<void> };
const { QuestionBody } = await import("../client/questions");
const { BriefCard } = await import("../client/brief");
const { forgetDrafts } = await import("../client/question-draft");
const { clearPendingAnswer } = await import("../client/pending-answers");
const { rpc, rpcCalls } = await import("./support/native/plugin-client.mjs" as string) as { rpc: { reply: (name: string, input: unknown) => unknown }; rpcCalls: { name: string; input: Record<string, unknown> }[] };

const colors = new Proxy({}, { get: () => "#888888" });
const theme = new Proxy({ colors }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : colors) }) as never;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The device's storage (the web app's localStorage), so a reload can be told from a remount.
const stored = new Map<string, string>();
let scans = 0; // reads of the device's whole draft list (prune)
(globalThis as { localStorage?: unknown }).localStorage = {
  get length() { return stored.size; }, key: (i: number) => { scans++; return [...stored.keys()][i] ?? null; },
  getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); }, removeItem: (k: string) => { stored.delete(k); },
};

const at = new Date(clock).toISOString();
const question: Question = questionSchema.parse({
  id: "Q7", title: "Which cache?", question: "Which cache should the importer use?", askedBy: "main-agent", askedAt: at, mode: "stop",
  options: [{ letter: "A", label: "In memory" }, { letter: "B", label: "On disk" }, { letter: "C", label: "None" }],
});
const w = workspace({ questions: [question] });
const brief = briefSchema.parse({ id: "brief:q7", source: "agent", kind: "decision", ask: "Which cache?", at, workspaceId: w.id, questionIds: [question.id],
  decisions: [{ id: question.id, question: question.question, options: question.options }] });
rpc.reply = name => name === "follow.inbox-brief" ? { brief } : null;
const deps = { signOff() {}, openNext() {}, openAgent() {}, openPanel() {}, workspace: () => w };

const clients: QueryClient[] = [];
test.after(() => { for (const c of clients) c.clear(); });

async function mount(el: unknown) {
  let r!: Rendered;
  const orig = console.error; console.error = () => {};
  try { await act(async () => { r = create(createElement(QueryClientProvider, { client: clients[clients.push(testQueryClient({ defaultOptions: { queries: { retry: false } } })) - 1] }, el)); await new Promise(res => setTimeout(res, 20)); }); }
  finally { console.error = orig; }
  const all = (f: (n: Node) => boolean) => r.root.findAll(n => typeof n.type !== "string" && f(n)).concat(r.root.findAll(f));
  const press = async (label: RegExp) => { const n = all(x => typeof x.props.onPress === "function" && label.test(String(x.props.accessibilityLabel ?? "")))[0]; assert.ok(n, `a control labelled ${label}`); await act(() => { n.props.onPress(); }); };
  const type = async (text: string) => { const n = all(x => typeof x.props.onChangeText === "function")[0]; assert.ok(n, "the answer field"); await act(() => { n.props.onChangeText(text); }); };
  const field = () => all(x => typeof x.props.onChangeText === "function")[0]?.props.value as string | undefined;
  const checked = () => all(x => (x.props.accessibilityRole === "radio" || x.props.accessibilityState?.selected !== undefined) && (x.props.accessibilityState?.checked || x.props.accessibilityState?.selected)).map(x => String(x.props.accessibilityLabel ?? ""));
  return { press, type, field, checked, unmount: () => { const orig = console.error; console.error = () => {}; try { r.unmount(); } finally { console.error = orig; } } };
}
const body = () => mount(createElement(QuestionBody, { workspace: w, question, theme, now: clock, compact: false }));
const chat = () => mount(createElement(BriefCard, { item: { data: brief }, theme: { colors }, layout: { compact: false }, agentId: "main-agent", deps }));

test("a pick and its note survive the question card unmounting and mounting again", async () => {
  forgetDrafts({ device: true });
  const a = await body();
  await a.press(/^B\. On disk/);
  await a.press(/^Add a note/);
  await a.type("Under the cache dir");
  a.unmount();
  const b = await body();
  assert.ok(b.checked().some(l => /^B\./.test(l)), "B is still picked");
  assert.equal(b.field(), "Under the cache dir", "the note is still there, open");
  b.unmount();
});

test("Something else's words survive a reload (the device keeps the draft)", async () => {
  forgetDrafts({ device: true });
  const a = await body();
  await a.press(/Something else/);
  await a.type("Redis, it's already deployed");
  a.unmount();
  forgetDrafts(); // memory gone, as after a reload
  const b = await body();
  assert.equal(b.field(), "Redis, it's already deployed");
  b.unmount();
});

test("the chat's card and the view show one draft, both ways", async () => {
  forgetDrafts({ device: true });
  const v = await body();
  await v.press(/Something else/);
  await v.type("Typed in the view");
  v.unmount();
  const c = await chat();
  assert.equal(c.field(), "Typed in the view", "the chat's card shows what was typed in the view");
  await c.type("Finished in chat");
  c.unmount();
  const v2 = await body();
  assert.equal(v2.field(), "Finished in chat", "the view shows what was typed in chat");
  v2.unmount();
});

test("Send clears the draft: the question's next form starts empty", async () => {
  forgetDrafts({ device: true });
  rpcCalls.length = 0;
  const a = await body();
  await a.press(/Something else/);
  await a.type("Ship it");
  await a.press(/^Send your Q7 answer/);
  assert.deepEqual(rpcCalls.filter(x => x.name === "follow.answer-question").map(x => [x.input.choice, x.input.words]), [[OTHER, "Ship it"]]);
  a.unmount();
  const { getDraft } = await import("../client/question-draft");
  const { questionDraftKey } = await import("../shared/question-draft");
  assert.equal(getDraft(questionDraftKey(w.id, question.id)), undefined, "nothing drafted after Send");
  clearPendingAnswer(w.id, question.id);
});

test("the chat's card and the view card, remounted in turn, show the same pick and note", async () => {
  forgetDrafts({ device: true });
  const v = await body();
  await v.press(/^B\. On disk/);
  await v.press(/^Add a note/);
  await v.type("Under the cache dir");
  v.unmount();
  const c = await chat();
  assert.equal(c.field(), "Under the cache dir", "the chat's card shows the view's note");
  await c.type("Under the cache dir, per user");
  c.unmount();
  const v2 = await body();
  assert.ok(v2.checked().some(l => /^B\./.test(l)), "the view still has B picked");
  assert.equal(v2.field(), "Under the cache dir, per user", "and the note written in chat");
  v2.unmount();
});

test("Q numbers repeat across workspaces: a draft never fills the same Q in another workspace", async () => {
  forgetDrafts({ device: true });
  const a = await body();
  await a.press(/Something else/);
  await a.type("Only for this workspace");
  a.unmount();
  const other = { ...w, id: "workspace-2" };
  const b = await mount(createElement(QuestionBody, { workspace: other, question, theme, now: clock, compact: false }));
  assert.equal(b.field(), undefined, "nothing drafted in the other workspace's Q7");
  assert.deepEqual(b.checked(), []);
  b.unmount();
});

test("a question answered elsewhere drops its draft, so nothing is kept for it", async () => {
  forgetDrafts({ device: true });
  const a = await body();
  await a.press(/Something else/);
  await a.type("Never sent from here");
  a.unmount();
  const answered = questionSchema.parse({ ...question, answer: { choice: "A", at, by: "agent", delivery: { state: "recorded", to: null, at, messageId: null } } });
  const b = await mount(createElement(QuestionBody, { workspace: { ...w, questions: [answered] }, question: answered, theme, now: clock, compact: false }));
  b.unmount();
  const { getDraft } = await import("../client/question-draft");
  const { questionDraftKey } = await import("../shared/question-draft");
  assert.equal(getDraft(questionDraftKey(w.id, question.id)), undefined);
});

test("typing in one question re-renders that question only, not another on screen", async () => {
  forgetDrafts({ device: true });
  const other: Question = questionSchema.parse({ ...question, id: "Q8", title: "Which queue?", question: "Which queue should the importer use?" });
  const both = { ...w, questions: [question, other] };
  const renders: Record<string, number> = { Q7: 0, Q8: 0 };
  const one = (q: Question) => createElement(Profiler, { id: q.id, onRender: (id: string) => { renders[id]++; } }, createElement(QuestionBody, { workspace: both, question: q, theme, now: clock, compact: false }));
  const r = await mount(createElement("view", null, one(question), one(other)));
  // The first field on screen is Q7's once Something else is open there.
  await r.press(/^Q7.*Something else|Something else/);
  const before = { ...renders };
  await r.type("R"); await r.type("Re"); await r.type("Red");
  assert.ok(renders.Q7 > before.Q7, "the question typed in re-renders");
  assert.equal(renders.Q8, before.Q8, "the other question does not");
  r.unmount();
});

test("a keystroke never scans the device's drafts: only a new draft does", async () => {
  forgetDrafts({ device: true });
  const a = await body();
  await a.press(/Something else/);
  await a.type("R");
  scans = 0;
  await a.type("Re"); await a.type("Red"); await a.type("Redis");
  assert.equal(scans, 0, "updates to a kept draft write that draft only");
  a.unmount();
});
