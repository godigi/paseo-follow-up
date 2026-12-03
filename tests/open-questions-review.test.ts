// every-open-question-keeps-its-workspace-in-needs-you (AGENTS.md invariant 209), as the surfaces act on it: the pane of
// the row added for a workspace's questions, the side panel, the pill, Catch up and the row menu draw and move only what
// the one selection gives them; and the developer's Later covers what was on screen and stays ended once ended.
// The real screens under the native stand-in, and the real client store, inbox and state store. Fictional data only.
import { tempDir, testStore } from "./support/store-temp-dir";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement as ce } from "react";
import { testQueryClient } from "./support/query-client";
import { until } from "./support/until";
import { activeNeeds, needsYou } from "../shared/attention";
import { buildHome, homeCounts } from "../shared/home";
import { DEFAULT_HOME_VIEW } from "../shared/home-arrange";
import { newEntry, type InboxRow } from "../shared/inbox";
import { questionSchema, type Question } from "../shared/questions";
import { listEntry, type ListWorkspace } from "../shared/list";
import { DEVELOPER } from "../shared/actor";
import type { State, Workspace } from "../shared/model";
import { developerAnswer } from "../server/questions";
import { controlWorkspace, rowLaterWriter } from "../server/agent-actions";
import { Inbox, type AgentInfo, type Directory } from "../server/inbox";
import { Store } from "../server/store";
import { clock, pr, snapshot, workspace } from "./fixtures";

const createElement = (type: unknown, props: unknown, ...kids: unknown[]) => ce(type as never, props as never, ...(kids as never[]));
register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: Record<string, any>; children: unknown[] };
type Rendered = { root: { findAll(f: (n: Node) => boolean): Node[] }; unmount(): void };
const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => Rendered; act: (f: () => Promise<void> | void) => Promise<void> };
const native = await import("./support/native/plugin-client.mjs" as string) as { rpcCalls: { name: string; input: any }[]; rpc: { reply: (name: string, input: any) => unknown }; paseoHost: { set(api: unknown): void } };
const { QueryClientProvider } = await import("@tanstack/react-query");
const { FollowHome } = await import("../client/home");
const { CatchUp } = await import("../client/catch-up");
const { PanelWorkspace } = await import("../client/panel");
const { PillPopover, targets } = await import("../client/pill");
const { useRowMenu } = await import("../client/row-actions");
const { createInboxStore } = await import("../client/inbox-store");
const { pillState } = await import("../shared/headline");
const { forgetKept } = await import("../client/kept");
const { createWebSearchFocus } = await import("../client/search-focus");

const colors = new Proxy({}, { get: () => "#888888" });
const theme = new Proxy({ colors }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : colors) }) as never;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = (min: number) => new Date(clock + min * 60_000).toISOString();
const NOW = clock + 180 * 60_000;
const W = "w-acme", MAIN = "main-agent", HELPER = "helper-agent";
const question = (id: string, patch: Record<string, unknown> = {}): Question => questionSchema.parse({
  id, title: `Decide ${id} for the export`, question: `Which way for ${id}?`, askedBy: MAIN, askedAt: at(Number(id.slice(1))),
  mode: "work-around", recommended: "A", options: [{ letter: "A", label: "Now" }, { letter: "B", label: "Next week" }], ...patch,
});
const ready = pr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "MERGEABLE_PENDING_CI" }) });
const repair = { id: "b-fix", state: "pending", attempts: 0, createdAt: at(10), sentAt: null, settledAt: null, activityAt: null, result: null,
  tasks: [{ key: "checks:example/app#1", kind: "checks", target: "example/app#1", title: "Fix checks", fingerprint: "f1" }] };
const acme = (patch: Partial<Workspace> = {}): Workspace => workspace({ id: W, title: "acme export", mainAgentId: MAIN, contributorAgentIds: [HELPER], prs: [], questions: [question("Q1")], updatedAt: at(120), ...patch });
const row = (agentId: string, patch: Partial<InboxRow> = {}): InboxRow => ({ agentId, workspaceId: W, title: agentId === MAIN ? "Main" : "Helper", workspaceTitle: "acme export", multiRoot: true, status: "idle", delegatedFrom: null, resumesAt: null,
  lastActivityAt: at(100), needs: null, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null, ...patch });
