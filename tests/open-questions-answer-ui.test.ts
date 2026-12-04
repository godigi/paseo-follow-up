// an-outside-answer-names-the-ask-it-saw (AGENTS.md invariant 209) on the screens: every way the real QuestionBody and
// NeedsYouList answer an outside ask, under the native stand-in, with a real engine behind the RPCs. A screen showing
// the 10:03 ask (or its record) never answers the 11:30 one, and nothing it kept fills the newer ask's card. Fictional
// data only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement as ce } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import * as contracts from "../shared/contracts";
import { testQueryClient } from "./support/query-client";
import { needsYou, type NeedItem } from "../shared/attention";
import { outsideQuestions } from "../shared/outside-run";
import { DEVELOPER } from "../shared/actor";
import type { Workspace } from "../shared/model";
import { at } from "./support/open-asks";
import { A, askToken, B, deliveryToken, outsideEngine, QID, record, runAt } from "./support/open-asks-outside";

register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: Record<string, any>; children: unknown[] };
type Rendered = { root: { findAll(f: (n: Node) => boolean): Node[] }; update(el: unknown): void; unmount(): void };
const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => Rendered; act: (f: () => Promise<void> | void) => Promise<void> };
const native = await import("./support/native/plugin-client.mjs" as string) as { rpcCalls: { name: string; input: any }[]; rpc: { reply: (name: string, input: any) => unknown }; composersHost: { set(hook: unknown): void } };
const composer = { prompt: "", setPrompt(text: string) { this.prompt = text; }, insertText(text: string) { this.prompt += text; }, focus: async () => {} };
native.composersHost.set(() => [composer]);
const { QuestionBody } = await import("../client/questions");
const { NeedsYouList } = await import("../client/needs-you");
const { pendingAnswers, settlePendingAnswers } = await import("../client/pending-answers");
const { keepUnsent, unsentImages } = await import("../client/unsent-images");
const { forgetDrafts } = await import("../client/question-draft");
const { hosts, toastsNow, dismissToast } = await import("../client/toast-store");

const createElement = (type: unknown, props: unknown, ...kids: unknown[]) => ce(type as never, props as never, ...(kids as never[]));
const colors = new Proxy({}, { get: () => "#888888" });
const theme = new Proxy({ colors }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : colors) }) as never;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const quietly = async (work: () => Promise<void> | void) => { const error = console.error, warn = console.warn; console.error = () => {}; console.warn = () => {}; try { await act(work); } finally { console.error = error; console.warn = warn; } };

type Engine = Awaited<ReturnType<typeof outsideEngine>>;
/** The app's RPCs answered by a real engine, each input parsed by the worker's own contract. */
function serve(f: Engine) {
  const running: Promise<unknown>[] = [];
  const faults: Error[] = [];
  native.rpcCalls.length = 0;
  native.rpc.reply = (name, input) => {
    if (name === "follow.get") return f.w().then(workspace => ({ workspace, error: null }));
    if (!name.startsWith("follow.answer")) return null;
    const fault = faults.shift();
    const work = fault ? Promise.reject(fault) : (async () => {
      if (name === "follow.answer-question") { const i = contracts.answerQuestionRpc.input.parse(input); return f.engine.answer(i.workspaceId, i.questionId, i.choice, i.words, i.action, DEVELOPER, [], i.seen); }
      const i = (contracts as any).answerOutsideRpc.input.parse(input);
      return (f.engine as any).answerOutside(i.workspaceId, i.questionId, i);
    })();
    running.push(work.catch(() => undefined));
    return work;
  };
  const settle = async () => { for (let i = 0; i < 4; i++) { await Promise.all(running); await f.engine.idle(); await quietly(async () => { await new Promise(res => setImmediate(res)); }); } };
  const sent = () => native.rpcCalls.filter(c => c.name.startsWith("follow.answer")).map(c => [c.name, c.input.action, c.input.ask, c.input.delivery]);
  return { settle, sent, faults };
}
function clean(t: { after(fn: () => unknown): void }) {
  const reset = () => { settlePendingAnswers(Object.keys(pendingAnswers())); forgetDrafts({ device: true }); composer.prompt = ""; for (const x of [...toastsNow()]) dismissToast(x.id); hosts.length = 0; };
  reset(); t.after(reset);
}

