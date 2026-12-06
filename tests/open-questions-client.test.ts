import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement as h } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_HOME_VIEW } from "../shared/home-arrange";
import { buildHome } from "../shared/home";
import { listEntry } from "../shared/list";
import { outsideRunSchema } from "../shared/outside-run";
import { questionSchema } from "../shared/questions";
import type { Workspace } from "../shared/model";
import type { InboxRow } from "../shared/inbox";
import { testQueryClient } from "./support/query-client";
import { until } from "./support/until";
import { workspace } from "./fixtures";

register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: { accessibilityLabel?: string; disabled?: boolean; children?: unknown; accessibilityState?: { disabled?: boolean }; onPress?: () => void } };
const { create, act } = await import("react-test-renderer" as string) as {
  create: (node: unknown) => { root: { findAll(fn: (n: Node) => boolean): Node[] }; unmount(): void };
  act: (fn: () => void | Promise<void>) => Promise<void>;
};
const { CatchUp } = await import("../client/catch-up");
const { useRowMenu } = await import("../client/row-actions");
const { workspaceKey } = await import("../client/keys");
const { clearPendingAnswer } = await import("../client/pending-answers");
const { rpc, rpcCalls } = await import("./support/native/plugin-client.mjs" as string) as {
  rpc: { reply: (name: string, input: unknown) => unknown }; rpcCalls: { name: string; input: unknown }[];
};
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const theme = { colors: new Proxy({}, { get: () => "#444444" }) } as never;
const now = new Date().toISOString();
const q = questionSchema.parse({ id: "Q1", title: "Keep both exports?", question: "Keep CSV alongside JSON?", askedAt: now, askedBy: "acme-main", mode: "work-around",
  options: [{ letter: "A", label: "Keep both" }, { letter: "B", label: "JSON only" }], recommend: "A" });
const w = workspace({ id: "acme-exports", title: "Export formats", mainAgentId: "acme-main", questions: [q], prs: [], updatedAt: now });
const running: InboxRow = { agentId: "acme-main", workspaceId: w.id, title: "Acme builder", workspaceTitle: w.title, status: "running",
  lastActivityAt: now, needs: null, snooze: null, resumesAt: null, brief: null, multiRoot: false, delegatedFrom: null,
  signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true };
const flagged: InboxRow = { ...running, needs: { reasons: [{ reason: "finished", at: now, detail: "Read this", dedupeKey: "finished" }], since: now } };
const noop = () => undefined;
const none = () => null;
const empty: never[] = [];
const blank = {};
const queue = { needs: empty };
const usage = { resources: null };

function fixture(initial = w, first = running) {
  const calls = { snooze: 0, signOff: 0 };
  const emit = new Set<() => void>();
  let version = 0;
  let listed = listEntry(initial);
  let rows = [first];
  const store = { subscribe: (f: () => void) => { emit.add(f); return () => emit.delete(f); }, version: () => version };
  const publish = () => { version++; for (const f of emit) f(); };
  const set = (next: Workspace, row = first) => { listed = listEntry(next); rows = [row]; publish(); };
  const sources = {
    live: { ...store, get: () => listed, all: () => [listed], refresh: noop },
    inbox: { ...store, rows: () => rows, noteLater: noop, refresh: noop, signOff: async () => { calls.signOff++; }, snooze: async () => { calls.snooze++; } },
    paseo: { ...store, all: () => empty, get: () => undefined },
    extras: { ...store, sort: () => "priority", priorities: () => empty, overseer: none, usage: () => usage, queue: () => queue,
      context: () => empty, compass: () => blank, refreshContext: noop, view: () => DEFAULT_HOME_VIEW },
  };
  return { sources, set, calls };
}

async function mount(t: { after(f: () => Promise<void>): void }, compact: boolean, initial = w, first = running, detail: Workspace | null = initial) {
  const data = fixture(initial, first);
  const query = testQueryClient({ defaultOptions: { queries: { retry: false } } });
  const reply = rpc.reply;
  query.setQueryData(workspaceKey(w.id), { workspace: detail, error: detail ? null : "Workspace unavailable" });
  rpc.reply = name => name === "follow.get" ? { workspace: detail, error: detail ? null : "Workspace unavailable" } : reply(name, {});
  let rendered!: ReturnType<typeof create>;
  await act(async () => { rendered = create(h(QueryClientProvider, { client: query },
    h(CatchUp, { compact, theme, deps: { sources: data.sources, briefDeps: {}, openHome: noop, openPanel: noop } as never, navigation: undefined, onExit: noop }))); });
  t.after(async () => { await act(() => rendered.unmount()); query.clear(); rpc.reply = reply; });
  const nodes = (match: (n: Node) => boolean) => rendered.root.findAll(n => typeof n.type === "string" && match(n));
  const said = () => nodes(n => typeof n.props.children === "string").map(n => n.props.children as string).join("\n");
  const button = (label: string | RegExp) => nodes(n => !!n.props.onPress && (typeof label === "string"
    ? n.props.accessibilityLabel === label : label.test(n.props.accessibilityLabel ?? "")))[0];
  return { ...data, button, said, query };
}