const running = (agentId: string) => row(agentId, { status: "running", turnStartedAt: at(150) });
const flag = (since: number, reason = "finished") => ({ reasons: [{ reason: reason as never, at: at(since), detail: "Asks for a decision", dedupeKey: reason }], since: at(since) });
const covering = (w: Workspace, ids: string[], until: string): Workspace => {
  const next = structuredClone(w);
  controlWorkspace({ version: 1, workspaces: [next] } as State, { workspaceId: W, snooze: { until }, snoozeKeys: ids.map(id => `question:${id}`) }, Date.now());
  return next;
};
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();
const nextWeek = () => new Date(Date.now() + 7 * 86_400_000).toISOString();

// ---------- the screens ----------

const still = () => () => {};
type Moves = { name: string; args: unknown[] }[];
function sourcesFor(rows: InboxRow[], tracked: ListWorkspace[], moves: Moves = []) {
  const listed: never[] = [];
  const usage = { resources: undefined, accounts: listed };
  const queue = { needs: listed, revision: "" };
  const log = (name: string) => async (...args: unknown[]) => { moves.push({ name, args }); };
  const inboxBase: Record<string, unknown> = { subscribe: still, version: () => 1, rows: () => rows, enabled: () => true, overseer: () => null, recent: () => null, refresh: () => {},
    snooze: log("snooze"), unsnooze: log("unsnooze"), signOff: log("signOff"), noteLater: (...args: unknown[]) => moves.push({ name: "noteLater", args }), doneWindow: () => false };
  const nothing = () => undefined;
  const inbox = new Proxy(inboxBase, { get: (t, k) => k in t ? t[k as string] : nothing });
  const extrasBase: Record<string, unknown> = { subscribe: still, version: () => 1, sort: () => "urgency", sidebarSort: () => "urgency", view: () => DEFAULT_HOME_VIEW, priorities: () => listed, usage: () => usage, rank: () => null, overseer: () => null,
    context: () => listed, dispatches: () => listed, prStatsOn: () => false, queue: () => queue, compass: () => undefined, refreshContext: async () => {}, askContext: async () => ({}), agents: () => listed, onActivity: still, watchAgent: still, searchFocus: createWebSearchFocus() };
  const extras = new Proxy(extrasBase, { get: (t, k) => k in t ? t[k as string] : nothing });
  return {
    inbox, extras,
    live: { subscribe: still, version: () => 1, get: (id: string) => tracked.find(w => w.id === id), all: () => tracked, archived: () => listed, refresh: () => {} },
    paseo: { subscribe: still, version: () => 1, all: () => listed, get: () => undefined },
  } as never;
}
type Sent = { agentId: string; text: string };
function agents(sent: Sent[], permissions: Record<string, unknown[]> = {}) {
  native.paseoHost.set({ agents: { subscribe: () => () => {}, list: () => [], get: () => null, ref: (id: string) => ({ id, status: "idle", pendingPermissions: permissions[id] ?? [], current: () => null,
    refresh: async () => null, subscribe: () => () => {}, timeline: { refetch: async () => ({ entries: [] }) }, send: async (text: string) => { sent.push({ agentId: id, text }); } }) } });
}
async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const error = console.error, warn = console.warn; console.error = () => {}; console.warn = () => {};
  try { return await work(); } finally { console.error = error; console.warn = warn; }
}
/** `hangs`: a read in this screen never answers, so there is none to wait for. */
async function mount(el: unknown, { hangs = false } = {}) {
  let r!: Rendered;
  const client = testQueryClient({ defaultOptions: { queries: { retry: false } } });
  await quietly(() => act(async () => { r = create(createElement(QueryClientProvider, { client }, el)); }));
  const turn = () => quietly(() => act(async () => { await new Promise(res => setImmediate(res)); }));
  /** What the last act started has answered: no read or write in flight, and its renders are drawn. */
  const settle = async () => { await turn(); if (!hangs) await until(async () => { await turn(); return !client.isFetching() && !client.isMutating(); }, "the screen's reads"); };
  await settle();
  const all = (f: (n: Node) => boolean) => r.root.findAll(n => typeof n.type !== "string" && f(n));
  const texts = () => r.root.findAll(n => n.type === "Text").flatMap(n => (n.children ?? []).filter(c => typeof c === "string")).join(" ");
  const labelled = (label: RegExp) => all(x => typeof x.props.onPress === "function" && !x.props.disabled && label.test(String(x.props.accessibilityLabel ?? x.props.title ?? "")));
  /**
   * The controls matching, by name. Assert on these, never on the rendered nodes: a failing assert diffs what it is
   * given, and diffing a rendered tree takes memory without bound.
   */
  const names = (label: RegExp) => labelled(label).map(n => String(n.props.accessibilityLabel ?? n.props.title));
  const press = async (label: RegExp) => { const n = labelled(label)[0]; assert.ok(n, `a control labelled ${label}`); await quietly(() => act(async () => { await n.props.onPress(); })); await settle(); };
  return { all, texts, labelled, names, press, settle, unmount: () => quietly(() => act(() => r.unmount())) };
}
const reply = (w: Workspace) => (name: string) => name === "follow.get" ? { workspace: w, error: null } : name === "follow.cards" ? { cards: [], removed: [] } : null;
/** Home on a phone with one row selected, as a tap on it leaves the screen. */
async function homeAt(item: string, rows: InboxRow[], w: Workspace, moves: Moves = []) {
  forgetKept?.(); native.rpc.reply = reply(w);
  const sources = sourcesFor(rows, [listEntry(w) as ListWorkspace], moves);
  const deps = { sources, openSettings: () => {}, openPanel: () => {}, openLog: () => {}, openHome: () => {}, briefDeps: {} };
  return mount(createElement(FollowHome, { theme, layout: { compact: true, platform: "android" }, host: { id: "h", label: "h" }, params: { item }, navigation: { openAgent: () => {}, openWorkspace: () => {} }, deps }));
}

