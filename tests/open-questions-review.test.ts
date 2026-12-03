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
import { activeNeeds, needsYou, occurrencesOf } from "../shared/attention";
import { buildHome, homeCounts, shownAsks } from "../shared/home";
import { DEFAULT_HOME_VIEW } from "../shared/home-arrange";
import { newEntry, type InboxRow } from "../shared/inbox";
import { briefSchema } from "../shared/brief";
import { questionSchema, type Question } from "../shared/questions";
import { listEntry, type ListWorkspace } from "../shared/list";
import { DEVELOPER } from "../shared/actor";
import type { State, Workspace } from "../shared/model";
import { developerAnswer } from "../server/questions";
import { controlWorkspace } from "../server/agent-actions";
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
const { contributeInboxCommands } = await import("../client/inbox");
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
/** The occurrences of these questions' asks, as a row draws them. */
const tokens = (w: Workspace, ids: string[]) => occurrencesOf(needsYou(w).filter(i => "questionId" in i && ids.includes(i.questionId)));
const covering = (w: Workspace, ids: string[], until: string): Workspace => {
  const next = structuredClone(w);
  controlWorkspace({ version: 1, workspaces: [next] } as State, { workspaceId: W, asks: { change: "later", owner: `ws:${W}`, keys: tokens(next, ids), until, at: new Date().toISOString() } }, Date.now());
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
    assert.deepEqual(pop.names(/^Later: Next event/), [], "with a question on it, times only");
    await pop.press(/^Later: Tomorrow/);
    assert.deepEqual(moves.find(m => m.name === "snooze")?.args[2], { [MAIN]: { workspaceId: W, owner: `agent:${MAIN}`, keys: tokens(w, ["Q2"]) } });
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
  const inbox = testStore(Inbox, root, { enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }), directory, sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false }, guard: async () => null, graceMs: 5, now: () => NOW });
  if (!dir) await inbox.store.mutate(s => { s.importedAt = at(0); s.lastSeen = at(1); s.primedAt = at(0); s.notifiedAt = at(0); s.entries[MAIN] = { ...newEntry(MAIN), needs: flag(5) }; });
  const read = async () => (await store.snapshot()).workspaces[0]!;
  const control = async (input: Record<string, unknown>) => structuredClone(await store.mutate(s => controlWorkspace(s, { workspaceId: W, ...input } as never, Date.now())));
  const change = (work: (w: Workspace) => void) => store.mutate(s => { work(s.workspaces[0]!); });
  const active = async () => activeNeeds(await read()).map(i => i.key).sort();
  /** Home as it is drawn now, over the real inbox rows. */
  const home = async (rows?: InboxRow[]) => buildHome({ rows: rows ?? (await inbox.list()).rows, tracked: [listEntry(await read()) as ListWorkspace], paseo: [], now: Date.now() });
  return { root, store, inbox, read, control, change, active, home, restart: async () => { await inbox.store.flush(); await store.flush(); return worker(t, w, root); } };
}
type Worker = Awaited<ReturnType<typeof worker>>;
/** The client's real inbox store over that worker: what it sends is what the worker gets. */
async function clientInbox(t: TestContext, f: Worker, held: () => ListWorkspace) {
  const sent: any[] = [];
  const rpc = async (contract: { name: string }, input: any) => {
    if (contract.name === "follow.inbox-list") return { etag: String(sent.length), ...await f.inbox.list() };
    if (contract.name === "follow.inbox-act") { sent.push(input); return f.inbox.act(input, DEVELOPER); }
    if (contract.name === "follow.control") { sent.push(input); const { workspaceId: _, ...rest } = input; return f.control(rest); }
    return {};
  };
  const store = createInboxStore({ rpc, paseo: { agents: { subscribe: () => () => undefined } } } as never);
  t.after(() => store.stop());
  store.settleWith(() => held(), () => () => {});
  await until(() => store.rows().length > 0, "the client's rows");
  return { store, sent };
}
const coveredIds = async (f: Worker) => ((await f.read()).askLater ?? []).map(r => r.key.split("@")[0]).sort();
const mainShown = async (f: Worker) => shownAsks((await f.home()).byKey.get(`agent:${MAIN}`)!)!;

