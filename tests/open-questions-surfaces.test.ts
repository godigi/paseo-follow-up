// every-open-question-keeps-its-workspace-in-needs-you on each surface that acts on it: Home's pane (phone and desktop),
// the phone reply, the side panel and tab, the pill and its popover, the row menus, the command palette and Remove. The
// real screens under the native stand-in, over the real client store. Fictional data only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { activeNeeds, needKey, needsYou } from "../shared/attention";
import { buildHome } from "../shared/home";
import { listEntry, type ListWorkspace } from "../shared/list";
import { pillState } from "../shared/headline";
import type { InboxRow } from "../shared/inbox";
import type { Workspace } from "../shared/model";
import { controlWorkspace } from "../server/agent-actions";
import { at, brief, flag, HELPER, HOLD, MAIN, NOW, one, ops, question, ready, row, run, running, state } from "./support/open-asks";

register("./support/native/hooks.mjs", import.meta.url);
const { act, agents, app, createElement, mount, native, quietly, reads, theme, until, W } = await import("./support/open-asks-screens");
const { FollowHome } = await import("../client/home");
const { PanelWorkspace } = await import("../client/panel");
const { PillPopover, targets } = await import("../client/pill");
const { useRowMenu } = await import("../client/row-actions");
const { contributeInboxCommands } = await import("../client/inbox");

const navigation = { openAgent: () => {}, openWorkspace: () => {} };
const hold = (w: Workspace) => ({ ...w, hold: HOLD });
/** The workspace with its own items put off by a real Later, its questions still asking. */
const putOff = (w: Workspace) => controlWorkspace(state(structuredClone(w)), { workspaceId: W, snooze: { until: new Date(Date.now() + 86_400_000).toISOString() } });
const rowsOf = (w: Workspace, rows: InboxRow[]) => buildHome({ rows, tracked: [listEntry(w) as ListWorkspace], paseo: [], now: Date.now() });

/** Home with one row selected, as a tap (phone) or a click (desktop) leaves the screen. */
async function homeAt(item: string, w: Workspace, rows: InboxRow[], compact = true) {
  const a = app(w, rows);
  native.rpc.reply = reads(a, name => name === "follow.control" ? a.now() : null);
  const deps = { sources: a.sources, openSettings: () => {}, openPanel: () => {}, openLog: () => {}, openHome: () => {}, briefDeps: {} };
  const screen = await mount(createElement(FollowHome, { theme, layout: { compact, platform: compact ? "android" : "web" }, host: { id: "h", label: "h" }, params: { item }, navigation, deps }));
  return { ...screen, a, close: async () => { await screen.unmount(); a.stop(); } };
}

for (const compact of [true, false]) {
  test(`criterion 1: the added row's pane on ${compact ? "a phone" : "desktop"} shows the question and no Merge, repairs, permission or sign-off`, async () => {
    agents([], { [MAIN]: [{ id: "p1", name: "Bash", title: "Run the export?" }] });
    const w = one({ prs: [ready()] });
    const rows = [running(MAIN), running()];
    const added = rowsOf(w, rows).byKey.get(`ws:${W}`)!;
    assert.equal(added.purpose, "asks");
    const home = await homeAt(added.key, w, rows, compact);
    try {
      assert.match(home.texts(), /Decide Q3 for the rollout/);
      assert.deepEqual(home.names(/^(Merge|Add reviewers|Sign off|Allow$|Later|Snooze)/), [], "nothing unrelated is offered");
      await home.press(/More actions for this workspace/);
      assert.deepEqual(home.names(/^(Merge|Sign off|Later|Snooze)/), [], "nor from the pane's More menu");
    } finally { await home.close(); }
  });
}