test("selecting the added row on Home shows what that row owns: no Merge, no repairs, and what is in Later stays out", async () => {
  agents([]);
  const w = covering(acme({ questions: [question("Q1"), question("Q2")], prs: [ready], batches: [repair as never] }), ["Q1"], tomorrow());
  const rows = [running(MAIN), running(HELPER)];
  const added = buildHome({ rows, tracked: [listEntry(w) as ListWorkspace], paseo: [], now: Date.now() }).byKey.get(`ws:${W}`)!;
  assert.deepEqual(added.owns, ["question:Q2"]);
  const home = await homeAt(added.key, rows, w);
  try {
    assert.match(home.texts(), /Decide Q2 for the export/);
    assert.doesNotMatch(home.texts(), /Decide Q1 for the export[^]*Which way for Q1\?/, "the covered question isn't put back");
    assert.deepEqual(home.names(/^(Merge|Send 1 repair|Add reviewers)/), [], "no agent action rides the row");
    await home.press(/More actions for this workspace/);
    assert.deepEqual(home.names(/^(Send 1 repair|Merge|Sign off)/), [], "nor the pane's More menu");
  } finally { await home.unmount(); }
});

test("the added row's pane shows no agent's permission", async () => {
  const permission = { id: "p1", name: "Bash", title: "Run the export?" };
  agents([], { [HELPER]: [permission] });
  const w = acme();
  const rows = [row(HELPER, { needs: flag(5, "permission") })];
  const home = await homeAt(`ws:${W}`, rows, w);
  try {
    assert.match(home.texts(), /Decide Q1 for the export/);
    assert.deepEqual(home.names(/^Allow$/), [], "the contributor's permission stays on its own row");
  } finally { await home.unmount(); }
});