test("Later on the main agent's row covers the questions on screen, not one that arrived just before the click", async t => {
  const f = await worker(t, acme());
  const onScreen = listEntry(await f.read()) as ListWorkspace;
  const shown = await mainShown(f);
  const client = await clientInbox(t, f, () => onScreen);
  await f.change(w => { w.questions.push(question("Q2")); });
  await client.store.snooze([MAIN], tomorrow(), shown);
  assert.deepEqual(client.sent.map(x => [x.asks?.change ?? x.action, x.asks?.keys ?? x.agentIds]), [["later", shown[MAIN]!.keys], ["snooze", [MAIN]]], "the click says what it showed, the questions first");
  assert.deepEqual(await coveredIds(f), ["question:Q1"]);
  assert.deepEqual(await f.active(), ["question:Q2"]);
});

test("a refused Later on the main agent's row puts nothing off: no question covered, the row as it was, nothing to undo", async t => {
  const f = await worker(t, acme());
  const shown = await mainShown(f);
  const client = await clientInbox(t, f, () => listEntry(acme()) as ListWorkspace);
  await assert.rejects(client.store.snooze([MAIN], "next-event", shown), /only be put off until a time/);
  assert.deepEqual(client.sent.filter(x => x.action), [], "the row's own Later isn't sent");
  assert.equal((await f.read()).askLater, undefined);
  assert.equal(client.store.rows().find(r => r.agentId === MAIN)!.snooze, null);
  assert.equal(client.store.recent(), null);
});

test("Undo on the main agent's row gives the row and its questions back what they had", async t => {
  const f = await worker(t, acme());
  const shown = await mainShown(f);
  const client = await clientInbox(t, f, () => listEntry(acme()) as ListWorkspace);
  await client.store.snooze([MAIN], tomorrow(), shown);
  assert.deepEqual(await f.active(), []);
  await client.store.undo([MAIN]);
  assert.deepEqual(await f.active(), ["question:Q1"]);
  assert.equal((await f.inbox.list()).rows.find(r => r.agentId === MAIN)!.snooze, null);
});

test("a finish found after a restart leaves a question in its timed Later", async t => {
  const f = await worker(t, acme(), undefined);
  const shown = await mainShown(f);
  const client = await clientInbox(t, f, () => listEntry(acme()) as ListWorkspace);
  await client.store.snooze([MAIN], tomorrow(), shown);
  await f.inbox.store.mutate(s => { s.lastSeen = at(1); s.entries[MAIN]!.lastEventAt = at(2); });
  await f.inbox.store.flush(); await f.store.flush();
  const g = await worker(t, acme(), f.root, at(1));
  await g.inbox.start();
  assert.deepEqual(await coveredIds(g), ["question:Q1"]);
  assert.deepEqual(await g.active(), []);
});

test("Bring back now on the main agent's row brings back a question put off from the workspace's row", async t => {
  const f = await worker(t, acme());
  await f.control({ asks: { change: "later", owner: `ws:${W}`, keys: tokens(acme(), ["Q1"]), until: nextWeek(), at: at(170) } });
  await f.change(w => { w.questions.push(question("Q2")); });
  let workspaceNow = await f.read();
  const client = await clientInbox(t, f, () => listEntry(workspaceNow) as ListWorkspace);
  await client.store.snooze([MAIN], tomorrow(), await mainShown(f));
  workspaceNow = await f.read();
  const shown = (await f.home()).byKey.get(`agent:${MAIN}`)!;
  assert.deepEqual([shown.group, [...shown.owns!].sort()], ["later", ["question:Q1", "question:Q2"]], "the row in Later shows both");
  await client.store.unsnooze([MAIN], shownAsks(shown));
  assert.deepEqual(await f.active(), ["question:Q1", "question:Q2"]);
});

