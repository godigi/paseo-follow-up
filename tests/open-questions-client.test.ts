import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement as h } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_HOME_VIEW } from "../shared/home-arrange";
import { buildHome } from "../shared/home";
import { needKey, needsYou } from "../shared/attention";
import { briefSchema, type Brief } from "../shared/brief";
import { listEntry } from "../shared/list";
import { outsideRunSchema } from "../shared/outside-run";
import { questionSchema, TASK_DONE } from "../shared/questions";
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
const { liveBriefKey, workspaceKey } = await import("../client/keys");
const { dismissToast, hosts, toastsNow, UNDO_WINDOW_MS } = await import("../client/toast-store");
const { clearPendingAnswer } = await import("../client/pending-answers");
const { rpc, rpcCalls, paseoHost } = await import("./support/native/plugin-client.mjs" as string) as {
  rpc: { reply: (name: string, input: unknown) => unknown }; rpcCalls: { name: string; input: unknown }[];
  paseoHost: { set(api: unknown): void };
};
const emptyHost = { agents: { ref: () => null } };
paseoHost.set(emptyHost);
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

function fixture(initial = w, first: InboxRow | InboxRow[] = running) {
  const calls = { snooze: 0, signOff: 0 };
  const emit = new Set<() => void>();
  let version = 0;
  let listed = listEntry(initial);
  let rows = [first].flat();
  const store = { subscribe: (f: () => void) => { emit.add(f); return () => emit.delete(f); }, version: () => version };
  const publish = () => { version++; for (const f of emit) f(); };
  const set = (next: Workspace, row = first) => { listed = listEntry(next); rows = [row].flat(); publish(); };
  const sources = {
    live: { ...store, get: () => listed, all: () => [listed], refresh: noop },
    inbox: { ...store, rows: () => rows, noteLater: noop, refresh: noop, signOff: async () => { calls.signOff++; }, snooze: async () => { calls.snooze++; } },
    paseo: { ...store, all: () => empty, get: () => undefined },
    extras: { ...store, sort: () => "priority", priorities: () => empty, overseer: none, usage: () => usage, queue: () => queue,
      context: () => empty, compass: () => blank, refreshContext: noop, view: () => DEFAULT_HOME_VIEW },
  };
  return { sources, set, calls };
}

