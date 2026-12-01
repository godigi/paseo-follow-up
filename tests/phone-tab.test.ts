// The workspace view's Follow-up tab on a phone (invariants 51 and 189). 2026-11-30, the developer on 2.6.0-beta.12 in
// the Paseo Android app: one busy workspace's Follow-up tab showed only Paseo's "Plugin failed: Cannot read property
// 'trim' of undefined" while web drew it. Paseo's boundary wraps the whole surface, so one card's JS throw blanked the
// tab. These render the tab's phone path (PanelWorkspace, place "tab", compact) under the strict native stand-in, with
// fictional data in the busy workspace's shape: many PRs, questions, tasks and shown cards, every sheet the tab keeps
// open, and a card whose data its renderer can't draw.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement as ce } from "react";
import { testQueryClient } from "./support/query-client";
const createElement = (type: unknown, props: unknown, ...kids: unknown[]) => ce(type as never, props as never, ...(kids as never[]));

register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: Record<string, unknown>; children?: unknown[] };
const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => { root: { findAll(f: (n: Node) => boolean): Node[] }; unmount(): void }; act: (f: () => Promise<void>) => Promise<void> };
const native = await import("./support/native/plugin-client.mjs" as string) as { rpc: { reply: (name: string, input: unknown) => unknown }; tabState: { override: unknown }; paseoHost: { set(api: unknown): void } };
// Paseo's agents API as the agent card reads it: an idle, unloaded main agent (the card reads its saved turn).
const handle = { status: "idle", current: () => null, refresh: async () => null, timeline: { refetch: async () => ({ entries: [] }) } };
native.paseoHost.set({ agents: { ref: () => handle, get: () => null, subscribe: () => () => {}, list: () => [] } });
const { QueryClientProvider } = await import("@tanstack/react-query");
const { PanelWorkspace } = await import("../client/panel");
const { writeKept, forgetKept } = await import("../client/kept");
const { cardSummary, cardContents } = await import("../shared/cards");
const { closedHistory } = await import("./support/big-history");
const { pr, snapshot } = await import("./fixtures");

const colors = new Proxy({}, { get: () => "#888888" });
const theme = new Proxy({ colors }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : colors) }) as never;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = "2026-01-01T12:00:00Z";
const card = (id: string, blocks: unknown[]) => { const base = { id, title: `Acme ${id}`, blocks, by: "main-agent", byTitle: null, createdAt: at, updatedAt: at, changed: {}, keep: false };
  return { ...base, freshness: { kind: "fresh", label: "current" }, summary: cardSummary(base as never), contents: cardContents(base as never), question: null }; };
const good = card("acme-good", [{ type: "text", md: "The **checkout** screens, in the dark look." }, { type: "facts", items: [["p95", "301 ms", "good"]] }]);
// A card the renderer can't draw: its freshness missing (a reply shape the client wasn't built for).
const broken = { ...card("acme-broken", [{ type: "text", md: "Never drawn." }]), freshness: undefined };

function busyWorkspace() {
  const w = closedHistory();
  return { ...w, id: "acme-ws", title: "Acme checkout",
    prs: [...w.prs, pr({ key: "example/app#900", number: 900, snapshot: snapshot({ title: "Acme checkout: dark screens", failedChecks: [{ name: "unit", url: "https://example.com/run/1" }] as never }) })],
    shownCards: [{ id: "acme-good", title: "Acme acme-good", updatedAt: at, by: "main-agent", keep: false }, { id: "acme-broken", title: "Acme acme-broken", updatedAt: at, by: "main-agent", keep: false }],
  };
}