test("re-timing a Later row that holds two deadlines, then Undo, gives each question its own back", async t => {
  const f = await worker(t, acme({ questions: [question("Q1"), question("Q2")] }));
  const first = tomorrow(), second = nextWeek();
  await f.control({ asks: { change: "later", owner: `ws:${W}`, keys: tokens(await f.read(), ["Q1"]), until: first, at: at(170) } });
  await f.control({ asks: { change: "later", owner: `ws:${W}`, keys: tokens(await f.read(), ["Q2"]), until: second, at: at(171) } });
  const w = await f.read();
  const later = (await f.home([running(MAIN)])).groups.find(g => g.id === "later")!.items[0]!;
  assert.deepEqual([...later.owns!].sort(), ["question:Q1", "question:Q2"]);
  let restore!: () => Promise<void>;
  const sources = sourcesFor([running(MAIN)], [listEntry(w) as ListWorkspace]) as unknown as { inbox: unknown };
  const inbox = new Proxy({ noteLater: (_label: string, _until: string, undo: () => Promise<void>) => { restore = undo; } } as Record<string, unknown>, { get: (t, k) => k in t ? t[k as string] : (sources.inbox as Record<string, unknown>)[k as string] });
  const calls: any[] = [];
  native.rpc.reply = async (name, input) => { if (name !== "follow.control") return null; calls.push(input); const { workspaceId: _, ...rest } = input; return f.control(rest); };
  let menu!: ReturnType<typeof useRowMenu>;
  const Probe = () => { menu = useRowMenu({ sources: { ...sources, inbox } as never, openFull: () => {}, openQuestion: () => {}, overseerOn: false }); return null; };
  const probe = await mount(createElement(Probe, {}));
  try {
    const items = menu.build(later).flatMap(x => x.items);
    const choices = items.find(i => i.action === "later_ws")!.children!.map(c => c.arg);
    assert.ok(!choices.includes("next-event"), "a row with questions offers times only");
    await quietly(async () => { await menu.pick(later, items.find(i => i.action === "later_ws")!.children!.find(c => c.arg === "hour")!); });
    await probe.settle();
    assert.equal(new Set((await f.read()).askLater!.map(r => r.until)).size, 1, "both re-timed");
    await restore();
    const each = async () => (await f.read()).askLater!.map(r => [r.key.split("@")[0], r.until]).sort();
    assert.deepEqual(await each(), [["question:Q1", first], ["question:Q2", second]]);
    // A repeated Undo (a lost reply, sent again) changes nothing more.
    await restore();
    assert.deepEqual(await each(), [["question:Q1", first], ["question:Q2", second]]);
  } finally { await probe.unmount(); }
});

// ---------- the redesign's screens ----------

const { pendingAnswers, pendingKey, subscribePendingAnswers, clearPendingAnswer } = await import("../client/pending-answers");
const { hosts, toastsNow, dismissToast } = await import("../client/toast-store");
const { withPendingAnswers } = await import("../shared/optimistic-answers");

/** Sources whose live store reads the developer's answers in flight, as the real one does (client/live.tsx). */
function answeringSources(rows: InboxRow[], w: ListWorkspace, moves: Moves = []) {
  const base = sourcesFor(rows, [w], moves) as unknown as Record<string, any>;
  let version = 1, drawn: ListWorkspace[] | null = null;
  const listeners = new Set<() => void>();
  const off = subscribePendingAnswers(() => { version++; drawn = null; for (const l of listeners) l(); });
  const all = () => drawn ??= [withPendingAnswers(w, pendingAnswers(), pendingKey)];
  const live = { subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; }, version: () => version, get: (id: string) => all().find(x => x.id === id), all, archived: () => [], refresh: () => {} };
  return { sources: { ...base, live } as never, stop: off };
}