test("selecting the added row on Home and sending its phone reply reaches the main agent", async () => {
  const sent: Sent[] = [];
  agents(sent);
  const home = await homeAt(`ws:${W}`, [running(MAIN)], acme());
  try {
    const field = home.all(x => typeof x.props.onChangeText === "function" && x.props.placeholder === "Reply to the agent")[0];
    assert.ok(field, "the phone's reply box");
    await quietly(() => act(() => { field.props.onChangeText("Go with the second one"); }));
    await home.press(/^Send( to .*)?$/);
    await until(() => sent.length > 0, "the reply to reach an agent");
    assert.deepEqual(sent, [{ agentId: MAIN, text: "Go with the second one" }]);
    assert.equal(home.all(x => /Sending clears Needs you/.test(String(x.props.accessibilityHint ?? ""))).length, 0, "a reply here leaves the questions asking");
  } finally { await home.unmount(); }
});

test("the side panel keeps what is in Later out of Needs you and lists it as Later", async () => {
  agents([]);
  const w = covering(acme({ questions: [question("Q1"), question("Q2")] }), ["Q1"], tomorrow());
  forgetKept?.(); native.rpc.reply = reply(w);
  const panel = await mount(createElement(PanelWorkspace, { workspaceId: W, workspace: w, theme, layout: { compact: true, platform: "android" }, host: { id: "h", label: "h" }, place: "panel", tab: "t",
    openOverview: () => {}, openSettings: () => {}, navigation: { openAgent: () => {}, openWorkspace: () => {} } }));
  try {
    const needs = panel.all(x => x.props.title === "Needs you" && "count" in x.props)[0];
    assert.equal(needs?.props.count, 1, "only the new question needs the developer");
    assert.match(panel.texts(), /Later (until )?/);
    assert.match(panel.texts(), /1 needs you/);
  } finally { await panel.unmount(); }
});

// ---------- the pill ----------

const pillDeps = (rows: InboxRow[], w: ListWorkspace, moves: Moves) => { const sources = sourcesFor(rows, [w], moves) as unknown as { inbox: unknown; live: unknown }; return { inbox: sources.inbox, live: sources.live, openPanel: () => {}, openNext: () => {} }; };

test("the pill's popover doesn't put a covered question back, and its Later covers what it shows", async () => {
  agents([]);
  const w = covering(acme({ questions: [question("Q1"), question("Q2")] }), ["Q1"], tomorrow());
  const listed = listEntry(w) as ListWorkspace;
  const moves: Moves = [];
  native.rpc.reply = reply(w);
  const pop = await mount(createElement(PillPopover, { deps: pillDeps([row(MAIN, { needs: flag(5) })], listed, moves), context: "agent", agentId: MAIN, workspaceId: W, theme, layout: { compact: true }, close: () => {} }));
  try {
    assert.match(pop.texts(), /Q2 · Decide Q2/);
    assert.doesNotMatch(pop.texts(), /Q1 · Decide Q1/);
    assert.doesNotMatch(pop.texts(), /1 of 2/);
    await pop.press(/^Later: Tomorrow/);
    assert.deepEqual(moves.find(m => m.name === "snooze")?.args[2], { [MAIN]: ["question:Q2"] });
  } finally { await pop.unmount(); }
});

test("a main row an agent snoozed whose brief links the only open question still has its pill", () => {
  const w = acme();
  const snoozed = row(MAIN, { needs: flag(5), snooze: { until: nextWeek(), at: at(6) }, brief: { kind: "decision", source: "agent", state: "open", ask: "Decide Q1", questionIds: ["Q1"], at: at(5) } });
  assert.equal(homeCounts(buildHome({ rows: [snoozed], tracked: [listEntry(w) as ListWorkspace], paseo: [], now: NOW })).needs, 1, "Home asks");
  const target = targets([snoozed], [listEntry(w) as ListWorkspace], NOW).get(MAIN)!;
  const state = pillState({ row: target.row, items: target.items, recent: null, now: NOW });
  assert.equal(state?.mode, "workspace");
});

test("under a flag the pill still counts nothing that is in the workspace's Later", () => {
  const w = acme({ hold: "Paused after 3 failed sends" });
  controlWorkspace({ version: 1, workspaces: [w] } as State, { workspaceId: W, snooze: { until: nextWeek() }, snoozeKeys: ["hold"] }, Date.now());
  const flagged = row(MAIN, { needs: flag(5) });
  assert.deepEqual(targets([flagged], [listEntry(w) as ListWorkspace], Date.now()).get(MAIN)!.items.map(i => i.key), ["question:Q1"]);
});