async function renderTab(w: ReturnType<typeof busyWorkspace>, cards: unknown[]) {
  native.rpc.reply = (name: string) => name === "follow.cards" ? { cards, removed: [] } : null;
  const props = { workspaceId: w.id, workspace: w, theme, layout: { compact: true, platform: "android" }, host: { id: "h", label: "h" }, place: "tab", tab: "t",
    openView: () => {}, openOverview: () => {}, openSettings: () => {}, dockSide: () => {}, navigation: { openAgent: () => {}, openWorkspace: () => {} } };
  let r: ReturnType<typeof create> | undefined; let error: unknown = null;
  const orig = console.error; const warn = console.warn; console.error = () => {}; console.warn = () => {};
  try {
    await act(async () => { r = create(createElement(QueryClientProvider, { client: testQueryClient() }, createElement(PanelWorkspace, props))); });
    await act(async () => { await new Promise(res => setTimeout(res, 20)); });
  } catch (e) { error = e; } finally { console.error = orig; console.warn = warn; }
  return { r, error };
}
const texts = (r: { root: { findAll(f: (n: Node) => boolean): Node[] } }) => r.root.findAll(n => n.type === "Text").flatMap(n => (n.children ?? []).filter(c => typeof c === "string")).join(" ");

test("one card that can't be drawn never takes the phone's Follow-up tab down: it becomes one line, the rest still works", async () => {
  forgetKept();
  const { r, error } = await renderTab(busyWorkspace(), [good, broken]);
  assert.equal(error, null, `the whole tab failed on a phone: ${(error as Error)?.message}`);
  const failed = r!.root.findAll(n => n.props.testID === "card-failed-card:acme-broken" && typeof n.type === "string");
  assert.equal(failed.length, 1, "the broken card is one line");
  assert.match(String(failed[0]!.props.accessibilityLabel), /^This card couldn't be shown: /);
  const shown = texts(r!);
  assert.match(shown, /Pull requests/, "the PR card still draws");
  assert.match(shown, /checkout/, "the other shown card still draws");
  await act(async () => { r!.unmount(); });
});

test("the phone's Follow-up tab on a busy workspace renders under the phone's rules: folded, every fold open, every sheet it keeps open", async () => {
  const w = busyWorkspace();
  const kept = `tab:${w.id}`;
  const cases: [string, () => void][] = [["the tab", () => {}], ["the spec sheet", () => writeKept(`${kept}:spec`, true, false)]];
  for (const q of w.questions.slice(0, 20)) cases.push([`question ${q.id}`, () => writeKept(`${kept}:question`, q.id, null)]);
  for (const p of w.prs.slice(-6)) for (const intent of [null, "merge", "reviewers"]) cases.push([`PR ${p.key} ${intent}`, () => writeKept(`${kept}:sheet`, { key: p.key, intent }, null)]);
  for (const open of [null, { open: { includes: () => true, filter: () => [], join: () => "all" } }]) {
    native.tabState.override = open;
    for (const [name, setup] of cases) {
      forgetKept(); setup();
      const { r, error } = await renderTab(w, [good]);
      assert.equal(error, null, `${name}${open ? ", every fold open" : ""} failed on a phone: ${(error as Error)?.message}`);
      assert.equal(r!.root.findAll(n => typeof n.props.testID === "string" && (n.props.testID as string).startsWith("card-failed-")).length, 0, `${name}: no card failed`);
      await act(async () => { r!.unmount(); });
    }
  }
  native.tabState.override = null; forgetKept();
});

// Paseo's agent data (a pending permission's actions) reaches the client with no RPC contract parsing it, so a field its
// type promises can be missing on some host. A choice without a label is skipped; Allow and Deny stay.
test("a pending permission whose provider choice has no label draws on a phone, Allow and Deny included", async () => {
  const { PermissionBlock } = await import("../client/home");
  const p = { id: "p1", name: "Bash", title: "Run a command", detail: { command: "npm test" }, actions: [{ id: "a1", behavior: "allow" }, { id: "a2", label: "Always for this session", behavior: "allow" }] };
  let r: ReturnType<typeof create> | undefined; let error: unknown = null;
  try { await act(async () => { r = create(createElement(PermissionBlock, { p, theme, compact: true, busy: false, primary: true, onRespond: () => {} })); }); } catch (e) { error = e; }
  assert.equal(error, null, `the permission failed on a phone: ${(error as Error)?.message}`);
  const shown = texts(r!);
  for (const word of ["Allow", "Deny", "Always for this session"]) assert.match(shown, new RegExp(word));
  await act(async () => { r!.unmount(); });
});