test("one open deck: an accepted answer stays done, a refused one comes back next though the deck moved on", async t => {
  agents([]);
  const w = acme({ questions: [question("Q1"), question("Q2"), question("Q3")] });
  const replies = new Map<string, { accept: () => void; refuse: () => void }>();
  forgetKept?.();
  native.rpc.reply = (name, input) => name !== "follow.answer-question" ? reply(w)(name) : new Promise((resolve, reject) => {
    replies.set(input.questionId, { accept: () => resolve({ question: { answer: { delivery: { state: "sent" } } } }), refuse: () => reject(new Error("Follow-up is restarting.")) });
  });
  const { sources, stop } = answeringSources([running(MAIN)], listEntry(w) as ListWorkspace);
  t.after(() => { stop(); for (const id of ["Q1", "Q2", "Q3"]) clearPendingAnswer(W, id); });
  const deck = await mount(catchUp(sources), { hangs: true });
  try {
    const answer = async (id: string) => {
      assert.match(deck.texts(), new RegExp(`${id} · Decide ${id}`));
      await deck.press(/^A\. Now/);
      await deck.press(/^Send to agent$/);
      await until(() => replies.has(id), `${id}'s answer to be sent`);
    };
    await answer("Q1");
    await answer("Q2");
    assert.match(deck.texts(), /Q3 · Decide Q3/);
    await quietly(() => act(async () => { replies.get("Q1")!.accept(); }));
    await quietly(() => act(async () => { replies.get("Q2")!.refuse(); }));
    await deck.settle();
    assert.match(deck.texts(), /Q3 · Decide Q3/, "the card on screen stays");
    await deck.press(/^Skip this question/);
    assert.match(deck.texts(), /Q2 · Decide Q2/, "the refused one is next");
    assert.match(deck.texts(), /Not sent/);
    // Its Retry on the card goes out and is accepted: the deck goes on to what is left, never back to Q1.
    replies.delete("Q2");
    await deck.press(/^Retry sending your Q2 answer/);
    await until(() => replies.has("Q2"), "the Retry to be sent");
    await quietly(() => act(async () => { replies.get("Q2")!.accept(); }));
    await deck.settle();
    assert.doesNotMatch(deck.texts(), /Q1 · Decide Q1/);
  } finally { await deck.unmount(); }
});

test("a refused workspace Later that the toast's Retry then saves moves the deck on", async t => {
  agents([]);
  const w = acme({ questions: [question("Q1"), question("Q2")] });
  let refuse = true;
  forgetKept?.(); native.rpcCalls.length = 0;
  native.rpc.reply = name => { if (name !== "follow.control") return reply(w)(name); if (refuse) throw new Error("Follow-up is restarting."); return w; };
  hosts.push(-1);
  t.after(() => { hosts.splice(hosts.indexOf(-1), 1); for (const x of [...toastsNow()]) dismissToast(x.id); });
  const deck = await mount(catchUp(sourcesFor([running(MAIN)], [listEntry(w) as ListWorkspace])));
  try {
    await deck.press(/^Later$/);
    assert.deepEqual(deck.names(/^Next event/), [], "a question card offers times only");
    await deck.press(/^Tomorrow/);
    await until(() => toastsNow().some(x => x.tone === "error"), "the refusal's toast");
    assert.match(deck.texts(), /Q1 · Decide Q1/);
    refuse = false;
    await quietly(() => act(async () => { toastsNow().find(x => x.tone === "error")!.actions.find(a => a.label === "Retry")!.onPress(); }));
    await deck.settle();
    assert.match(deck.texts(), /Q2 · Decide Q2/, "saved by Retry, so the deck moved on");
    const sent = native.rpcCalls.filter(c => c.name === "follow.control").map(c => c.input.asks);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0], "Retry repeats the click: the same asks, time and stamp");
  } finally { await deck.unmount(); }
});

test("Home's pane offers a question's row times only, and a row without one keeps next event", async () => {
  for (const [name, rows, item, offers] of [
    ["the main agent's flag with the question", [row(MAIN, { needs: flag(5) })], `agent:${MAIN}`, false],
    ["a contributor's permission", [row(HELPER, { needs: flag(5, "permission") })], `agent:${HELPER}`, true],
  ] as const) {
    agents([]);
    const home = await homeAt(item, [...rows], acme());
    try {
      await home.press(/^Later…|^Open Later|^Later$/);
      assert.ok(home.names(/^Tomorrow/).length || /Tomorrow/.test(home.texts()), name);
      assert.equal(/Next event/i.test(home.texts()), offers, name);
    } finally { await home.unmount(); }
  }
});