for (const compact of [false, true]) {
  const device = compact ? "phone" : "desktop";
  test(`${device}: a workspace-row question has no flag Later or Sign off when detail is missing after the read`, async t => {
    const data = await mount(t, compact, w, running, { ...w, questions: [] });
    await act(async () => { await until(() => data.said().includes("This item is unavailable"), "successful detail read without Q1"); });
    const later = data.button(compact ? "Later" : "Later (L)");
    assert.ok(later?.props.disabled || later?.props.accessibilityState?.disabled, "Later is disabled");
    assert.equal(data.button("Sign off"), undefined);
    assert.equal(data.button(/Send (your|to agent)/), undefined);
  });

  test(`${device}: an already-open Later chooser and a gone card cannot act after the row moves`, async t => {
    const data = await mount(t, compact, w, flagged);
    const later = data.button(compact ? "Later" : "Later (L)");
    assert.ok(later?.props.onPress);
    await act(() => later.props.onPress!());
    const choice = data.button(/In 1 hour/i) ?? data.button(/Tonight/i);
    const choose = choice?.props.onPress;
    assert.ok(choose, data.said());
    await act(() => data.set(w, running));
    assert.match(data.said(), /moved to another row/);
    await act(choose);
    assert.equal(data.calls.snooze, 0);
    assert.equal(data.button(/Send (your|to agent)/), undefined);
    assert.equal(data.button("Sign off"), undefined);
    assert.equal(data.button("More context"), undefined);
    const next = data.button("Next");
    assert.ok(next?.props.onPress);
    await act(() => next.props.onPress!());
    assert.doesNotMatch(data.said(), /moved to another row/);
    await act(() => data.set({ ...w, questions: [] }, running));
    assert.match(data.said(), /no longer in Needs you/);
  });
}

test("a refused outside Send leaves one live card and a route back, without reporting a delivery", async t => {
  const run = outsideRunSchema.parse({ plugin: "Progress", title: "Export formats", done: 0, total: 1, startedAt: now, updatedAt: now,
    asks: [{ ...q, askedBy: null }] });
  const external = { ...w, questions: [], outsideRun: run };
  const data = await mount(t, true, external);
  const read = rpc.reply;
  rpc.reply = (name, input) => {
    if (name === "follow.answer-question") throw new Error("Chat unavailable");
    return read(name, input);
  };
  t.after(() => act(() => clearPendingAnswer(w.id, "Progress Q1")));
  await act(async () => { await until(() => !!data.button(/^A\. Keep both/), "outside question options"); });
  await act(() => data.button(/^A\. Keep both/)!.props.onPress!());
  const send = data.button("Send to agent") ?? data.button(/^Send your/);
  assert.ok(send?.props.onPress, data.said());
  await act(async () => { send.props.onPress!(); });
  assert.match(data.said(), /1 still in Needs you/);
  assert.doesNotMatch(data.said(), /Your answers are on their way|1 done/);
  await act(() => data.button("Review remaining cards")!.props.onPress!());
  assert.ok(data.button(/^A\. Keep both/));
});

test("Home's workspace-row menu keeps the workspace Later target when the raw flag was dropped", async t => {
  const closed = { ...flagged, status: "closed" };
  const data = fixture(w, closed);
  const model = buildHome({ tracked: [w], rows: [closed], paseo: [], now: Date.now() });
  const s = model.byKey.get(`ws:${w.id}`)!;
  assert.ok(s);
  const query = testQueryClient();
  const reply = rpc.reply;
  rpc.reply = () => ({});
  let menu!: ReturnType<typeof useRowMenu>;
  const Probe = () => { menu = useRowMenu({ sources: data.sources } as never); return null; };
  let rendered!: ReturnType<typeof create>;
  await act(() => { rendered = create(h(QueryClientProvider, { client: query }, h(Probe))); });
  t.after(async () => { await act(() => rendered.unmount()); query.clear(); rpc.reply = reply; });
  const items = menu.build(s).flatMap(section => section.items);
  assert.ok(!items.some(i => i.action === "sign_off" || i.action === "bring_back"));
  const later = items.flatMap(i => i.children ?? []).find(i => i.action === "later_ws")!;
  assert.ok(later);
  await act(async () => { menu.pick(s, later); });
  assert.equal(data.calls.snooze, 0);
  assert.ok(rpcCalls.some(c => c.name === "follow.control" && (c.input as { workspaceId: string; snooze?: unknown }).workspaceId === w.id && (c.input as { snooze?: unknown }).snooze));
});