test("criterion 1: the added row's phone reply reaches the main agent", async () => {
  const sent: { agentId: string; text: string }[] = [];
  agents(sent);
  const home = await homeAt(`ws:${W}`, one(), [running(MAIN)]);
  try {
    const field = home.all(x => typeof x.props.onChangeText === "function" && x.props.placeholder === "Reply to the agent")[0];
    assert.ok(field, "the phone's reply box");
    await quietly(() => act(() => { field.props.onChangeText("Go with the second one"); }));
    await home.press(/^Send( to .*)?$/);
    await until(() => sent.length > 0, "the reply to reach an agent");
    assert.deepEqual(sent, [{ agentId: MAIN, text: "Go with the second one" }]);
    assert.equal(home.all(x => /Sending clears Needs you/.test(String(x.props.accessibilityHint ?? ""))).length, 0, "a reply here leaves the questions asking");
  } finally { await home.close(); }
});

for (const compact of [true, false]) {
  test(`criterion 5: Home's flagged pane on ${compact ? "a phone" : "desktop"} names what it moves where a question shows, and says Later where none does`, async () => {
    agents();
    const flagged = [row(MAIN, { needs: flag(5), brief: brief(["Q3"]) })];
    const mixed = await homeAt(`agent:${MAIN}`, one(), flagged, compact);
    try {
      assert.ok(mixed.names(/^Snooze (agent )?flag/).length, "the move says it is the flag's");
      assert.deepEqual(mixed.names(/^Later(…)?$/), []);
    } finally { await mixed.close(); }
    const plain = await homeAt(`agent:${MAIN}`, ops({ questions: [] }), [row(MAIN, { needs: flag(5) })], compact);
    try {
      assert.ok(plain.names(/^Later(…)?$/).length);
      assert.deepEqual(plain.names(/^Snooze/), []);
    } finally { await plain.close(); }
  });
}

for (const place of ["panel", "tab"]) {
  test(`criterion 5: the side ${place}'s view keeps parked items apart, counts the question, and its More menu names the move`, async () => {
    agents();
    const w = putOff(hold(one()));
    const a = app(w, [running(MAIN)]);
    native.rpc.reply = reads(a, name => name === "follow.control" ? a.now() : null);
    const view = await mount(createElement(PanelWorkspace, { workspaceId: W, workspace: w, theme, layout: { compact: true, platform: "android" }, host: { id: "h", label: "h" }, place, tab: "t",
      sources: a.sources, openOverview: () => {}, openSettings: () => {}, navigation }));
    try {
      const needs = view.all(x => x.props.title === "Needs you" && "count" in x.props)[0];
      assert.equal(needs?.props.count, 1, "only the question needs the developer");
      assert.match(view.texts(), /Later until/, "the parked hold is listed as Later");
      assert.match(view.texts(), /1 needs you/);
    } finally { await view.unmount(); a.stop(); }
  });
}

test("criterion 5: row menus, as the side panel, the tab, Home and the sidebar build them", async () => {
  agents();
  const moves: { name: string; args: unknown[] }[] = [];
  const cases: [string, Workspace, InboxRow[], string, string[]][] = [
    ["an ask-only workspace row", one(), [], `ws:${W}`, []],
    ["the row added for asks", hold(one()), [running(MAIN)], `ws:${W}`, []],
    ["a mixed workspace row", hold(one()), [], `ws:${W}`, ["Snooze other items"]],
    ["the row holding what was parked", putOff(hold(one())), [], `ws:${W}:later`, ["Snooze other items", "Bring back now"]],
    ["a flagged row with a question", one(), [row(MAIN, { needs: flag(5) })], `agent:${MAIN}`, ["Snooze agent flag"]],
    ["a flagged row without one", hold(ops({ questions: [] })), [row(MAIN, { needs: flag(5) })], `agent:${MAIN}`, ["Later"]],
  ];
  for (const [name, w, rows, key, labels] of cases) {
    const a = app(w, rows, moves);
    native.rpc.reply = reads(a);
    let menu!: ReturnType<typeof useRowMenu>;
    const Probe = () => { menu = useRowMenu({ sources: a.sources, openFull: () => {}, openQuestion: () => {}, overseerOn: false }); return null; };
    const probe = await mount(createElement(Probe, {}));
    const items = menu.build(rowsOf(w, rows).byKey.get(key)!).flatMap(s => s.items);
    assert.deepEqual(items.filter(i => ["later", "later_ws", "bring_back_ws"].includes(i.action)).map(i => i.label), labels, name);
    await probe.unmount(); a.stop();
  }
});