// ---------- Catch up ----------

const catchUp = (sources: unknown) => createElement(CatchUp, { theme, compact: true, deps: { sources, briefDeps: {}, openHome: () => {}, openPanel: () => {} }, navigation: undefined, onExit: () => {} });

test("Catch up never offers Sign off for a copied or failed answer while the workspace read is pending or fails", async () => {
  agents([]);
  for (const state of ["copied", "failed"]) {
    const w = acme({ questions: [question("Q1", { answer: { choice: "A", at: at(60), by: "developer", delivery: { state, to: MAIN, messageId: null, at: at(60), reason: state === "failed" ? "The agent is gone." : null } } })] });
    for (const [hangs, read] of [[true, () => new Promise(() => {})], [false, () => { throw new Error("offline"); }]] as const) {
      forgetKept?.(); native.rpc.reply = read;
      const deck = await mount(catchUp(sourcesFor([running(MAIN)], [listEntry(w) as ListWorkspace])), { hangs });
      try {
        assert.match(deck.texts(), /Your Q1 answer/);
        assert.deepEqual(deck.names(/^Sign off/), [], `${state}: no Sign off stands in for the card`);
        assert.doesNotMatch(deck.texts(), /Nothing to decide/);
      } finally { await deck.unmount(); }
    }
  }
});

test("Catch up's workspace Later moves on only once it is saved", async () => {
  agents([]);
  const w = acme({ questions: [question("Q1"), question("Q2")] });
  forgetKept?.(); native.rpcCalls.length = 0;
  native.rpc.reply = name => { if (name === "follow.control") throw new Error("Follow-up is restarting."); return reply(w)(name); };
  const deck = await mount(catchUp(sourcesFor([running(MAIN)], [listEntry(w) as ListWorkspace])));
  try {
    assert.match(deck.texts(), /Q1 · Decide Q1/);
    await deck.press(/^Later$/);
    await deck.press(/^Tomorrow/);
    await until(() => native.rpcCalls.some(c => c.name === "follow.control"), "the Later to be sent");
    await deck.settle();
    assert.equal(native.rpcCalls.filter(c => c.name === "follow.control").length, 1);
    assert.match(deck.texts(), /Q1 · Decide Q1/, "the refused card stays on screen");
    assert.doesNotMatch(deck.texts(), /Q2 · Decide Q2 for the export[^]*Which way for Q2\?/);
  } finally { await deck.unmount(); }
});

// ---------- Later, through the real stores ----------

async function worker(t: TestContext, w: Workspace, dir?: string, lastSeen?: string) {
  const root = dir ?? await tempDir(t, "asks-review-");
  const store = testStore(Store, root);
  if (!dir) await store.mutate(s => { s.workspaces = [w]; });
  const list: AgentInfo[] = [MAIN, HELPER].map(id => ({ id, workspaceId: W, parentAgentId: null, title: id, status: "idle", archivedAt: null, updatedAt: at(1), lastUserMessageAt: null, requiresAttention: !!lastSeen && id === MAIN, attentionReason: lastSeen && id === MAIN ? "finished" : null, ...(lastSeen && id === MAIN ? { attentionTimestamp: at(100) } : {}) }));
  const directory: Directory = { async agents() { return list; }, async workspaces() { return [{ id: W, name: "acme export" }]; }, async agent(id) { return list.find(a => a.id === id) ?? null; }, async tail() { return []; }, async clearAttention() {} };
  const inbox = testStore(Inbox, root, { enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }), directory, sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false }, guard: async () => null, graceMs: 5, now: () => NOW, rowLater: rowLaterWriter(store) });
  if (!dir) await inbox.store.mutate(s => { s.importedAt = at(0); s.lastSeen = at(1); s.primedAt = at(0); s.notifiedAt = at(0); s.entries[MAIN] = { ...newEntry(MAIN), needs: flag(5) }; });
  const read = async () => (await store.snapshot()).workspaces[0]!;
  const control = async (input: Record<string, unknown>) => store.mutate(s => controlWorkspace(s, { workspaceId: W, ...input } as never, Date.now()));
  const change = (work: (w: Workspace) => void) => store.mutate(s => { work(s.workspaces[0]!); });
  const active = async () => activeNeeds(await read()).map(i => i.key).sort();
  return { root, store, inbox, read, control, change, active, restart: async () => { await inbox.store.flush(); await store.flush(); return worker(t, w, root); } };
}
type Worker = Awaited<ReturnType<typeof worker>>;
/** The client's real inbox store over that worker: what it sends is what the worker gets. */
async function clientInbox(t: TestContext, f: Worker, held: () => ListWorkspace) {
  const sent: any[] = [];
  const rpc = async (contract: { name: string }, input: any) => {
    if (contract.name === "follow.inbox-list") return { etag: String(sent.length), ...await f.inbox.list() };
    if (contract.name === "follow.inbox-act") { sent.push(input); return f.inbox.act(input, DEVELOPER); }
    return {};
  };
  const store = createInboxStore({ rpc, paseo: { agents: { subscribe: () => () => undefined } } } as never);
  t.after(() => store.stop());
  store.settleWith(() => held(), () => () => {});
  await until(() => store.rows().length > 0, "the client's rows");
  return { store, sent };
}

