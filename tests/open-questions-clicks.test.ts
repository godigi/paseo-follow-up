// every-open-question-keeps-its-workspace-in-needs-you (tests/open-questions-needs-you.test.ts has the model): what a
// click on the row added for a workspace's questions reaches. The real row menu and the real Catch up screen, under
// the native stand-in, read by the RPCs they send. Fictional data only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement as ce } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { testQueryClient } from "./support/query-client";
import { buildHome } from "../shared/home";
import { questionSchema } from "../shared/questions";
import { listEntry, type ListWorkspace } from "../shared/list";
import type { InboxRow } from "../shared/inbox";
import { clock, pr, snapshot, workspace } from "./fixtures";
const createElement = (type: unknown, props: unknown, ...kids: unknown[]) => ce(type as never, props as never, ...(kids as never[]));

register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: Record<string, any> };
const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => { root: { findAll(f: (n: Node) => boolean): Node[] }; unmount(): void }; act: (f: () => Promise<void> | void) => Promise<void> };
const { useRowMenu } = await import("../client/row-actions");
const { CatchUp } = await import("../client/catch-up");
const { rpcCalls, rpc } = await import("./support/native/plugin-client.mjs" as string) as { rpcCalls: { name: string; input: Record<string, unknown> }[]; rpc: { reply: (name: string, input: unknown) => unknown } };

const colors = new Proxy({}, { get: () => "#888888" });
const theme = new Proxy({ colors }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : colors) }) as never;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const asked = questionSchema.parse({ id: "Q3", title: "Which retry policy?", question: "How should failed charges retry?", askedBy: "main-agent",
  askedAt: new Date(clock).toISOString(), mode: "work-around", recommended: "A", options: [{ letter: "A", label: "Once a day" }, { letter: "B", label: "Hourly" }] });
const full = workspace({ id: "w-acme", title: "acme billing", questions: [asked], prs: [pr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "MERGEABLE_PENDING_CI" }) })] });
const w = listEntry(full) as ListWorkspace;
const working: InboxRow = { agentId: "main-agent", workspaceId: "w-acme", title: "Main", workspaceTitle: "acme billing", multiRoot: false, status: "running", delegatedFrom: null, resumesAt: null,
  lastActivityAt: new Date(clock).toISOString(), needs: null, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null };
const moves: string[] = [];
const still = () => () => {};
const steady = <T,>(v: T) => () => v;
const none: never[] = [];
const rows = [working]; const tracked = [w]; const listed = none;
const sources = {
  inbox: { subscribe: still, version: steady(1), rows: () => rows, enabled: () => true, snooze: async (ids: string[]) => { moves.push(`inbox:${ids.join()}`); }, noteLater: () => {}, recent: () => null, refresh: () => {} },
  live: { subscribe: still, version: steady(1), get: (id: string) => id === w.id ? w : undefined, all: () => tracked, archived: () => none, refresh: () => {} },
  paseo: { subscribe: still, version: steady(1), all: () => listed, get: () => undefined },
  extras: { subscribe: still, sort: steady("urgency"), priorities: steady(listed), overseer: steady(null), usage: steady({ resources: undefined }), queue: steady({ needs: listed }), compass: steady(undefined), context: steady(listed), refreshContext: async () => {}, askContext: async () => ({}) },
} as never;

const added = () => buildHome({ rows, tracked, paseo: [], now: clock }).byKey.get("ws:w-acme")!;
/** What a Later sent: the call, the workspace, the row and the occurrences it showed, and no item key. */
const sentAsks = (c: { name: string; input: Record<string, unknown> }) => { const asks = c.input.asks as { owner: string; keys: string[] } | undefined; return [c.name, c.input.workspaceId, asks?.owner, asks?.keys, c.input.snoozeKeys]; };
const settle = () => act(async () => { await new Promise(r => setImmediate(r)); });

test("the added row's menu answers its question and puts only what it shows in Later", async () => {
  const s = added();
  assert.deepEqual([s.purpose, s.owns], ["asks", ["question:Q3"]]);
  let menu!: ReturnType<typeof useRowMenu>;
  const opened: string[] = [];
  const Probe = () => { menu = useRowMenu({ sources, openFull: () => {}, openQuestion: (_s, id) => { opened.push(id); }, overseerOn: false }); return null; };
  await act(() => { create(createElement(QueryClientProvider, { client: testQueryClient() }, createElement(Probe, {}))); });
  const items = menu.build(s).flatMap(x => x.items);
  assert.ok(!items.some(i => ["sign_off", "later", "send_repairs"].includes(i.action)), "no agent sign-off or Later");
  menu.pick(s, items.find(i => i.action === "answer")!); await settle();
  assert.deepEqual(opened, ["Q3"]);
  rpcCalls.length = 0; rpc.reply = () => full;
  menu.pick(s, items.find(i => i.action === "later_ws")!.children!.find(c => c.arg === "tomorrow")!); await settle();
  assert.deepEqual(rpcCalls.map(sentAsks), [["follow.control", "w-acme", "ws:w-acme", added().askKeys, undefined]]);
  assert.deepEqual(moves, [], "the inbox is not asked to snooze an agent");
});

test("Catch up deals only the question from the added row, and its Later reaches the workspace, over that question", async () => {
  rpcCalls.length = 0; rpc.reply = () => ({ workspace: full, error: null }); moves.length = 0;
  let r!: ReturnType<typeof create>;
  const orig = console.error; console.error = () => {};
  try {
    await act(() => { r = create(createElement(QueryClientProvider, { client: testQueryClient() },
      createElement(CatchUp, { theme, compact: true, deps: { sources, briefDeps: {}, openHome: () => {}, openPanel: () => {} }, navigation: undefined, onExit: () => {} }))); });
    await settle();
    const all = (f: (n: Node) => boolean) => r.root.findAll(n => typeof n.type !== "string" && f(n));
    const texts = all(x => typeof x.props.children === "string").map(x => x.props.children as string).join("\n");
    assert.match(texts, /Q3 · Which retry policy\?/);
    assert.doesNotMatch(texts, /Merge #1|is approved/, "no Merge while an agent works");
    const press = async (match: (label: string, title: string) => boolean) => {
      const n = all(x => typeof x.props.onPress === "function" && !x.props.disabled && match(String(x.props.accessibilityLabel ?? ""), String(x.props.title ?? "")))[0];
      assert.ok(n, "the control is on screen");
      await act(() => { n.props.onPress(); });
    };
    await press(label => label === "Later");
    await press((_l, title) => title.startsWith("Tomorrow"));
    await settle();
    const sent = rpcCalls.filter(c => c.name === "follow.control");
    assert.deepEqual(sent.map(sentAsks), [["follow.control", "w-acme", "ws:w-acme", added().askKeys, undefined]]);
    assert.deepEqual(moves, []);
  } finally { console.error = orig; r?.unmount(); }
});