test("the side panel's More re-times the fresh question, never the covered one, and Bring back names the covered one", async () => {
  agents([]);
  const w = covering(acme({ questions: [question("Q1"), question("Q2")] }), ["Q1"], nextWeek());
  const rows = [row(MAIN, { needs: flag(5), snooze: { until: nextWeek(), at: at(6) } })];
  const moves: Moves = [];
  forgetKept?.(); native.rpc.reply = reply(w);
  const sources = sourcesFor(rows, [listEntry(w) as ListWorkspace], moves) as unknown as { inbox: unknown };
  const panel = await mount(createElement(PanelWorkspace, { workspaceId: W, workspace: w, sources, inbox: sources.inbox, theme, layout: { compact: true, platform: "android" }, host: { id: "h", label: "h" }, place: "panel", tab: "t",
    openOverview: () => {}, openSettings: () => {}, navigation: { openAgent: () => {}, openWorkspace: () => {} } }));
  try {
    await panel.press(/More actions for this workspace/);
    await panel.press(/^Later/);
    assert.ok(panel.names(/^Later: Tomorrow/).length);
    assert.deepEqual(panel.names(/^Later: Next event/), []);
    await panel.press(/^Later: Tomorrow/);
    assert.deepEqual((moves.find(m => m.name === "snooze")!.args[2] as Record<string, { keys: string[] }>)[MAIN]!.keys, tokens(w, ["Q2"]));
    await panel.press(/More actions for this workspace/);
    await panel.press(/^Bring back now/);
    assert.deepEqual((moves.find(m => m.name === "unsnooze")!.args[1] as Record<string, { back: string[] }>)[MAIN]!.back, tokens(w, ["Q1"]));
  } finally { await panel.unmount(); }
});

test("Command Center's Later sends the questions the main agent's row shows at the key press", async t => {
  const f = await worker(t, acme({ questions: [question("Q1")] }));
  const client = await clientInbox(t, f, () => listEntry(acme()) as ListWorkspace);
  const commands: { id: string; onSelect: (x: { agent: { id: string } }) => void }[] = [];
  const off = contributeInboxCommands({ addCommandCenterItem: (item: never) => { commands.push(item); return () => {}; }, addSlashCommand: () => () => {} } as never, client.store, () => {});
  t.after(off);
  commands.find(c => c.id === "inbox-later")!.onSelect({ agent: { id: MAIN } });
  await until(async () => (await f.read()).askLater?.length === 1 && client.sent.some(x => x.action === "snooze"), "the Later to be saved");
  assert.deepEqual(await f.active(), []);
});

// ---------- Later on one card covers that card ----------

type Sources = Record<string, any>;
/** Presses Later then Tomorrow on the card on screen, and returns what was sent: the workspace calls and the inbox's. */
async function laterOnCard(rows: InboxRow[], w: Workspace, card: RegExp) {
  agents([]);
  const moves: Moves = [];
  forgetKept?.(); native.rpcCalls.length = 0;
  native.rpc.reply = name => name === "follow.control" ? w : reply(w)(name);
  const deck = await mount(catchUp(sourcesFor(rows, [listEntry(w) as ListWorkspace], moves)));
  try {
    assert.match(deck.texts(), card);
    await deck.press(/^Later$/);
    await deck.press(/^Tomorrow/);
    await deck.settle();
    return { control: native.rpcCalls.filter(c => c.name === "follow.control").map(c => ({ owner: c.input.asks?.owner as string | undefined, keys: c.input.asks?.keys as string[] | undefined, snoozeKeys: c.input.snoozeKeys as string[] | undefined })),
      inbox: moves.filter(m => m.name === "snooze").map(m => m.args[2]) };
  } finally { await deck.unmount(); }
}
const two = (patch: Partial<Workspace> = {}) => acme({ questions: [question("Q1"), question("Q2")], ...patch });
const failedAnswer = (patch: Record<string, unknown> = {}) => ({ choice: "A", at: at(60), by: "developer", delivery: { state: "failed", to: MAIN, messageId: "m1", at: at(61), reason: "The agent is gone." }, ...patch });

test("Later on a question card of the added row names that question alone", async () => {
  const w = two();
  const sent = await laterOnCard([running(MAIN)], w, /Q1 · Decide Q1/);
  assert.deepEqual(sent, { control: [{ owner: `ws:${W}`, keys: tokens(w, ["Q1"]), snoozeKeys: undefined }], inbox: [] });
});

test("Later on one of the main agent's question cards names that question alone and leaves the agent's flag", async () => {
  const w = two();
  const sent = await laterOnCard([row(MAIN, { needs: flag(5) })], w, /Q1 · Decide Q1/);
  assert.deepEqual(sent, { control: [{ owner: `agent:${MAIN}`, keys: tokens(w, ["Q1"]), snoozeKeys: undefined }], inbox: [] });
});