test("criterion 5: a workspace Later that finds only questions left reports no move and offers no Undo", async () => {
  agents();
  const moves: { name: string; args: unknown[] }[] = [];
  const a = app(hold(one()), [], moves);
  // By the time the click arrives the hold is gone: the worker sets nothing.
  native.rpc.reply = reads(a, (name, input) => name === "follow.control" ? controlWorkspace(state(structuredClone(one())), input) : null);
  let menu!: ReturnType<typeof useRowMenu>;
  const Probe = () => { menu = useRowMenu({ sources: a.sources, openFull: () => {}, openQuestion: () => {}, overseerOn: false }); return null; };
  const probe = await mount(createElement(Probe, {}));
  const s = rowsOf(hold(one()), []).byKey.get(`ws:${W}`)!;
  const later = menu.build(s).flatMap(x => x.items).find(i => i.action === "later_ws")!;
  native.rpcCalls.length = 0;
  await quietly(() => act(async () => { menu.pick(s, later.children!.find(c => c.arg === "tomorrow")!); }));
  await probe.settle();
  assert.deepEqual(native.rpcCalls.map(c => c.name), ["follow.control"]);
  assert.deepEqual(moves.filter(m => m.name === "noteLater"), [], "no Undo");
  await probe.unmount(); a.stop();
});

const pillDeps = (a: ReturnType<typeof app>) => ({ ...(a.sources as { inbox: never; live: never }), openPanel: () => {}, openNext: () => {} });
const popover = (a: ReturnType<typeof app>) => mount(createElement(PillPopover, { deps: pillDeps(a), context: "agent", agentId: MAIN, workspaceId: W, theme, layout: { compact: true }, close: () => {} }));

test("criterion 5 and 7: the pill's popover chips name the flag where a question shows, and move only the flag", async () => {
  agents();
  const moves: { name: string; args: unknown[] }[] = [];
  const a = app(one(), [row(MAIN, { needs: flag(5) })], moves);
  native.rpc.reply = reads(a);
  const pop = await popover(a);
  try {
    assert.match(pop.texts(), /Q3 · Decide Q3/);
    assert.deepEqual(pop.names(/^Later: /), []);
    native.rpcCalls.length = 0;
    await pop.press(/^Snooze agent flag: Tomorrow/);
    assert.deepEqual(moves.filter(m => m.name === "snooze").map(m => m.args[0]), [[MAIN]]);
    assert.equal(native.rpcCalls.some(c => c.name === "follow.control"), false);
  } finally { await pop.unmount(); a.stop(); }
});

test("criterion 7: a snoozed main flag whose brief names the only question keeps its pill, title and popover", async () => {
  agents();
  const snoozed = row(MAIN, { needs: flag(5), snooze: { until: at(100_000), at: at(6) }, brief: brief(["Q3"], { ask: "Decide Q3" }) });
  const w = listEntry(one()) as ListWorkspace;
  const target = targets([snoozed], [w], NOW).get(MAIN)!;
  const state_ = pillState({ row: target.row, items: target.items, recent: null, now: NOW });
  assert.deepEqual([state_?.mode, state_ && state_.mode !== "undo" ? state_.headline.label : null], ["workspace", "Question Q3"]);
  const a = app(one(), [snoozed]);
  native.rpc.reply = reads(a);
  const pop = await popover(a);
  try {
    assert.match(pop.texts(), /Q3 · Decide Q3/, "the popover shows the question the title names");
    assert.deepEqual(pop.names(/^Snooze|^Sign off$/), [], "the flag is already off");
  } finally { await pop.unmount(); a.stop(); }
});