test("Later on the main agent's row covers the questions on screen, not one that arrived just before the click", async t => {
  const f = await worker(t, acme());
  const onScreen = listEntry(await f.read()) as ListWorkspace;
  const client = await clientInbox(t, f, () => onScreen);
  await f.change(w => { w.questions.push(question("Q2")); });
  await client.store.snooze([MAIN], tomorrow());
  assert.deepEqual(client.sent[0].askKeys, { [MAIN]: ["question:Q1"] }, "the click says what it showed");
  assert.deepEqual((await f.read()).askLater!.map(r => r.key.split("|")[0]), ["question:Q1"]);
  assert.deepEqual(await f.active(), ["question:Q2"]);
});

test("an ended next-event Later stays ended: answering what ended it brings nothing back, across a restart", async t => {
  const f = await worker(t, acme());
  await f.control({ snooze: { until: "next-event" }, snoozeKeys: ["question:Q1"] });
  assert.deepEqual(await f.active(), []);
  await f.change(w => { w.questions.push(question("Q2")); });
  assert.deepEqual(await f.active(), ["question:Q1", "question:Q2"]);
  await f.change(w => { developerAnswer(w, "Q2", "A", undefined, "send", NOW); });
  assert.ok((await f.active()).includes("question:Q1"), "Q1 stays in Needs you");
  const g = await f.restart();
  assert.ok((await g.active()).includes("question:Q1"));
});

test("a workspace's own Later that a new need ended stays ended too, timed or not", async t => {
  for (const until of ["next-event", tomorrow()]) {
    const f = await worker(t, acme({ questions: [], hold: "Paused after 3 failed sends" }));
    await f.control({ snooze: { until }, snoozeKeys: ["hold"] });
    assert.deepEqual(await f.active(), []);
    await f.change(w => { w.questions.push(question("Q2")); });
    assert.deepEqual(await f.active(), ["hold", "question:Q2"]);
    await f.change(w => { w.questions = []; });
    assert.deepEqual(await f.active(), ["hold"], until);
  }
});

test("a finish found after a restart that ends a next-event row Later ends its questions' too", async t => {
  const f = await worker(t, acme(), undefined);
  await f.inbox.act({ action: "snooze", agentIds: [MAIN], until: "next-event", askKeys: { [MAIN]: ["question:Q1"] } } as never, DEVELOPER);
  assert.deepEqual(await f.active(), []);
  await f.inbox.store.mutate(s => { s.lastSeen = at(1); s.entries[MAIN]!.lastEventAt = at(2); });
  await f.inbox.store.flush(); await f.store.flush();
  const g = await worker(t, acme(), f.root, at(1));
  await g.inbox.start();
  assert.deepEqual(await g.active(), ["question:Q1"]);
});