async function mount(t: { after(f: () => Promise<void>): void }, compact: boolean, initial = w, first: InboxRow | InboxRow[] = running,
  detail: Workspace | null = initial, readBrief?: (agentId: string) => Brief | null | Promise<Brief | null>) {
  const data = fixture(initial, first);
  const query = testQueryClient({ defaultOptions: { queries: { retry: false } } });
  const reply = rpc.reply;
  query.setQueryData(workspaceKey(w.id), { workspace: detail, error: detail ? null : "Workspace unavailable" });
  rpc.reply = async (name, input) => name === "follow.get" ? { workspace: detail, error: detail ? null : "Workspace unavailable" }
    : name === "follow.inbox-brief" && readBrief ? { brief: await readBrief((input as { agentId: string }).agentId) } : reply(name, input);
  let rendered!: ReturnType<typeof create>;
  await act(async () => { rendered = create(h(QueryClientProvider, { client: query },
    h(CatchUp, { compact, theme, deps: { sources: data.sources, briefDeps: { workspace: data.sources.live.get, openAgent: noop }, openHome: noop, openPanel: noop } as never, navigation: undefined, onExit: noop }))); });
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
    await act(() => data.button(/^A\. Keep both/)!.props.onPress!());
    const send = data.button("Send to agent")?.props.onPress;
    assert.ok(send, "the move bar has the question's Send");
    const later = data.button(compact ? "Later" : "Later (L)");
    assert.ok(later?.props.onPress);
    await act(() => later.props.onPress!());
    const choice = data.button(/In 1 hour/i) ?? data.button(/Tonight/i);
    const choose = choice?.props.onPress;
    assert.ok(choose, data.said());
    await act(() => data.set(w, running));
    assert.match(data.said(), /moved to another row/);
    await act(choose);
    const sendsBefore = rpcCalls.filter(c => c.name === "follow.answer-question").length;
    await act(send);
    assert.equal(rpcCalls.filter(c => c.name === "follow.answer-question").length, sendsBefore);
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

for (const park of ["agent flag", "workspace"] as const) {
  for (const mainFirst of [true, false]) {
    test(`Catch up renders permission and unrelated options while ${park} Later parks the linked decision (${mainFirst ? "main first" : "contributor first"})`, async t => {
      const snooze = { at: now, until: "next-event" };
      const initial = park === "workspace" ? { ...w, snooze: { ...snooze, keys: needsYou(w).map(needKey) } } : w;
      const main = park === "agent flag" ? { ...flagged, snooze } : running;
      const parked = briefSchema.parse({ id: "acme-linked", source: "agent", kind: "decision", at: now, workspaceId: w.id, ask: q.title, questionIds: [q.id],
        decisions: [{ id: q.id, question: q.question, options: q.options }] });
      const unrelated = briefSchema.parse({ id: "acme-other", source: "agent", kind: "decision", at: now, workspaceId: w.id, ask: "Name the archive?",
        decisions: [{ id: "D1", question: "Name the archive?", options: [{ letter: "A", label: "Daily archive" }] }] });
      const author: InboxRow = { ...flagged, agentId: "acme-linked", status: "idle", multiRoot: true, brief: parked,
        needs: { reasons: [{ reason: "permission", at: now, detail: "Read a sample?", dedupeKey: "permission" }], since: now } };
      const other: InboxRow = { ...flagged, agentId: "acme-other", status: "idle", multiRoot: true, brief: unrelated };
      const { reply } = rpc;
      t.after(() => { rpc.reply = reply; paseoHost.set(emptyHost); });
      paseoHost.set({ agents: { ref: (id: string) => id === author.agentId ? {
        refresh: async () => {}, subscribe: () => noop, pendingPermissions: [{ id: "sample", name: "Read sample", title: "Read a sample?" }],
      } : null } });
      const data = await mount(t, !mainFirst, initial, mainFirst ? [main, author, other] : [author, other, main]);
      rpc.reply = (name, input) => name === "follow.inbox-brief" ? { brief: (input as { agentId: string }).agentId === author.agentId ? parked : unrelated } : reply(name, input);
      assert.ok(data.button("Allow"));
      assert.ok(data.button("Deny"));
      assert.equal(data.button(/Keep both/), undefined);
      const skip = data.button(/^Skip this permission/);
      assert.ok(skip?.props.onPress);
      await act(skip.props.onPress);
      await until(async () => { await act(async () => {}); return !!data.button(/Daily archive/); }, "unrelated decision's option");
      assert.equal(data.button(/Keep both/), undefined);
    });
  }
}

test("a main-owned mixed decision stays parked until workspace Later ends; the permission and the question each have their own route", async t => {
  const parked = { ...w, snooze: { at: now, until: "next-event", keys: needsYou(w).map(needKey) } };
  const decision = briefSchema.parse({ id: "acme-linked-main", source: "agent", kind: "decision", at: now, workspaceId: w.id,
    ask: "Choose an export and an archive", questionIds: [q.id], decisions: [{ id: q.id, question: q.question, options: q.options },
      { id: "D1", question: "Name the archive?", options: [{ letter: "A", label: "Daily archive" }] }] });
  const main: InboxRow = { ...flagged, brief: decision,
    needs: { reasons: [{ reason: "permission", at: now, detail: "Read a sample?", dedupeKey: "permission" }], since: now } };
  paseoHost.set({ agents: { ref: () => ({
    refresh: async () => {}, subscribe: () => noop, pendingPermissions: [{ id: "sample", name: "Read sample", title: "Read a sample?" }],
  }) } });
  t.after(() => paseoHost.set(emptyHost));
  const data = await mount(t, true, parked, main, parked, () => decision);
  assert.ok(data.button("Allow"));
  const before = rpcCalls.length;
  await act(() => data.button(/^Skip this permission/)!.props.onPress!());
  assert.equal(data.button(/Keep both|Daily archive|Send answers/), undefined);
  assert.equal(rpcCalls.slice(before).some(c => c.name === "follow.inbox-brief" || c.name === "follow.answer-question" || c.name === "follow.brief-action"), false);
  await act(() => {
    data.query.setQueryData(workspaceKey(w.id), { workspace: w, error: null });
    data.set(w, main);
  });
  assert.ok(data.button(/^A\. Keep both/), data.said());
  assert.equal(data.button(/Daily archive/), undefined);
});

const permissionedBrief = (id: string, patch: Partial<Brief> = {}) => briefSchema.parse({
  id, source: "agent", kind: "decision", at: now, workspaceId: w.id, ask: "Name the archive?",
  decisions: [{ id: "D1", question: "Name the archive?", options: [{ letter: "A", label: "Daily archive" }] }], ...patch,
});
const rowForBrief = (brief: Brief, seq = 1): InboxRow => ({ ...flagged, brief, seq });
const briefQueryKey = (row: InboxRow) => [...liveBriefKey(row.agentId), "catch-up", row.workspaceId, row.seq, row.brief?.at];
const mutationsAfter = (start: number) => rpcCalls.slice(start).filter(c => ["follow.answer-question", "follow.brief-action", "follow.dismiss"].includes(c.name));
const waitForButton = async (data: Awaited<ReturnType<typeof mount>>, label: RegExp | string) => {
  await until(async () => { await act(async () => {}); return !!data.button(label); }, String(label));
  return data.button(label)!.props.onPress!;
};

test("a retained Done-only question action cannot run after workspace Later parks it", async t => {
  const action = { ...q, title: "Check the export", need: "action" as const, options: [TASK_DONE] };
  const initial = { ...w, questions: [action] };
  const data = await mount(t, true, initial);
  const done = await waitForButton(data, /^Done: tell the agent/);
  const parked = { ...initial, snooze: { at: now, until: "next-event", keys: needsYou(initial).map(needKey) } };
  const start = rpcCalls.length;
  await act(() => { data.set(parked); done(); });
  assert.deepEqual(mutationsAfter(start), []);
  await act(() => data.set(initial));
  assert.ok(data.button(/^Done: tell the agent/));
});

for (const state of ["copied", "failed"] as const) {
  test(`a retained ${state} answer action cannot run after the main flag goes to Later`, async t => {
    const initial = { ...w, questions: [{ ...q, answer: {
      at: now, by: "developer" as const, choice: "A", delivery: { state, at: now, to: "acme-main", messageId: null, reason: null },
    } }] };
    const data = await mount(t, true, initial, flagged);
    const actOnAnswer = await waitForButton(data, /^Send your Q1 answer/);
    const start = rpcCalls.length;
    await act(() => { data.set(initial, { ...flagged, snooze: { at: now, until: "next-event" } }); actOnAnswer(); });
    assert.deepEqual(mutationsAfter(start), []);
  });
}

test("a new link in full detail atomically protects a brief-wide Send, Remove and Later; replacement cannot inherit old callbacks", async t => {
  const parked = { ...w, snooze: { at: now, until: "next-event", keys: needsYou(w).map(needKey) } };
  const independent = permissionedBrief("acme-original", { decisions: [
    { id: "D1", question: "Name the archive?", options: [{ letter: "A", label: "Daily archive", consequence: null }], recommend: null, chosen: null, words: null },
    { id: "D2", question: "Keep it for a week?", options: [{ letter: "A", label: "Keep a week", consequence: null }], recommend: null, chosen: null, words: null },
  ] });
  let live = independent;
  const row = rowForBrief(independent);
  const data = await mount(t, false, parked, row, parked, () => live);
  await act(await waitForButton(data, /Daily archive/));
  await act(await waitForButton(data, /Keep a week/));
  const send = await waitForButton(data, /Send (answers|2 answers)/i);
  const start = rpcCalls.length;
  live = { ...independent, decisions: independent.decisions.slice(0, 1) };
  await act(() => {
    data.query.setQueryData(briefQueryKey(row), { brief: live });
    send();
  });
  assert.deepEqual(mutationsAfter(start), [], "a removed pick refuses the whole generic submission");
  live = independent;
  await act(() => { data.query.setQueryData(briefQueryKey(row), { brief: live }); });
  await act(await waitForButton(data, /Remove the agent's ask/));
  const remove = await waitForButton(data, "Remove the agent's ask");
  await act(await waitForButton(data, "Later (L)"));
  const chooseLater = await waitForButton(data, /In 1 hour|Tonight/);
  live = { ...independent, questionIds: [q.id], decisions: [...independent.decisions, { ...independent.decisions[0], id: q.id, question: q.question }] };
  await act(() => {
    data.query.setQueryData(briefQueryKey(row), { brief: live });
    send(); remove(); chooseLater();
  });
  assert.deepEqual(mutationsAfter(start), []);
  assert.equal(data.calls.snooze, 0);
  assert.equal(data.button(/Daily archive|Keep both|Remove the agent's ask/), undefined);
  assert.ok(data.button("Later (L)")?.props.disabled || data.button("Later (L)")?.props.accessibilityState?.disabled);
  live = permissionedBrief("acme-replacement");
  const replacement = rowForBrief(live, 2);
  await act(() => data.set(parked, replacement));
  const sendNew = await waitForButton(data, /Daily archive/);
  await act(send);
  assert.deepEqual(mutationsAfter(start), []);
  await act(sendNew);
  assert.equal(mutationsAfter(start).length, 1);
  assert.equal(mutationsAfter(start)[0].name, "follow.brief-action");
  assert.equal((mutationsAfter(start)[0].input as { briefId: string }).briefId, live.id);
});

test("the guarded brief rechecks deferred Done and preserves an accepted action after navigation", async t => {
  const { BriefCard } = await import("../client/brief");
  const b = permissionedBrief("acme-done", { kind: "action", decisions: [], moves: [
    { kind: "done", label: "Done", prKey: null, url: null, agentId: null },
  ] });
  let selected = true, eligible = true, dispatchChecks = 0;
  const query = testQueryClient();
  let rendered!: ReturnType<typeof create>;
  const props: Parameters<typeof BriefCard>[0] = {
    item: { type: "plugin", kind: "brief", version: 1, data: b },
    theme, host: { id: "", label: "" }, layout: { compact: true, platform: "android" }, timestamp: new Date(b.at),
    agentId: flagged.agentId, deps: { workspace: () => listEntry(w) as never, signOff: noop, openAgent: noop, openPanel: noop, openNext: noop },
    catchUp: { canStart: () => selected && eligible, canContinue: () => eligible, canSendDeferred: async () => { dispatchChecks++; return eligible; } },
  };
  const button = () => rendered.root.findAll(n => typeof n.type === "string" && n.props.accessibilityLabel === "Done" && !!n.props.onPress)[0]?.props.onPress;
  const mountBrief = () => act(() => { rendered = create(h(QueryClientProvider, { client: query }, h(BriefCard, props))); });
  await mountBrief();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  hosts.push(99);
  t.after(async () => {
    hosts.splice(hosts.indexOf(99), 1);
    for (const toast of toastsNow()) dismissToast(toast.id);
    t.mock.timers.reset();
    await act(() => rendered.unmount());
    query.clear();
  });
  const start = rpcCalls.length;
  await act(button()!);
  assert.ok(toastsNow().some(toast => toast.actions.some(a => a.label === "Undo")));
  eligible = false;
  await act(async () => { t.mock.timers.tick(UNDO_WINDOW_MS); });
  assert.equal(dispatchChecks, 1);
  assert.deepEqual(mutationsAfter(start), []);
  await act(() => rendered.unmount());
  await mountBrief();
  eligible = true;
  await act(button()!);
  selected = false;
  await act(async () => { t.mock.timers.tick(UNDO_WINDOW_MS); });
  assert.equal(dispatchChecks, 2);
  assert.equal(mutationsAfter(start).length, 1);
  assert.equal((mutationsAfter(start)[0].input as { briefId: string }).briefId, b.id);
});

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