test("Later on the main agent's only card is the row's Later, naming the question shown", async () => {
  const w = acme();
  const sent = await laterOnCard([row(MAIN, { needs: flag(5) })], w, /Q1 · Decide Q1/);
  assert.deepEqual(sent, { control: [], inbox: [{ [MAIN]: { workspaceId: W, owner: `agent:${MAIN}`, keys: tokens(w, ["Q1"]) } }] });
});

test("Later on a card that shows no question puts none off, on an agent's row or a workspace's", async () => {
  const flagged = await laterOnCard([row(MAIN, { needs: flag(5, "permission") })], two(), /Permission/);
  assert.deepEqual(flagged, { control: [], inbox: [undefined] });
  const held = await laterOnCard([], two({ hold: "Paused after 3 failed sends" }), /Follow-up is paused/);
  assert.deepEqual(held, { control: [{ owner: undefined, keys: undefined, snoozeKeys: ["hold"] }], inbox: [] });
});

test("Later on an answer card names that answer alone", async () => {
  const w = acme({ questions: [question("Q1", { answer: failedAnswer() }), question("Q2")] });
  const answer = occurrencesOf(needsYou(w).filter(i => i.kind === "answer"));
  const sent = await laterOnCard([running(MAIN)], w, /Your Q1 answer/);
  assert.deepEqual(sent, { control: [{ owner: `ws:${W}`, keys: answer, snoozeKeys: undefined }], inbox: [] });
});

// ---------- a refused Remove in an open deck ----------

const { pendingRemovals, subscribePendingRemovals, dropRemoval } = await import("../client/pending-removals");
const { withPendingRemovals, AGENT_ASKS } = await import("../shared/optimistic-removals");
const { bindDismissInbox } = await import("../client/dismiss");

/** Sources whose live store reads the developer's removals in flight, as the real one does (client/live.tsx). */
function removingSources(rows: InboxRow[], w: ListWorkspace) {
  const base = sourcesFor(rows, [w]) as unknown as Sources;
  let version = 1, drawn: ListWorkspace[] | null = null;
  const listeners = new Set<() => void>();
  const off = subscribePendingRemovals(() => { version++; drawn = null; for (const l of listeners) l(); });
  const all = () => drawn ??= [withPendingRemovals(w, pendingRemovals())];
  const live = { subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; }, version: () => version, get: (id: string) => all().find(x => x.id === id), all, archived: () => [], refresh: () => {} };
  return { sources: { ...base, live } as never, stop: off };
}
type Held = { accept: () => void; refuse: () => void };
/** Every follow.dismiss waits for the test. */
function heldDismiss(w: Workspace) {
  const held: Held[] = [];
  native.rpc.reply = (name, input) => name !== "follow.dismiss" ? reply(w)(name) : new Promise((resolve, reject) => {
    held.push({ accept: () => resolve({ name: "it" }), refuse: () => reject(new Error("Follow-up is restarting.")) });
  });
  return held;
}
type Deck = Awaited<ReturnType<typeof mount>>;
/** The x, then Remove (dismiss-takes-two-clicks-in-place). */
async function remove(deck: Deck, what: string) {
  await deck.press(new RegExp(`^Remove ${what}: `));
  await deck.press(new RegExp(`^Remove ${what}$`));
}

test("one open deck: a refused Remove on an answer card brings the card back next; an accepted one stays done", async t => {
  for (const refused of [true, false]) {
    agents([]);
    const w = acme({ questions: [question("Q1", { answer: failedAnswer() }), question("Q2"), question("Q3")] });
    forgetKept?.();
    const held = heldDismiss(w);
    const { sources, stop } = removingSources([running(MAIN)], listEntry(w) as ListWorkspace);
    t.after(() => { stop(); dropRemoval(W, "answer:Q1"); });
    const deck = await mount(catchUp(sources), { hangs: true });
    try {
      assert.match(deck.texts(), /Your Q1 answer/);
      await remove(deck, "Your Q1 answer: Failed");
      await until(() => held.length === 1, "the Remove to be sent");
      assert.match(deck.texts(), /Q2 · Decide Q2/, "the deck moves on at the click");
      await quietly(() => act(async () => { held[0]![refused ? "refuse" : "accept"](); }));
      await deck.settle();
      assert.match(deck.texts(), /Q2 · Decide Q2/, "the card on screen stays");
      await deck.press(/^Skip this question/);
      if (refused) assert.match(deck.texts(), /Your Q1 answer/, "the refused one is next");
      else assert.match(deck.texts(), /Q3 · Decide Q3/, "the accepted one is done");
    } finally { await deck.unmount(); dropRemoval(W, "answer:Q1"); stop(); }
  }
});