test("Bring back now on the main agent's row brings back a question put off from the workspace's row", async t => {
  const f = await worker(t, acme());
  await f.control({ snooze: { until: nextWeek() }, snoozeKeys: ["question:Q1"] });
  await f.change(w => { w.questions.push(question("Q2")); });
  let workspaceNow = await f.read();
  const client = await clientInbox(t, f, () => listEntry(workspaceNow) as ListWorkspace);
  await client.store.snooze([MAIN], tomorrow());
  workspaceNow = await f.read();
  const shown = buildHome({ rows: (await f.inbox.list()).rows, tracked: [listEntry(workspaceNow) as ListWorkspace], paseo: [], now: Date.now() }).byKey.get(`agent:${MAIN}`)!;
  assert.deepEqual([shown.group, [...shown.owns!].sort()], ["later", ["question:Q1", "question:Q2"]], "the row in Later shows both");
  await client.store.unsnooze([MAIN]);
  assert.deepEqual(await f.active(), ["question:Q1", "question:Q2"]);
});

test("re-timing a Later row that holds two deadlines, then Undo, gives each question its own back", async t => {
  const f = await worker(t, acme({ questions: [question("Q1"), question("Q2")] }));
  const first = tomorrow(), second = nextWeek();
  await f.control({ snooze: { until: first }, snoozeKeys: ["question:Q1"] });
  await f.control({ snooze: { until: second }, snoozeKeys: ["question:Q2"] });
  const w = await f.read();
  const later = buildHome({ rows: [running(MAIN)], tracked: [listEntry(w) as ListWorkspace], paseo: [], now: Date.now() }).groups.find(g => g.id === "later")!.items[0]!;
  assert.deepEqual([...later.owns!].sort(), ["question:Q1", "question:Q2"]);
  let restore!: () => Promise<void>;
  const sources = sourcesFor([running(MAIN)], [listEntry(w) as ListWorkspace]) as unknown as { inbox: unknown };
  const inbox = new Proxy({ noteLater: (_label: string, _until: string, undo: () => Promise<void>) => { restore = undo; } } as Record<string, unknown>, { get: (t, k) => k in t ? t[k as string] : (sources.inbox as Record<string, unknown>)[k as string] });
  native.rpc.reply = async (name, input) => name === "follow.control" ? f.control(input) : null;
  let menu!: ReturnType<typeof useRowMenu>;
  const Probe = () => { menu = useRowMenu({ sources: { ...sources, inbox } as never, openFull: () => {}, openQuestion: () => {}, overseerOn: false }); return null; };
  const probe = await mount(createElement(Probe, {}));
  try {
    const items = menu.build(later).flatMap(x => x.items);
    await quietly(async () => { await menu.pick(later, items.find(i => i.action === "later_ws")!.children!.find(c => c.arg === "hour")!); });
    await probe.settle();
    assert.equal(new Set((await f.read()).askLater!.map(r => r.until)).size, 1, "both re-timed");
    await restore();
    assert.deepEqual((await f.read()).askLater!.map(r => [r.key.split("|")[0], r.until]).sort(), [["question:Q1", first], ["question:Q2", second]]);
  } finally { await probe.unmount(); }
});

test("a next-event Later's stored state grows with the needs, not with their square", async t => {
  const ids = Array.from({ length: 500 }, (_, i) => `Q${i + 1}`);
  const f = await worker(t, acme({ questions: ids.map(id => question(id, { askedAt: at(1) })) }));
  await f.control({ snooze: { until: "next-event" }, snoozeKeys: ids.slice(0, 250).map(id => `question:${id}`) });
  await f.control({ snooze: { until: "next-event" }, snoozeKeys: ids.slice(250).map(id => `question:${id}`) });
  const w = await f.read();
  assert.deepEqual(await f.active(), []);
  const needs = needsYou(w).map(i => `${i.key}|${"detail" in i ? i.detail : i.title}`);
  const stored = JSON.stringify([w.askLater, (w as { askLaterSeen?: string[] }).askLaterSeen ?? []]).length;
  assert.ok(stored < 6 * JSON.stringify(needs).length, `${stored} bytes for ${needs.length} needs`);
});