test("criterion 7: with the workspace's other items parked, the pill's title and popover read the same needs", async () => {
  agents();
  const w = putOff(hold(one()));
  const items = targets([], [listEntry(w) as ListWorkspace], Date.now()).get(MAIN)!.items;
  assert.deepEqual(items.map(i => i.key), activeNeeds(w, Date.now()).map(i => i.key));
  assert.deepEqual(items.map(needKey).length, 1);
  const a = app(w, []);
  native.rpc.reply = reads(a);
  const pop = await popover(a);
  try {
    assert.match(pop.texts(), /Q3 · Decide Q3/);
    assert.doesNotMatch(pop.texts(), /Follow-up is paused/, "what is in Later stays out");
  } finally { await pop.unmount(); a.stop(); }
});

test("criterion 7: an outside ask follows the owning plugin's pill and stays on Home", async () => {
  const w = ops({ questions: [], outsideRun: run() });
  assert.equal(targets([], [listEntry(w) as ListWorkspace], NOW).has(MAIN), false, "the owner's pill lists it");
  assert.equal(rowsOf(w, [running(MAIN)]).needs, 1);
  assert.equal(needsYou(w, NOW).length, 1);
});

test("criterion 5: the command palette snoozes the agent's flag only, and with no flag says nothing moved", async () => {
  const items: { id: string; title: string; onSelect(i: unknown): void }[] = [];
  const client = { addCommandCenterItem: (i: (typeof items)[number]) => { items.push(i); return () => {}; }, addSlashCommand: () => () => {} };
  const asked: string[][] = [];
  const store = { snooze: async (ids: string[]) => { asked.push(ids); return ids[0] === MAIN ? 1 : 0; }, signOff: async () => {}, undo: async () => {} };
  const off = contributeInboxCommands(client as never, store as never, () => {});
  const later = items.find(i => i.id === "inbox-later")!;
  assert.match(later.title, /Snooze agent flag/);
  const { bindToast } = await import("../client/toast-store");
  const said: string[] = [];
  bindToast({ show: (m: string) => { said.push(m); }, success: () => {}, error: () => {} } as never);
  try {
    later.onSelect({ agent: { id: MAIN } });
    later.onSelect({ agent: { id: HELPER } });
    await until(() => said.length > 0, "the notice");
    assert.deepEqual(asked, [[MAIN], [HELPER]]);
    assert.deepEqual(said, ["Nothing moved: this agent has no flag to snooze, and questions stay in Needs you."]);
  } finally { bindToast(null); off(); }
});

test("criterion 5: the inbox store reports how many flags a Later moved, and offers Undo only for those", async () => {
  const { createInboxStore } = await import("../client/inbox-store");
  const flagged = row(MAIN, { needs: flag(5) });
  const rows = [flagged, running()];
  const rpc = async (contract: { name: string }) => contract.name === "follow.inbox-list" ? { enabled: true, rows, unsorted: null, firstRun: false, batchUndo: null, signOffs: 0 } : { results: [] };
  const store = createInboxStore({ rpc, paseo: { agents: { subscribe: () => () => undefined } } } as never);
  try {
    await until(() => store.rows().length === 2, "the rows");
    assert.equal(await store.snooze([HELPER], at(600)), 0);
    assert.equal(store.recent(), null, "nothing moved: no Undo");
    assert.equal(await store.snooze([MAIN], at(600)), 1);
    assert.equal(store.recent()?.kind, "later");
  } finally { store.stop(); }
});

test("criterion 1: Home's pane for the main agent while it runs still shows the whole workspace", async () => {
  agents();
  const w = one({ prs: [ready()] });
  const rows = [running(MAIN)];
  const home = await homeAt(`agent:${MAIN}`, w, rows, true);
  try { assert.match(home.texts(), /Decide Q3 for the rollout/); } finally { await home.close(); }
});

test("criterion 1: a question has one owner row however many agents run", () => {
  const m = rowsOf(ops({ questions: [question("Q3")] }), [running(MAIN), running()]);
  assert.equal([...m.byKey.values()].filter(s => s.owns?.includes("question:Q3")).length, 1);
});