function screen(element: (w: Workspace) => unknown) {
  const client = testQueryClient({ defaultOptions: { queries: { retry: false } } });
  let r: Rendered | null = null;
  const show = async (w: Workspace) => { const el = createElement(QueryClientProvider, { client }, element(w)); await quietly(() => { if (r) r.update(el); else r = create(el); }); };
  const all = (f: (n: Node) => boolean) => r!.root.findAll(n => typeof n.type !== "string" && f(n));
  const find = (label: RegExp) => all(x => typeof x.props.onPress === "function" && !x.props.disabled && label.test(String(x.props.accessibilityLabel ?? x.props.title ?? "")))[0];
  const press = async (label: RegExp) => { const n = find(label); assert.ok(n, `a control labelled ${label}`); await quietly(() => { n.props.onPress(); }); };
  /** What ⌘↵ in the card does: its SubmitScope's onSubmit. */
  const submit = async () => { const n = all(x => typeof x.type === "function" && typeof x.props.onSubmit === "function" && "enabled" in x.props)[0]; assert.ok(n?.props.enabled, "⌘↵ sends here"); await quietly(() => { n.props.onSubmit(); }); };
  const texts = () => r!.root.findAll(n => n.type === "Text").flatMap(n => (n.children ?? []).filter(c => typeof c === "string")).join(" ");
  const checked = () => [...new Set(all(x => x.props.accessibilityRole === "radio" && !!x.props.accessibilityState?.checked).map(x => String(x.props.accessibilityLabel)))];
  return { show, press, submit, texts, checked, has: (label: RegExp) => !!find(label), unmount: () => quietly(() => r?.unmount()) };
}
const card = () => screen(w => createElement(QuestionBody, { workspace: w, question: outsideQuestions(w)[0], theme, compact: false }));
const list = (rows: NeedItem[]) => screen(w => createElement(NeedsYouList, { workspace: w, theme, compact: false, rows, actions: {} }));
const reAsk = async (f: Engine) => { f.source.current = runAt(B); };
const pickB = /^B\. Yes/;