test("one open deck: a refused Remove on any other item card brings it back too", async t => {
  agents([]);
  const w = acme({ hold: "Paused after 3 failed sends", questions: [question("Q1"), question("Q2")] });
  forgetKept?.();
  const held = heldDismiss(w);
  const { sources, stop } = removingSources([], listEntry(w) as ListWorkspace);
  t.after(() => { stop(); dropRemoval(W, "hold"); });
  const deck = await mount(catchUp(sources), { hangs: true });
  try {
    await remove(deck, "Follow-up is paused");
    await until(() => held.length === 1, "the Remove to be sent");
    assert.match(deck.texts(), /Q1 · Decide Q1/);
    await quietly(() => act(async () => { held[0]!.refuse(); }));
    await deck.settle();
    await deck.press(/^Skip this question/);
    assert.match(deck.texts(), /Follow-up is paused/);
    assert.doesNotMatch(deck.texts(), /Handled elsewhere/);
  } finally { await deck.unmount(); }
});

test("one open deck: a refused Remove on the agent's brief card brings it back, before any re-read answers", async t => {
  agents([]);
  const brief = { id: "brief:t1", kind: "decision", source: "agent", state: "open", ask: "Ship the export tonight?", questionIds: [], at: at(100) };
  const flagged = row(MAIN, { needs: flag(5), brief: briefSchema.parse(brief) as never });
  const w = acme({ questions: [], hold: "Paused after 3 failed sends" });
  forgetKept?.();
  let reads = 0, refuse!: () => void;
  const rpc = async (contract: { name: string }) => {
    if (contract.name === "follow.inbox-list") { if (reads++) return new Promise(() => {}); return { etag: "1", enabled: true, rows: [flagged], overseer: null, unsorted: null, batchUndo: null, signOffs: 0 }; }
    if (contract.name === "follow.dismiss") return new Promise((_, reject) => { refuse = () => reject(new Error("Follow-up is restarting.")); });
    return {};
  };
  const inbox = createInboxStore({ rpc, paseo: { agents: { subscribe: () => () => undefined } } } as never);
  bindDismissInbox(inbox);
  t.after(() => { bindDismissInbox(null); inbox.stop(); dropRemoval(AGENT_ASKS, MAIN); });
  await until(() => inbox.rows().length > 0, "the client's rows");
  native.rpc.reply = name => name === "follow.inbox-brief" ? { brief: briefSchema.parse(brief) } : reply(w)(name);
  const sources = { ...sourcesFor([], [listEntry(w) as ListWorkspace]) as unknown as Sources, inbox };
  const el = createElement(CatchUp, { theme, compact: true, deps: { sources, briefDeps: { workspace: () => undefined, row: () => undefined }, openHome: () => {}, openPanel: () => {} }, navigation: undefined, onExit: () => {} });
  const deck = await mount(el, { hangs: true });
  try {
    // The row's cards: the hold, then the brief.
    assert.match(deck.texts(), /Follow-up is paused/);
    await deck.press(/^Skip this card/);
    assert.match(deck.texts(), /Ship the export tonight\?/);
    // The card reads the live brief first.
    await until(async () => { await deck.settle(); return deck.names(/^Remove the agent's ask: /).length > 0; }, "the brief card");
    await remove(deck, "the agent's ask");
    await until(() => !!refuse, "the Remove to be sent");
    assert.match(deck.texts(), /Follow-up is paused/, "the deck moves on at the click");
    await quietly(() => act(async () => { refuse(); }));
    await deck.settle();
    await deck.press(/^Skip this card/);
    assert.match(deck.texts(), /Ship the export tonight\?/);
    assert.doesNotMatch(deck.texts(), /Handled elsewhere/);
  } finally { await deck.unmount(); }
});