type Screen = ReturnType<typeof card>;
const OPEN_MOVES: [string, string, (s: Screen) => Promise<void>][] = [
  ["Send", "send", s => s.press(/^Send your Progress Q1 answer to the agent$/)],
  ["⌘↵", "send", s => s.submit()],
  ["Copy", "copy", s => s.press(/^Copy your Progress Q1 answer instead|^Copy answer$/)],
  ["Put in chat", "chat", s => s.press(/^Put your Progress Q1 answer in the agent's chat/)],
];
for (const [what, action, move] of OPEN_MOVES) {
  test(`${what} on an open ask goes on follow.answer-outside with the ask on screen`, async t => {
    clean(t);
    const f = await outsideEngine(t); const app = serve(f); const s = card(); t.after(() => s.unmount());
    await s.show(await f.w());
    await s.press(pickB);
    await move(s); await app.settle();
    assert.deepEqual(app.sent(), [["follow.answer-outside", action, askToken(A), undefined]]);
    assert.deepEqual((await f.w()).outsideAnswers?.map(a => [a.askedAt, a.answer.choice]), [[A, "B"]]);
  });
  test(`${what} on a screen still showing the earlier ask changes nothing`, async t => {
    clean(t);
    const f = await outsideEngine(t); const app = serve(f); const s = card(); t.after(() => s.unmount());
    await s.show(await f.w());
    await s.press(pickB);
    await reAsk(f);
    const before = await f.state();
    await move(s); await app.settle();
    assert.deepEqual(app.sent(), [["follow.answer-outside", action, askToken(A), undefined]]);
    assert.equal(await f.state(), before);
  });
}

const RECORDED: [string, string, Parameters<typeof record>[1], (s: Screen) => Promise<void>][] = [
  ["Send to agent on a copied answer", "send", "copied", s => s.press(/^Send your Progress Q1 answer to the agent$/)],
  ["⌘↵ on a copied answer", "send", "copied", s => s.submit()],
  ["Send to agent on an answer put in chat", "send", "in-chat", s => s.press(/^Send your Progress Q1 answer to the agent$/)],
  ["Retry on a failed delivery", "resend", "failed", s => s.press(/^Send the Progress Q1 answer again$/)],
  ["Try now on a queued delivery", "resend", "queued", s => s.press(/^Try sending the Progress Q1 answer now$/)],
];
for (const [what, action, state, move] of RECORDED) {
  for (const replaced of [false, true]) {
    test(`${what} ${replaced ? "changes nothing once the record was replaced" : "names the record on screen"}`, async t => {
      clean(t);
      const kept = record(A, state, at(5));
      if (state === "queued") Object.assign(kept.answer.delivery, { nextAt: at(600) });
      const f = await outsideEngine(t, { workspace: { outsideAnswers: [kept] } }); const app = serve(f); const s = card(); t.after(() => s.unmount());
      const shown = await f.w();
      const token = deliveryToken(shown);
      await s.show(shown);
      if (replaced) { f.source.current = runAt(B); await f.store.mutate(x => { x.workspaces[0]!.outsideRun = runAt(B); x.workspaces[0]!.outsideAnswers = [{ ...structuredClone(kept), askedAt: B, answer: { ...kept.answer, choice: "B" } }]; }); }
      const before = await f.state();
      await move(s); await app.settle();
      assert.deepEqual(app.sent(), [["follow.answer-outside", action, askToken(A), token]]);
      if (replaced) assert.equal(await f.state(), before);
      else if (action === "send") assert.deepEqual(f.q.delivered.map(d => d.text), ["Q1 A"]);
    });
  }
}

test("the toast's Retry replays the ask the click saw, never a newer one", async t => {
  clean(t); hosts.push(1);
  const f = await outsideEngine(t); const app = serve(f); const s = card(); t.after(() => s.unmount());
  await s.show(await f.w());
  await s.press(pickB);
  app.faults.push(new Error("Paseo isn't reachable"));
  await s.press(/^Send your Progress Q1 answer to the agent$/); await app.settle();
  await reAsk(f);
  await f.store.mutate(x => { x.workspaces[0]!.outsideRun = runAt(B); });
  await s.show(await f.w());
  const before = await f.state();
  const retry = toastsNow().flatMap(x => x.actions).find(a => a.label === "Retry");
  assert.ok(retry, "the toast offers Retry");
  await quietly(() => { retry.onPress(); }); await app.settle();
  assert.deepEqual(app.sent(), [0, 1].map(() => ["follow.answer-outside", "send", askToken(A), undefined]));
  assert.equal(await f.state(), before);
});

const NEEDS: [string, string, Parameters<typeof record>[1], RegExp][] = [
  ["the waiting answer's Send", "send", "copied", /^Send your Progress Q1 answer to /],
  ["the failed answer's Retry", "resend", "failed", /^Send your Progress Q1 answer again$/],
];
for (const [what, action, state, label] of NEEDS) {
  for (const replaced of [false, true]) {
    test(`Needs you: ${what} ${replaced ? "on a row held over a newer ask changes nothing" : "names the occurrence the row shows"}`, async t => {
      clean(t);
      const f = await outsideEngine(t, { workspace: { outsideAnswers: [record(A, state, at(5))] } }); const app = serve(f);
      const shown = await f.w();
      const item = needsYou(shown, f.q.queue.now()).find(i => i.kind === "answer")!;
      const s = list([item]); t.after(() => s.unmount());
      await s.show(shown);
      if (replaced) {
        f.source.current = runAt(B);
        await f.store.mutate(x => { x.workspaces[0]!.outsideRun = runAt(B); x.workspaces[0]!.outsideAnswers = [record(B, state, at(95), { choice: "B" })]; });
        // The row is held while the app's copy of the workspace has moved on: the request must still name what it shows.
        await s.show(await f.w());
      }
      const before = await f.state();
      await s.press(label); await app.settle();
      assert.deepEqual(app.sent(), [["follow.answer-outside", action, askToken(A), (item as { occurrence: string }).occurrence]]);
      if (replaced) assert.equal(await f.state(), before);
      else if (action === "send") assert.deepEqual(f.q.delivered.map(d => d.text), ["Q1 A"]);
    });
  }
}

const png = { name: "shot.png", mimeType: "image/png" as const, data: "iVBORw0KGgo=" };

test("a newer ask's card shows none of the earlier one's draft, failed pick or images", async t => {
  clean(t);
  const f = await outsideEngine(t); const app = serve(f); const s = card(); t.after(() => s.unmount());
  await s.show(await f.w());
  // A pick drafted and not sent.
  await s.press(pickB);
  await f.store.mutate(x => { x.workspaces[0]!.outsideRun = runAt(B); });
  await s.show(await f.w());
  assert.match(s.texts(), /Can two vouchers stack\?/);
  assert.deepEqual(s.checked(), [], "no pick carried over");
  // A send that failed, with an image.
  await f.store.mutate(x => { x.workspaces[0]!.outsideRun = runAt(A); });
  await s.show(await f.w());
  if (!s.checked().length) await s.press(pickB);
  app.faults.push(new Error("Paseo isn't reachable"));
  await s.press(/^Send your Progress Q1 answer to the agent$/); await app.settle();
  assert.match(s.texts(), /Not sent/);
  const kept = Object.keys(pendingAnswers());
  assert.equal(kept.length, 1);
  keepUnsent(`answer:${kept[0]}`, [png]);
  await f.store.mutate(x => { x.workspaces[0]!.outsideRun = runAt(B); });
  f.source.current = runAt(B);
  await s.show(await f.w());
  assert.doesNotMatch(s.texts(), /Not sent/);
  assert.deepEqual(s.checked(), []);
  native.rpcCalls.length = 0;
  await s.press(pickB);
  await s.press(/^Send your Progress Q1 answer to the agent$/); await app.settle();
  assert.equal(native.rpcCalls.find(c => c.name.startsWith("follow.answer"))!.input.images, undefined, "no image carried over");
  assert.equal(unsentImages(`answer:${kept[0]}`).length, 1, "the earlier ask's images are its own");
});

test("the earlier ask's late failure leaves the newer ask's answer in flight", async t => {
  clean(t);
  const f = await outsideEngine(t); const s = card(); t.after(() => s.unmount());
  native.rpcCalls.length = 0;
  const waiting: ((e: Error) => void)[] = [];
  native.rpc.reply = name => name.startsWith("follow.answer") ? new Promise((_r, reject) => waiting.push(reject)) : null;
  await s.show(await f.w());
  await s.press(pickB);
  await s.press(/^Send your Progress Q1 answer to the agent$/);
  await f.store.mutate(x => { x.workspaces[0]!.outsideRun = runAt(B); });
  await s.show(await f.w());
  await s.press(pickB);
  await s.press(/^Send your Progress Q1 answer to the agent$/);
  assert.equal(waiting.length, 2);
  await quietly(async () => { waiting[0]!(new Error("Follow-up is restarting.")); await new Promise(res => setImmediate(res)); });
  assert.deepEqual(Object.values(pendingAnswers()).map(p => !!p.error), [true, false], "only the earlier ask's answer failed");
  assert.doesNotMatch(s.texts(), /Not sent/);
});
